import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  PROVIDER_TARGETS,
  resolveAuditTargets,
  type TargetOverrideMap,
} from "./audit-targets.js";
import { DEFAULT_EGRESS_FILE_NAME, EgressConfig } from "./egress-config.js";
import { writeFileAtomic0600 } from "./fs-utils.js";
import {
  bodyMatchesExpectation,
  canonicalProxyEntry,
  combineVerdicts,
  mergeAccepted,
  parseCandidateList,
  planIntake,
  pruneByDisplay,
  runProxyProbes,
  samplePassed,
  strictVerdict,
  targetAcceptsStatus,
  type BodyExpectation,
  type CombinedVerdict,
  type IntakeCandidate,
  type IntakeSample,
  type IntakeVerdict,
  type IntakeVerdictResult,
  type ProbeTarget,
} from "./proxy-intake.js";
import { parseProxiesFileContent } from "./proxy-pool.js";
import { maskProxy, redactProxyCredentials } from "./proxy-url.js";
import { resolvePiUndici, type DispatcherLike, type UndiciModuleLike } from "./undici.js";

export const DEFAULT_EGRESS_IP_URL = "https://api.ipify.org?format=json";
export const DEFAULT_AUDIT_ROUNDS = 3;
export const DEFAULT_AUDIT_TIMEOUT_MS = 20_000;
export const DEFAULT_AUDIT_SLOW_MS = 12_000;
export const DEFAULT_AUDIT_CONCURRENCY = 4;

export type AuditCommand = "audit" | "add" | "prune" | "normalize" | "providers";

export interface UndiciResponseLike {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: { text(): Promise<string> };
}

export interface AuditUndiciLike extends UndiciModuleLike {
  request?: (url: string | URL, options?: Record<string, unknown>) => Promise<UndiciResponseLike>;
}

export interface AuditCriteria {
  rounds: number;
  timeoutMs: number;
  slowMs: number;
  concurrency: number;
}

export interface AuditProbeSeries extends IntakeVerdictResult {
  target: string;
  samples: IntakeSample[];
}

export interface AuditRowResult {
  display: string;
  verdict: IntakeVerdict;
  reason: string;
  notes: string[];
  egress?: string;
  perTarget: Record<string, AuditProbeSeries>;
}

export interface AuditPoolResult {
  command: "audit";
  timestamp: string;
  poolSource: string;
  criteria: AuditCriteria;
  targets: Array<{ id: string; url: string; expectation: BodyExpectation }>;
  requireIds: string[];
  baselineDirect: IntakeSample[];
  results: AuditRowResult[];
  unstable: string[];
  skipped: Array<{ display: string; reason: string }>;
}

export interface AuditEngineDefaults {
  defaultProvider?: string;
  defaultProviders?: readonly string[];
  defaultRequire?: string | readonly string[];
  defaultPoolPath?: string;
  defaultEgressConfigPath?: string;
  defaultEgressPool?: string;
  targetOverrides?: TargetOverrideMap | readonly ProbeTarget[];
  egressUrl?: string;
  rounds?: number;
  timeoutMs?: number;
  slowMs?: number;
  concurrency?: number;
  roundDelayMs?: number;
  reportDir?: string;
  undici?: UndiciModuleLike;
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  now?: () => number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function resolveAuditUndici(
  injected: UndiciModuleLike | undefined,
  cwd: string,
): { undici?: AuditUndiciLike; error?: string } {
  if (injected) return { undici: injected as AuditUndiciLike };

  const piLink = join(cwd, "node_modules", "@earendil-works", "pi-coding-agent");
  const candidates: string[] = [];
  if (existsSync(piLink)) {
    candidates.push(join(piLink, "index.js"));
  }
  const pkgJson = join(cwd, "package.json");
  if (existsSync(pkgJson)) {
    candidates.push(pkgJson);
  }
  const fromPi = resolvePiUndici({ extraCandidates: candidates });
  if (fromPi.undici) {
    return { undici: fromPi.undici as AuditUndiciLike };
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req("undici") as AuditUndiciLike;
    if (mod && typeof mod.request === "function") {
      return { undici: mod };
    }
  } catch {
    // ignore
  }
  return { error: fromPi.error ?? "Failed to resolve undici module" };
}

function getAgentForHref(
  href: string | undefined,
  undici: AuditUndiciLike,
  agentCache: Map<string, DispatcherLike>,
): DispatcherLike | undefined {
  if (!href) return undefined;
  const cached = agentCache.get(href);
  if (cached) return cached;
  const url = new URL(href);
  if ((url.protocol === "socks5:" || url.protocol === "socks:") && !undici.Socks5ProxyAgent) {
    throw new Error("this undici has no Socks5ProxyAgent — socks5 exits cannot be probed");
  }
  if (!undici.ProxyAgent) {
    throw new Error("this undici module has no ProxyAgent constructor");
  }
  const agent = new undici.ProxyAgent(url.toString());
  agentCache.set(href, agent);
  return agent;
}

export async function closeAuditAgents(agentCache: Map<string, DispatcherLike>): Promise<void> {
  for (const agent of agentCache.values()) {
    try {
      if (agent.close) {
        await Promise.race([Promise.resolve(agent.close()), sleep(1500)]);
      }
    } catch {
      // ignore close errors
    }
    try {
      await agent.destroy?.();
    } catch {
      // ignore destroy errors
    }
  }
  agentCache.clear();
}

export interface ProbeTargetOnceOptions {
  target: ProbeTarget;
  proxyHref?: string;
  timeoutMs?: number;
  undici: UndiciModuleLike;
  agentCache?: Map<string, DispatcherLike>;
  now?: () => number;
}

const PROXY_407_ERROR_RE = /Proxy Authentication Required \(407\)|Proxy response \(407\) !== 200/;

export async function probeTargetOnce(options: ProbeTargetOnceOptions): Promise<Omit<IntakeSample, "round">> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const undici = options.undici as AuditUndiciLike;
  if (typeof undici.request !== "function") {
    return { ms: 0, error: "undici.request is not available" };
  }
  const agentCache = options.agentCache ?? new Map<string, DispatcherLike>();
  const started = now();
  try {
    const init: Record<string, unknown> = {
      method: "GET",
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
    };
    const dispatcher = getAgentForHref(options.proxyHref, undici, agentCache);
    if (dispatcher) init.dispatcher = dispatcher;
    const res = await undici.request(options.target.url, init);
    const text = await res.body.text();
    const rawCt = res.headers["content-type"];
    const ct = Array.isArray(rawCt) ? rawCt[0] ?? "" : String(rawCt ?? "");
    return {
      ms: Math.max(0, now() - started),
      status: res.statusCode,
      contentType: ct.slice(0, 40),
      bodyOk: bodyMatchesExpectation(text, options.target.expectation),
      statusOk: targetAcceptsStatus(options.target, res.statusCode),
    };
  } catch (err) {
    const ms = Math.max(0, now() - started);
    const msg = err instanceof Error ? err.message : String(err);
    const redacted = redactProxyCredentials(msg).slice(0, 100);
    if (PROXY_407_ERROR_RE.test(msg)) {
      return {
        ms,
        status: 407,
        contentType: "proxy-407",
        bodyOk: false,
        statusOk: false,
        error: redacted,
      };
    }
    return {
      ms,
      error: redacted,
    };
  } finally {
    if (!options.agentCache) {
      await closeAuditAgents(agentCache);
    }
  }
}

