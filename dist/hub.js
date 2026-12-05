import { isPrivateOrLoopbackHost, normalizeOrigin } from "./host.js";
export const HUB_SYMBOL = Symbol.for("pi.egress.hub.v1");
export const HUB_PRIORITIES = {
    SPECIALIZED_PROVIDER: 100,
    TRANSPORT_WRAPPER: 50,
    EGRESS_ROUTE: 10,
    GLOBAL_DEFAULT: 1,
};
const HUB_DISPATCHER_MARK = Symbol.for("pi.egress.hub.dispatcher.v1");
function isHubV1(value) {
    if (!value || typeof value !== "object")
        return false;
    const candidate = value;
    return (candidate.version === 1 &&
        typeof candidate.register === "function" &&
        typeof candidate.unregister === "function" &&
        typeof candidate.ensureInstalled === "function" &&
        typeof candidate.listRoutes === "function");
}
function createHubDispatcherInstance(undici, delegate) {
    if (typeof undici.Dispatcher === "function") {
        const Base = undici.Dispatcher;
        class HubDispatcher extends Base {
            dispatch(opts, handler) {
                return delegate.dispatch(opts, handler);
            }
            close() {
                return delegate.close();
            }
            destroy() {
                return delegate.destroy();
            }
        }
        const instance = new HubDispatcher();
        Object.defineProperty(instance, HUB_DISPATCHER_MARK, { value: true, enumerable: false });
        return instance;
    }
    const plain = {
        dispatch(opts, handler) {
            return delegate.dispatch(opts, handler);
        },
        close() {
            return delegate.close();
        },
        destroy() {
            return delegate.destroy();
        },
    };
    Object.defineProperty(plain, HUB_DISPATCHER_MARK, { value: true, enumerable: false });
    return plain;
}
function createDispatcherHub() {
    const routes = new Map();
    let fallback;
    let hubDispatcher;
    const pickRoute = (normalizedOrigin) => {
        let bestExact;
        let bestWildcard;
        for (const entry of routes.values()) {
            if (entry.origin === normalizedOrigin) {
                if (!bestExact || entry.priority >= bestExact.priority) {
                    bestExact = entry;
                }
            }
            else if (entry.origin === "*") {
                if (!bestWildcard || entry.priority >= bestWildcard.priority) {
                    bestWildcard = entry;
                }
            }
        }
        return bestExact ?? bestWildcard;
    };
    const dispatch = (opts, handler) => {
        const fb = fallback;
        if (!fb) {
            throw new Error("DispatcherHub has no fallback dispatcher installed");
        }
        let rawOrigin;
        try {
            rawOrigin = opts?.origin;
        }
        catch {
            rawOrigin = undefined;
        }
        const normalizedOrigin = normalizeOrigin(rawOrigin);
        if (!normalizedOrigin || normalizedOrigin === "*") {
            return fb.dispatch(opts, handler);
        }
        const hostname = new URL(normalizedOrigin).hostname;
        if (isPrivateOrLoopbackHost(hostname)) {
            return fb.dispatch(opts, handler);
        }
        const winner = pickRoute(normalizedOrigin);
        if (winner) {
            return winner.target.dispatch(opts, handler);
        }
        return fb.dispatch(opts, handler);
    };
    const runLifecycle = async (method) => {
        const targets = [];
        if (fallback)
            targets.push(fallback);
        for (const entry of routes.values()) {
            targets.push(entry.target);
        }
        await Promise.allSettled(targets.map((target) => {
            const fn = target[method];
            return typeof fn === "function" ? Promise.resolve(fn.call(target)) : Promise.resolve();
        }));
    };
    const hub = {
        version: 1,
        register(entry) {
            if (!entry || typeof entry.id !== "string" || entry.id.trim().length === 0) {
                throw new TypeError("Hub route entry id must be a non-empty string");
            }
            const normalized = normalizeOrigin(entry.origin);
            if (!normalized) {
                throw new TypeError(`Invalid hub route origin: ${String(entry.origin)}`);
            }
            if (typeof entry.priority !== "number" || !Number.isFinite(entry.priority)) {
                throw new TypeError(`Hub route priority must be a finite number: ${String(entry.priority)}`);
            }
            if (!entry.target || typeof entry.target.dispatch !== "function") {
                throw new TypeError("Hub route target must implement dispatch(opts, handler)");
            }
            routes.set(entry.id, {
                id: entry.id,
                origin: normalized,
                priority: entry.priority,
                target: entry.target,
                meta: entry.meta ? { ...entry.meta } : undefined,
            });
        },
        unregister(id) {
            return routes.delete(id);
        },
        ensureInstalled(undici) {
            const current = undici.getGlobalDispatcher();
            if (hubDispatcher && current === hubDispatcher) {
                return false;
            }
            fallback = current;
            if (!hubDispatcher) {
                hubDispatcher = createHubDispatcherInstance(undici, {
                    dispatch,
                    close: () => runLifecycle("close"),
                    destroy: () => runLifecycle("destroy"),
                });
                hub[HUB_DISPATCHER_MARK] = hubDispatcher;
            }
            undici.setGlobalDispatcher(hubDispatcher);
            return true;
        },
        listRoutes() {
            const items = [];
            for (const entry of routes.values()) {
                items.push(Object.freeze({
                    id: entry.id,
                    origin: entry.origin,
                    priority: entry.priority,
                    ...(entry.meta ? { meta: Object.freeze({ ...entry.meta }) } : {}),
                }));
            }
            items.sort((a, b) => {
                if (a.origin !== b.origin) {
                    if (a.origin === "*")
                        return 1;
                    if (b.origin === "*")
                        return -1;
                    return a.origin < b.origin ? -1 : 1;
                }
                if (a.priority !== b.priority)
                    return b.priority - a.priority;
                return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            });
            return Object.freeze(items);
        },
        getFallback() {
            return fallback;
        },
    };
    return hub;
}
export function getOrCreateDispatcherHub(globalObject = globalThis) {
    const existing = globalObject[HUB_SYMBOL];
    if (isHubV1(existing)) {
        return existing;
    }
    const created = createDispatcherHub();
    globalObject[HUB_SYMBOL] = created;
    return created;
}
export function resetHubForTests(options = {}) {
    const globalObject = options.globalObject ?? globalThis;
    const existing = globalObject[HUB_SYMBOL];
    if (options.undici) {
        if (options.fallback) {
            options.undici.setGlobalDispatcher(options.fallback);
        }
        else if (existing && typeof existing.getFallback === "function") {
            const fb = existing.getFallback();
            const current = options.undici.getGlobalDispatcher();
            if (fb &&
                (current === existing[HUB_DISPATCHER_MARK] ||
                    current?.[HUB_DISPATCHER_MARK] === true)) {
                options.undici.setGlobalDispatcher(fb);
            }
        }
    }
    delete globalObject[HUB_SYMBOL];
}
