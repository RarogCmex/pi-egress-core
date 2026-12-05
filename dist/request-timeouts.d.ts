import type { ManagedDispatcher } from "./transport-retry.js";
import type { DispatcherLike } from "./undici.js";
export declare const DEFAULT_REQUEST_HEADERS_TIMEOUT_MS = 20000;
export declare const DEFAULT_REQUEST_BODY_TIMEOUT_MS = 60000;
export declare const DEFAULT_TIMEOUT_CODE_PREFIX = "PI_EGRESS";
export declare function extractModelIdFromRequestBody(body: unknown): string | undefined;
export interface RequestTimeoutEvent {
    kind: "headers" | "body";
    timeoutMs: number;
    code: string;
    modelId?: string;
    origin?: string;
    error: Error;
}
export interface RequestTimeoutsConfig {
    headersTimeoutMs: number;
    bodyTimeoutMs: number;
    codePrefix?: string;
    headersTimeoutCode?: string;
    bodyTimeoutCode?: string;
    extractModelId?: (opts: {
        body?: unknown;
        path?: unknown;
        origin?: unknown;
    }) => string | undefined;
    onTimeout?: (event: RequestTimeoutEvent) => void;
}
export interface RequestTimeoutError extends Error {
    code: string;
    timeoutKind: "headers" | "body";
    timeoutMs: number;
    modelId?: string;
    origin?: string;
    cause?: unknown;
}
export declare function isRequestTimeoutError(err: unknown, depth?: number): boolean;
export declare function withRequestTimeouts(target: DispatcherLike, config: RequestTimeoutsConfig): ManagedDispatcher;
