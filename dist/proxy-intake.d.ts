import { ProxyRotator } from "./proxy-pool.js";
export declare const PROXY_PROBE_TIMEOUT_MS = 10000;
export declare const PROXY_CHECK_CONCURRENCY = 2;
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
export declare function targetAcceptsStatus(target: Pick<ProbeTarget, "okStatuses">, status: number): boolean;
export declare function bodyMatchesExpectation(body: string, expectation: BodyExpectation): boolean;
export type IntakeVerdict = "ok" | "hang" | "slow" | "hijack" | "mismatch" | "unknown";
export interface IntakeVerdictResult {
    verdict: IntakeVerdict;
    reason: string;
    passed: number;
    latencies: number[];
}
export declare function samplePassed(sample: IntakeSample): boolean;
export declare function strictVerdict(samples: readonly IntakeSample[], options: {
    rounds: number;
    slowMs: number;
    timeoutMs?: number;
}): IntakeVerdictResult;
export interface CombinedVerdict {
    verdict: IntakeVerdict;
    reason: string;
    notes: string[];
    perTarget: Record<string, IntakeVerdictResult>;
    requireIds: string[];
}
export declare function combineVerdicts(perTarget: Record<string, IntakeVerdictResult>, requireIds: string | readonly string[]): CombinedVerdict;
export interface NormalizedEntry {
    url: string;
    normalized: boolean;
}
export declare function normalizeProxyEntry(raw: string, options?: {
    swapAuth?: boolean;
}): NormalizedEntry;
export type CanonicalEntry = {
    url: string;
    display: string;
    error?: undefined;
} | {
    error: string;
    display: string;
    url?: undefined;
};
export declare function canonicalProxyEntry(entry: string): CanonicalEntry;
export declare function parseCandidateList(text: string): {
    entries: string[];
    error?: string;
};
export interface IntakeCandidate {
    url: string;
    display: string;
    normalized: boolean;
    displayConflict: boolean;
    sourceMasked: string;
}
export interface IntakePlan {
    toProbe: IntakeCandidate[];
    alreadyInPool: Array<{
        display: string;
        sameCreds: boolean;
    }>;
    duplicatesInList: string[];
    invalid: Array<{
        display: string;
        error: string;
    }>;
    canonicalPool: string[];
    poolCanonicalized: Array<{
        display: string;
        changed: boolean;
    }>;
    poolDropped: Array<{
        display: string;
        reason: string;
    }>;
}
export declare function planIntake(options: {
    pool: readonly string[];
    candidates: readonly string[];
    swapAuth?: boolean;
}): IntakePlan;
export interface MergeResult {
    entries: string[];
    added: string[];
    replaced: Array<{
        display: string;
        reason: string;
    }>;
    refused: Array<{
        display: string;
        reason: string;
    }>;
}
export declare function mergeAccepted(options: {
    canonicalPool: readonly string[];
    accepted: readonly IntakeCandidate[];
    replaceConflicting?: boolean;
}): MergeResult;
export declare function pruneByDisplay(options: {
    canonicalPool: readonly string[];
    drop: readonly string[];
}): {
    entries: string[];
    dropped: string[];
    unknown: string[];
    refused?: string;
};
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
export declare const INTAKE_CONNECT_ERROR_CODES: ReadonlySet<string>;
export declare function classifyProxyProbe(result: {
    status?: number;
    error?: unknown;
}): ProxyProbeOutcome;
export declare function fastestOk(rows: readonly ProxyProbeResultRow[]): ProxyProbeResultRow | undefined;
export declare function runProxyProbes(endpoints: readonly ProxyProbeEndpoint[], probe: (endpoint: ProxyProbeEndpoint) => Promise<ProxyProbeAttempt>, options?: {
    concurrency?: number;
    isAborted?: () => boolean;
    now?: () => number;
}): Promise<ProxyProbePlan>;
export declare function applyProbeResults(rotator: ProxyRotator, rows: readonly ProxyProbeResultRow[], now?: number): string | undefined;
