import type { DispatcherLike } from "./undici.js";

export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener?(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

export function toAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(reason !== undefined ? String(reason) : "The operation was aborted");
  err.name = "AbortError";
  (err as NodeJS.ErrnoException).code = "ABORT_ERR";
  return err;
}

export function headersToRecord(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: unknown, value: unknown): void => {
    if (typeof key !== "string") return;
    const lower = key.toLowerCase();
    if (typeof value === "string") {
      out[lower] = value;
    } else if (Array.isArray(value)) {
      const parts = value.filter((v): v is string => typeof v === "string");
      if (parts.length > 0) out[lower] = parts.join(", ");
    }
  };
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      put(headers[i], headers[i + 1]);
    }
  } else if (headers && typeof headers === "object") {
    const entriesFn = (headers as { entries?: unknown }).entries;
    if (typeof entriesFn === "function") {
      for (const [key, value] of (entriesFn as () => Iterable<[unknown, unknown]>).call(headers)) {
        put(key, value);
      }
    } else {
      for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        put(key, value);
      }
    }
  }
  return out;
}

function chunkToBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  if (typeof chunk === "string") {
    return new TextEncoder().encode(chunk);
  }
  return new TextEncoder().encode(String(chunk));
}

export async function bufferRequestBody(body: unknown, signal?: AbortSignalLike): Promise<unknown> {
  if (signal?.aborted) {
    throw toAbortError(signal.reason);
  }
  if (body === undefined || body === null) return body;
  if (typeof body === "string" || ArrayBuffer.isView(body)) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);

  const getIter = (body as { [Symbol.asyncIterator]?: () => AsyncIterator<unknown> })[Symbol.asyncIterator];
  if (typeof getIter !== "function") return body;

  const iterator = getIter.call(body);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let removeAbort: (() => void) | undefined;

  const abortPromise =
    signal && typeof signal.addEventListener === "function"
      ? new Promise<never>((_, reject) => {
          const onAbort = (): void => {
            void Promise.resolve(iterator.return?.()).catch(() => {});
            reject(toAbortError(signal.reason));
          };
          signal.addEventListener!("abort", onAbort, { once: true });
          removeAbort = () => signal.removeEventListener?.("abort", onAbort);
        })
      : undefined;

  try {
    for (;;) {
      if (signal?.aborted) {
        void Promise.resolve(iterator.return?.()).catch(() => {});
        throw toAbortError(signal.reason);
      }
      const nextPromise = iterator.next();
      const step = abortPromise ? await Promise.race([nextPromise, abortPromise]) : await nextPromise;
      if (step.done) break;
      const bytes = chunkToBytes(step.value);
      chunks.push(bytes);
      total += bytes.length;
    }
  } finally {
    removeAbort?.();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export const RETRYABLE_STATUSES: readonly number[] = Object.freeze([429, 500, 502, 503, 504]);

const DEFAULT_RETRY_METHODS: readonly string[] = Object.freeze([
  "GET",
  "HEAD",
  "OPTIONS",
  "PUT",
  "DELETE",
  "TRACE",
  "QUERY",
  "POST",
]);

export interface TransportRetryConfig {
  maxRetries: number;
  maxServerRetries?: number;
  minDelayMs: number;
  maxDelayMs: number;
  backoff?: "exponential" | "fixed";
  statusCodes?: readonly number[];
  methods?: readonly string[];
  now?: () => number;
  onRetryScheduled?: (info: { attempt: number; status: number; delayMs: number }) => void;
}

export interface RetryDecisionContext {
  state: { counter: number };
}

export interface RetryDelayConfig {
  minDelayMs: number;
  maxDelayMs: number;
  backoff?: "exponential" | "fixed";
}

export function resolveRetryDelayMs(
  headers: Record<string, string>,
  attempt: number,
  config: RetryDelayConfig,
  now: number = Date.now(),
): number {
  let fromHeader: number | undefined;
  const ms = headers["retry-after-ms"];
  if (ms !== undefined) {
    const value = Number.parseFloat(ms);
    if (Number.isFinite(value)) fromHeader = value;
  }
  if (fromHeader === undefined) {
    const raw = headers["retry-after"];
    if (raw !== undefined) {
      const seconds = Number.parseFloat(raw);
      if (!Number.isNaN(seconds)) fromHeader = seconds * 1000;
      else {
        const date = Date.parse(raw);
        if (!Number.isNaN(date)) fromHeader = date - now;
      }
    }
  }
  const baseDelay =
    config.backoff === "fixed"
      ? config.minDelayMs
      : Math.min(config.minDelayMs * 2 ** Math.max(0, attempt - 1), config.maxDelayMs);
  const candidate = Math.max(fromHeader ?? baseDelay, baseDelay, config.minDelayMs);
  return Math.min(candidate, config.maxDelayMs);
}

export function makeRetryFunction(
  config: TransportRetryConfig,
): (
  err: unknown,
  context: RetryDecisionContext,
  callback: (err?: unknown) => void,
) => ReturnType<typeof setTimeout> | undefined {
  const statuses = config.statusCodes ?? RETRYABLE_STATUSES;
  const serverBudget = config.maxServerRetries ?? config.maxRetries;
  return function retry(
    err: unknown,
    context: RetryDecisionContext,
    callback: (err?: unknown) => void,
  ): ReturnType<typeof setTimeout> | undefined {
    const statusCode = (err as { statusCode?: unknown } | undefined)?.statusCode;
    const isRetryableStatus = typeof statusCode === "number" && statuses.includes(statusCode);
    const budget = typeof statusCode === "number" && statusCode >= 500 ? serverBudget : config.maxRetries;
    if (!isRetryableStatus || context.state.counter > budget) {
      callback(err);
      return undefined;
    }
    const headers = headersToRecord((err as { headers?: unknown })?.headers);
    const delayMs = resolveRetryDelayMs(headers, context.state.counter, config, (config.now ?? Date.now)());
    config.onRetryScheduled?.({ attempt: context.state.counter, status: statusCode, delayMs });
    return setTimeout(() => callback(null), delayMs);
  };
}

export function buildRetryAgentOptions(config: TransportRetryConfig): Record<string, unknown> {
  return {
    maxRetries: Math.max(config.maxRetries, config.maxServerRetries ?? 0),
    statusCodes: [...(config.statusCodes ?? RETRYABLE_STATUSES)],
    throwOnError: false,
    methods: [...(config.methods ?? DEFAULT_RETRY_METHODS)],
    retry: makeRetryFunction(config),
  };
}

export interface RetryTargetDeps {
  createRetryAgent?: (agent: DispatcherLike, retryOptions: Record<string, unknown>) => DispatcherLike;
  RetryAgent?: new (agent: DispatcherLike, retryOptions: Record<string, unknown>) => DispatcherLike;
}

export interface ManagedDispatcher extends DispatcherLike {
  close(): Promise<void>;
  destroy(): Promise<void>;
}

function deliverErrorToHandler(handler: unknown, err: unknown): void {
  if (!handler || typeof handler !== "object") return;
  const h = handler as Record<string, unknown>;
  try {
    if (typeof h.onResponseError === "function") {
      (h.onResponseError as (c: unknown, e: unknown) => void).call(h, null, err);
    } else if (typeof h.onError === "function") {
      (h.onError as (e: unknown) => void).call(h, err);
    }
  } catch {
    // handler error delivery must not crash caller
  }
}

function bindSignalToHandler(handler: unknown, signal: AbortSignalLike): unknown {
  if (!handler || typeof handler !== "object" || typeof signal.addEventListener !== "function") {
    return handler;
  }
  const real = handler as Record<string, unknown>;
  let activeController: { abort?: (reason?: unknown) => void } | null = null;
  let cleaned = false;
  const onAbort = (): void => {
    cleaned = true;
    activeController?.abort?.(signal.reason);
  };
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener?.("abort", onAbort);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  return {
    onRequestStart(controller: unknown, context: unknown) {
      activeController = controller as { abort?: (reason?: unknown) => void } | null;
      if (signal.aborted) {
        cleanup();
        activeController?.abort?.(signal.reason);
      }
      if (typeof real.onRequestStart === "function") {
        return (real.onRequestStart as (...a: unknown[]) => unknown).call(real, controller, context);
      }
      return undefined;
    },
    onRequestUpgrade(controller: unknown, status: unknown, headers: unknown, socket: unknown) {
      cleanup();
      if (typeof real.onRequestUpgrade === "function") {
        return (real.onRequestUpgrade as (...a: unknown[]) => unknown).call(real, controller, status, headers, socket);
      }
      return undefined;
    },
    onResponseStart(controller: unknown, status: unknown, headers: unknown, statusMessage: unknown) {
      if (typeof real.onResponseStart === "function") {
        return (real.onResponseStart as (...a: unknown[]) => unknown).call(real, controller, status, headers, statusMessage);
      }
      return undefined;
    },
    onResponseData(controller: unknown, chunk: unknown) {
      if (typeof real.onResponseData === "function") {
        return (real.onResponseData as (...a: unknown[]) => unknown).call(real, controller, chunk);
      }
      return undefined;
    },
    onResponseEnd(...args: unknown[]) {
      cleanup();
      if (typeof real.onResponseEnd === "function") {
        return (real.onResponseEnd as (...a: unknown[]) => unknown).apply(real, args);
      }
      return undefined;
    },
    onResponseError(controller: unknown, err: unknown) {
      cleanup();
      if (typeof real.onResponseError === "function") {
        return (real.onResponseError as (...a: unknown[]) => unknown).call(real, controller, err);
      }
      return undefined;
    },
    onBodySent(chunk: unknown) {
      if (typeof real.onBodySent === "function") {
        return (real.onBodySent as (...a: unknown[]) => unknown).call(real, chunk);
      }
      return undefined;
    },
    onRequestSent() {
      if (typeof real.onRequestSent === "function") {
        return (real.onRequestSent as () => unknown).call(real);
      }
      return undefined;
    },
  };
}

export function withTransparentRetry(
  target: DispatcherLike,
  config: TransportRetryConfig,
  deps: RetryTargetDeps,
): ManagedDispatcher {
  const retryOptions = buildRetryAgentOptions(config);
  const retryAgent = deps.createRetryAgent
    ? deps.createRetryAgent(target, retryOptions)
    : deps.RetryAgent
      ? new deps.RetryAgent(target, retryOptions)
      : (() => {
          throw new TypeError("withTransparentRetry requires deps.createRetryAgent or deps.RetryAgent");
        })();

  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const record = (opts && typeof opts === "object" ? opts : {}) as Record<string, unknown>;
      const signal = record.signal as AbortSignalLike | undefined;
      if (signal?.aborted) {
        deliverErrorToHandler(handler, toAbortError(signal.reason));
        return true;
      }
      bufferRequestBody(record.body, signal)
        .then((buffered) => {
          if (signal?.aborted) {
            deliverErrorToHandler(handler, toAbortError(signal.reason));
            return;
          }
          const boundHandler = signal ? bindSignalToHandler(handler, signal) : handler;
          retryAgent.dispatch({ ...record, body: buffered }, boundHandler);
        })
        .catch((err) => {
          deliverErrorToHandler(handler, err);
        });
      return true;
    },
    close(): Promise<void> {
      return Promise.resolve(retryAgent.close?.());
    },
    destroy(): Promise<void> {
      return Promise.resolve(retryAgent.destroy?.());
    },
  };
}