export interface ProbeExitSeriesOptions {
  target: ProbeTarget;
  proxyHref?: string;
  rounds?: number;
  timeoutMs?: number;
  slowMs?: number;
  roundDelayMs?: number;
  undici: UndiciModuleLike;
  agentCache?: Map<string, DispatcherLike>;
  now?: () => number;
}

export async function probeExitSeries(options: ProbeExitSeriesOptions): Promise<AuditProbeSeries> {
  const rounds = Math.max(1, options.rounds ?? DEFAULT_AUDIT_ROUNDS);
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS;
  const slowMs = options.slowMs ?? DEFAULT_AUDIT_SLOW_MS;
  const roundDelayMs = Math.max(0, options.roundDelayMs ?? 250);
  const samples: IntakeSample[] = [];
  const agentCache = options.agentCache ?? new Map<string, DispatcherLike>();
  try {
    for (let round = 1; round <= rounds; round++) {
      const one = await probeTargetOnce({
        target: options.target,
        proxyHref: options.proxyHref,
        timeoutMs,
        undici: options.undici,
        agentCache,
        now: options.now,
      });
      samples.push({ round, ...one });
      if (one.status !== undefined && one.bodyOk === false) break;
      if (round < rounds && roundDelayMs > 0) await sleep(roundDelayMs);
    }
    return {
      target: options.target.id,
      samples,
      ...strictVerdict(samples, { rounds, timeoutMs, slowMs }),
    };
  } finally {
    if (!options.agentCache) {
      await closeAuditAgents(agentCache);
    }
  }
}

export interface ProbeExitAgainstTargetsOptions {
  proxyHref?: string;
  targets: readonly ProbeTarget[];
  requireIds?: string | readonly string[];
  rounds?: number;
  timeoutMs?: number;
  slowMs?: number;
  roundDelayMs?: number;
  undici: UndiciModuleLike;
  agentCache?: Map<string, DispatcherLike>;
  now?: () => number;
}

export async function probeExitAgainstTargets(options: ProbeExitAgainstTargetsOptions): Promise<{
  display: string;
  combined: CombinedVerdict;
  series: Record<string, AuditProbeSeries>;
}> {
  const display = options.proxyHref ? maskProxy(options.proxyHref) : "direct";
  const requireIds = options.requireIds ?? (options.targets[0]?.id ? [options.targets[0].id] : []);
  const agentCache = options.agentCache ?? new Map<string, DispatcherLike>();
  const series: Record<string, AuditProbeSeries> = {};
  try {
    for (const target of options.targets) {
      series[target.id] = await probeExitSeries({
        target,
        proxyHref: options.proxyHref,
        rounds: options.rounds,
        timeoutMs: options.timeoutMs,
        slowMs: options.slowMs,
        roundDelayMs: options.roundDelayMs,
        undici: options.undici,
        agentCache,
        now: options.now,
      });
    }
    const combined = combineVerdicts(series, requireIds);
    return { display, combined, series };
  } finally {
    if (!options.agentCache) {
      await closeAuditAgents(agentCache);
    }
  }
}

