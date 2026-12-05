import { type ProxyProbePlan } from "./proxy-intake.js";
import { type ProxyEndpointStatus } from "./proxy-pool.js";
import { type UndiciModuleLike } from "./undici.js";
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
export declare function runSchemeChecks(): SchemeCheckResult;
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
    counts: {
        ok: number;
        unreachable: number;
        unknown: number;
    };
    error?: string;
}
export interface AcceptanceEngineDefaults extends AcceptanceRunOptions {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
}
export declare function runProxyPoolAcceptance(options?: AcceptanceRunOptions): Promise<AcceptanceRunResult>;
export declare function runProxyPoolAcceptanceCli(argv: readonly string[], defaults?: AcceptanceEngineDefaults): Promise<number>;
