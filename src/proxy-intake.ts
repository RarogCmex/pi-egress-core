import { ProxyRotator } from "./proxy-pool.js";
import { maskProxy, parseProxyUrl, redactProxyCredentials } from "./proxy-url.js";

export const PROXY_PROBE_TIMEOUT_MS = 10_000;
export const PROXY_CHECK_CONCURRENCY = 2;

export interface IntakeSample {
  round: number;
  ms: number;
  status?: number;
  bodyOk?: boolean;
  statusOk?: boolean;
  contentType?: string;
  error?: string;
}

export type BodyExpectation = "json" | "any";

export interface ProbeTarget {
  id: string;
  label: string;
  url: string;
  expectation: BodyExpectation;
  okStatuses?: readonly number[];
}

export function targetAcceptsStatus(target: Pick<ProbeTarget, "okStatuses">, status: number): boolean {
  return target.okStatuses ? target.okStatuses.includes(status) : true;
}

export function bodyMatchesExpectation(body: string, expectation: BodyExpectation): boolean {
  if (expectation === "any") return true;
  try {
    const parsed: unknown = JSON.parse(body);
    return !!parsed && typeof parsed === "object";
  } catch {
    return false;
  }
}

export type IntakeVerdict = "ok" | "hang" | "slow" | "hijack" | "mismatch" | "unknown";

export interface IntakeVerdictResult {
  verdict: IntakeVerdict;
  reason: string;
  passed: number;
  latencies: number[];
}

export function samplePassed(sample: IntakeSample): boolean {
  return sample.status !== undefined && sample.bodyOk === true && sample.statusOk !== false;
}

export function strictVerdict(
  samples: readonly IntakeSample[],
  options: { rounds: number; slowMs: number; timeoutMs?: number },
): IntakeVerdictResult {
  const rounds = Math.max(1, options.rounds);
  const passedSamples = samples.filter(samplePassed);
  const latencies = passedSamples.map((s) => s.ms);
  const timeoutMs = options.timeoutMs;
  const within = timeoutMs ? `${timeoutMs}ms` : "the timeout";

  const hijacked = samples.find((s) => s.status !== undefined && s.bodyOk === false);
  if (hijacked) {
    return {
      verdict: "hijack",
      reason: `HTTP ${hijacked.status} body is not the expected payload (content-type ${hijacked.contentType ?? "?"}) — proxy auth wall or vendor interstitial`,
      passed: passedSamples.length,
      latencies,
    };
  }
  const mismatched = samples.find((s) => s.status !== undefined && s.statusOk === false);
  if (mismatched) {
    return {
      verdict: "mismatch",
      reason: `HTTP ${mismatched.status} is not an expected status for this target — stale probe URL?`,
      passed: passedSamples.length,
      latencies,
    };
  }
  if (samples.length < rounds || passedSamples.length !== samples.length || passedSamples.length !== rounds) {
    const shape = samples.map((s) => (samplePassed(s) ? `${s.ms}` : "T/O")).join("/");
    return {
      verdict: "hang",
      reason: `${passedSamples.length}/${rounds} probes answered within ${within} [${shape}]`,
      passed: passedSamples.length,
      latencies,
    };
  }
  if (latencies.length > 0 && latencies.every((ms) => ms > options.slowMs)) {
    return {
      verdict: "slow",
      reason: `all ${rounds} probes slower than ${options.slowMs}ms [${latencies.join("/")}]`,
      passed: passedSamples.length,
      latencies,
    };
  }
  return {
    verdict: "ok",
    reason: `${rounds}/${rounds} probes ok, max ${Math.max(...latencies, 0)}ms [${latencies.join("/")}]`,
    passed: passedSamples.length,
    latencies,
  };
}

export interface CombinedVerdict {
  verdict: IntakeVerdict;
  reason: string;
  notes: string[];
  perTarget: Record<string, IntakeVerdictResult>;
  requireIds: string[];
}

const VERDICT_SEVERITY: Readonly<Record<IntakeVerdict, number>> = {
  hijack: 5,
  mismatch: 4,
  hang: 3,
  slow: 2,
  unknown: 1,
  ok: 0,
};