async function fetchEgressIp(
  proxyHref: string,
  egressUrl: string,
  undici: AuditUndiciLike,
  agentCache: Map<string, DispatcherLike>,
): Promise<string> {
  if (typeof undici.request !== "function") return "err: undici.request unavailable";
  try {
    const dispatcher = getAgentForHref(proxyHref, undici, agentCache);
    const res = await undici.request(egressUrl, {
      method: "GET",
      dispatcher,
      headersTimeout: 12_000,
      bodyTimeout: 12_000,
      signal: AbortSignal.timeout(14_000),
    });
    const text = (await res.body.text()).trim();
    if (res.statusCode !== 200) return `err: HTTP ${res.statusCode}`;
    try {
      const parsed = JSON.parse(text) as { ip?: unknown };
      return String(parsed.ip ?? text).slice(0, 45);
    } catch {
      return text.slice(0, 45);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `err: ${redactProxyCredentials(msg).slice(0, 60)}`;
  }
}

function collectPoolEndpoints(
  entries: readonly string[],
  only?: readonly string[],
): {
  endpoints: Array<{ href: string; display: string }>;
  skipped: Array<{ display: string; reason: string }>;
} {
  const wanted = only && only.length > 0 ? new Set(only) : undefined;
  const endpoints: Array<{ href: string; display: string }> = [];
  const skipped: Array<{ display: string; reason: string }> = [];
  for (const entry of entries) {
    const canon = canonicalProxyEntry(entry);
    if (!canon.url) {
      skipped.push({ display: canon.display, reason: canon.error ?? "did not parse" });
      continue;
    }
    if (wanted && !wanted.has(canon.display)) continue;
    endpoints.push({ href: new URL(canon.url).toString(), display: canon.display });
  }
  if (wanted) {
    for (const display of wanted) {
      if (!endpoints.some((e) => e.display === display)) {
        skipped.push({ display, reason: "not in the pool" });
      }
    }
  }
  return { endpoints, skipped };
}

interface MatrixRow<TExtra = unknown> {
  href: string;
  display: string;
  series: Record<string, AuditProbeSeries>;
  egress?: string;
  extra?: TExtra;
}

async function probeMatrix<TExtra = unknown>(options: {
  endpoints: Array<{ href: string; display: string; extra?: TExtra }>;
  targets: readonly ProbeTarget[];
  rounds: number;
  timeoutMs: number;
  slowMs: number;
  roundDelayMs: number;
  concurrency: number;
  undici: AuditUndiciLike;
  agentCache: Map<string, DispatcherLike>;
  now?: () => number;
}): Promise<Array<MatrixRow<TExtra>>> {
  const byDisplay = new Map<string, MatrixRow<TExtra>>(
    options.endpoints.map((ep) => [
      ep.display,
      { href: ep.href, display: ep.display, series: {}, extra: ep.extra },
    ]),
  );
  for (const target of options.targets) {
    await runProxyProbes(
      options.endpoints.map((ep) => ({ href: ep.href, display: `${ep.display}|${target.id}` })),
      async (ep) => {
        const series = await probeExitSeries({
          target,
          proxyHref: ep.href,
          rounds: options.rounds,
          timeoutMs: options.timeoutMs,
          slowMs: options.slowMs,
          roundDelayMs: options.roundDelayMs,
          undici: options.undici,
          agentCache: options.agentCache,
          now: options.now,
        });
        const display = ep.display.slice(0, ep.display.lastIndexOf("|"));
        const row = byDisplay.get(display);
        if (row) row.series[target.id] = series;
        return series.verdict === "ok" ? { status: 200 } : { error: new Error(`${series.verdict}: ${series.reason}`) };
      },
      { concurrency: options.concurrency, now: options.now },
    );
  }
  return [...byDisplay.values()];
}

export interface AuditProxyPoolOptions {
  entries: readonly string[];
  poolSource?: string;
  targets: readonly ProbeTarget[];
  requireIds?: string | readonly string[];
  only?: readonly string[];
  rounds?: number;
  timeoutMs?: number;
  slowMs?: number;
  roundDelayMs?: number;
  concurrency?: number;
  includeBaseline?: boolean;
  includeEgressIp?: boolean;
  egressUrl?: string;
  undici: UndiciModuleLike;
  now?: () => number;
}

export async function auditProxyPool(options: AuditProxyPoolOptions): Promise<AuditPoolResult> {
  const rounds = Math.max(1, options.rounds ?? DEFAULT_AUDIT_ROUNDS);
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS);
  const slowMs = Math.max(10, options.slowMs ?? DEFAULT_AUDIT_SLOW_MS);
  const roundDelayMs = Math.max(0, options.roundDelayMs ?? 250);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_AUDIT_CONCURRENCY);
  const requireIds =
    options.requireIds === undefined
      ? [options.targets[0]?.id].filter(Boolean)
      : typeof options.requireIds === "string"
        ? [options.requireIds]
        : [...options.requireIds];

  const undici = options.undici as AuditUndiciLike;
  const agentCache = new Map<string, DispatcherLike>();

  try {
    const { endpoints, skipped } = collectPoolEndpoints(options.entries, options.only);
    const primaryTarget = options.targets.find((t) => t.id === requireIds[0]) ?? options.targets[0];
    const baselineDirect: IntakeSample[] = [];
    if (options.includeBaseline && primaryTarget) {
      for (let round = 1; round <= 2; round++) {
        baselineDirect.push({
          round,
          ...(await probeTargetOnce({
            target: primaryTarget,
            timeoutMs,
            undici,
            agentCache,
            now: options.now,
          })),
        });
      }
    }

    const rows = await probeMatrix({
      endpoints,
      targets: options.targets,
      rounds,
      timeoutMs,
      slowMs,
      roundDelayMs,
      concurrency,
      undici,
      agentCache,
      now: options.now,
    });

    if (options.includeEgressIp) {
      const egressUrl = options.egressUrl ?? DEFAULT_EGRESS_IP_URL;
      for (const row of rows) {
        if (combineVerdicts(row.series, requireIds).verdict === "ok") {
          row.egress = await fetchEgressIp(row.href, egressUrl, undici, agentCache);
        }
      }
    }

    const sorted = [...rows].sort((a, b) => {
      const va = combineVerdicts(a.series, requireIds).verdict;
      const vb = combineVerdicts(b.series, requireIds).verdict;
      return va.localeCompare(vb) || a.display.localeCompare(b.display);
    });

    const results: AuditRowResult[] = sorted.map((row) => {
      const combined = combineVerdicts(row.series, requireIds);
      return {
        display: row.display,
        verdict: combined.verdict,
        reason: combined.reason,
        notes: combined.notes,
        egress: row.egress,
        perTarget: row.series,
      };
    });

    const unstable = results.filter((r) => r.verdict !== "ok").map((r) => r.display);

    return {
      command: "audit",
      timestamp: new Date(options.now ? options.now() : Date.now()).toISOString(),
      poolSource: options.poolSource ?? "memory",
      criteria: { rounds, timeoutMs, slowMs, concurrency },
      targets: options.targets.map((t) => ({ id: t.id, url: t.url, expectation: t.expectation })),
      requireIds,
      baselineDirect,
      results,
      unstable,
      skipped,
    };
  } finally {
    await closeAuditAgents(agentCache);
  }
}

