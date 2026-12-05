import { EgressConfig, type EgressResolutionVia, type EgressRouteResolution } from "./egress-config.js";
export declare const DEFAULT_STATE_FILE_NAME = "egress-state.json";
export declare const PROXY_QUARANTINE_MS = 60000;
export declare const PROXY_ROUTE_AVOID_MS = 60000;
export declare function isSharedStateEnabled(env?: Record<string, string | undefined>, legacySharedProxyEnvVar?: string): boolean;
export interface ProxiesFileContent {
    proxies?: string[];
    error?: string;
}
export declare function parseProxiesFileContent(raw: string): ProxiesFileContent;
export interface ProxyPoolEnvNames {
    inline?: string;
    file?: string;
    legacy?: string;
    sharedProxy?: string;
}
export interface ProxyPoolOptions {
    agentDir?: string;
    provider?: string;
    origin?: string;
    defaultPath?: string;
    egressConfigPath?: string;
    egressConfig?: EgressConfig;
    egressMode?: "compatible" | "global";
    envNames?: ProxyPoolEnvNames;
    envPrefix?: string;
    env?: Record<string, string | undefined>;
    label?: string;
    onWarn?: (message: string) => void;
}
export type ProxyPoolWinningSource = {
    kind: "inline";
    envVar: string;
} | {
    kind: "file";
    path: string;
    envVar: string;
} | {
    kind: "defaultFile";
    path: string;
} | {
    kind: "legacy";
    envVar: string;
} | {
    kind: "egress";
    path: string;
    via: EgressResolutionVia | "no-config";
    pool?: string;
    direct: boolean;
};
export interface SharedStateTarget {
    mode: "egress" | "legacy";
    path: string;
    origin?: string;
    sharedProxyEnvVar?: string;
}
export declare class ProxyPool {
    private readonly opts;
    private readonly env;
    private readonly label;
    private readonly origin;
    private readonly defaultPath;
    private readonly egressConfig;
    private readonly inlineEnvVar;
    private readonly fileEnvVar;
    private readonly legacyEnvVar;
    private readonly sharedProxyEnvVar;
    private loaded;
    private loadedFrom;
    private lastParseErrors;
    private lastEgressResolution;
    private warnedParse;
    private warnedVanished;
    private warnedPerms;
    private warnedEntry;
    constructor(opts: ProxyPoolOptions);
    private inlineRaw;
    private customFilePath;
    private legacyRaw;
    private defaultFileIfActive;
    private resolveEgress;
    hasSource(): boolean;
    winningSource(): ProxyPoolWinningSource | undefined;
    describe(): string;
    parseErrors(): string[];
    resolvedEgress(): EgressRouteResolution | undefined;
    sharedStateTarget(): SharedStateTarget | undefined;
    refresh(): string[];
    private refreshFromFile;
    private warnParseOnce;
    private warnVanished;
    private resolveList;
    private resolveEntries;
    private warnEntryOnce;
}
export type ProxyPick = {
    kind: "proxy";
    href: string;
} | {
    kind: "direct";
};
export interface ProxyEndpointStatus {
    display: string;
    state: "ready" | "cooldown";
    cooldownLeftMs: number;
    pinned: boolean;
    lastLatencyMs?: number;
    inFlight: number;
}
export interface ProxyRotatorOptions {
    random?: () => number;
    quarantineMs?: number;
    routeAvoidMs?: number;
}
export interface AttachSharedStateOptions {
    mode?: "legacy" | "egress";
    origin?: string;
    env?: Record<string, string | undefined>;
    sharedProxyEnvVar?: string;
}
export declare class ProxyRotator {
    private pool;
    private ring;
    private cooldownUntil;
    private lastLatency;
    private inFlight;
    private routeAvoidUntil;
    private pinned;
    private explicitPinSet;
    private sharedPath;
    private sharedMode;
    private sharedOrigin;
    private sharedStamp;
    private readonly random;
    private readonly quarantineMs;
    private readonly routeAvoidMs;
    constructor(opts?: ProxyRotatorOptions);
    attachSharedState(path: string, options?: AttachSharedStateOptions): void;
    detachSharedState(): void;
    setPool(hrefs: string[]): void;
    private circularShift;
    pin(href: string): boolean;
    hrefForDisplay(display: string): string | undefined;
    pinByDisplay(display: string): boolean;
    pinnedHref(): string | undefined;
    effectivePin(): string | undefined;
    cooldownLeft(href: string, now: number): number;
    inFlightCount(href: string): number;
    noteInFlight(href: string): void;
    releaseInFlight(href: string): void;
    routeAvoidLeft(modelId: string, href: string, now: number): number;
    noteRequestTimeout(modelId: string, href: string, now?: number): number;
    clearRequestTimeout(modelId: string, href: string, now?: number): void;
    markConnectFailed(href: string, now?: number): void;
    markOk(href: string, latencyMs: number, now?: number): void;
    pick(now: number, options: {
        rotationEnabled: boolean;
        modelId?: string;
    }): ProxyPick;
    statusFor(now: number): ProxyEndpointStatus[];
    private mergeShared;
    private persistShared;
    private reconcileSharedWithPool;
}
