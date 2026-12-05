import { normalizeOrigin } from "./host.js";
import type { ManagedDispatcher } from "./transport-retry.js";
import type { DispatcherLike } from "./undici.js";

export const DEFAULT_REQUEST_HEADERS_TIMEOUT_MS = 20_000;
export const DEFAULT_REQUEST_BODY_TIMEOUT_MS = 60_000;
export const DEFAULT_TIMEOUT_CODE_PREFIX = "PI_EGRESS";

const REQUEST_TIMEOUT_CODE_RE = /^PI_[A-Z0-9_]+_(?:HEADERS|BODY)_TIMEOUT$/;
const REQUEST_TIMEOUT_MESSAGE_RE = /headers?\s+timeout|body\s+timeout|request\s+timeout/i;
const TIMEOUT_MARKER = Symbol.for("pi.egress.request_timeout.v1");

export function extractModelIdFromRequestBody(body: unknown): string | undefined {
  let text: string | undefined;
  if (typeof body === "string") {
    text = body;
  } else if (ArrayBuffer.isView(body)) {
    text = new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  } else if (body instanceof ArrayBuffer) {
    text = new TextDecoder().decode(new Uint8Array(body));
  }
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { model?: unknown };
    if (typeof parsed.model === "string") {
      const trimmed = parsed.model.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
  } catch {
    // non-JSON body
  }
  return undefined;
}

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
  extractModelId?: (opts: { body?: unknown; path?: unknown; origin?: unknown }) => string | undefined;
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

function normalizeCodePrefix(prefix: string | undefined): string {
  const cleaned = prefix?.trim().replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
  return cleaned || DEFAULT_TIMEOUT_CODE_PREFIX;
}

function resolveTimeoutCode(kind: "headers" | "body", config: RequestTimeoutsConfig): string {
  if (kind === "headers" && config.headersTimeoutCode) return config.headersTimeoutCode;
  if (kind === "body" && config.bodyTimeoutCode) return config.bodyTimeoutCode;
  const prefix = normalizeCodePrefix(config.codePrefix);
  return kind === "headers" ? `${prefix}_HEADERS_TIMEOUT` : `${prefix}_BODY_TIMEOUT`;
}

function buildSyntheticTimeoutError(
  kind: "headers" | "body",
  ms: number,
  code: string,
  metadata: { modelId?: string; origin?: string },
): RequestTimeoutError {
  const label = kind === "headers" ? "Headers" : "Body";
  const err = new Error(`${label} timeout after ${ms} ms (${code})`) as RequestTimeoutError;
  err.code = code;
  err.timeoutKind = kind;
  err.timeoutMs = ms;
  if (metadata.modelId) err.modelId = metadata.modelId;
  if (metadata.origin) err.origin = metadata.origin;
  Object.defineProperty(err, TIMEOUT_MARKER, { value: true, enumerable: false });
  return err;
}

export function isRequestTimeoutError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const record = err as {
    [TIMEOUT_MARKER]?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (record[TIMEOUT_MARKER] === true) return true;
  if (typeof record.code === "string") {
    if (record.code === "UND_ERR_HEADERS_TIMEOUT" || record.code === "UND_ERR_BODY_TIMEOUT") {
      return true;
    }
    if (REQUEST_TIMEOUT_CODE_RE.test(record.code)) {
      return true;
    }
  }
  if (typeof record.message === "string" && REQUEST_TIMEOUT_MESSAGE_RE.test(record.message)) {
    return true;
  }
  if (record.cause && isRequestTimeoutError(record.cause, depth + 1)) {
    return true;
  }
  if (Array.isArray(record.errors) && record.errors.some((e) => isRequestTimeoutError(e, depth + 1))) {
    return true;
  }
  return false;
}

interface AbortableConn {
  abort?: (reason?: unknown) => void;
}

function callHandler(
  real: Record<string, unknown> | null,
  name: string,
  args: unknown[],
): unknown {
  const fn = real?.[name];
  if (typeof fn !== "function") return undefined;
  return (fn as (...a: unknown[]) => unknown).apply(real, args);
}

