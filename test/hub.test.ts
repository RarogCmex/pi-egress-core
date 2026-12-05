import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as realUndici from "undici";
import {
  HUB_SYMBOL,
  HUB_PRIORITIES,
  getOrCreateDispatcherHub,
  resetHubForTests,
  type DispatcherHub,
  type DispatcherLike,
  type HubRouteEntry,
  type UndiciModuleLike,
} from "../dist/index.js";

interface DispatchCall {
  opts: unknown;
  handler: unknown;
}

function makeFakeDispatcher(tag: string) {
  const calls: DispatchCall[] = [];
  let closed = false;
  let destroyed = false;
  const dispatcher: DispatcherLike & {
    tag: string;
    calls: DispatchCall[];
    closed: boolean;
    destroyed: boolean;
  } = {
    tag,
    calls,
    get closed() {
      return closed;
    },
    get destroyed() {
      return destroyed;
    },
    dispatch(opts: unknown, handler: unknown): boolean {
      calls.push({ opts, handler });
      return true;
    },
    async close(): Promise<void> {
      closed = true;
    },
    async destroy(): Promise<void> {
      destroyed = true;
    },
  };
  return dispatcher;
}

function makeFakeUndici(initial: DispatcherLike) {
  let current = initial;
  const setCalls: DispatcherLike[] = [];
  class BaseDispatcher implements DispatcherLike {
    dispatch(_opts: unknown, _handler: unknown): boolean {
      return true;
    }
  }
  const undici: UndiciModuleLike & { setCalls: DispatcherLike[] } = {
    Dispatcher: BaseDispatcher,
    setCalls,
    getGlobalDispatcher(): DispatcherLike {
      return current;
    },
    setGlobalDispatcher(d: DispatcherLike): void {
      current = d;
      setCalls.push(d);
    },
  };
  return undici;
}

