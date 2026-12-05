import { describe, it } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HUB_PRIORITIES,
  ProxyRotator,
  PROXY_QUARANTINE_MS,
  PROXY_ROUTE_AVOID_MS,
  createBareProxyAgent,
  extractModelIdFromRequestBody,
  getOrCreateDispatcherHub,
  hasSocks5Support,
  isConnectClassError,
  normalizeProxyHref,
  resetHubForTests,
  resolvePiUndici,
  withProxyRing,
  withRequestTimeouts,
  withTransparentRetry,
  type DispatcherLike,
  type UndiciModuleLike,
} from "../dist/index.js";

function makeController() {
  return {
    aborted: false,
    reason: null as unknown,
    paused: false,
    pause() {
      this.paused = true;
    },
    resume() {
      this.paused = false;
    },
    abort(reason?: unknown) {
      this.aborted = true;
      this.reason = reason;
    },
  };
}

function makeReceiver() {
  const rec = {
    status: undefined as number | undefined,
    chunks: [] as Uint8Array[],
    ended: false,
    error: undefined as unknown,
  };
  return {
    rec,
    onRequestStart() {},
    onResponseStart(_c: unknown, status: number) {
      rec.status = status;
    },
    onResponseData(_c: unknown, chunk: Uint8Array) {
      rec.chunks.push(chunk);
    },
    onResponseEnd() {
      rec.ended = true;
    },
    onResponseError(_c: unknown, err: unknown) {
      rec.error = err;
    },
  };
}