/* ------------------------------------------------------------------ */
/* CLI runner                                                         */
/* ------------------------------------------------------------------ */

type PoolStore =
  | {
      kind: "file";
      path: string;
      label: string;
      read: () => string[];
      write: (entries: string[]) => string;
    }
  | {
      kind: "egress";
      path: string;
      poolName: string;
      label: string;
      read: () => string[];
      write: (entries: string[]) => string;
    };

function resolveAgentDir(env: Record<string, string | undefined>): string {
  const fromEnv = env.PI_CODING_AGENT_DIR;
  return fromEnv && fromEnv.trim() ? fromEnv.trim() : join(homedir(), ".pi", "agent");
}

function createBackup0600(filePath: string): string {
  const backup = `${filePath}.bak-${Date.now()}`;
  copyFileSync(filePath, backup);
  if (process.platform !== "win32") chmodSync(backup, 0o600);
  return backup;
}

function resolvePoolStore(
  options: {
    poolFlag?: string;
    egressConfigFlag?: string;
    egressPoolFlag?: string;
  },
  defaults: AuditEngineDefaults,
  cwd: string,
  env: Record<string, string | undefined>,
): { store?: PoolStore; error?: string } {
  const agentDir = resolveAgentDir(env);
  const egressPoolName = options.egressPoolFlag ?? (options.poolFlag ? undefined : defaults.defaultEgressPool);

  if (egressPoolName !== undefined) {
    const rawCfgPath =
      options.egressConfigFlag ??
      defaults.defaultEgressConfigPath ??
      join(agentDir, DEFAULT_EGRESS_FILE_NAME);
    const cfgPath = isAbsolute(rawCfgPath) ? rawCfgPath : resolve(cwd, rawCfgPath);
    if (!existsSync(cfgPath)) {
      return { error: `egress config not found: ${cfgPath}` };
    }
    const cfg = new EgressConfig({ path: cfgPath, env });
    const data = cfg.load();
    if (!data) {
      return { error: `failed to parse egress config: ${cfgPath}` };
    }
    if (!Object.prototype.hasOwnProperty.call(data.pools, egressPoolName)) {
      return { error: `pool "${egressPoolName}" not found in ${cfgPath}` };
    }
    return {
      store: {
        kind: "egress",
        path: cfgPath,
        poolName: egressPoolName,
        label: `${cfgPath}#${egressPoolName}`,
        read: () => {
          const fresh = cfg.load();
          if (!fresh || !Array.isArray(fresh.pools[egressPoolName])) {
            throw new Error(`pool "${egressPoolName}" missing in ${cfgPath}`);
          }
          return [...fresh.pools[egressPoolName]];
        },
        write: (entries: string[]) => {
          const fresh = cfg.load();
          if (!fresh) throw new Error(`failed to reload ${cfgPath}`);
          const backup = createBackup0600(cfgPath);
          const next = {
            ...fresh,
            pools: {
              ...fresh.pools,
              [egressPoolName]: [...entries],
            },
          };
          cfg.save(next);
          return backup;
        },
      },
    };
  }

  const rawPoolPath =
    options.poolFlag ??
    defaults.defaultPoolPath ??
    join(agentDir, `${defaults.defaultProvider ?? "nvidia"}-proxies.json`);
  const poolPath = isAbsolute(rawPoolPath) ? rawPoolPath : resolve(cwd, rawPoolPath);
  if (!existsSync(poolPath)) {
    return { error: `pool file not found: ${poolPath}` };
  }
  return {
    store: {
      kind: "file",
      path: poolPath,
      label: poolPath,
      read: () => {
        const parsed = parseProxiesFileContent(readFileSync(poolPath, "utf8"));
        if (parsed.error || !parsed.proxies) {
          throw new Error(`${poolPath}: ${parsed.error ?? "invalid pool file"}`);
        }
        return parsed.proxies;
      },
      write: (entries: string[]) => {
        const backup = createBackup0600(poolPath);
        writeFileAtomic0600(poolPath, `${JSON.stringify({ proxies: entries }, null, 2)}\n`);
        return backup;
      },
    },
  };
}

