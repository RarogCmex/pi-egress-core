import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { closeAuditAgents, type AuditUndiciLike } from "./audit-engine.js";
import { getProviderTarget } from "./audit-targets.js";
import { DEFAULT_EGRESS_FILE_NAME, EgressConfig, resolveProviderOrigin } from "./egress-config.js";
import {
  applyProbeResults,
  PROXY_CHECK_CONCURRENCY,
  PROXY_PROBE_TIMEOUT_MS,
  runProxyProbes,
  type ProxyProbePlan,
} from "./proxy-intake.js";
import { ProxyPool, ProxyRotator, type ProxyEndpointStatus } from "./proxy-pool.js";
import { maskProxy, parseProxyList, parseProxyUrl, redactProxyCredentials } from "./proxy-url.js";
import { resolvePiUndici, type DispatcherLike, type UndiciModuleLike } from "./undici.js";

const DEFAULT_SCHEME_FIXTURES: readonly string[] = [
  "socks4://user:pass@203.0.113.6:1080",
  "ftp://user:pass@203.0.113.9:21",
  "socks5://user:pass@203.0.113.7:1080",
  "socks5h://user:pass@203.0.113.8:16901",
  "http://user:pass@203.0.113.10:8080",
  "http://127.0.0.1:1/",
];

export interface SchemeCheckItem {
  display: string;
  accepted: boolean;
  error?: string;
}

export interface SchemeCheckResult {
  passed: boolean;
  rejectedInvalidCount: number;
  socks5hNormalized: boolean;
  items: SchemeCheckItem[];
}

export function runSchemeChecks(): SchemeCheckResult {
  let rejectedInvalidCount = 0;
  const items: SchemeCheckItem[] = [];
  for (const raw of DEFAULT_SCHEME_FIXTURES) {
    const parsed = parseProxyUrl(raw);
    if (parsed.href) {
      items.push({ display: parsed.display ?? maskProxy(raw), accepted: true });
    } else {
      if (raw.startsWith("socks4") || raw.startsWith("ftp")) {
        rejectedInvalidCount += 1;
      }
      items.push({
        display: maskProxy(raw),
        accepted: false,
        error: parsed.error ? redactProxyCredentials(parsed.error) : "invalid",
      });
    }
  }
  const normalized = parseProxyUrl("socks5h://u:p@h.example:16901");
  const socks5hNormalized = Boolean(normalized.href?.startsWith("socks5://"));
  const passed = rejectedInvalidCount >= 2 && socks5hNormalized;
  return { passed, rejectedInvalidCount, socks5hNormalized, items };
}

export interface AcceptanceRunOptions {
  provider?: string;
  envPrefix?: string;
  defaultPoolPath?: string;
  poolPath?: string;
  egressConfigPath?: string;
  egressPool?: string;
  agentDir?: string;
  probeUrl?: string;
  timeoutMs?: number;
  concurrency?: number;
  requireLive?: boolean;
  env?: Record<string, string | undefined>;
  undici?: UndiciModuleLike;
  cwd?: string;
  now?: () => number;
}

export interface AcceptanceRunResult {
  ok: boolean;
  syntheticOnly: boolean;
  schemeCheck: SchemeCheckResult;
  sourceDescription: string;
  probeUrl: string;
  displays: string[];
  legacyMerged: boolean;
  maxObservedConcurrency: number;
  plan?: ProxyProbePlan;
  pinnedDisplay?: string;
  statuses: ProxyEndpointStatus[];
  counts: { ok: number; unreachable: number; unknown: number };
  error?: string;
}

