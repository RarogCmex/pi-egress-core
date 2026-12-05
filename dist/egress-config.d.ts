import { type ProxyEndpoint } from "./proxy-url.js";
export declare const DEFAULT_EGRESS_FILE_NAME = "egress.json";
export declare const CANONICAL_PROVIDER_ORIGINS: Readonly<Record<string, string>>;
export declare const KNOWN_PROVIDER_ORIGIN_SET: ReadonlySet<string>;
export declare function resolveProviderOrigin(provider: string | undefined): string | undefined;
export type GlobalDefaultScope = "providers" | "all-public";
export interface EgressDefaults {
    directFallback: boolean;
    headersTimeoutMs: number;
    bodyTimeoutMs: number;
}
export declare const DEFAULT_EGRESS_DEFAULTS: Readonly<EgressDefaults>;
export interface EgressRouteObject {
    pool: string;
    directFallback?: boolean;
    headersTimeoutMs?: number;
    bodyTimeoutMs?: number;
}
export type EgressRouteEntry = string | EgressRouteObject;
export interface EgressConfigData {
    pools: Record<string, string[]>;
    compatiblePluginDefault: string | null;
    globalDefault: string | null;
    globalDefaultScope: GlobalDefaultScope;
    defaults: EgressDefaults;
    routes: Record<string, EgressRouteEntry>;
}
export interface ValidateEgressConfigResult {
    config?: EgressConfigData;
    errors: string[];
}
export declare function validateEgressConfig(input: unknown): ValidateEgressConfigResult;
export declare function parseEgressConfig(rawJson: string): ValidateEgressConfigResult;
export interface ResolvedPoolEndpoints {
    found: boolean;
    endpoints: ProxyEndpoint[];
    hrefs: string[];
    displays: string[];
    errors: string[];
    unresolved: string[];
}
export type EgressResolutionVia = "route" | "compatiblePluginDefault" | "globalDefault";
export type EgressRouteResolution = {
    kind: "bypass";
} | {
    kind: "no-config";
} | {
    kind: "out-of-scope";
} | {
    kind: "direct";
    via: EgressResolutionVia | "no-config";
} | {
    kind: "missing-pool";
    pool: string;
    via: EgressResolutionVia;
} | {
    kind: "pool";
    pool: string;
    via: EgressResolutionVia;
    endpoints: ProxyEndpoint[];
    hrefs: string[];
    displays: string[];
    directFallback: boolean;
    headersTimeoutMs: number;
    bodyTimeoutMs: number;
    parseErrors: string[];
    unresolved: string[];
};
export interface EgressConfigOptions {
    path: string;
    env?: Record<string, string | undefined>;
    onWarn?: (message: string) => void;
    platform?: NodeJS.Platform;
}
export declare class EgressConfig {
    readonly path: string;
    private readonly env;
    private readonly onWarn?;
    private readonly platform;
    private lastValid;
    private lastMtimeMs;
    private lastSize;
    private lastIno;
    private lastParseErrors;
    private warnedPerms;
    private warnedParse;
    private warnedVanished;
    private warnedPoolIssues;
    constructor(options: EgressConfigOptions);
    exists(): boolean;
    parseErrors(): string[];
    load(): EgressConfigData | undefined;
    save(config: EgressConfigData): EgressConfigData;
    resolvePool(poolName: string, envOverride?: Record<string, string | undefined>): ResolvedPoolEndpoints;
    resolveForCompatiblePlugin(query: {
        provider?: string;
        origin?: string;
    }, envOverride?: Record<string, string | undefined>): EgressRouteResolution;
    resolveForGlobalPlugin(query: {
        origin: string;
        provider?: string;
        knownProviderOrigins?: ReadonlySet<string>;
    }, envOverride?: Record<string, string | undefined>): EgressRouteResolution;
    private resolveRule;
}