function fmtLat(series: Pick<AuditProbeSeries, "samples">): string {
  return series.samples.map((s) => (samplePassed(s) ? `${s.ms}` : "T/O")).join("/");
}

function maskPlanForReport(plan: ReturnType<typeof planIntake>) {
  return {
    toProbe: plan.toProbe.map((c) => ({
      display: c.display,
      normalized: c.normalized,
      displayConflict: c.displayConflict,
      sourceMasked: c.sourceMasked,
    })),
    alreadyInPool: plan.alreadyInPool,
    duplicatesInList: plan.duplicatesInList,
    invalid: plan.invalid,
    poolCanonicalized: plan.poolCanonicalized,
    poolDropped: plan.poolDropped,
  };
}

export async function runProxyPoolAuditCli(
  argv: readonly string[],
  defaults: AuditEngineDefaults = {},
): Promise<number> {
  const env = defaults.env ?? process.env;
  const cwd = defaults.cwd ?? process.cwd();
  const out = defaults.stdout ?? ((line: string) => console.log(line));
  const errOut = defaults.stderr ?? ((line: string) => console.error(line));

  const flag = (name: string): boolean => argv.includes(name);
  const opt = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : undefined;
  };
  const num = (name: string, fallback: number): number => {
    const raw = opt(name);
    const val = raw === undefined ? NaN : Number(raw);
    return Number.isFinite(val) ? val : fallback;
  };
  const list = (name: string): string[] =>
    String(opt(name) ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  const listProviders = (): void => {
    out("Providers (keyless catalog probe; body expectation / expected statuses):");
    for (const t of PROVIDER_TARGETS) {
      out(
        `  ${t.id.padEnd(12)} ${t.expectation.padEnd(5)} ${String((t.okStatuses ?? []).join("/") || "any").padEnd(10)} ${t.label.padEnd(28)} ${t.url}`,
      );
    }
    out("\nCustom target: --target https://api.example/v1/models [--expect json|any]");
  };

  const printUsage = (): void => {
    errOut(
      [
        "Usage: proxy-pool-audit <audit|add|prune|normalize|providers> [flags]",
        "  audit      — strict multi-round probe across pool (--only host:port,... narrows scope)",
        "  add        — intake new exit candidates (--candidates FILE required)",
        "  prune      — remove exits by display (--drop host:port,... required)",
        "  normalize  — canonicalize and deduplicate pool entries",
        "  providers  — probe provider target table (direct or --via host:port)",
        "Flags: --rounds N --timeout MS --slow-ms MS --concurrency N --only ... --drop ...",
        "       --providers a,b --require a[,b] --target URL --expect json|any --ok-status 200,401 --list-providers",
        "       --via host:port --egress --egress-url URL --write --pool FILE --egress-config FILE --egress-pool NAME",
        "       --out FILE --no-out --no-baseline --fail-on-unstable --candidates FILE --swap-auth --replace-display --json",
      ].join("\n"),
    );
  };

  if (flag("--list-providers")) {
    listProviders();
    return 0;
  }

  const command = argv.find((a) => !a.startsWith("-")) ?? "audit";
  if (command === "help" || flag("--help") || flag("-h")) {
    printUsage();
    listProviders();
    return 0;
  }

  if (!["audit", "add", "prune", "normalize", "providers"].includes(command)) {
    errOut(`unknown command: ${command} (expected audit, add, prune, normalize, providers)`);
    printUsage();
    return 1;
  }

  const rounds = Math.max(1, num("--rounds", defaults.rounds ?? DEFAULT_AUDIT_ROUNDS));
  const timeoutMs = Math.max(50, num("--timeout", defaults.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS));
  const slowMs = Math.max(10, num("--slow-ms", defaults.slowMs ?? DEFAULT_AUDIT_SLOW_MS));
  const concurrency = Math.max(1, num("--concurrency", defaults.concurrency ?? DEFAULT_AUDIT_CONCURRENCY));
  const roundDelayMs = Math.max(0, num("--round-delay-ms", defaults.roundDelayMs ?? 250));
  const write = flag("--write");
  const egress = flag("--egress");
  const egressUrl = opt("--egress-url") ?? defaults.egressUrl ?? DEFAULT_EGRESS_IP_URL;
  const noBaseline = flag("--no-baseline");
  const failOnUnstable = flag("--fail-on-unstable");
  const swapAuth = flag("--swap-auth");
  const replaceDisplay = flag("--replace-display");
  const jsonOnly = flag("--json");
  const noOut = flag("--no-out");

  const reportDir = defaults.reportDir ?? join(cwd, "test-results");
  const rawOut = opt("--out");
  const outPath = noOut
    ? undefined
    : rawOut
      ? isAbsolute(rawOut)
        ? rawOut
        : resolve(cwd, rawOut)
      : join(reportDir, `proxy-audit-${command}-${Date.now()}.json`);

  const emitReport = (payload: unknown): void => {
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    if (outPath) {
      writeFileAtomic0600(outPath, serialized);
      if (!jsonOnly) out(`Report: ${outPath}`);
    }
    if (jsonOnly) {
      out(serialized.trimEnd());
    }
  };

  const resolveTargetsFromFlags = () => {
    const requestedProviders = list("--providers");
    const customUrl = opt("--target");
    const customExpect: BodyExpectation = opt("--expect") === "any" ? "any" : "json";
    const okStatusRaw = list("--ok-status")
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n >= 100 && n < 600);
    const defaultProviders =
      defaults.defaultProviders ?? (defaults.defaultProvider ? [defaults.defaultProvider] : ["nvidia"]);

    const resolved = resolveAuditTargets({
      providers: requestedProviders.length > 0 ? requestedProviders : undefined,
      defaultProviders,
      customTarget: customUrl,
      customExpectation: customExpect,
      customOkStatuses: okStatusRaw.length > 0 ? okStatusRaw : undefined,
      targetOverrides: defaults.targetOverrides,
      require: opt("--require") ?? defaults.defaultRequire,
    });
    if (resolved.unknown.length > 0 && resolved.targets.length > 0 && !jsonOnly) {
      errOut(`! skipped unknown providers: ${resolved.unknown.join(", ")}`);
    }
    if (resolved.error) {
      errOut(`✗ ${resolved.error}`);
      return undefined;
    }
    return resolved;
  };

  if (command === "prune") {
    const drop = list("--drop");
    if (drop.length === 0) {
      errOut("✗ prune: --drop host:port[,host:port...] is required");
      return 1;
    }
    const storeRes = resolvePoolStore(
      {
        poolFlag: opt("--pool"),
        egressConfigFlag: opt("--egress-config"),
        egressPoolFlag: opt("--egress-pool"),
      },
      defaults,
      cwd,
      env,
    );
    if (storeRes.error || !storeRes.store) {
      errOut(`✗ ${storeRes.error}`);
      return 1;
    }
    let pool: string[];
    try {
      pool = storeRes.store.read();
    } catch (err) {
      errOut(`✗ ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const plan = planIntake({ pool, candidates: [] });
    const result = pruneByDisplay({ canonicalPool: plan.canonicalPool, drop });
    if (!jsonOnly) {
      out(`Pool: ${storeRes.store.label} (${plan.canonicalPool.length} -> ${result.entries.length})`);
      for (const d of result.dropped) out(`  - ${d}`);
      for (const u of result.unknown) out(`  ? ${u} (not in pool)`);
    }
    if (result.refused) {
      errOut(`✗ ${result.refused}`);
      return 1;
    }
    if (write) {
      const backup = storeRes.store.write(result.entries);
      if (!jsonOnly) out(`✓ updated ${storeRes.store.label} (backup: ${backup})`);
    } else if (!jsonOnly) {
      out(`(dry-run: ${result.entries.length} remaining; pass --write to apply)`);
    }
    emitReport({
      command: "prune",
      timestamp: new Date(defaults.now ? defaults.now() : Date.now()).toISOString(),
      poolSource: storeRes.store.label,
      dropped: result.dropped,
      unknown: result.unknown,
      total: result.entries.length,
      written: write,
    });
    return 0;
  }

  if (command === "normalize") {
    const storeRes = resolvePoolStore(
      {
        poolFlag: opt("--pool"),
        egressConfigFlag: opt("--egress-config"),
        egressPoolFlag: opt("--egress-pool"),
      },
      defaults,
      cwd,
      env,
    );
    if (storeRes.error || !storeRes.store) {
      errOut(`✗ ${storeRes.error}`);
      return 1;
    }
    let pool: string[];
    try {
      pool = storeRes.store.read();
    } catch (err) {
      errOut(`✗ ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const plan = planIntake({ pool, candidates: [] });
    const changed = plan.poolCanonicalized.filter((c) => c.changed);
    if (!jsonOnly) {
      out(`Pool: ${storeRes.store.label} (${pool.length} -> ${plan.canonicalPool.length} canonical)`);
      for (const c of changed) out(`  ~ ${c.display} canonicalized`);
      for (const d of plan.poolDropped) out(`  - ${d.display}: ${d.reason}`);
    }
    let didWrite = false;
    if (changed.length === 0 && plan.poolDropped.length === 0) {
      if (!jsonOnly) out("  pool already canonical — nothing to write");
    } else if (write) {
      const backup = storeRes.store.write(plan.canonicalPool);
      didWrite = true;
      if (!jsonOnly) out(`✓ updated ${storeRes.store.label} (backup: ${backup})`);
    } else if (!jsonOnly) {
      out("(dry-run: pass --write to apply)");
    }
    emitReport({
      command: "normalize",
      timestamp: new Date(defaults.now ? defaults.now() : Date.now()).toISOString(),
      poolSource: storeRes.store.label,
      canonicalized: changed.map((c) => c.display),
      dropped: plan.poolDropped,
      total: plan.canonicalPool.length,
      written: didWrite,
    });
    return 0;
  }

  const undiciRes = resolveAuditUndici(defaults.undici, cwd);
  if (undiciRes.error || !undiciRes.undici) {
    errOut(`✗ ${undiciRes.error}`);
    return 1;
  }
  const undici = undiciRes.undici;
  const agentCache = new Map<string, DispatcherLike>();

  try {
    if (command === "providers") {
      const resolved = resolveTargetsFromFlags();
      if (!resolved) return 1;

      let viaHref: string | undefined;
      const via = opt("--via");
      if (via !== undefined) {
        const storeRes = resolvePoolStore(
          {
            poolFlag: opt("--pool"),
            egressConfigFlag: opt("--egress-config"),
            egressPoolFlag: opt("--egress-pool"),
          },
          defaults,
          cwd,
          env,
        );
        if (storeRes.error || !storeRes.store) {
          errOut(`✗ ${storeRes.error}`);
          return 1;
        }
        let pool: string[];
        try {
          pool = storeRes.store.read();
        } catch (err) {
          errOut(`✗ ${err instanceof Error ? err.message : String(err)}`);
          return 1;
        }
        const found = pool.map((e) => canonicalProxyEntry(e)).find((c) => c.url && c.display === via);
        if (!found?.url) {
          errOut(`✗ --via ${via}: exit not found in ${storeRes.store.label}`);
          return 1;
        }
        viaHref = new URL(found.url).toString();
      }

      if (!jsonOnly) {
        out(`Targets: ${resolved.targets.length} · via: ${viaHref ? maskProxy(viaHref) : "direct"} · timeout ${timeoutMs}ms`);
      }
      const rows: Array<Record<string, unknown>> = [];
      for (const target of resolved.targets) {
        const sample = await probeTargetOnce({
          target,
          proxyHref: viaHref,
          timeoutMs,
          undici,
          agentCache,
          now: defaults.now,
        });
        const verdict =
          sample.status === undefined ? "fail" : sample.bodyOk === false ? "body" : sample.statusOk === false ? "status" : "ok";
        rows.push({
          id: target.id,
          url: target.url,
          expectation: target.expectation,
          okStatuses: target.okStatuses ?? null,
          ...sample,
          verdict,
        });
        if (!jsonOnly) {
          const icon = verdict === "ok" ? "✓" : verdict === "fail" ? "✗" : "~";
          out(
            `  ${icon} ${target.id.padEnd(12)} ${String(sample.status ?? "-").padEnd(4)} ${(sample.contentType ?? "-").padEnd(28)} ${String(sample.ms).padStart(6)}ms  ${target.url}` +
              (sample.error ? `  ${sample.error}` : ""),
          );
        }
      }
      const okCount = rows.filter((r) => r.verdict === "ok").length;
      if (!jsonOnly) out(`\nSummary: ${okCount}/${rows.length} targets responded as expected`);
      emitReport({
        command: "providers",
        timestamp: new Date(defaults.now ? defaults.now() : Date.now()).toISOString(),
        via: viaHref ? maskProxy(viaHref) : "direct",
        timeoutMs,
        rows,
      });
      return 0;
    }

    const resolved = resolveTargetsFromFlags();
    if (!resolved) return 1;

    const storeRes = resolvePoolStore(
      {
        poolFlag: opt("--pool"),
        egressConfigFlag: opt("--egress-config"),
        egressPoolFlag: opt("--egress-pool"),
      },
      defaults,
      cwd,
      env,
    );
    if (storeRes.error || !storeRes.store) {
      errOut(`✗ ${storeRes.error}`);
      return 1;
    }
    let pool: string[];
    try {
      pool = storeRes.store.read();
    } catch (err) {
      errOut(`✗ ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }

    if (command === "audit") {
      const result = await auditProxyPool({
        entries: pool,
        poolSource: storeRes.store.label,
        targets: resolved.targets,
        requireIds: resolved.requireIds,
        only: list("--only"),
        rounds,
        timeoutMs,
        slowMs,
        roundDelayMs,
        concurrency,
        includeBaseline: !noBaseline,
        includeEgressIp: egress,
        egressUrl,
        undici,
        now: defaults.now,
      });

      if (!jsonOnly) {
        out(`Pool: ${storeRes.store.label} (${pool.length} entries) · probing: ${result.results.length}`);
        out(
          `Targets: ${resolved.targets
            .map((t) => `${t.id}${resolved.requireIds.includes(t.id) ? "*" : ""}`)
            .join(", ")} (* = required)`,
        );
        for (const row of result.results) {
          const primarySeries = row.perTarget[resolved.requireIds[0]] ?? { samples: [] };
          const mark = row.verdict === "ok" ? "✓" : "✗";
          out(
            `  ${mark} ${row.display.padEnd(28)} ${row.verdict.padEnd(8)} [${fmtLat(primarySeries).padEnd(16)}]ms  ${row.reason}` +
              (row.egress ? `  egress ${row.egress}` : ""),
          );
          for (const note of row.notes) out(`      · ${note}`);
        }
        out(`\nSummary: ${result.results.length - result.unstable.length} ok, ${result.unstable.length} unstable`);
      }

      emitReport(result);
      return failOnUnstable && result.unstable.length > 0 ? 1 : 0;
    }

    // command === "add"
    const candidatesFlag = opt("--candidates");
    if (!candidatesFlag) {
      errOut("✗ add: --candidates FILE is required");
      return 1;
    }
    const candidatesPath = isAbsolute(candidatesFlag) ? candidatesFlag : resolve(cwd, candidatesFlag);
    if (!existsSync(candidatesPath)) {
      errOut(`✗ candidates file not found: ${candidatesPath}`);
      return 1;
    }
    const parsedList = parseCandidateList(readFileSync(candidatesPath, "utf8"));
    if (parsedList.error) {
      errOut(`✗ ${candidatesPath}: ${parsedList.error}`);
      return 1;
    }

    const plan = planIntake({ pool, candidates: parsedList.entries, swapAuth });
    if (!jsonOnly) {
      out(`Pool: ${storeRes.store.label} (${pool.length} -> ${plan.canonicalPool.length} canonical)`);
      out(`Candidates: ${parsedList.entries.length} · to probe: ${plan.toProbe.length}`);
    }

    if (plan.toProbe.length === 0) {
      if (!jsonOnly) out("No new candidates to probe.");
      emitReport({
        command: "add",
        timestamp: new Date(defaults.now ? defaults.now() : Date.now()).toISOString(),
        poolSource: storeRes.store.label,
        candidatesFile: candidatesPath,
        plan: maskPlanForReport(plan),
      });
      return 0;
    }

    const endpoints = plan.toProbe.map((candidate) => ({
      href: new URL(candidate.url).toString(),
      display: candidate.display,
      extra: candidate,
    }));

    const rows = await probeMatrix<IntakeCandidate>({
      endpoints,
      targets: resolved.targets,
      rounds,
      timeoutMs,
      slowMs,
      roundDelayMs,
      concurrency,
      undici,
      agentCache,
      now: defaults.now,
    });

    const evaluated = rows.map((row) => ({
      row,
      combined: combineVerdicts(row.series, resolved.requireIds),
    }));

    if (egress) {
      for (const item of evaluated) {
        if (item.combined.verdict === "ok") {
          item.row.egress = await fetchEgressIp(item.row.href, egressUrl, undici, agentCache);
        }
      }
    }

    const passed = evaluated.filter((e) => e.combined.verdict === "ok");
    const rejected = evaluated.filter((e) => e.combined.verdict !== "ok");
    const accepted = passed.map((e) => e.row.extra!).filter(Boolean);
    const merged = mergeAccepted({
      canonicalPool: plan.canonicalPool,
      accepted,
      replaceConflicting: replaceDisplay,
    });

    if (!jsonOnly) {
      for (const item of passed) {
        out(`  ✓ ${item.row.display.padEnd(28)} ${item.combined.reason}${item.row.egress ? `  egress ${item.row.egress}` : ""}`);
        for (const note of item.combined.notes) out(`      · ${note}`);
      }
      for (const item of rejected) {
        out(`  ✗ ${item.row.display.padEnd(28)} ${item.combined.verdict.padEnd(8)} ${item.combined.reason}`);
      }
      out(
        `\nSummary: accepted ${merged.added.length}/${plan.toProbe.length}, replaced ${merged.replaced.length}, refused ${merged.refused.length}`,
      );
    }

    let didWrite = false;
    if (write) {
      if (merged.added.length > 0 || merged.replaced.length > 0) {
        const backup = storeRes.store.write(merged.entries);
        didWrite = true;
        if (!jsonOnly) out(`✓ updated ${storeRes.store.label} (backup: ${backup})`);
      } else if (!jsonOnly) {
        out("Nothing accepted — pool unchanged.");
      }
    } else if (!jsonOnly) {
      out("(dry-run: pass --write to apply)");
    }

    emitReport({
      command: "add",
      timestamp: new Date(defaults.now ? defaults.now() : Date.now()).toISOString(),
      poolSource: storeRes.store.label,
      candidatesFile: candidatesPath,
      criteria: { rounds, timeoutMs, slowMs, concurrency },
      targets: resolved.targets.map((t) => ({ id: t.id, url: t.url, expectation: t.expectation })),
      requireIds: resolved.requireIds,
      plan: maskPlanForReport(plan),
      accepted: passed.map((e) => ({
        display: e.row.display,
        reason: e.combined.reason,
        egress: e.row.egress,
        notes: e.combined.notes,
        perTarget: e.row.series,
      })),
      rejected: rejected.map((e) => ({
        display: e.row.display,
        verdict: e.combined.verdict,
        reason: e.combined.reason,
        perTarget: e.row.series,
      })),
      merged: {
        added: merged.added,
        replaced: merged.replaced,
        refused: merged.refused,
        total: merged.entries.length,
      },
      written: didWrite,
    });

    return failOnUnstable && rejected.length > 0 ? 1 : 0;
  } finally {
    await closeAuditAgents(agentCache);
  }
}