export function combineVerdicts(
  perTarget: Record<string, IntakeVerdictResult>,
  requireIds: string | readonly string[],
): CombinedVerdict {
  const reqList = (typeof requireIds === "string" ? [requireIds] : [...requireIds]).filter(Boolean);
  const reqSet = new Set(reqList);
  const notes: string[] = [];
  for (const [id, result] of Object.entries(perTarget)) {
    if (reqSet.has(id)) continue;
    if (result.verdict !== "ok") notes.push(`${id}: ${result.verdict} (${result.reason})`);
  }
  if (reqList.length === 0) {
    return {
      verdict: "unknown",
      reason: "no required targets specified",
      notes,
      perTarget,
      requireIds: [],
    };
  }
  for (const id of reqList) {
    if (!perTarget[id]) {
      return {
        verdict: "unknown",
        reason: `required target "${id}" was not probed`,
        notes,
        perTarget,
        requireIds: reqList,
      };
    }
  }
  if (reqList.length === 1) {
    const single = perTarget[reqList[0]];
    return { verdict: single.verdict, reason: single.reason, notes, perTarget, requireIds: reqList };
  }
  const failing = reqList
    .map((id) => ({ id, result: perTarget[id] }))
    .filter((item) => item.result.verdict !== "ok");
  if (failing.length === 0) {
    return {
      verdict: "ok",
      reason: reqList.map((id) => `${id}: ${perTarget[id].reason}`).join("; "),
      notes,
      perTarget,
      requireIds: reqList,
    };
  }
  failing.sort((a, b) => VERDICT_SEVERITY[b.result.verdict] - VERDICT_SEVERITY[a.result.verdict]);
  const worst = failing[0];
  return {
    verdict: worst.result.verdict,
    reason: `${worst.id}: ${worst.result.reason}`,
    notes,
    perTarget,
    requireIds: reqList,
  };
}

export interface NormalizedEntry {
  url: string;
  normalized: boolean;
}

export function normalizeProxyEntry(raw: string, options: { swapAuth?: boolean } = {}): NormalizedEntry {
  const value = raw.trim();
  const parts = value.split(":");
  if (parts.length === 4 && !/^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && !value.includes("//")) {
    const [host, port, first, second] = parts;
    const user = options.swapAuth ? second : first;
    const pass = options.swapAuth ? first : second;
    return {
      url: `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`,
      normalized: true,
    };
  }
  return { url: value, normalized: false };
}

export type CanonicalEntry =
  | { url: string; display: string; error?: undefined }
  | { error: string; display: string; url?: undefined };

export function canonicalProxyEntry(entry: string): CanonicalEntry {
  const parsed = parseProxyUrl(entry);
  const display = parsed.display ?? maskProxy(entry);
  if (!parsed.href) {
    return { error: parsed.error ?? "proxy endpoint did not parse", display };
  }
  let url = parsed.href;
  if (url.endsWith("/")) {
    const asUrl = new URL(url);
    if (asUrl.pathname === "/" && !asUrl.search && !asUrl.hash) {
      url = url.slice(0, -1);
    }
  }
  return { url, display };
}

