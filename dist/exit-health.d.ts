import type { ProxyProbeEndpoint } from "./proxy-intake.js";
import { type DispatcherLike, type UndiciModuleLike } from "./undici.js";
export declare const DEFAULT_HEALTH_TIMEOUT_MS = 10000;
export declare const DEFAULT_HEALTH_SLOW_MS = 5000;
export declare const DEFAULT_HEALTH_ROUNDS = 2;
export declare const DEFAULT_EXIT_HEALTH_CONCURRENCY = 2;
export declare const MAX_EXIT_HEALTH_CONCURRENCY = 2;
export type HealthTargetParseMode = "trace" | "json-ip" | "text-ip";
export interface HealthTarget {
    id: string;
    url: string;
    parse: HealthTargetParseMode;
}
export interface ProbeHealthTargetOnceOptions {
    target: HealthTarget;
    proxyHref?: string;
    undici?: UndiciModuleLike;
    dispatcher?: DispatcherLike;
    timeoutMs?: number;
    signal?: AbortSignal;
    agentCache?: Map<string, DispatcherLike>;
    now?: () => number;
}
export interface HealthTargetProbeResult {
    ok: boolean;
    status?: number;
    ip?: string;
    loc?: string;
    colo?: string;
    latencyMs?: number;
    error?: string;
}
export interface ProbeDirectHealthOptions {
    targets?: readonly HealthTarget[];
    timeoutMs?: number;
    undici?: UndiciModuleLike;
    dispatcher?: DispatcherLike;
    signal?: AbortSignal;
    isAborted?: () => boolean;
    now?: () => number;
}
export interface DirectHealthResult {
    ok: boolean;
    ip?: string;
    loc?: string;
    colo?: string;
    latencyMs?: number;
    targetId?: string;
    error?: string;
}
export type ExitHealthOutcome = "ok" | "slow" | "unreachable" | "hijack" | "unknown";
export interface ProbeExitHealthOptions {
    href: string;
    display?: string;
    targets?: readonly HealthTarget[];
    rounds?: number;
    timeoutMs?: number;
    slowMs?: number;
    concurrency?: number;
    directIp?: string;
    probeDirect?: boolean;
    directDispatcher?: DispatcherLike;
    undici?: UndiciModuleLike;
    isAborted?: () => boolean;
    signal?: AbortSignal;
    agentCache?: Map<string, DispatcherLike>;
    now?: () => number;
}
export interface ExitHealthRow {
    display: string;
    href?: string;
    outcome: ExitHealthOutcome;
    latencyMs?: number;
    exitIp?: string;
    directIp?: string;
    loc?: string;
    colo?: string;
    error?: string;
}
export interface RunExitHealthOptions {
    targets?: readonly HealthTarget[];
    rounds?: number;
    timeoutMs?: number;
    slowMs?: number;
    concurrency?: number;
    only?: string | readonly string[];
    directIp?: string;
    probeDirect?: boolean;
    directDispatcher?: DispatcherLike;
    undici?: UndiciModuleLike;
    isAborted?: () => boolean;
    signal?: AbortSignal;
    now?: () => number;
}
export interface RunExitHealthResult {
    rows: ExitHealthRow[];
    directIp?: string;
    aborted: boolean;
    probed: number;
    skipped: number;
}
export declare const HEALTH_TARGETS: readonly HealthTarget[];
export declare function isPrivateIp(rawIp: string): boolean;
export declare function probeHealthTargetOnce(options: ProbeHealthTargetOnceOptions): Promise<HealthTargetProbeResult>;
export declare function probeDirectHealth(options?: ProbeDirectHealthOptions): Promise<DirectHealthResult>;
export declare function probeExitHealth(options: ProbeExitHealthOptions): Promise<ExitHealthRow>;
export declare function runExitHealth(endpoints: readonly (ProxyProbeEndpoint | string)[], options?: RunExitHealthOptions): Promise<RunExitHealthResult>;
