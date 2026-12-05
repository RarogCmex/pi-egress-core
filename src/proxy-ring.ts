import { normalizeOrigin } from "./host.js";
import { PROXY_QUARANTINE_MS, type ProxyPick, type ProxyRotator } from "./proxy-pool.js";
import { maskProxy, parseProxyUrl, redactProxyCredentials } from "./proxy-url.js";
import { extractModelIdFromRequestBody, isRequestTimeoutError } from "./request-timeouts.js";
import {
  bufferRequestBody,
  toAbortError,
  type AbortSignalLike,
  type ManagedDispatcher,
} from "./transport-retry.js";
import type { DispatcherLike, UndiciModuleLike } from "./undici.js";

const PROXY_TUNNEL_REJECTED_RE = /Proxy response \(\d{3}\) !== 200 when HTTP Tunneling/;
const SOCKS5_HANDSHAKE_TIMEOUT_RE = /^SOCKS5 (?:connection|authentication) timeout$/;

export const CONNECT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "EPROXYAUTH",
  "ESOCKS5UNSUPPORTED",
]);

export function isConnectClassError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const record = err as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (typeof record.code === "string") {
    if (CONNECT_ERROR_CODES.has(record.code)) return true;
    if (record.code.startsWith("UND_ERR_SOCKS5")) return true;
  }
  if (typeof record.message === "string") {
    if (PROXY_TUNNEL_REJECTED_RE.test(record.message)) return true;
    if (SOCKS5_HANDSHAKE_TIMEOUT_RE.test(record.message)) return true;
  }
  if (record.cause && isConnectClassError(record.cause, depth + 1)) return true;
  if (Array.isArray(record.errors) && record.errors.some((e) => isConnectClassError(e, depth + 1))) return true;
  return false;
}

export function hasSocks5Support(undici: Partial<UndiciModuleLike> | undefined): boolean {
  return typeof undici?.Socks5ProxyAgent === "function";
}