export function withRequestTimeouts(
  target: DispatcherLike,
  config: RequestTimeoutsConfig,
): ManagedDispatcher {
  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const real = (handler && typeof handler === "object" ? handler : null) as Record<string, unknown> | null;
      const record = (opts && typeof opts === "object" ? opts : {}) as Record<string, unknown>;
      const origin = normalizeOrigin(record.origin);
      const modelId = config.extractModelId
        ? config.extractModelId({ body: record.body, path: record.path, origin: record.origin })
        : extractModelIdFromRequestBody(record.body);

      let conn: AbortableConn | null = null;
      let headersTimer: ReturnType<typeof setTimeout> | undefined;
      let bodyTimer: ReturnType<typeof setTimeout> | undefined;
      let fired = false;
      let settled = false;

      const clearTimers = (): void => {
        if (headersTimer !== undefined) {
          clearTimeout(headersTimer);
          headersTimer = undefined;
        }
        if (bodyTimer !== undefined) {
          clearTimeout(bodyTimer);
          bodyTimer = undefined;
        }
      };

      const finish = (): void => {
        settled = true;
        clearTimers();
      };

      const armBodyTimer = (): void => {
        if (bodyTimer !== undefined) {
          clearTimeout(bodyTimer);
          bodyTimer = undefined;
        }
        if (config.bodyTimeoutMs > 0 && Number.isFinite(config.bodyTimeoutMs)) {
          bodyTimer = setTimeout(() => fire("body"), config.bodyTimeoutMs);
          bodyTimer.unref?.();
        }
      };

      const fire = (kind: "headers" | "body"): void => {
        if (settled || fired) return;
        fired = true;
        clearTimers();
        const ms = kind === "headers" ? config.headersTimeoutMs : config.bodyTimeoutMs;
        const code = resolveTimeoutCode(kind, config);
        const err = buildSyntheticTimeoutError(kind, ms, code, { modelId, origin });
        try {
          config.onTimeout?.({ kind, timeoutMs: ms, code, modelId, origin, error: err });
        } catch {
          // timeout observer must not prevent error delivery
        }
        try {
          conn?.abort?.(err);
        } catch {
          // abort is best effort
        }
        if (typeof real?.onResponseError === "function") {
          callHandler(real, "onResponseError", [conn, err]);
        } else if (typeof real?.onError === "function") {
          callHandler(real, "onError", [err]);
        }
      };

      const wrap = {
        onRequestStart(c: unknown, context: unknown) {
          conn = (c ?? null) as AbortableConn | null;
          if (settled || fired) {
            try {
              conn?.abort?.();
            } catch {
              // best effort
            }
            return undefined;
          }
          return callHandler(real, "onRequestStart", [c, context]);
        },
        onBodySent(chunk: unknown) {
          return callHandler(real, "onBodySent", [chunk]);
        },
        onRequestSent() {
          return callHandler(real, "onRequestSent", []);
        },
        onResponseStarted() {
          if (settled || fired) return;
          callHandler(real, "onResponseStarted", []);
        },
        onResponseStart(c: unknown, status: number, headers: unknown, statusMessage: unknown) {
          if (settled || fired) return;
          if (headersTimer !== undefined) {
            clearTimeout(headersTimer);
            headersTimer = undefined;
          }
          armBodyTimer();
          return callHandler(real, "onResponseStart", [c, status, headers, statusMessage]);
        },
        onResponseData(...args: unknown[]) {
          if (settled || fired) return;
          armBodyTimer();
          return callHandler(real, "onResponseData", args);
        },
        onResponseEnd(...args: unknown[]) {
          if (settled || fired) return;
          finish();
          return callHandler(real, "onResponseEnd", args);
        },
        onResponseError(c: unknown, err: unknown) {
          if (settled) return;
          if (fired) {
            finish();
            return;
          }
          finish();
          return callHandler(real, "onResponseError", [c, err]);
        },
        onError(err: unknown) {
          if (settled) return;
          if (fired) {
            finish();
            return;
          }
          finish();
          return callHandler(real, "onError", [err]);
        },
        onRequestUpgrade(c: unknown, status: number, headers: unknown, socket: unknown) {
          if (settled || fired) return;
          finish();
          return callHandler(real, "onRequestUpgrade", [c, status, headers, socket]);
        },
      };

      if (config.headersTimeoutMs > 0 && Number.isFinite(config.headersTimeoutMs)) {
        headersTimer = setTimeout(() => fire("headers"), config.headersTimeoutMs);
        headersTimer.unref?.();
      }
      try {
        return target.dispatch(opts, wrap);
      } catch (err) {
        finish();
        throw err;
      }
    },
    close(): Promise<void> {
      return Promise.resolve(target.close?.());
    },
    destroy(): Promise<void> {
      return Promise.resolve(target.destroy?.());
    },
  };
}
