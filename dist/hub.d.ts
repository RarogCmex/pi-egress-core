import type { DispatcherLike, UndiciModuleLike } from "./undici.js";
export declare const HUB_SYMBOL: unique symbol;
export declare const HUB_PRIORITIES: {
    readonly SPECIALIZED_PROVIDER: 100;
    readonly TRANSPORT_WRAPPER: 50;
    readonly EGRESS_ROUTE: 10;
    readonly GLOBAL_DEFAULT: 1;
};
export interface HubRouteEntry {
    id: string;
    origin: string;
    priority: number;
    target: DispatcherLike;
    meta?: Record<string, unknown>;
}
export type HubRouteInfo = Readonly<Omit<HubRouteEntry, "target">>;
export interface DispatcherHub {
    readonly version: 1;
    register(entry: HubRouteEntry): void;
    unregister(id: string): boolean;
    ensureInstalled(undici: UndiciModuleLike): boolean;
    listRoutes(): ReadonlyArray<HubRouteInfo>;
    getFallback(): DispatcherLike | undefined;
}
export interface ResetHubOptions {
    undici?: UndiciModuleLike;
    fallback?: DispatcherLike;
    globalObject?: Record<PropertyKey, unknown>;
}
export declare function getOrCreateDispatcherHub(globalObject?: Record<PropertyKey, unknown>): DispatcherHub;
export declare function resetHubForTests(options?: ResetHubOptions): void;