export function normalizeProxyHref(href: string): string {
  const parsed = parseProxyUrl(href);
  if (parsed.href) return parsed.href;
  return href.replace(/^socks5h:\/\//i, "socks5://").replace(/^socks:\/\//i, "socks5://");
}

export function describeEndpointFailure(display: string, cause: unknown): string {
  const safeDisplay = maskProxy(display);
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const rawDetail = code ?? (cause instanceof Error ? cause.message : String(cause));
  const detail = redactProxyCredentials(rawDetail);
  return `Proxy endpoint ${safeDisplay} unreachable (${detail})`;
}

export function createBareProxyAgent(undici: UndiciModuleLike, href: string): DispatcherLike {
  const parsed = parseProxyUrl(href);
  if (!parsed.url || !parsed.href || !parsed.display) {
    const err = new Error(redactProxyCredentials(parsed.error ?? "Invalid proxy URL")) as NodeJS.ErrnoException;
    err.code = "EPROXYINVALID";
    throw err;
  }
  if (parsed.url.protocol === "socks5:" && !hasSocks5Support(undici)) {
    const err = new Error(
      `SOCKS5 proxy ${parsed.display} is not supported: installed undici lacks Socks5ProxyAgent`,
    ) as NodeJS.ErrnoException;
    err.code = "ESOCKS5UNSUPPORTED";
    throw err;
  }
  if (typeof undici.ProxyAgent === "function") {
    return new undici.ProxyAgent(parsed.href);
  }
  if (parsed.url.protocol === "socks5:" && typeof undici.Socks5ProxyAgent === "function") {
    return new undici.Socks5ProxyAgent(parsed.href);
  }
  const err = new Error(`Proxy ${parsed.display} cannot be created: undici lacks ProxyAgent`) as NodeJS.ErrnoException;
  err.code = "EPROXYUNSUPPORTED";
  throw err;
}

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
  extractModelId?: (opts: { body?: unknown; path?: unknown; origin?: unknown }) => string | undefined;
  emptyPoolMessage?: string;
  onPinSwitch?: (info: { from?: string; to: string }) => void;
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

interface RingEntry {
  bare: DispatcherLike;
  stacked: DispatcherLike;
}

const ringWrappedHandlers = new WeakSet<object>();

function deliverHandlerError(handler: unknown, err: unknown): void {
  if (!handler || typeof handler !== "object") return;
  const h = handler as Record<string, unknown>;
  try {
    if (typeof h.onResponseError === "function") {
      (h.onResponseError as (c: unknown, e: unknown) => void).call(h, null, err);
    } else if (typeof h.onError === "function") {
      (h.onError as (e: unknown) => void).call(h, err);
    }
  } catch {
    // error delivery must not crash ring
  }
}

function deliverRingBlocked(handler: unknown, message?: string): void {
  const err = new Error(
    message ?? "Proxy pool is empty and directFallback is disabled (refusing to expose origin IP)",
  ) as NodeJS.ErrnoException;
  err.code = "ENOPROXY";
  deliverHandlerError(handler, err);
}

function hookAbortRelease(signal: AbortSignalLike | undefined, settle: () => boolean): (() => void) | undefined {
  if (!signal || typeof signal.addEventListener !== "function" || typeof signal.aborted !== "boolean") {
    return undefined;
  }
  if (signal.aborted) {
    settle();
    return undefined;
  }
  const onAbort = (): void => {
    settle();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener?.("abort", onAbort);
}

function closeBareAgent(agent: DispatcherLike): void {
  try {
    if (typeof agent.destroy === "function") {
      void Promise.resolve(agent.destroy()).catch(() => {});
    } else if (typeof agent.close === "function") {
      void Promise.resolve(agent.close()).catch(() => {});
    }
  } catch {
    // best effort keep-alive pool teardown
  }
}

export function withProxyRing(
  fallback: DispatcherLike | (() => DispatcherLike | undefined),
  options: ProxyRingOptions,
): ProxyRingHandle {
  if (!options.createBareAgent && !options.undici) {
    throw new TypeError("withProxyRing requires either options.createBareAgent or options.undici");
  }

  const entries = new Map<string, RingEntry>();
  let lastPinDisplay: string | undefined;
  const nowFn = (): number => (options.now ?? Date.now)();

  const buildBare = (href: string): DispatcherLike => {
    const normalized = normalizeProxyHref(href);
    if (options.createBareAgent) return options.createBareAgent(normalized);
    return createBareProxyAgent(options.undici!, normalized);
  };

  const entryFor = (href: string): RingEntry => {
    let entry = entries.get(href);
    if (!entry) {
      const bare = buildBare(href);
      const stacked = options.stackInnerLayers ? options.stackInnerLayers(bare, href) : bare;
      entry = { bare, stacked };
      entries.set(href, entry);
    }
    return entry;
  };

  const reconcile = (pool: string[]): void => {
    if (entries.size === 0) return;
    const poolSet = new Set(pool);
    for (const [href, entry] of [...entries]) {
      if (poolSet.has(href)) continue;
      entries.delete(href);
      if (options.closeAgent) {
        try {
          options.closeAgent(href, entry.bare);
        } catch {
          // best effort
        }
      } else {
        closeBareAgent(entry.bare);
      }
    }
  };

  const isRotationEnabled = (): boolean => {
    if (typeof options.rotationEnabled === "function") return options.rotationEnabled();
    return options.rotationEnabled ?? true;
  };

  const isDirectFallbackEnabled = (): boolean => {
    if (options.directFallbackEnabled) return options.directFallbackEnabled();
    return options.directFallback ?? false;
  };

  const resolveOrigin = (record: Record<string, unknown>): string | undefined => {
    return options.origin ?? normalizeOrigin(record.origin);
  };

  const recordQuarantine = (
    href: string,
    display: string,
    err: unknown,
    origin: string | undefined,
    at: number,
  ): Error => {
    options.rotator.markConnectFailed(href, at);
    const cooldownMs = Math.max(options.rotator.cooldownLeft(href, at), PROXY_QUARANTINE_MS);
    const message = describeEndpointFailure(display, err);
    const rawCode = (err as NodeJS.ErrnoException | undefined)?.code;
    const detail = redactProxyCredentials(rawCode ?? (err instanceof Error ? err.message : String(err)));
    options.onQuarantine?.({
      display,
      origin,
      cooldownMs,
      detail,
      message,
    });
    const wrapped = new Error(message) as NodeJS.ErrnoException & { cause?: unknown };
    wrapped.cause = err;
    if (rawCode !== undefined) wrapped.code = rawCode;
    return wrapped;
  };

  const noteRingError = (
    href: string,
    display: string,
    err: unknown,
    origin: string | undefined,
    modelId: string | undefined,
  ): unknown => {
    const at = nowFn();
    if (isRequestTimeoutError(err)) {
      if (modelId) {
        const left = options.rotator.noteRequestTimeout(modelId, href, at);
        if (left > 0) {
          options.onRouteTimeout?.({ display, origin, modelId, cooldownLeftMs: left });
        }
      }
      return err;
    }
    if (!isConnectClassError(err)) return err;
    return recordQuarantine(href, display, err, origin, at);
  };

  const wrapRingHandler = (
    handler: unknown,
    href: string,
    display: string,
    origin: string | undefined,
    startedAt: number,
    settle: () => boolean,
    modelId: string | undefined,
  ): unknown => {
    if (!handler || typeof handler !== "object") return handler;
    const h = handler as Record<string, unknown>;
    const hasModern = typeof h.onResponseStart === "function" || typeof h.onResponseError === "function";
    const hasLegacy = typeof h.onResponse === "function" || typeof h.onError === "function";
    if (!hasModern && !hasLegacy) return handler;
    if (ringWrappedHandlers.has(h)) return handler;

    const onSuccessStart = (): void => {
      if (!settle()) return;
      const at = nowFn();
      const latencyMs = Math.max(0, at - startedAt);
      options.rotator.markOk(href, latencyMs, at);
      if (modelId) options.rotator.clearRequestTimeout(modelId, href, at);
    };

    const onError = (err: unknown): unknown => {
      if (!settle()) return err;
      return noteRingError(href, display, err, origin, modelId);
    };

    if (typeof h.onResponseStart === "function") {
      const original = h.onResponseStart as (...args: unknown[]) => unknown;
      h.onResponseStart = function (controller: unknown, status: number, headers: unknown, statusMessage: unknown) {
        onSuccessStart();
        return original.call(this, controller, status, headers, statusMessage);
      };
    }
    if (typeof h.onResponseError === "function") {
      const original = h.onResponseError as (...args: unknown[]) => unknown;
      h.onResponseError = function (controller: unknown, err: unknown) {
        return original.call(this, controller, onError(err));
      };
    }
    if (typeof h.onResponse === "function") {
      const original = h.onResponse as (...args: unknown[]) => unknown;
      h.onResponse = function (status: number, headers: unknown, ...rest: unknown[]) {
        onSuccessStart();
        return original.call(this, status, headers, ...rest);
      };
    }
    if (typeof h.onError === "function") {
      const original = h.onError as (...args: unknown[]) => unknown;
      h.onError = function (err: unknown) {
        return original.call(this, onError(err));
      };
    }

    ringWrappedHandlers.add(h);
    return h;
  };

  const runLifecycle = async (method: "close" | "destroy"): Promise<void> => {
    const jobs: Array<Promise<void>> = [];
    const shouldCloseFallback = options.closeFallback ?? typeof fallback !== "function";
    if (shouldCloseFallback) {
      const fb = typeof fallback === "function" ? fallback() : fallback;
      const fn = fb?.[method];
      if (typeof fn === "function") {
        jobs.push(Promise.resolve(fn.call(fb)).catch(() => {}));
      }
    }
    for (const entry of entries.values()) {
      const fn = entry.bare[method];
      if (typeof fn === "function") {
        jobs.push(Promise.resolve(fn.call(entry.bare)).catch(() => {}));
      }
    }
    entries.clear();
    await Promise.all(jobs);
  };

  return {
    dispatch(opts: unknown, handler: unknown): boolean {
      const record = (opts && typeof opts === "object" ? opts : {}) as Record<string, unknown>;
      const signal = record.signal as AbortSignalLike | undefined;
      if (signal?.aborted) {
        deliverHandlerError(handler, toAbortError(signal.reason));
        return true;
      }

      bufferRequestBody(record.body, signal)
        .then((body) => {
          if (signal?.aborted) {
            deliverHandlerError(handler, toAbortError(signal.reason));
            return;
          }
          const origin = resolveOrigin(record);
          const modelId = options.extractModelId
            ? options.extractModelId({ body, path: record.path, origin: record.origin })
            : extractModelIdFromRequestBody(body);

          let pick: ProxyPick;
          let href: string | undefined;
          try {
            const pool = options.getPoolHrefs();
            options.rotator.setPool(pool);
            reconcile(pool);
            pick = options.rotator.pick(nowFn(), {
              rotationEnabled: isRotationEnabled(),
              modelId,
            });
            if (pick.kind === "proxy") href = pick.href;
          } catch {
            pick = { kind: "direct" };
          }

          if (pick.kind !== "proxy" || !href) {
            const allowed = isDirectFallbackEnabled();
            options.onDirectFallback?.(allowed);
            if (allowed) {
              const fb = typeof fallback === "function" ? fallback() : fallback;
              if (fb) {
                fb.dispatch({ ...record, body }, handler);
                return;
              }
            }
            deliverRingBlocked(handler, options.emptyPoolMessage);
            return;
          }

          const display = maskProxy(href);
          if (lastPinDisplay !== undefined && lastPinDisplay !== display) {
            options.onPinSwitch?.({ from: lastPinDisplay, to: display });
          }
          lastPinDisplay = display;

          const startedAt = nowFn();
          let entry: RingEntry;
          try {
            entry = entryFor(href);
          } catch (err) {
            const wrapped = recordQuarantine(href, display, err, origin, startedAt);
            deliverHandlerError(handler, wrapped);
            return;
          }

          let settled = false;
          let removeAbortListener: (() => void) | undefined;
          const settle = (): boolean => {
            if (settled) return false;
            settled = true;
            options.rotator.releaseInFlight(href!);
            removeAbortListener?.();
            return true;
          };

          const wrapped = wrapRingHandler(handler, href, display, origin, startedAt, settle, modelId);
          options.rotator.noteInFlight(href);
          removeAbortListener = hookAbortRelease(signal, settle);
          try {
            entry.stacked.dispatch({ ...record, body }, wrapped);
          } catch (err) {
            if (settle()) {
              deliverHandlerError(handler, noteRingError(href, display, err, origin, modelId));
            }
          }
        })
        .catch((err) => {
          deliverHandlerError(handler, err);
        });
      return true;
    },
    getPinAgent(): DispatcherLike | undefined {
      const pool = options.getPoolHrefs();
      options.rotator.setPool(pool);
      reconcile(pool);
      const pin = options.rotator.effectivePin();
      if (!pin) return undefined;
      return entryFor(pin).bare;
    },
    getEndpointAgent(href: string): DispatcherLike {
      return entryFor(href).bare;
    },
    close(): Promise<void> {
      return runLifecycle("close");
    },
    destroy(): Promise<void> {
      return runLifecycle("destroy");
    },
  };
}
