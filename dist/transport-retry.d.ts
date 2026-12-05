import type { DispatcherLike } from "./undici.js";
export interface AbortSignalLike {
    readonly aborted: boolean;
    readonly reason?: unknown;
    addEventListener?(type: "abort", listener: () => void, options?: {
        once?: boolean;
    }): void;
    removeEventListener?(type: "abort", listener: () => void): void;
}
export declare function toAbortError(reason?: unknown): Error;
export declare function headersToRecord(headers: unknown): Record<string, string>;
export declare function bufferRequestBody(body: unknown, signal?: AbortSignalLike): Promise<unknown>;
export declare const RETRYABLE_STATUSES: readonly number[];
export interface TransportRetryConfig {
    maxRetries: number;
    maxServerRetries?: number;
    minDelayMs: number;
    maxDelayMs: number;
    backoff?: "exponential" | "fixed";
    statusCodes?: readonly number[];
    methods?: readonly string[];
    now?: () => number;
    onRetryScheduled?: (info: {
        attempt: number;
        status: number;
        delayMs: number;
    }) => void;
}
export interface RetryDecisionContext {
    state: {
        counter: number;
    };
}
export interface RetryDelayConfig {
    minDelayMs: number;
    maxDelayMs: number;
    backoff?: "exponential" | "fixed";
}
export declare function resolveRetryDelayMs(headers: Record<string, string>, attempt: number, config: RetryDelayConfig, now?: number): number;
export declare function makeRetryFunction(config: TransportRetryConfig): (err: unknown, context: RetryDecisionContext, callback: (err?: unknown) => void) => ReturnType<typeof setTimeout> | undefined;
export declare function buildRetryAgentOptions(config: TransportRetryConfig): Record<string, unknown>;
export interface RetryTargetDeps {
    createRetryAgent?: (agent: DispatcherLike, retryOptions: Record<string, unknown>) => DispatcherLike;
    RetryAgent?: new (agent: DispatcherLike, retryOptions: Record<string, unknown>) => DispatcherLike;
}
export interface ManagedDispatcher extends DispatcherLike {
    close(): Promise<void>;
    destroy(): Promise<void>;
}
export declare function withTransparentRetry(target: DispatcherLike, config: TransportRetryConfig, deps: RetryTargetDeps): ManagedDispatcher;
