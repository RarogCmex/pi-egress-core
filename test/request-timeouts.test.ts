import { describe, it } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import {
  bufferRequestBody,
  extractModelIdFromRequestBody,
  isRequestTimeoutError,
  resolvePiUndici,
  withRequestTimeouts,
  type RequestTimeoutEvent,
} from "../dist/index.js";

function codeInChain(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur && typeof cur === "object"; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string") return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

function startHttpScenario(
  scenario: (res: http.ServerResponse, req: http.IncomingMessage) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      scenario(res, req);
    });
  });
  server.keepAliveTimeout = 200;
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function startSocks5Proxy(): Promise<{ port: number; connects: number; close: () => Promise<void> }> {
  let connects = 0;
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
        connects += 1;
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
        get connects() {
          return connects;
        },
        close: () =>
          new Promise<void>((done) => {
            for (const sock of sockets) sock.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

describe("isRequestTimeoutError", () => {
  it("recognizes undici timeout codes, plugin-scoped codes, text forms, and nested causes", () => {
    assert.equal(isRequestTimeoutError(Object.assign(new Error("x"), { code: "UND_ERR_HEADERS_TIMEOUT" })), true);
    assert.equal(isRequestTimeoutError(Object.assign(new Error("x"), { code: "UND_ERR_BODY_TIMEOUT" })), true);
    assert.equal(isRequestTimeoutError(Object.assign(new Error("x"), { code: "PI_EGRESS_HEADERS_TIMEOUT" })), true);
    assert.equal(isRequestTimeoutError(Object.assign(new Error("x"), { code: "PI_EGRESS_BODY_TIMEOUT" })), true);
    assert.equal(isRequestTimeoutError(Object.assign(new Error("x"), { code: "PI_NVIDIA_PLUS_HEADERS_TIMEOUT" })), true);
    assert.equal(isRequestTimeoutError(Object.assign(new Error("x"), { code: "PI_GROQ_PLUS_BODY_TIMEOUT" })), true);
    assert.equal(isRequestTimeoutError(new Error("Headers Timeout Error")), true);
    assert.equal(isRequestTimeoutError(new Error("Body Timeout Error")), true);
    assert.equal(
      isRequestTimeoutError(
        new Error("fetch failed", { cause: Object.assign(new Error("y"), { code: "PI_EGRESS_HEADERS_TIMEOUT" }) }),
      ),
      true,
    );
    assert.equal(
      isRequestTimeoutError(
        new AggregateError([Object.assign(new Error("y"), { code: "UND_ERR_BODY_TIMEOUT" })], "agg"),
      ),
      true,
    );

    assert.equal(isRequestTimeoutError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), false);
    assert.equal(isRequestTimeoutError(new Error("socket disconnected")), false);
    assert.equal(isRequestTimeoutError(null), false);
    assert.equal(isRequestTimeoutError("string"), false);
  });
});

describe("withRequestTimeouts over HTTP and SOCKS5", () => {
  it("fires headersTimeoutMs watchdog with plugin-scoped code and onTimeout metadata when server stalls", async () => {
    const resolved = resolvePiUndici();
    assert.ok(resolved.undici);
    const undici = resolved.undici as unknown as {
      Agent: new () => { dispatch(o: unknown, h: unknown): boolean; close(): Promise<void> };
      fetch: (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
    };

    const server = await startHttpScenario(() => {
      // intentionally hang before headers
    });
    const agent = new undici.Agent();
    const events: RequestTimeoutEvent[] = [];
    const timed = withRequestTimeouts(agent, {
      headersTimeoutMs: 120,
      bodyTimeoutMs: 5_000,
      codePrefix: "PI_CUSTOM_PLUGIN",
      onTimeout: (e) => events.push(e),
    });

    try {
      const started = Date.now();
      let caught: unknown;
      try {
        const res = await undici.fetch(`${server.url}/v1/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ model: "llama-3.3-70b" }),
          dispatcher: timed,
        });
        await res.text();
      } catch (err) {
        caught = err;
      }
      const elapsed = Date.now() - started;
      assert.ok(caught instanceof Error);
      assert.ok(elapsed < 2_000, `headers timeout fired too slowly: ${elapsed}ms`);
      assert.equal(codeInChain(caught), "PI_CUSTOM_PLUGIN_HEADERS_TIMEOUT");
      assert.equal(isRequestTimeoutError(caught), true);
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, "headers");
      assert.equal(events[0].timeoutMs, 120);
      assert.equal(events[0].code, "PI_CUSTOM_PLUGIN_HEADERS_TIMEOUT");
      assert.equal(events[0].origin, server.url);

      // Direct dispatch with buffered JSON body also populates modelId on timeout event
      const bufferedBody = await bufferRequestBody(JSON.stringify({ model: "llama-3.3-70b" }));
      assert.equal(extractModelIdFromRequestBody(bufferedBody), "llama-3.3-70b");
      const directErr = await new Promise<unknown>((resolve) => {
        timed.dispatch(
          { origin: server.url, path: "/v1/chat/completions", method: "POST", body: bufferedBody },
          {
            onRequestStart() {},
            onResponseStart() {},
            onResponseData() {},
            onResponseEnd() {
              resolve(new Error("unexpected end"));
            },
            onResponseError(_c: unknown, e: unknown) {
              resolve(e);
            },
          },
        );
      });
      assert.equal(isRequestTimeoutError(directErr), true);
      assert.equal(events.length, 2);
      assert.equal(events[1].modelId, "llama-3.3-70b");
    } finally {
      await timed.close();
      await server.close();
    }
  });

  it("fires bodyTimeoutMs on stalled stream and resets body timer across active chunks", async () => {
    const resolved = resolvePiUndici();
    assert.ok(resolved.undici);
    const undici = resolved.undici as unknown as {
      Agent: new () => { dispatch(o: unknown, h: unknown): boolean; close(): Promise<void> };
      fetch: (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
    };

    // Stalled stream after first chunk
    const stalledServer = await startHttpScenario((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: chunk-1\n\n");
    });
    const agent = new undici.Agent();
    const events: RequestTimeoutEvent[] = [];
    const timed = withRequestTimeouts(agent, {
      headersTimeoutMs: 5_000,
      bodyTimeoutMs: 120,
      onTimeout: (e) => events.push(e),
    });

    try {
      let caught: unknown;
      try {
        const res = await undici.fetch(stalledServer.url, { dispatcher: timed });
        await res.text();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof Error);
      assert.equal(codeInChain(caught), "PI_EGRESS_BODY_TIMEOUT");
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, "body");
    } finally {
      await stalledServer.close();
    }

    // Active chunked stream within bodyTimeoutMs completes cleanly
    const activeServer = await startHttpScenario((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let i = 0;
      const timer = setInterval(() => {
        i += 1;
        res.write(`data: tick-${i}\n\n`);
        if (i >= 3) {
          clearInterval(timer);
          res.end();
        }
      }, 70);
      res.on("close", () => clearInterval(timer));
    });
    const activeTimed = withRequestTimeouts(agent, {
      headersTimeoutMs: 5_000,
      bodyTimeoutMs: 250,
    });
    try {
      const res = await undici.fetch(activeServer.url, { dispatcher: activeTimed });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.match(body, /tick-3/);
    } finally {
      await activeTimed.close();
      await activeServer.close();
    }
  });

  it("enforces headersTimeoutMs over Socks5ProxyAgent when origin hangs", async () => {
    const resolved = resolvePiUndici();
    assert.ok(resolved.undici?.Socks5ProxyAgent);
    const undici = resolved.undici as unknown as {
      Socks5ProxyAgent: new (url: string) => { dispatch(o: unknown, h: unknown): boolean; close(): Promise<void> };
      fetch: (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
    };

    const socks = await startSocks5Proxy();
    const server = await startHttpScenario(() => {
      // hang before headers
    });
    const socksAgent = new undici.Socks5ProxyAgent(`socks5://127.0.0.1:${socks.port}`);
    const timed = withRequestTimeouts(socksAgent, {
      headersTimeoutMs: 140,
      bodyTimeoutMs: 5_000,
    });

    try {
      const started = Date.now();
      let caught: unknown;
      try {
        await undici.fetch(`${server.url}/v1/models`, { dispatcher: timed });
      } catch (err) {
        caught = err;
      }
      const elapsed = Date.now() - started;
      assert.ok(caught instanceof Error);
      assert.ok(elapsed < 2_000, `SOCKS5 headers timeout took too long: ${elapsed}ms`);
      assert.equal(socks.connects, 1);
      assert.equal(codeInChain(caught), "PI_EGRESS_HEADERS_TIMEOUT");
      assert.equal(isRequestTimeoutError(caught), true);
    } finally {
      await timed.close();
      await server.close();
      await socks.close();
    }
  });
});