export function parseCandidateList(text: string): { entries: string[]; error?: string } {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      return {
        entries: [],
        error: `candidates file is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const list = Array.isArray(parsed) ? parsed : (parsed as Record<string, unknown>)?.proxies;
    if (!Array.isArray(list)) {
      return { entries: [], error: "candidates file has no `proxies` array" };
    }
    const entries: string[] = [];
    for (const item of list) {
      if (typeof item !== "string") {
        return { entries: [], error: "candidates file entries must be strings" };
      }
      const value = item.trim();
      if (value) entries.push(value);
    }
    return { entries };
  }
  return {
    entries: trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#")),
  };
}

export interface IntakeCandidate {
  url: string;
  display: string;
  normalized: boolean;
  displayConflict: boolean;
  sourceMasked: string;
}

export interface IntakePlan {
  toProbe: IntakeCandidate[];
  alreadyInPool: Array<{ display: string; sameCreds: boolean }>;
  duplicatesInList: string[];
  invalid: Array<{ display: string; error: string }>;
  canonicalPool: string[];
  poolCanonicalized: Array<{ display: string; changed: boolean }>;
  poolDropped: Array<{ display: string; reason: string }>;
}

export function planIntake(options: {
  pool: readonly string[];
  candidates: readonly string[];
  swapAuth?: boolean;
}): IntakePlan {
  const canonicalPool: string[] = [];
  const poolDropped: IntakePlan["poolDropped"] = [];
  const poolCanonicalized: IntakePlan["poolCanonicalized"] = [];
  const poolByUrl = new Map<string, string>();
  const poolByDisplay = new Map<string, string>();

  for (const entry of options.pool) {
    const canon = canonicalProxyEntry(entry);
    const canonUrl = canon.url;
    if (!canonUrl) {
      poolDropped.push({ display: canon.display, reason: canon.error ?? "proxy endpoint did not parse" });
      continue;
    }
    if (poolByDisplay.has(canon.display)) {
      const kept = poolByDisplay.get(canon.display) as string;
      poolDropped.push({
        display: canon.display,
        reason: kept === canonUrl ? "duplicate host:port" : "duplicate host:port with different credentials",
      });
      continue;
    }
    poolByDisplay.set(canon.display, canonUrl);
    poolByUrl.set(canonUrl, canon.display);
    poolCanonicalized.push({ display: canon.display, changed: canonUrl !== entry });
    canonicalPool.push(canonUrl);
  }

  const toProbe: IntakeCandidate[] = [];
  const alreadyInPool: IntakePlan["alreadyInPool"] = [];
  const invalid: IntakePlan["invalid"] = [];
  const seenDisplays = new Set<string>();
  const duplicatesInList: string[] = [];

  for (const entry of options.candidates) {
    const norm = normalizeProxyEntry(entry, { swapAuth: options.swapAuth });
    const canon = canonicalProxyEntry(norm.url);
    const canonUrl = canon.url;
    if (!canonUrl) {
      invalid.push({ display: canon.display, error: canon.error ?? "proxy endpoint did not parse" });
      continue;
    }
    if (seenDisplays.has(canon.display)) {
      if (!duplicatesInList.includes(canon.display)) duplicatesInList.push(canon.display);
      continue;
    }
    seenDisplays.add(canon.display);
    const existing = poolByDisplay.get(canon.display);
    if (existing !== undefined) {
      const sameCreds = existing === canonUrl;
      if (sameCreds) {
        alreadyInPool.push({ display: canon.display, sameCreds: true });
        continue;
      }
      alreadyInPool.push({ display: canon.display, sameCreds: false });
      toProbe.push({
        url: canonUrl,
        display: canon.display,
        normalized: norm.normalized,
        displayConflict: true,
        sourceMasked: redactProxyCredentials(norm.url),
      });
      continue;
    }
    if (poolByUrl.has(canonUrl)) {
      alreadyInPool.push({ display: canon.display, sameCreds: true });
      continue;
    }
    toProbe.push({
      url: canonUrl,
      display: canon.display,
      normalized: norm.normalized,
      displayConflict: false,
      sourceMasked: redactProxyCredentials(norm.url),
    });
  }

  return { toProbe, alreadyInPool, duplicatesInList, invalid, canonicalPool, poolCanonicalized, poolDropped };
}

export interface MergeResult {
  entries: string[];
  added: string[];
  replaced: Array<{ display: string; reason: string }>;
  refused: Array<{ display: string; reason: string }>;
}

export function mergeAccepted(options: {
  canonicalPool: readonly string[];
  accepted: readonly IntakeCandidate[];
  replaceConflicting?: boolean;
}): MergeResult {
  const entries = [...options.canonicalPool];
  const byDisplay = new Map(entries.map((url) => [canonicalProxyEntry(url).display, url]));
  const added: string[] = [];
  const replaced: MergeResult["replaced"] = [];
  const refused: MergeResult["refused"] = [];

  for (const candidate of options.accepted) {
    const existing = byDisplay.get(candidate.display);
    if (existing === undefined) {
      entries.push(candidate.url);
      byDisplay.set(candidate.display, candidate.url);
      added.push(candidate.display);
      continue;
    }
    if (existing === candidate.url) continue;
    if (!options.replaceConflicting) {
      refused.push({
        display: candidate.display,
        reason: "same host:port already in the pool with different credentials; pass --replace-display to swap it",
      });
      continue;
    }
    const index = entries.indexOf(existing);
    entries[index] = candidate.url;
    byDisplay.set(candidate.display, candidate.url);
    replaced.push({ display: candidate.display, reason: "replaced credentials of the existing host:port" });
  }

  return { entries, added, replaced, refused };
}

export function pruneByDisplay(options: {
  canonicalPool: readonly string[];
  drop: readonly string[];
}): { entries: string[]; dropped: string[]; unknown: string[]; refused?: string } {
  const wanted = new Set(options.drop.map((d) => d.trim()).filter(Boolean));
  const entries: string[] = [];
  const dropped: string[] = [];
  for (const url of options.canonicalPool) {
    const display = canonicalProxyEntry(url).display;
    if (wanted.has(display)) {
      dropped.push(display);
      continue;
    }
    entries.push(url);
  }
  const unknown = [...wanted].filter((display) => !dropped.includes(display));
  if (entries.length === 0 && options.canonicalPool.length > 0) {
    return {
      entries: [...options.canonicalPool],
      dropped: [],
      unknown,
      refused: "pruning would empty the pool",
    };
  }
  return { entries, dropped, unknown };
}

export type ProxyProbeOutcome = "ok" | "unreachable" | "unknown";

export interface ProxyProbeEndpoint {
  href: string;
  display: string;
}

export interface ProxyProbeAttempt {
  status?: number;
  error?: unknown;
}

export interface ProxyProbeResultRow {
  display: string;
  outcome: ProxyProbeOutcome;
  latencyMs?: number;
  error?: string;
}

export interface ProxyProbePlan {
  rows: ProxyProbeResultRow[];
  aborted: boolean;
  probed: number;
  skipped: number;
}

const PROXY_TUNNEL_REJECTED_RE = /Proxy response \(\d{3}\) !== 200 when HTTP Tunneling/;

export const INTAKE_CONNECT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "EPROXYAUTH",
]);

function isProbeConnectError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const record = err as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (typeof record.code === "string") {
    if (INTAKE_CONNECT_ERROR_CODES.has(record.code)) return true;
    if (record.code.startsWith("UND_ERR_SOCKS5")) return true;
  }
  if (typeof record.message === "string" && PROXY_TUNNEL_REJECTED_RE.test(record.message)) return true;
  if (typeof record.message === "string" && /^SOCKS5 (?:connection|authentication) timeout$/.test(record.message)) {
    return true;
  }
  if (record.cause && isProbeConnectError(record.cause, depth + 1)) return true;
  if (Array.isArray(record.errors) && record.errors.some((e) => isProbeConnectError(e, depth + 1))) return true;
  return false;
}

export function classifyProxyProbe(result: { status?: number; error?: unknown }): ProxyProbeOutcome {
  if (typeof result.status === "number") return "ok";
  if (isProbeConnectError(result.error)) return "unreachable";
  return "unknown";
}

export function fastestOk(rows: readonly ProxyProbeResultRow[]): ProxyProbeResultRow | undefined {
  let best: ProxyProbeResultRow | undefined;
  for (const row of rows) {
    if (row.outcome !== "ok" || row.latencyMs === undefined) continue;
    if (!best || row.latencyMs < (best.latencyMs ?? Infinity)) best = row;
  }
  return best;
}

export async function runProxyProbes(
  endpoints: readonly ProxyProbeEndpoint[],
  probe: (endpoint: ProxyProbeEndpoint) => Promise<ProxyProbeAttempt>,
  options: { concurrency?: number; isAborted?: () => boolean; now?: () => number } = {},
): Promise<ProxyProbePlan> {
  const concurrency = Math.max(1, options.concurrency ?? PROXY_CHECK_CONCURRENCY);
  const isAborted = options.isAborted ?? (() => false);
  const now = options.now ?? (() => Date.now());
  const rows: Array<ProxyProbeResultRow | undefined> = new Array(endpoints.length).fill(undefined);
  const order: ProxyProbeEndpoint[] = [...endpoints];
  let cursor = 0;
  let probed = 0;
  let aborted = false;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (isAborted()) {
        aborted = true;
        break;
      }
      if (cursor >= order.length) break;
      const endpoint = order[cursor];
      const index = cursor;
      cursor += 1;
      const startedAt = now();
      let attempt: ProxyProbeAttempt;
      try {
        attempt = await probe(endpoint);
      } catch (e) {
        attempt = { error: e };
      }
      probed += 1;
      const outcome = classifyProxyProbe(attempt);
      const errText =
        attempt.error === undefined
          ? undefined
          : attempt.error instanceof Error
            ? attempt.error.message || String(attempt.error)
            : String(attempt.error);
      rows[index] = {
        display: endpoint.display,
        outcome,
        latencyMs: outcome === "ok" ? Math.max(0, now() - startedAt) : undefined,
        error: errText === undefined ? undefined : redactProxyCredentials(errText).slice(0, 120),
      };
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, order.length)) }, worker));
  const compact = rows.filter((r): r is ProxyProbeResultRow => !!r);
  const skipped = order.length - compact.length;
  return { rows: compact, aborted: aborted || skipped > 0, probed, skipped };
}

export function applyProbeResults(
  rotator: ProxyRotator,
  rows: readonly ProxyProbeResultRow[],
  now: number = Date.now(),
): string | undefined {
  for (const row of rows) {
    const href = rotator.hrefForDisplay(row.display);
    if (!href) continue;
    if (row.outcome === "ok") rotator.markOk(href, row.latencyMs ?? 0, now);
    else if (row.outcome === "unreachable") rotator.markConnectFailed(href, now);
  }
  const fastest = fastestOk(rows);
  if (!fastest) return undefined;
  const href = rotator.hrefForDisplay(fastest.display);
  if (!href) return undefined;
  rotator.pin(href);
  return fastest.display;
}
