export function toAbortError(reason) {
    if (reason instanceof Error)
        return reason;
    const err = new Error(reason !== undefined ? String(reason) : "The operation was aborted");
    err.name = "AbortError";
    err.code = "ABORT_ERR";
    return err;
}
export function headersToRecord(headers) {
    const out = {};
    const put = (key, value) => {
        if (typeof key !== "string")
            return;
        const lower = key.toLowerCase();
        if (typeof value === "string") {
            out[lower] = value;
        }
        else if (Array.isArray(value)) {
            const parts = value.filter((v) => typeof v === "string");
            if (parts.length > 0)
                out[lower] = parts.join(", ");
        }
    };
    if (Array.isArray(headers)) {
        for (let i = 0; i + 1 < headers.length; i += 2) {
            put(headers[i], headers[i + 1]);
        }
    }
    else if (headers && typeof headers === "object") {
        const entriesFn = headers.entries;
        if (typeof entriesFn === "function") {
            for (const [key, value] of entriesFn.call(headers)) {
                put(key, value);
            }
        }
        else {
            for (const [key, value] of Object.entries(headers)) {
                put(key, value);
            }
        }
    }
    return out;
}
function chunkToBytes(chunk) {
    if (chunk instanceof Uint8Array)
        return chunk;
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
export async function bufferRequestBody(body, signal) {
    if (signal?.aborted) {
        throw toAbortError(signal.reason);
    }
    if (body === undefined || body === null)
        return body;
    if (typeof body === "string" || ArrayBuffer.isView(body))
        return body;
    if (body instanceof ArrayBuffer)
        return new Uint8Array(body);
    const getIter = body[Symbol.asyncIterator];
    if (typeof getIter !== "function")
        return body;
    const iterator = getIter.call(body);
    const chunks = [];
    let total = 0;
    let removeAbort;
    const abortPromise = signal && typeof signal.addEventListener === "function"
        ? new Promise((_, reject) => {
            const onAbort = () => {
                void Promise.resolve(iterator.return?.()).catch(() => { });
                reject(toAbortError(signal.reason));
            };
            signal.addEventListener("abort", onAbort, { once: true });
            removeAbort = () => signal.removeEventListener?.("abort", onAbort);
        })
        : undefined;
    try {
        for (;;) {
            if (signal?.aborted) {
                void Promise.resolve(iterator.return?.()).catch(() => { });
                throw toAbortError(signal.reason);
            }
            const nextPromise = iterator.next();
            const step = abortPromise ? await Promise.race([nextPromise, abortPromise]) : await nextPromise;
            if (step.done)
                break;
            const bytes = chunkToBytes(step.value);
            chunks.push(bytes);
            total += bytes.length;
        }
    }
    finally {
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
export const RETRYABLE_STATUSES = Object.freeze([429, 500, 502, 503, 504]);
const DEFAULT_RETRY_METHODS = Object.freeze([
    "GET",
    "HEAD",
    "OPTIONS",
    "PUT",
    "DELETE",
    "TRACE",
    "QUERY",
    "POST",
]);
export function resolveRetryDelayMs(headers, attempt, config, now = Date.now()) {
    let fromHeader;
    const ms = headers["retry-after-ms"];
    if (ms !== undefined) {
        const value = Number.parseFloat(ms);
        if (Number.isFinite(value))
            fromHeader = value;
    }
    if (fromHeader === undefined) {
        const raw = headers["retry-after"];
        if (raw !== undefined) {
            const seconds = Number.parseFloat(raw);
            if (!Number.isNaN(seconds))
                fromHeader = seconds * 1000;
            else {
                const date = Date.parse(raw);
                if (!Number.isNaN(date))
                    fromHeader = date - now;
            }
        }
    }
    const baseDelay = config.backoff === "fixed"
        ? config.minDelayMs
        : Math.min(config.minDelayMs * 2 ** Math.max(0, attempt - 1), config.maxDelayMs);
    const candidate = Math.max(fromHeader ?? baseDelay, baseDelay, config.minDelayMs);
    return Math.min(candidate, config.maxDelayMs);
}
export function makeRetryFunction(config) {
    const statuses = config.statusCodes ?? RETRYABLE_STATUSES;
    const serverBudget = config.maxServerRetries ?? config.maxRetries;
    return function retry(err, context, callback) {
        const statusCode = err?.statusCode;
        const isRetryableStatus = typeof statusCode === "number" && statuses.includes(statusCode);
        const budget = typeof statusCode === "number" && statusCode >= 500 ? serverBudget : config.maxRetries;
        if (!isRetryableStatus || context.state.counter > budget) {
            callback(err);
            return undefined;
        }
        const headers = headersToRecord(err?.headers);
        const delayMs = resolveRetryDelayMs(headers, context.state.counter, config, (config.now ?? Date.now)());
        config.onRetryScheduled?.({ attempt: context.state.counter, status: statusCode, delayMs });
        return setTimeout(() => callback(null), delayMs);
    };
}
export function buildRetryAgentOptions(config) {
    return {
        maxRetries: Math.max(config.maxRetries, config.maxServerRetries ?? 0),
        statusCodes: [...(config.statusCodes ?? RETRYABLE_STATUSES)],
        throwOnError: false,
        methods: [...(config.methods ?? DEFAULT_RETRY_METHODS)],
        retry: makeRetryFunction(config),
    };
}
function deliverErrorToHandler(handler, err) {
    if (!handler || typeof handler !== "object")
        return;
    const h = handler;
    try {
        if (typeof h.onResponseError === "function") {
            h.onResponseError.call(h, null, err);
        }
        else if (typeof h.onError === "function") {
            h.onError.call(h, err);
        }
    }
    catch {
        // handler error delivery must not crash caller
    }
}
function bindSignalToHandler(handler, signal) {
    if (!handler || typeof handler !== "object" || typeof signal.addEventListener !== "function") {
        return handler;
    }
    const real = handler;
    let activeController = null;
    let cleaned = false;
    const onAbort = () => {
        cleaned = true;
        activeController?.abort?.(signal.reason);
    };
    const cleanup = () => {
        if (cleaned)
            return;
        cleaned = true;
        signal.removeEventListener?.("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    return {
        onRequestStart(controller, context) {
            activeController = controller;
            if (signal.aborted) {
                cleanup();
                activeController?.abort?.(signal.reason);
            }
            if (typeof real.onRequestStart === "function") {
                return real.onRequestStart.call(real, controller, context);
            }
            return undefined;
        },
        onRequestUpgrade(controller, status, headers, socket) {
            cleanup();
            if (typeof real.onRequestUpgrade === "function") {
                return real.onRequestUpgrade.call(real, controller, status, headers, socket);
            }
            return undefined;
        },
        onResponseStart(controller, status, headers, statusMessage) {
            if (typeof real.onResponseStart === "function") {
                return real.onResponseStart.call(real, controller, status, headers, statusMessage);
            }
            return undefined;
        },
        onResponseData(controller, chunk) {
            if (typeof real.onResponseData === "function") {
                return real.onResponseData.call(real, controller, chunk);
            }
            return undefined;
        },
        onResponseEnd(...args) {
            cleanup();
            if (typeof real.onResponseEnd === "function") {
                return real.onResponseEnd.apply(real, args);
            }
            return undefined;
        },
        onResponseError(controller, err) {
            cleanup();
            if (typeof real.onResponseError === "function") {
                return real.onResponseError.call(real, controller, err);
            }
            return undefined;
        },
        onBodySent(chunk) {
            if (typeof real.onBodySent === "function") {
                return real.onBodySent.call(real, chunk);
            }
            return undefined;
        },
        onRequestSent() {
            if (typeof real.onRequestSent === "function") {
                return real.onRequestSent.call(real);
            }
            return undefined;
        },
    };
}
export function withTransparentRetry(target, config, deps) {
    const retryOptions = buildRetryAgentOptions(config);
    const retryAgent = deps.createRetryAgent
        ? deps.createRetryAgent(target, retryOptions)
        : deps.RetryAgent
            ? new deps.RetryAgent(target, retryOptions)
            : (() => {
                throw new TypeError("withTransparentRetry requires deps.createRetryAgent or deps.RetryAgent");
            })();
    return {
        dispatch(opts, handler) {
            const record = (opts && typeof opts === "object" ? opts : {});
            const signal = record.signal;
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
        close() {
            return Promise.resolve(retryAgent.close?.());
        },
        destroy() {
            return Promise.resolve(retryAgent.destroy?.());
        },
    };
}