export interface AcceptanceEngineDefaults extends AcceptanceRunOptions {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function resolveAgentDir(env: Record<string, string | undefined>): string {
  const fromEnv = env.PI_CODING_AGENT_DIR;
  return fromEnv && fromEnv.trim() ? fromEnv.trim() : join(homedir(), ".pi", "agent");
}

function resolveAcceptanceUndici(
  injected: UndiciModuleLike | undefined,
  cwd: string,
): { undici?: AuditUndiciLike; error?: string } {
  if (injected) return { undici: injected as AuditUndiciLike };
  const piLink = join(cwd, "node_modules", "@earendil-works", "pi-coding-agent");
  const candidates: string[] = [];
  if (existsSync(piLink)) candidates.push(join(piLink, "index.js"));
  const pkgJson = join(cwd, "package.json");
  if (existsSync(pkgJson)) candidates.push(pkgJson);
  const fromPi = resolvePiUndici({ extraCandidates: candidates });
  if (fromPi.undici) return { undici: fromPi.undici as AuditUndiciLike };
  try {
    const req = createRequire(import.meta.url);
    const mod = req("undici") as AuditUndiciLike;
    if (mod && typeof mod.request === "function") return { undici: mod };
  } catch {
    // ignore
  }
  return { error: fromPi.error ?? "Failed to resolve undici module" };
}

function defaultProbeUrlForProvider(provider?: string): string {
  if (provider) {
    const target = getProviderTarget(provider);
    if (target) return target.url;
    const origin = resolveProviderOrigin(provider);
    if (origin) return `${origin}/v1/models`;
  }
  return "https://integrate.api.nvidia.com/v1/models";
}

export async function runProxyPoolAcceptance(options: AcceptanceRunOptions = {}): Promise<AcceptanceRunResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const provider = options.provider ?? "nvidia";
  const envPrefix = options.envPrefix ?? provider.toUpperCase();
  const agentDir = options.agentDir ?? resolveAgentDir(env);
  const timeoutMs = Math.max(50, options.timeoutMs ?? PROXY_PROBE_TIMEOUT_MS);
  const concurrency = Math.max(1, options.concurrency ?? PROXY_CHECK_CONCURRENCY);
  const probeUrl = options.probeUrl ?? defaultProbeUrlForProvider(provider);
  const now = options.now ?? (() => Date.now());

  const schemeCheck = runSchemeChecks();
  if (!schemeCheck.passed) {
    return {
      ok: false,
      syntheticOnly: true,
      schemeCheck,
      sourceDescription: "—",
      probeUrl,
      displays: [],
      legacyMerged: false,
      maxObservedConcurrency: 0,
      statuses: [],
      counts: { ok: 0, unreachable: 0, unknown: 0 },
      error: "Synthetic scheme check failed",
    };
  }

  let hrefs: string[] = [];
  let sourceDescription = "—";
  let legacyMerged = false;

  if (options.egressPool) {
    const cfgPath = options.egressConfigPath
      ? isAbsolute(options.egressConfigPath)
        ? options.egressConfigPath
        : resolve(cwd, options.egressConfigPath)
      : join(agentDir, DEFAULT_EGRESS_FILE_NAME);
    const cfg = new EgressConfig({ path: cfgPath, env });
    const data = cfg.load();
    if (!data) {
      return {
        ok: false,
        syntheticOnly: true,
        schemeCheck,
        sourceDescription: cfgPath,
        probeUrl,
        displays: [],
        legacyMerged: false,
        maxObservedConcurrency: 0,
        statuses: [],
        counts: { ok: 0, unreachable: 0, unknown: 0 },
        error: `Egress config not found or invalid: ${cfgPath}`,
      };
    }
    const rawPool = data.pools[options.egressPool];
    if (!rawPool) {
      return {
        ok: false,
        syntheticOnly: true,
        schemeCheck,
        sourceDescription: `${cfgPath}#${options.egressPool}`,
        probeUrl,
        displays: [],
        legacyMerged: false,
        maxObservedConcurrency: 0,
        statuses: [],
        counts: { ok: 0, unreachable: 0, unknown: 0 },
        error: `Pool "${options.egressPool}" not found in ${cfgPath}`,
      };
    }
    hrefs = parseProxyList(rawPool, { env }).hrefs;
    sourceDescription = `egress.json (${options.egressPool})`;
  } else if (options.poolPath) {
    const resolvedPool = isAbsolute(options.poolPath) ? options.poolPath : resolve(cwd, options.poolPath);
    if (!existsSync(resolvedPool)) {
      return {
        ok: false,
        syntheticOnly: true,
        schemeCheck,
        sourceDescription: resolvedPool,
        probeUrl,
        displays: [],
        legacyMerged: false,
        maxObservedConcurrency: 0,
        statuses: [],
        counts: { ok: 0, unreachable: 0, unknown: 0 },
        error: `Pool file not found: ${resolvedPool}`,
      };
    }
    const pool = new ProxyPool({
      defaultPath: resolvedPool,
      provider,
      envPrefix,
      env: {},
    });
    hrefs = pool.refresh();
    sourceDescription = pool.describe();
  } else {
    const inlineVar = `${envPrefix}_PROXIES`;
    const fileVar = `${envPrefix}_PROXIES_FILE`;
    const legacyVar = `${envPrefix}_PROXY`;
    const pool = new ProxyPool({
      agentDir,
      provider,
      envPrefix,
      defaultPath: options.defaultPoolPath,
      egressConfigPath: options.egressConfigPath,
      env,
    });
    const winning = pool.winningSource();
    if (!winning) {
      return {
        ok: !options.requireLive,
        syntheticOnly: true,
        schemeCheck,
        sourceDescription: "—",
        probeUrl,
        displays: [],
        legacyMerged: false,
        maxObservedConcurrency: 0,
        statuses: [],
        counts: { ok: 0, unreachable: 0, unknown: 0 },
        error: options.requireLive ? "No proxy pool source configured" : undefined,
      };
    }
    hrefs = pool.refresh();
    sourceDescription = pool.describe();
    const hasHigherSource = Boolean(env[inlineVar]?.trim() || env[fileVar]?.trim());
    const legacyVal = env[legacyVar]?.trim();
    if (hasHigherSource && legacyVal) {
      const legacyDisplay = maskProxy(legacyVal);
      legacyMerged = hrefs.some((h) => maskProxy(h) === legacyDisplay);
    }
  }