function flush(ms = 30): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function startConnectProxy(options: { requireAuth?: string } = {}): Promise<{
  port: number;
  log: Array<{ target: string; auth: string | undefined; kind: "connect" | "forward" }>;
  close: () => Promise<void>;
}> {
  const log: Array<{ target: string; auth: string | undefined; kind: "connect" | "forward" }> = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (!/^https?:\/\//i.test(url)) {
      res.writeHead(400);
      res.end("absolute-form only");
      return;
    }
    const auth = req.headers["proxy-authorization"];
    log.push({ target: url, auth, kind: "forward" });
    if (options.requireAuth && auth !== options.requireAuth) {
      res.writeHead(407);
      res.end();
      return;
    }
    const target = new URL(url);
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  server.on("connect", (req, clientSocket, head) => {
    const auth = req.headers["proxy-authorization"];
    log.push({ target: req.url ?? "", auth, kind: "connect" });
    if (options.requireAuth && auth !== options.requireAuth) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      clientSocket.end();
      return;
    }
    const [host, portStr] = (req.url ?? "").split(":");
    const upstream = net.connect(Number(portStr) || 80, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    const destroy = (): void => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on("error", destroy);
    clientSocket.on("error", destroy);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as net.AddressInfo;
      resolve({
        port: address.port,
        log,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function startSocks5Proxy(): Promise<{
  port: number;
  log: Array<{ host: string; port: number }>;
  close: () => Promise<void>;
}> {
  const log: Array<{ host: string; port: number }> = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let stage: "greeting" | "request" | "done" = "greeting";
    sock.on("data", (data: Buffer) => {
      if (stage === "greeting") {
        sock.write(Buffer.from([5, 0]));
        stage = "request";
        return;
      }
      if (stage === "request") {
        const atyp = data[3];
        let host: string;
        let port: number;
        let offset: number;
        if (atyp === 1) {
          host = [...data.subarray(4, 8)].join(".");
          port = data.readUInt16BE(8);
          offset = 10;
        } else if (atyp === 3) {
          const len = data[4];
          host = data.subarray(5, 5 + len).toString();
          port = data.readUInt16BE(5 + len);
          offset = 7 + len;
        } else {
          sock.end();
          return;
        }
        log.push({ host, port });
        dns.lookup(host, (err, address) => {
          if (err) {
            sock.end();
            return;
          }
          const up = net.connect(port, address, () => {
            const resp = Buffer.alloc(10);
            resp[0] = 5;
            resp[1] = 0;
            resp[3] = 1;
            resp.writeUInt16BE(port, 8);
            sock.write(resp);
            if (data.length > offset) up.write(data.subarray(offset));
            up.pipe(sock);
            sock.pipe(up);
          });
          up.on("error", () => sock.destroy());
        });
        stage = "done";
      }
    });
    sock.on("error", () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        log,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function startOrigin(
  decide: (req: http.IncomingMessage, body: string, attempt: number, res: http.ServerResponse) => void,
): Promise<{
  url: string;
  log: Array<{ body: string; path: string | undefined }>;
  close: () => Promise<void>;
}> {
  const log: Array<{ body: string; path: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      log.push({ body, path: req.url });
      decide(req, body, log.length, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        log,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

describe("proxy-ring helpers and SOCKS5 feature detection", () => {
  it("extracts modelId from string/Uint8Array JSON bodies and ignores invalid bodies", () => {
    assert.equal(extractModelIdFromRequestBody('{"model":"gpt-4o"}'), "gpt-4o");
    assert.equal(extractModelIdFromRequestBody(new TextEncoder().encode('{"model":" gemini-2.5 "}')) , "gemini-2.5");
    assert.equal(extractModelIdFromRequestBody('{"model":""}'), undefined);
    assert.equal(extractModelIdFromRequestBody("not-json"), undefined);
    assert.equal(extractModelIdFromRequestBody(null), undefined);
  });

  it("normalizes socks5h:// to socks5:// and feature-detects Socks5ProxyAgent", () => {
    assert.equal(normalizeProxyHref("socks5h://u:p@proxy.local:1080"), "socks5://u:p@proxy.local:1080");
    assert.equal(normalizeProxyHref("socks://proxy.local:1080"), "socks5://proxy.local:1080");
    assert.equal(normalizeProxyHref("http://u:p@proxy.local:8080"), "http://u:p@proxy.local:8080/");

    const fakeOldUndici: UndiciModuleLike = {
      getGlobalDispatcher: () => ({ dispatch: () => true }),
      setGlobalDispatcher: () => {},
      ProxyAgent: class FakeProxyAgent {
        url: string;
        constructor(url: string) {
          this.url = url;
        }
        dispatch() {
          return true;
        }
      } as unknown as UndiciModuleLike["ProxyAgent"],
    };
    assert.equal(hasSocks5Support(fakeOldUndici), false);
    assert.throws(
      () => createBareProxyAgent(fakeOldUndici, "socks5h://secret:pass@socks.example:1080"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as NodeJS.ErrnoException).code, "ESOCKS5UNSUPPORTED");
        assert.ok(err.message.includes("socks.example:1080"));
        assert.ok(!err.message.includes("secret"));
        assert.ok(!err.message.includes("pass"));
        assert.equal(isConnectClassError(err), true);
        return true;
      },
    );

    const httpAgent = createBareProxyAgent(fakeOldUndici, "http://u:p@http.example:8080") as unknown as { url: string };
    assert.equal(httpAgent.url, "http://u:p@http.example:8080/");
  });

  it("classifies proxy tunnel rejections, SOCKS5 reply codes, handshake timeouts, and nested causes as CONNECT errors", () => {
    assert.equal(isConnectClassError(new Error("Proxy response (407) !== 200 when HTTP Tunneling")), true);
    assert.equal(isConnectClassError(Object.assign(new Error("fail"), { code: "UND_ERR_SOCKS5_REPLY_1" })), true);
    assert.equal(isConnectClassError(new Error("SOCKS5 connection timeout")), true);
    assert.equal(isConnectClassError(new Error("SOCKS5 authentication timeout")), true);
    assert.equal(
      isConnectClassError(new Error("fetch failed", { cause: Object.assign(new Error("x"), { code: "EHOSTUNREACH" }) })),
      true,
    );
    assert.equal(
      isConnectClassError(new AggregateError([Object.assign(new Error("x"), { code: "ENETUNREACH" })], "agg")),
      true,
    );
    assert.equal(isConnectClassError(Object.assign(new Error("timeout"), { code: "UND_ERR_HEADERS_TIMEOUT" })), false);
    assert.equal(isConnectClassError(Object.assign(new Error("aborted"), { name: "AbortError" })), false);
  });
});

describe("withProxyRing core invariants (fake transport)", () => {
  it("pins one exit per dispatch through stackInnerLayers(bare, href) and exposes bare control-plane agents", async () => {
    const rotator = new ProxyRotator({ random: () => 0 });
    let pool = ["http://u:p@a:1/", "http://b:2/"];
    const bareCalls: Array<{ href: string; stacked: boolean }> = [];
    const innerLayerCalls: Array<{ href: string; tag: string }> = [];
    const bareAgents = new Map<string, DispatcherLike & { destroyed: number; closed: number }>();

    const ring = withProxyRing(
      { dispatch: () => true },
      {
        rotator,
        getPoolHrefs: () => pool,
        createBareAgent: (href) => {
          let attempt = 0;
          const bare = {
            destroyed: 0,
            closed: 0,
            dispatch(_opts: unknown, handler: unknown): boolean {
              attempt += 1;
              bareCalls.push({ href, stacked: false });
              const h = handler as Record<string, (...args: unknown[]) => void>;
              const ctrl = makeController();
              setTimeout(() => {
                h.onRequestStart?.(ctrl, {});
                h.onResponseStart?.(ctrl, 200, {}, "");
                h.onResponseData?.(ctrl, Buffer.from(`ok-${attempt}`));
                h.onResponseEnd?.(ctrl, {});
              }, 2);
              return true;
            },
            close() {
              bare.closed += 1;
              return Promise.resolve();
            },
            destroy() {
              bare.destroyed += 1;
              return Promise.resolve();
            },
          };
          bareAgents.set(href, bare);
          return bare;
        },
        stackInnerLayers: (bare, href) => ({
          dispatch(opts: unknown, handler: unknown): boolean {
            innerLayerCalls.push({ href, tag: "inner" });
            return bare.dispatch(opts, handler);
          },
          close: () => Promise.resolve(bare.close?.()),
          destroy: () => Promise.resolve(bare.destroy?.()),
        }),
      },
    );

    // Control-plane probe gets bare pin agent without invoking stackInnerLayers
    const pinAgent = ring.getPinAgent();
    assert.ok(pinAgent);
    assert.strictEqual(ring.getEndpointAgent("http://u:p@a:1/"), pinAgent);
    rotator.pin("http://b:2/");
    const pinB = ring.getPinAgent();
    assert.notStrictEqual(pinB, pinAgent);
    assert.strictEqual(ring.getEndpointAgent("http://b:2/"), pinB);
    rotator.pin("http://u:p@a:1/");
    const probeRecv = makeReceiver();
    pinAgent.dispatch({ origin: "https://api.example.com", path: "/models" }, probeRecv);
    await flush();
    assert.equal(probeRecv.rec.status, 200);
    assert.equal(innerLayerCalls.length, 0, "control-plane bare probe must bypass stackInnerLayers");

    // Normal dispatch routes through stackInnerLayers(bare, href)
    const r1 = makeReceiver();
    ring.dispatch({ origin: "https://api.example.com", body: '{"model":"m1"}' }, r1);
    await flush();
    assert.equal(r1.rec.status, 200);
    assert.equal(innerLayerCalls.length, 1);
    assert.equal(innerLayerCalls[0].href, "http://u:p@a:1/");

    // Reconcile destroys removed endpoint keep-alive agent
    const agentA = bareAgents.get("http://u:p@a:1/")!;
    pool = ["http://b:2/"];
    const r2 = makeReceiver();
    ring.dispatch({ origin: "https://api.example.com", body: '{"model":"m1"}' }, r2);
    await flush();
    assert.equal(r2.rec.status, 200);
    assert.ok(agentA.destroyed >= 1 || agentA.closed >= 1);
    assert.equal(innerLayerCalls[1].href, "http://b:2/");

    // Empty pool returns undefined for getPinAgent()
    pool = [];
    assert.equal(ring.getPinAgent(), undefined);
  });

  it("blocks empty pool when directFallback is false and delegates only when directFallback is true", async () => {
    let fallbackCalls = 0;
    const fallback: DispatcherLike = {
      dispatch(_opts, handler) {
        fallbackCalls += 1;
        const h = handler as Record<string, (...a: unknown[]) => void>;
        setTimeout(() => {
          h.onResponseStart?.(makeController(), 200, {}, "");
          h.onResponseEnd?.(makeController(), {});
        }, 1);
        return true;
      },
    };

    const directFallbackEvents: boolean[] = [];
    const ringBlocked = withProxyRing(fallback, {
      rotator: new ProxyRotator({ random: () => 0 }),
      getPoolHrefs: () => [],
      createBareAgent: () => ({ dispatch: () => true }),
      onDirectFallback: (allowed) => directFallbackEvents.push(allowed),
    });

    const r1 = makeReceiver();
    ringBlocked.dispatch({ origin: "https://api.example.com" }, r1);
    await flush();
    assert.equal(fallbackCalls, 0);
    assert.ok(r1.rec.error instanceof Error);
    assert.equal((r1.rec.error as NodeJS.ErrnoException).code, "ENOPROXY");
    assert.deepEqual(directFallbackEvents, [false]);

    const ringAllowed = withProxyRing(fallback, {
      rotator: new ProxyRotator({ random: () => 0 }),
      getPoolHrefs: () => [],
      directFallback: true,
      createBareAgent: () => ({ dispatch: () => true }),
      onDirectFallback: (allowed) => directFallbackEvents.push(allowed),
    });

    const r2 = makeReceiver();
    ringAllowed.dispatch({ origin: "https://api.example.com" }, r2);
    await flush();
    assert.equal(fallbackCalls, 1);
    assert.equal(r2.rec.status, 200);
    assert.deepEqual(directFallbackEvents, [false, true]);
  });

  it("quarantines only SOCKS5 exits when Socks5ProxyAgent is missing and normalizes socks5h://", async () => {
    const rotator = new ProxyRotator({ random: () => 0, quarantineMs: PROXY_QUARANTINE_MS });
    const fakeOldUndici: UndiciModuleLike = {
      getGlobalDispatcher: () => ({ dispatch: () => true }),
      setGlobalDispatcher: () => {},
      ProxyAgent: class FakeProxyAgent {
        url: string;
        constructor(url: string) {
          this.url = url;
        }
        dispatch(_opts: unknown, handler: unknown): boolean {
          const h = handler as Record<string, (...a: unknown[]) => void>;
          const ctrl = makeController();
          setTimeout(() => {
            h.onRequestStart?.(ctrl, {});
            h.onResponseStart?.(ctrl, 200, {}, "");
            h.onResponseEnd?.(ctrl, {});
          }, 2);
          return true;
        }
      } as unknown as UndiciModuleLike["ProxyAgent"],
    };

    const quarantined: Array<{ display: string; detail: string; message: string }> = [];
    const ring = withProxyRing(
      { dispatch: () => true },
      {
        rotator,
        getPoolHrefs: () => ["socks5h://user:secret@socks.bad:1080", "http://good:8080/"],
        undici: fakeOldUndici,
        origin: "https://api.openai.com",
        onQuarantine: (info) => quarantined.push(info),
      },
    );

    const r1 = makeReceiver();
    ring.dispatch({ origin: "https://api.openai.com" }, r1);
    await flush();
    assert.ok(r1.rec.error instanceof Error);
    assert.equal((r1.rec.error as NodeJS.ErrnoException).code, "ESOCKS5UNSUPPORTED");
    assert.ok(!r1.rec.error.message.includes("secret"));
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0].display, "socks.bad:1080");
    assert.ok(rotator.cooldownLeft("socks5h://user:secret@socks.bad:1080", Date.now()) > 0);

    // Next dispatch automatically rotates to the healthy HTTP exit
    const r2 = makeReceiver();
    ring.dispatch({ origin: "https://api.openai.com" }, r2);
    await flush();
    assert.equal(r2.rec.status, 200);
  });

  it("does not quarantine on 401/403/429/5xx, quarantines per origin on CONNECT errors, and releases inFlight on AbortSignal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-egress-ring-state-"));
    try {
      const statePath = join(dir, "egress-state.json");
      const rotator = new ProxyRotator({ random: () => 0 });
      rotator.attachSharedState(statePath, { mode: "egress", origin: "https://api.openai.com" });

      let nextOutcome: { status: number } | { error: Error } | "hang" = { status: 401 };
      const quarantined: string[] = [];
      const ring = withProxyRing(
        { dispatch: () => true },
        {
          rotator,
          getPoolHrefs: () => ["http://u:secret@exit-a:1/", "http://exit-b:2/"],
          origin: "https://api.openai.com",
          onQuarantine: (info) => quarantined.push(info.display),
          createBareAgent: () => ({
            dispatch(_opts, handler) {
              const h = handler as Record<string, (...a: unknown[]) => void>;
              const ctrl = makeController();
              if (nextOutcome === "hang") {
                setTimeout(() => h.onRequestStart?.(ctrl, {}), 1);
                return true;
              }
              const current = nextOutcome;
              setTimeout(() => {
                h.onRequestStart?.(ctrl, {});
                if ("error" in current) {
                  h.onResponseError?.(ctrl, current.error);
                } else {
                  h.onResponseStart?.(ctrl, current.status, {}, "");
                  h.onResponseEnd?.(ctrl, {});
                }
              }, 2);
              return true;
            },
          }),
        },
      );

      for (const status of [401, 403, 429, 500, 503]) {
        nextOutcome = { status };
        const rec = makeReceiver();
        ring.dispatch({ origin: "https://api.openai.com" }, rec);
        await flush();
        assert.equal(rec.rec.status, status);
      }
      assert.deepEqual(quarantined, []);
      assert.equal(rotator.cooldownLeft("http://u:secret@exit-a:1/", Date.now()), 0);

      // AbortSignal releases inFlight without quarantining
      nextOutcome = "hang";
      const ac = new AbortController();
      const abortRecv = makeReceiver();
      ring.dispatch({ origin: "https://api.openai.com", signal: ac.signal }, abortRecv);
      await flush(15);
      assert.equal(rotator.inFlightCount("http://u:secret@exit-a:1/"), 1);
      ac.abort(new Error("user-cancel"));
      await flush(15);
      assert.equal(rotator.inFlightCount("http://u:secret@exit-a:1/"), 0);
      assert.deepEqual(quarantined, []);
      assert.equal(rotator.cooldownLeft("http://u:secret@exit-a:1/", Date.now()), 0);

      // CONNECT error quarantines for this origin in egress-state.json without userinfo
      nextOutcome = { error: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) };
      const connRecv = makeReceiver();
      ring.dispatch({ origin: "https://api.openai.com" }, connRecv);
      await flush();
      assert.ok(connRecv.rec.error instanceof Error);
      assert.ok(connRecv.rec.error.message.includes("exit-a:1"));
      assert.ok(!connRecv.rec.error.message.includes("secret"));
      assert.deepEqual(quarantined, ["exit-a:1"]);

      const stateText = readFileSync(statePath, "utf8");
      const parsedState = JSON.parse(stateText) as { cooldownUntil?: Record<string, Record<string, number>> };
      assert.ok((parsedState.cooldownUntil?.["https://api.openai.com"]?.["exit-a:1"] ?? 0) > Date.now());
      assert.ok(!stateText.includes("secret"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("withProxyRing end-to-end over local HTTP, CONNECT, and SOCKS5 stub servers", () => {
  it("preserves pin across inner transparent retries, routes timeouts to modelId x exit avoidance, and handles SOCKS5 socks5h://", async () => {
    const resolved = resolvePiUndici();
    assert.ok(resolved.undici);
    const undici = resolved.undici as UndiciModuleLike & {
      RetryAgent: new (a: DispatcherLike, o: Record<string, unknown>) => DispatcherLike;
      fetch: (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
    };

    const proxyA = await startConnectProxy({ requireAuth: "Basic dXNlcjpwYXNz" });
    const proxyB = await startConnectProxy();
    const socks = await startSocks5Proxy();

    let originMode: "retry-then-ok" | "hang-m1-once" | "ok" = "retry-then-ok";
    let retryHits = 0;
    let m1HungOnce = false;
    const origin = await startOrigin((_req, body, _attempt, res) => {
      if (originMode === "retry-then-ok") {
        retryHits += 1;
        if (retryHits === 1) {
          res.writeHead(429, { "retry-after-ms": "10" });
          res.end('{"error":"rate"}');
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
        return;
      }
      if (originMode === "hang-m1-once") {
        const parsed = JSON.parse(body) as { model?: string };
        if (parsed.model === "m1" && !m1HungOnce) {
          m1HungOnce = true;
          return; // hang to trigger headersTimeoutMs
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: parsed.model }));
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });

    const rotator = new ProxyRotator({ random: () => 0, routeAvoidMs: PROXY_ROUTE_AVOID_MS });
    const routeTimeouts: Array<{ display: string; modelId: string; cooldownLeftMs: number }> = [];
    const hrefA = `http://user:pass@127.0.0.1:${proxyA.port}/`;
    const hrefB = `http://127.0.0.1:${proxyB.port}/`;
    const hrefSocks = `socks5h://127.0.0.1:${socks.port}`;
    let pool = [hrefA, hrefB];

    const ring = withProxyRing(
      { dispatch: () => true },
      {
        rotator,
        getPoolHrefs: () => pool,
        undici,
        stackInnerLayers: (bare) => {
          const timed = withRequestTimeouts(bare, { headersTimeoutMs: 140, bodyTimeoutMs: 5_000 });
          return withTransparentRetry(
            timed,
            { maxRetries: 1, minDelayMs: 10, maxDelayMs: 30 },
            { RetryAgent: undici.RetryAgent },
          );
        },
        onRouteTimeout: (info) => routeTimeouts.push(info),
      },
    );

    try {
      // 1. Pin invariant across inner 429 retry with one-shot async iterable body
      async function* bodyGen(): AsyncGenerator<Uint8Array> {
        yield new TextEncoder().encode('{"model":"m1",');
        yield new TextEncoder().encode('"q":1}');
      }
      const res1 = await undici.fetch(`${origin.url}/v1/chat`, {
        method: "POST",
        body: bodyGen(),
        duplex: "half",
        dispatcher: ring,
      });
      assert.equal(res1.status, 200);
      assert.equal(await res1.text(), '{"model":"m1","q":1}');
      assert.equal(proxyA.log.length, 2, "both retry attempts pinned to exit A");
      assert.equal(proxyA.log[0].auth, "Basic dXNlcjpwYXNz");
      assert.equal(proxyB.log.length, 0);

      // 2. Timeout on m1 triggers modelId x exit route avoidance -> m1 moves to B while m2 stays on A
      originMode = "hang-m1-once";
      await assert.rejects(
        () =>
          undici.fetch(`${origin.url}/v1/chat`, {
            method: "POST",
            body: JSON.stringify({ model: "m1" }),
            dispatcher: ring,
          }),
      );
      assert.equal(routeTimeouts.length, 1);
      assert.equal(routeTimeouts[0].modelId, "m1");
      assert.equal(routeTimeouts[0].display, `127.0.0.1:${proxyA.port}`);
      assert.equal(rotator.cooldownLeft(hrefA, Date.now()), 0, "timeout avoids model x exit, does not quarantine exit");

      // m2 still uses exit A (no quarantine, no route avoidance for m2)
      const resM2 = await undici.fetch(`${origin.url}/v1/chat`, {
        method: "POST",
        body: JSON.stringify({ model: "m2" }),
        dispatcher: ring,
      });
      assert.equal(resM2.status, 200);
      assert.equal(proxyA.log.length, 4); // 2 retries + 1 m1 hang + 1 m2 ok

      // m1 avoids A and uses B
      const resM1 = await undici.fetch(`${origin.url}/v1/chat`, {
        method: "POST",
        body: JSON.stringify({ model: "m1" }),
        dispatcher: ring,
      });
      assert.equal(resM1.status, 200);
      assert.equal(proxyB.log.length, 1);

      // 3. socks5h:// normalized to socks5:// works over real SOCKS5 stub
      originMode = "ok";
      pool = [hrefSocks];
      const resSocks = await undici.fetch(`${origin.url}/v1/models`, { dispatcher: ring });
      assert.equal(resSocks.status, 200);
      assert.equal(socks.log.length, 1);
    } finally {
      await ring.close();
      await origin.close();
      await proxyA.close();
      await proxyB.close();
      await socks.close();
    }
  });

  it("quarantines dead local TCP proxy port on real undici, honors directFallback off vs on, and releases abort inFlight", async () => {
    const resolved = resolvePiUndici();
    assert.ok(resolved.undici);
    const undici = resolved.undici as UndiciModuleLike & {
      Agent: new () => DispatcherLike & { close(): Promise<void> };
      fetch: (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
    };

    // Ephemeral closed port for deterministic ECONNREFUSED
    const tmpSrv = net.createServer();
    await new Promise<void>((resolve) => tmpSrv.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (tmpSrv.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => tmpSrv.close(() => resolve()));

    const liveProxy = await startConnectProxy();
    let hangOrigin = false;
    const origin = await startOrigin((_req, _body, _attempt, res) => {
      if (hangOrigin) return; // stay open until aborted
      res.writeHead(200);
      res.end("direct-or-proxied-ok");
    });

    const rotator = new ProxyRotator({ random: () => 0 });
    const deadHref = `http://u:secret@127.0.0.1:${deadPort}/`;
    const liveHref = `http://127.0.0.1:${liveProxy.port}/`;
    let pool = [deadHref, liveHref];
    let directFallback = false;
    const quarantined: string[] = [];
    const fallbackAgent = new undici.Agent();

    const ring = withProxyRing(fallbackAgent, {
      rotator,
      getPoolHrefs: () => pool,
      directFallbackEnabled: () => directFallback,
      undici,
      onQuarantine: (info) => quarantined.push(info.display),
    });

    try {
      // 1. Dead proxy quarantined with redacted display identity -> next request uses liveProxy
      await assert.rejects(
        () => undici.fetch(`${origin.url}/test`, { dispatcher: ring }),
        (err: unknown) => {
          const cause = (err as { cause?: Error }).cause ?? (err as Error);
          return cause.message.includes(`127.0.0.1:${deadPort}`) && !cause.message.includes("secret");
        },
      );
      assert.deepEqual(quarantined, [`127.0.0.1:${deadPort}`]);
      assert.ok(rotator.cooldownLeft(deadHref, Date.now()) > 0);

      const okRes = await undici.fetch(`${origin.url}/test`, { dispatcher: ring });
      assert.equal(okRes.status, 200);
      assert.equal(liveProxy.log.length, 1);

      // 2. Abort over real undici.fetch releases inFlight without quarantining liveHref
      hangOrigin = true;
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("esc-real")), 40);
      await assert.rejects(
        () => undici.fetch(`${origin.url}/hang`, { signal: ac.signal, dispatcher: ring }),
      );
      await flush(20);
      assert.equal(rotator.inFlightCount(liveHref), 0);
      assert.equal(rotator.cooldownLeft(liveHref, Date.now()), 0);
      assert.deepEqual(quarantined, [`127.0.0.1:${deadPort}`]);
      hangOrigin = false;

      // 3. Empty pool: directFallback false blocks, true delegates to fallbackAgent
      pool = [];
      await assert.rejects(
        () => undici.fetch(`${origin.url}/empty`, { dispatcher: ring }),
        (err: unknown) => {
          const cause = (err as { cause?: NodeJS.ErrnoException }).cause;
          return cause?.code === "ENOPROXY";
        },
      );

      directFallback = true;
      const directRes = await undici.fetch(`${origin.url}/empty`, { dispatcher: ring });
      assert.equal(directRes.status, 200);
      assert.equal(await directRes.text(), "direct-or-proxied-ok");
    } finally {
      await ring.close();
      await origin.close();
      await liveProxy.close();
    }
  });

  it("integrates cleanly with DispatcherHub using () => hub.getFallback()", async () => {
    const fakeFallbackCalls: string[] = [];
    const fallback1: DispatcherLike = {
      dispatch(opts) {
        fakeFallbackCalls.push(`fb1:${String((opts as { origin?: unknown }).origin)}`);
        return true;
      },
    };
    const fallback2: DispatcherLike = {
      dispatch(opts) {
        fakeFallbackCalls.push(`fb2:${String((opts as { origin?: unknown }).origin)}`);
        return true;
      },
    };
    let currentGlobal: DispatcherLike = fallback1;
    const fakeUndici: UndiciModuleLike = {
      getGlobalDispatcher: () => currentGlobal,
      setGlobalDispatcher: (d) => {
        currentGlobal = d;
      },
    };

    resetHubForTests({ undici: fakeUndici, fallback: fallback1 });
    try {
      const hub = getOrCreateDispatcherHub();
      hub.ensureInstalled(fakeUndici);

      const ring = withProxyRing(() => hub.getFallback(), {
        rotator: new ProxyRotator({ random: () => 0 }),
        getPoolHrefs: () => [],
        directFallback: true,
        createBareAgent: () => ({ dispatch: () => true }),
      });

      hub.register({
        id: "egress:api.openai.com",
        origin: "https://api.openai.com",
        priority: HUB_PRIORITIES.EGRESS_ROUTE,
        target: ring,
      });

      currentGlobal.dispatch({ origin: "https://api.openai.com", path: "/v1/models" }, {});
      await flush(15);
      assert.deepEqual(fakeFallbackCalls, ["fb1:https://api.openai.com"]);

      // Simulate /reload replacing global dispatcher -> re-attach hub -> ring fallback tracks fb2
      currentGlobal = fallback2;
      hub.ensureInstalled(fakeUndici);
      currentGlobal.dispatch({ origin: "https://api.openai.com", path: "/v1/models" }, {});
      await flush(15);
      assert.deepEqual(fakeFallbackCalls, [
        "fb1:https://api.openai.com",
        "fb2:https://api.openai.com",
      ]);
    } finally {
      resetHubForTests({ undici: fakeUndici, fallback: fallback1 });
    }
  });
});
