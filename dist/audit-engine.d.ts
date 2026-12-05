import { type TargetOverrideMap } from "./audit-targets.js";
import { type BodyExpectation, type CombinedVerdict, type IntakeSample, type IntakeVerdict, type IntakeVerdictResult, type ProbeTarget } from "./proxy-intake.js";
import { type DispatcherLike, type UndiciModuleLike } from "./undici.js";
export declare const DEFAULT_EGRESS_IP_URL = "https://api.ipify.org?format=json";
export declare const DEFAULT_AUDIT_ROUNDS = 3;
export declare const DEFAULT_AUDIT_TIMEOUT_MS = 20000;
export declare const DEFAULT_AUDIT_SLOW_MS = 12000;
export declare const DEFAULT_AUDIT_CONCURRENCY = 4;
export type AuditCommand = "audit" | "add" | "prune" | "normalize" | "providers";
export interface UndiciResponseLike {
    statusCode: number;
    headers: Record<string, string | string[] | undefined>;
    body: {
        text(): Promise<string>;
    };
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
    targets: Array<{
        id: string;
        url: string;
        expectation: BodyExpectation;
    }>;
    requireIds: string[];
    baselineDirect: IntakeSample[];
    results: AuditRowResult[];
    unstable: string[];
    skipped: Array<{
        display: string;
        reason: string;
    }>;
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
export declare function closeAuditAgents(agentCache: Map<string, DispatcherLike>): Promise<void>;
export interface ProbeTargetOnceOptions {
    target: ProbeTarget;
    proxyHref?: string;
    timeoutMs?: number;
    undici: UndiciModuleLike;
    agentCache?: Map<string, DispatcherLike>;
    now?: () => number;
}
export declare function probeTargetOnce(options: ProbeTargetOnceOptions): Promise<Omit<IntakeSample, "round">>;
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
export declare function probeExitSeries(options: ProbeExitSeriesOptions): Promise<AuditProbeSeries>;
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
export declare function probeExitAgainstTargets(options: ProbeExitAgainstTargetsOptions): Promise<{
    display: string;
    combined: CombinedVerdict;
    series: Record<string, AuditProbeSeries>;
}>;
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
export declare function auditProxyPool(options: AuditProxyPoolOptions): Promise<AuditPoolResult>;
export declare function runProxyPoolAuditCli(argv: readonly string[], defaults?: AuditEngineDefaults): Promise<number>;