describe("DispatcherHub v1", () => {
  afterEach(() => {
    resetHubForTests();
  });

  it("attaches a singleton v1 hub via HUB_SYMBOL and installs onto undici once", () => {
    assert.equal(HUB_SYMBOL, Symbol.for("pi.egress.hub.v1"));
    const base = makeFakeDispatcher("pi-base");
    const undici = makeFakeUndici(base);

    const hubA = getOrCreateDispatcherHub();
    const hubB = getOrCreateDispatcherHub();
    assert.equal(hubA, hubB);
    assert.equal(hubA.version, 1);
    assert.equal((globalThis as Record<PropertyKey, unknown>)[HUB_SYMBOL], hubA);
    assert.equal(hubA.getFallback(), undefined);

    const installed = hubA.ensureInstalled(undici);
    assert.equal(installed, true);
    assert.equal(hubA.getFallback(), base);
    assert.notEqual(undici.getGlobalDispatcher(), base);
    assert.ok(undici.getGlobalDispatcher() instanceof (undici.Dispatcher as NonNullable<UndiciModuleLike["Dispatcher"]>));

    const handler = { onResponseStart() {} };
    const opts = { origin: "https://api.example.com", path: "/v1/models", method: "GET" };
    undici.getGlobalDispatcher().dispatch(opts, handler);
    assert.equal(base.calls.length, 1);
    assert.equal(base.calls[0]?.opts, opts);
    assert.equal(base.calls[0]?.handler, handler);

    // Unparsable / missing origin also delegates safely to fallback
    undici.getGlobalDispatcher().dispatch({ origin: "not-a-url" }, handler);
    assert.equal(base.calls.length, 2);

    resetHubForTests({ undici });
    assert.equal(undici.getGlobalDispatcher(), base);
    assert.equal((globalThis as Record<PropertyKey, unknown>)[HUB_SYMBOL], undefined);
  });

  it("arbitrates routes by normalized origin and numeric priority (100 > 50 > 10 > 1) plus wildcard '*'", () => {
    const base = makeFakeDispatcher("pi-base");
    const undici = makeFakeUndici(base);
    const hub = getOrCreateDispatcherHub();
    hub.ensureInstalled(undici);

    const plusTarget = makeFakeDispatcher("plus-100");
    const parateraTarget = makeFakeDispatcher("paratera-50");
    const egressOpenAiTarget = makeFakeDispatcher("egress-10-openai");
    const egressGroqTarget = makeFakeDispatcher("egress-10-groq");
    const wildcardTarget = makeFakeDispatcher("wildcard-1");

    hub.register({ id: "egress-wildcard", origin: "*", priority: HUB_PRIORITIES.GLOBAL_DEFAULT, target: wildcardTarget });
    hub.register({ id: "egress-groq", origin: "https://api.groq.com:443/v1", priority: HUB_PRIORITIES.EGRESS_ROUTE, target: egressGroqTarget });
    hub.register({ id: "egress-openai", origin: "https://api.openai.com", priority: HUB_PRIORITIES.EGRESS_ROUTE, target: egressOpenAiTarget });
    hub.register({ id: "paratera-groq", origin: "https://api.groq.com", priority: HUB_PRIORITIES.TRANSPORT_WRAPPER, target: parateraTarget });
    hub.register({ id: "groq-plus", origin: "https://API.GROQ.COM:443", priority: HUB_PRIORITIES.SPECIALIZED_PROVIDER, target: plusTarget });

    const globalDispatcher = undici.getGlobalDispatcher();
    const handler = { onResponseStart() {} };

    globalDispatcher.dispatch({ origin: "https://api.groq.com" }, handler);
    assert.equal(plusTarget.calls.length, 1);
    assert.equal(parateraTarget.calls.length, 0);
    assert.equal(egressGroqTarget.calls.length, 0);

    globalDispatcher.dispatch({ origin: "https://api.openai.com:443" }, handler);
    assert.equal(egressOpenAiTarget.calls.length, 1);
    assert.equal(wildcardTarget.calls.length, 0);

    globalDispatcher.dispatch({ origin: "https://api.anthropic.com" }, handler);
    assert.equal(wildcardTarget.calls.length, 1);
    assert.equal(base.calls.length, 0);

    // Unregister wildcard -> unmatched origin falls through to pi base
    assert.equal(hub.unregister("egress-wildcard"), true);
    assert.equal(hub.unregister("egress-wildcard"), false);
    globalDispatcher.dispatch({ origin: "https://api.anthropic.com" }, handler);
    assert.equal(base.calls.length, 1);

    // Unregister priority 100 -> priority 50 takes over for api.groq.com
    assert.equal(hub.unregister("groq-plus"), true);
    globalDispatcher.dispatch({ origin: "https://api.groq.com" }, handler);
    assert.equal(parateraTarget.calls.length, 1);
  });

  it("replaces routes idempotently by id and exposes read-only listRoutes metadata", () => {
    const base = makeFakeDispatcher("pi-base");
    const undici = makeFakeUndici(base);
    const hub = getOrCreateDispatcherHub();
    hub.ensureInstalled(undici);

    const targetA = makeFakeDispatcher("target-a");
    const targetB = makeFakeDispatcher("target-b");
    hub.register({
      id: "nvidia-plus",
      origin: "https://INTEGRATE.API.NVIDIA.COM:443",
      priority: 100,
      target: targetA,
      meta: { owner: "pi-nvidia-plus", source: "nvidia-proxies.json", pin: "1.2.3.4:8080" },
    });

    // Re-register with same id replaces target and metadata atomically
    hub.register({
      id: "nvidia-plus",
      origin: "https://integrate.api.nvidia.com",
      priority: 100,
      target: targetB,
      meta: { owner: "pi-nvidia-plus", source: "egress.json", pin: "5.6.7.8:8080" },
    });

    const routes = hub.listRoutes();
    assert.equal(routes.length, 1);
    assert.equal(routes[0]?.id, "nvidia-plus");
    assert.equal(routes[0]?.origin, "https://integrate.api.nvidia.com");
    assert.equal(routes[0]?.priority, 100);
    assert.equal((routes[0] as unknown as { target?: unknown }).target, undefined);
    assert.deepEqual(routes[0]?.meta, { owner: "pi-nvidia-plus", source: "egress.json", pin: "5.6.7.8:8080" });
    assert.equal(Object.isFrozen(routes), true);
    assert.equal(Object.isFrozen(routes[0]), true);
    assert.equal(Object.isFrozen(routes[0]?.meta), true);

    undici.getGlobalDispatcher().dispatch({ origin: "https://integrate.api.nvidia.com" }, {});
    assert.equal(targetA.calls.length, 0);
    assert.equal(targetB.calls.length, 1);

    assert.throws(() => hub.register({ id: "", origin: "https://a.com", priority: 10, target: targetA }), TypeError);
    assert.throws(() => hub.register({ id: "bad-origin", origin: "not-a-url", priority: 10, target: targetA }), TypeError);
    assert.throws(() => hub.register({ id: "bad-prio", origin: "https://a.com", priority: Number.NaN, target: targetA }), TypeError);
  });

  it("unconditionally bypasses every route for loopback and private/RFC1918 hosts", () => {
    const base = makeFakeDispatcher("pi-base");
    const undici = makeFakeUndici(base);
    const hub = getOrCreateDispatcherHub();
    hub.ensureInstalled(undici);

    const proxyTarget = makeFakeDispatcher("proxy-target");
    hub.register({ id: "wildcard", origin: "*", priority: 100, target: proxyTarget });
    hub.register({ id: "explicit-local", origin: "http://localhost:11434", priority: 100, target: proxyTarget });
    hub.register({ id: "explicit-127", origin: "http://127.0.0.1:6333", priority: 100, target: proxyTarget });
    hub.register({ id: "explicit-192", origin: "http://192.168.1.50:8080", priority: 100, target: proxyTarget });

    const privateOrigins = [
      "http://localhost:11434",
      "http://127.0.0.1:6333",
      "http://127.0.0.2:80",
      "http://[::1]:8080",
      "http://10.0.0.5:8080",
      "http://172.16.0.10:8080",
      "http://192.168.1.50:8080",
      "http://ollama.local:11434",
      "http://[::ffff:127.0.0.1]:8080",
      "http://[fd00::1]:8080",
      "http://[fe80::1]:8080",
    ];

    const dispatcher = undici.getGlobalDispatcher();
    for (const origin of privateOrigins) {
      dispatcher.dispatch({ origin }, {});
    }

    assert.equal(proxyTarget.calls.length, 0);
    assert.equal(base.calls.length, privateOrigins.length);
  });

  it("keeps wrapper depth at 1 across repeated ensureInstalled calls and simulated /reload", () => {
    const piDispatcher1 = makeFakeDispatcher("pi-1");
    const undici = makeFakeUndici(piDispatcher1);
    const hub = getOrCreateDispatcherHub();

    assert.equal(hub.ensureInstalled(undici), true);
    const hubDispatcher = undici.getGlobalDispatcher();
    assert.equal(undici.setCalls.length, 1);

    // Repeated calls from multiple plugins must be no-ops
    assert.equal(hub.ensureInstalled(undici), false);
    assert.equal(hub.ensureInstalled(undici), false);
    assert.equal(hub.ensureInstalled(undici), false);
    assert.equal(undici.getGlobalDispatcher(), hubDispatcher);
    assert.equal(undici.setCalls.length, 1);

    // Simulate /reload: pi replaces global dispatcher with a new instance
    const piDispatcher2 = makeFakeDispatcher("pi-2");
    undici.setGlobalDispatcher(piDispatcher2);

    assert.equal(hub.ensureInstalled(undici), true);
    assert.equal(hub.ensureInstalled(undici), false);
    assert.equal(undici.getGlobalDispatcher(), hubDispatcher);
    assert.equal(hub.getFallback(), piDispatcher2);
    // 1 initial + 1 simulated /reload + 1 re-attach = 3 total setGlobalDispatcher calls
    assert.equal(undici.setCalls.length, 3);

    // Unmatched traffic goes straight to piDispatcher2 (depth = 1, never piDispatcher1)
    hubDispatcher.dispatch({ origin: "https://api.example.com" }, {});
    assert.equal(piDispatcher1.calls.length, 0);
    assert.equal(piDispatcher2.calls.length, 1);
  });

  it("coexists cleanly with a minimal external v1 hub creator (pi-paratera scenario)", () => {
    const base = makeFakeDispatcher("pi-base");
    const undici = makeFakeUndici(base);

    // Simulate minimal ~40-line external v1 hub creator loading FIRST
    const externalRoutes = new Map<string, HubRouteEntry>();
    let externalFallback: DispatcherLike | undefined;
    let externalWrapper: DispatcherLike | undefined;
    const externalHub: DispatcherHub = {
      version: 1,
      register(entry) {
        externalRoutes.set(entry.id, entry);
      },
      unregister(id) {
        return externalRoutes.delete(id);
      },
      ensureInstalled(u) {
        const cur = u.getGlobalDispatcher();
        if (externalWrapper && cur === externalWrapper) return false;
        externalFallback = cur;
        if (!externalWrapper) {
          externalWrapper = {
            dispatch(opts, handler) {
              const origin = (opts as { origin?: string } | null)?.origin;
              const match = [...externalRoutes.values()]
                .filter((r) => r.origin === origin)
                .sort((a, b) => b.priority - a.priority)[0];
              return (match?.target ?? externalFallback!).dispatch(opts, handler);
            },
          };
        }
        u.setGlobalDispatcher(externalWrapper);
        return true;
      },
      listRoutes() {
        return [...externalRoutes.values()].map(({ target: _t, ...rest }) => rest);
      },
      getFallback() {
        return externalFallback;
      },
    };
    (globalThis as Record<PropertyKey, unknown>)[HUB_SYMBOL] = externalHub;

    const parateraTarget = makeFakeDispatcher("paratera");
    externalHub.register({
      id: "pi-paratera",
      origin: "https://llmapi.paratera.com",
      priority: 50,
      target: parateraTarget,
      meta: { owner: "pi-paratera" },
    });
    assert.equal(externalHub.ensureInstalled(undici), true);

    // Now pi-egress-core joins via getOrCreateDispatcherHub()
    const joined = getOrCreateDispatcherHub();
    assert.equal(joined, externalHub);

    const groqTarget = makeFakeDispatcher("groq-plus");
    joined.register({
      id: "pi-groq-plus",
      origin: "https://api.groq.com",
      priority: 100,
      target: groqTarget,
      meta: { owner: "pi-groq-plus" },
    });
    assert.equal(joined.ensureInstalled(undici), false);
    assert.equal(undici.getGlobalDispatcher(), externalWrapper);
    assert.equal(joined.listRoutes().length, 2);

    undici.getGlobalDispatcher().dispatch({ origin: "https://llmapi.paratera.com" }, {});
    undici.getGlobalDispatcher().dispatch({ origin: "https://api.groq.com" }, {});
    assert.equal(parateraTarget.calls.length, 1);
    assert.equal(groqTarget.calls.length, 1);
  });

  it("allows a minimal external client to join a hub already created by pi-egress-core and forwards close/destroy", async () => {
    const base = makeFakeDispatcher("pi-base");
    const undici = makeFakeUndici(base);
    const hub = getOrCreateDispatcherHub();
    hub.ensureInstalled(undici);

    const groqTarget = makeFakeDispatcher("groq-plus");
    hub.register({ id: "pi-groq-plus", origin: "https://api.groq.com", priority: 100, target: groqTarget });

    // Minimal external client reads HUB_SYMBOL directly without importing pi-egress-core
    const externalJoined = (globalThis as Record<PropertyKey, unknown>)[HUB_SYMBOL] as DispatcherHub;
    assert.equal(externalJoined.version, 1);
    const parateraTarget = makeFakeDispatcher("paratera");
    externalJoined.register({
      id: "pi-paratera",
      origin: "https://llmapi.paratera.com",
      priority: 50,
      target: parateraTarget,
      meta: { owner: "pi-paratera", transportOnly: true },
    });
    assert.equal(externalJoined.ensureInstalled(undici), false);
    assert.equal(hub.listRoutes().length, 2);

    await undici.getGlobalDispatcher().close?.();
    assert.equal(base.closed, true);
    assert.equal(groqTarget.closed, true);
    assert.equal(parateraTarget.closed, true);

    await undici.getGlobalDispatcher().destroy?.();
    assert.equal(base.destroyed, true);
    assert.equal(groqTarget.destroyed, true);
    assert.equal(parateraTarget.destroyed, true);
  });

  it("installs onto real undici as a Dispatcher subclass and survives simulated /reload", async () => {
    const initialAgent = new realUndici.Agent();
    const reloadAgent = new realUndici.Agent();
    const originalGlobal = realUndici.getGlobalDispatcher();
    realUndici.setGlobalDispatcher(initialAgent);

    try {
      const hub = getOrCreateDispatcherHub();
      assert.equal(hub.ensureInstalled(realUndici), true);
      const installedDispatcher = realUndici.getGlobalDispatcher();
      assert.ok(installedDispatcher instanceof realUndici.Dispatcher);
      assert.equal(hub.getFallback(), initialAgent);
      assert.equal(hub.ensureInstalled(realUndici), false);

      // Simulate /reload in real undici
      realUndici.setGlobalDispatcher(reloadAgent);
      assert.equal(hub.ensureInstalled(realUndici), true);
      assert.equal(realUndici.getGlobalDispatcher(), installedDispatcher);
      assert.equal(hub.getFallback(), reloadAgent);
    } finally {
      resetHubForTests({ undici: realUndici, fallback: originalGlobal });
      await initialAgent.close();
      await reloadAgent.close();
    }
  });
});