  const displays = hrefs.map((h) => maskProxy(h));
  if (hrefs.length === 0) {
    return {
      ok: !options.requireLive,
      syntheticOnly: !options.requireLive,
      schemeCheck,
      sourceDescription,
      probeUrl,
      displays,
      legacyMerged,
      maxObservedConcurrency: 0,
      statuses: [],
      counts: { ok: 0, unreachable: 0, unknown: 0 },
      error: options.requireLive ? "Resolved proxy pool is empty" : undefined,
    };
  }

  const undiciRes = resolveAcceptanceUndici(options.undici, cwd);
  if (undiciRes.error || !undiciRes.undici || typeof undiciRes.undici.request !== "function") {
    return {
      ok: false,
      syntheticOnly: false,
      schemeCheck,
      sourceDescription,
      probeUrl,
      displays,
      legacyMerged,
      maxObservedConcurrency: 0,
      statuses: [],
      counts: { ok: 0, unreachable: 0, unknown: 0 },
      error: undiciRes.error ?? "undici.request is not available",
    };
  }
  const undici = undiciRes.undici;
  const rotator = new ProxyRotator();
  rotator.setPool(hrefs);
  const endpoints = hrefs.map((href) => ({ href, display: maskProxy(href) }));
  const agentCache = new Map<string, DispatcherLike>();

  let active = 0;
  let maxObservedConcurrency = 0;

  try {
    const plan = await runProxyProbes(
      endpoints,
      async (ep) => {
        active += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, active);
        try {
          const parsedUrl = new URL(ep.href);
          if ((parsedUrl.protocol === "socks5:" || parsedUrl.protocol === "socks:") && !undici.Socks5ProxyAgent) {
            return { error: new Error("this undici has no Socks5ProxyAgent") };
          }
          if (!undici.ProxyAgent) {
            return { error: new Error("this undici has no ProxyAgent") };
          }
          const agent = new undici.ProxyAgent(parsedUrl.toString());
          agentCache.set(ep.href, agent);
          const res = await undici.request!(probeUrl, {
            method: "GET",
            dispatcher: agent,
            headersTimeout: timeoutMs,
            bodyTimeout: timeoutMs,
            signal: AbortSignal.timeout(timeoutMs),
          });
          await res.body.text();
          return { status: res.statusCode };
        } catch (err) {
          return { error: err };
        } finally {
          active -= 1;
        }
      },
      { concurrency, now },
    );

    const pinnedDisplay = applyProbeResults(rotator, plan.rows, now());
    const statuses = rotator.statusFor(now());
    const okCount = plan.rows.filter((r) => r.outcome === "ok").length;
    const unreachableCount = plan.rows.filter((r) => r.outcome === "unreachable").length;
    const unknownCount = plan.rows.filter((r) => r.outcome === "unknown").length;

