import { type ProxyRotator } from "./proxy-pool.js";
import { type ManagedDispatcher } from "./transport-retry.js";
import type { DispatcherLike, UndiciModuleLike } from "./undici.js";
export declare const CONNECT_ERROR_CODES: ReadonlySet<string>;
export declare function isConnectClassError(err: unknown, depth?: number): boolean;
export declare function hasSocks5Support(undici: Partial<UndiciModuleLike> | undefined): boolean;
export declare function normalizeProxyHref(href: string): string;
export declare function describeEndpointFailure(display: string, cause: unknown): string;
export declare function createBareProxyAgent(undici: UndiciModuleLike, href: string): DispatcherLike;
export interface ProxyRingOptions {
    rotator: ProxyRotator;
    getPoolHrefs(): string[];
    rotationEnabled?: boolean | (() => boolean);
    directFallback?: boolean;
    directFallbackEnabled?: () => boolean;
    undici?: UndiciModuleLike;
    createBareAgent?: (href: string) => DispatcherLike;
    stackInnerLayers?: (bare: DispatcherLike, href: string) => DispatcherLike;
    closeAgent?: (href: string, agent: DispatcherLike) => void;
    closeFallback?: boolean;
    origin?: string;
    extractModelId?: (opts: {
        body?: unknown;
        path?: unknown;
        origin?: unknown;
    }) => string | undefined;
    emptyPoolMessage?: string;
    onPinSwitch?: (info: {
        from?: string;
        to: string;
    }) => void;
    onQuarantine?: (info: {
        display: string;
        origin?: string;
        cooldownMs: number;
        detail: string;
        message: string;
    }) => void;
    onRouteTimeout?: (info: {
        display: string;
        origin?: string;
        modelId: string;
        cooldownLeftMs: number;
    }) => void;
    onDirectFallback?: (allowed: boolean) => void;
    now?: () => number;
}
export interface ProxyRingHandle extends ManagedDispatcher {
    getPinAgent(): DispatcherLike | undefined;
    getEndpointAgent(href: string): DispatcherLike;
}
export declare function withProxyRing(fallback: DispatcherLike | (() => DispatcherLike | undefined), options: ProxyRingOptions): ProxyRingHandle;