    return {
      ok: !legacyMerged && maxObservedConcurrency <= concurrency,
      syntheticOnly: false,
      schemeCheck,
      sourceDescription,
      probeUrl,
      displays,
      legacyMerged,
      maxObservedConcurrency,
      plan,
      pinnedDisplay,
      statuses,
      counts: { ok: okCount, unreachable: unreachableCount, unknown: unknownCount },
    };
  } finally {
    await closeAuditAgents(agentCache);
  }
}

export async function runProxyPoolAcceptanceCli(
  argv: readonly string[],
  defaults: AcceptanceEngineDefaults = {},
): Promise<number> {
  const out = defaults.stdout ?? ((line: string) => console.log(line));
  const errOut = defaults.stderr ?? ((line: string) => console.error(line));

  const flag = (name: string): boolean => argv.includes(name);
  const opt = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : undefined;
  };
  const num = (name: string): number | undefined => {
    const raw = opt(name);
    if (raw === undefined) return undefined;
    const val = Number(raw);
    return Number.isFinite(val) ? val : undefined;
  };

  if (flag("--help") || flag("-h")) {
    out(
      [
        "Usage: proxy-pool-acceptance [flags]",
        "Flags: --provider NAME --env-prefix PREFIX --pool FILE",
        "       --egress-config FILE --egress-pool NAME --probe-url URL",
        "       --timeout MS --concurrency N --require-live --json",
      ].join("\n"),
    );
    return 0;
  }

  const jsonOnly = flag("--json");
  const result = await runProxyPoolAcceptance({
    ...defaults,
    provider: opt("--provider") ?? defaults.provider,
    envPrefix: opt("--env-prefix") ?? defaults.envPrefix,
    poolPath: opt("--pool") ?? defaults.poolPath,
    egressConfigPath: opt("--egress-config") ?? defaults.egressConfigPath,
    egressPool: opt("--egress-pool") ?? defaults.egressPool,
    probeUrl: opt("--probe-url") ?? defaults.probeUrl,
    timeoutMs: num("--timeout") ?? defaults.timeoutMs,
    concurrency: num("--concurrency") ?? defaults.concurrency,
    requireLive: flag("--require-live") || defaults.requireLive,
  });

  if (jsonOnly) {
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  out("=== 1. Scheme & URL parsing (socks5/socks5h accepted, socks4/ftp rejected) ===");
  for (const item of result.schemeCheck.items) {
    if (item.accepted) {
      out(`  OK   ${item.display}`);
    } else {
      out(`  FAIL ${item.display} — ${item.error ?? "rejected"}`);
    }
  }

  if (result.error) {
    errOut(`✗ ${redactProxyCredentials(result.error)}`);
    return 1;
  }

  if (result.syntheticOnly) {
    out("\n  i No live proxy pool configured — synthetic acceptance check passed.");
    return result.ok ? 0 : 1;
  }

  out(`\n=== 2. Pool source: ${result.sourceDescription} (${result.displays.length} exits) ===`);
  out(`  displays: ${result.displays.join(", ")}`);
  out(`  legacy not merged: ${!result.legacyMerged}`);

  out(`\n=== 3. Bounded probes (max concurrency ${result.maxObservedConcurrency}) -> ${result.probeUrl} ===`);
  for (const row of result.plan?.rows ?? []) {
    const lat = row.latencyMs !== undefined ? `${row.latencyMs} ms` : "—";
    out(`  ${row.display.padEnd(28)} ${row.outcome.padEnd(12)} ${lat}`);
  }

  out("\n=== 4. Rotator pin & quarantine status ===");
  if (result.pinnedDisplay) {
    out(`  pin -> ${result.pinnedDisplay}`);
  } else {
    out("  no ok exit — pin unchanged");
  }
  for (const s of result.statuses) {
    const mark = s.pinned ? " (PINNED)" : "";
    const lat = s.lastLatencyMs !== undefined ? `, ${s.lastLatencyMs} ms` : "";
    out(`  ${s.display.padEnd(28)} ${s.state}${mark}${lat}`);
  }
  out(`\n  ✓ acceptance complete (ok: ${result.counts.ok}, unreachable: ${result.counts.unreachable}, unknown: ${result.counts.unknown})`);

  return result.ok ? 0 : 1;
}
