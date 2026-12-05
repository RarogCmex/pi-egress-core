import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import * as undici from "undici";
import {
  getOrCreateDispatcherHub,
  HEALTH_TARGETS,
  isPrivateIp,
  probeDirectHealth,
  probeExitHealth,
  probeHealthTargetOnce,
  resetHubForTests,
  runExitHealth,
  type DispatcherLike,
  type HealthTarget,
  type ProxyProbeEndpoint,
  type UndiciModuleLike,
} from "../dist/index.js";

const SECRET_USER = "proxyUser";
const SECRET_PASS = "Sup3rS3cr3tPass!";

interface StubServer {
  url: string;
  port: number;
  hostPort: string;
  close: () => Promise<void>;
}

async function startHttpStub(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<StubServer> {
  const server = createHttpServer(handler);
  server.keepAliveTimeout = 100;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    hostPort: `127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function startProxyStub(options: {
  expectedAuth?: string;
  mode?: "forward" | "hijack-407" | "hijack-200-html" | "hang";
  delayMs?: number;
  hangMs?: number;
  viaHeader?: string;
} = {}): Promise<StubServer> {
  const mode = options.mode ?? "forward";
  return startHttpStub((req, res) => {
    if (options.expectedAuth) {
      const auth = req.headers["proxy-authorization"];
      const expectedHeader = `Basic ${Buffer.from(options.expectedAuth).toString("base64")}`;
      if (auth !== expectedHeader) {
        res.writeHead(407, { "content-type": "text/html" });
        res.end("<html>407 Proxy Authentication Required</html>");
        return;
      }
    }
    if (mode === "hijack-407") {
      res.writeHead(407, { "content-type": "text/html" });
      res.end("<html>Proxy Auth Wall</html>");
      return;
    }
    if (mode === "hijack-200-html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>Captive Portal</html>");
      return;
    }
    if (mode === "hang") {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(504, { "content-type": "text/plain" });
          res.end("gateway timeout");
        }
      }, options.hangMs ?? 5_000).unref();
      return;
    }

    const forward = () => {
      const targetUrl = req.url ?? "/";
      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("bad proxy url");
        return;
      }
      const headers: Record<string, string> = {};
      if (options.viaHeader) headers["x-test-proxy"] = options.viaHeader;
      fetch(parsed.toString(), { method: req.method ?? "GET", headers })
        .then(async (upstream) => {
          const body = await upstream.text();
          res.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "text/plain",
          });
          res.end(body);
        })
        .catch((err) => {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end(String(err));
        });
    };

    if (options.delayMs && options.delayMs > 0) {
      setTimeout(forward, options.delayMs).unref();
    } else {
      forward();
    }
  });
}

describe("exit-health: isPrivateIp and HEALTH_TARGETS", () => {
  it("identifies IPv4 and IPv6 private, loopback, ULA, link-local, unspecified, and CGNAT addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "127.255.255.254",
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.255.254",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.254",
      "::",
      "::1",
      "[::1]",
      "fe80::1",
      "fe80::1%eth0",
      "fc00::1",
      "fd12:3456:789a::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:192.168.1.1",
      "::ffff:172.16.0.1",
      "ff02::1",
    ]) {
      assert.equal(isPrivateIp(ip), true, `expected ${ip} to be private`);
    }

    for (const ip of [
      "1.1.1.1",
      "8.8.8.8",
      "172.15.255.254",
      "172.32.0.1",
      "192.167.1.1",
      "192.169.0.1",
      "100.63.255.254",
      "100.128.0.1",
      "198.51.100.10",
      "203.0.113.42",
      "2606:4700:4700::1111",
      "::ffff:8.8.8.8",
      "",
      "   ",
      "localhost",
      "not-an-ip",
    ]) {
      assert.equal(isPrivateIp(ip), false, `expected ${ip} NOT to be private`);
    }
  });

  it("defines non-AI default HEALTH_TARGETS with trace, json-ip, and text-ip modes", () => {
    const ids = HEALTH_TARGETS.map((t) => t.id);
    assert.deepEqual(ids, ["cloudflare-trace", "cloudflare-dns-trace", "ipify", "aws-checkip"]);

    for (const target of HEALTH_TARGETS) {
      assert.match(target.url, /^https:\/\//);
      assert.ok(target.parse === "trace" || target.parse === "json-ip" || target.parse === "text-ip");
      assert.equal(/(openai|anthropic|groq|nvidia|generativelanguage|deepseek)/i.test(target.url), false);
    }
  });
});

describe("exit-health: probeHealthTargetOnce", () => {
  it("parses trace, json-ip, and text-ip responses through a proxy with auth and handles timeouts/HTML/redaction", async () => {
    const traceStub = await startHttpStub((req, res) => {
      const ip = req.headers["x-test-proxy"] ? "203.0.113.55" : "198.51.100.10";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`fl=12a\nh=www.cloudflare.com\nip=${ip}\ncolo=AMS\nloc=NL\n`);
    });
    const jsonStub = await startHttpStub((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ip: "203.0.113.55" }));
    });
    const textStub = await startHttpStub((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("203.0.113.55\n");
    });
    const hangStub = await startHttpStub((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) res.end("203.0.113.55");
      }, 2_000).unref();
    });

    const goodProxy = await startProxyStub({
      expectedAuth: `${SECRET_USER}:${SECRET_PASS}`,
      viaHeader: "good",
    });
    const htmlProxy = await startProxyStub({ mode: "hijack-200-html" });

    const undiciLike = undici as unknown as UndiciModuleLike;
    const proxyHref = `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`;

    try {
      const traceTarget: HealthTarget = { id: "trace", url: `${traceStub.url}/cdn-cgi/trace`, parse: "trace" };
      const jsonTarget: HealthTarget = { id: "json", url: `${jsonStub.url}/`, parse: "json-ip" };
      const textTarget: HealthTarget = { id: "text", url: `${textStub.url}/`, parse: "text-ip" };
      const hangTarget: HealthTarget = { id: "hang", url: `${hangStub.url}/`, parse: "text-ip" };

      // Proxy trace
      const traceRes = await probeHealthTargetOnce({
        target: traceTarget,
        proxyHref,
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(traceRes.ok, true);
      assert.equal(traceRes.status, 200);
      assert.equal(traceRes.ip, "203.0.113.55");
      assert.equal(traceRes.loc, "NL");
      assert.equal(traceRes.colo, "AMS");
      assert.equal(typeof traceRes.latencyMs, "number");

      // Direct trace (no proxy)
      const directTrace = await probeHealthTargetOnce({
        target: traceTarget,
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(directTrace.ok, true);
      assert.equal(directTrace.ip, "198.51.100.10");

      // JSON-IP
      const jsonRes = await probeHealthTargetOnce({
        target: jsonTarget,
        proxyHref,
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(jsonRes.ok, true);
      assert.equal(jsonRes.ip, "203.0.113.55");

      // Text-IP
      const textRes = await probeHealthTargetOnce({
        target: textTarget,
        proxyHref,
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(textRes.ok, true);
      assert.equal(textRes.ip, "203.0.113.55");

      // Strict timeout
      const timeoutRes = await probeHealthTargetOnce({
        target: hangTarget,
        proxyHref,
        undici: undiciLike,
        timeoutMs: 80,
      });
      assert.equal(timeoutRes.ok, false);
      assert.ok(timeoutRes.error);
      assert.equal(timeoutRes.error.includes(SECRET_PASS), false);

      // HTML captive portal returns ok: false
      const htmlRes = await probeHealthTargetOnce({
        target: traceTarget,
        proxyHref: `http://${SECRET_USER}:${SECRET_PASS}@${htmlProxy.hostPort}`,
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(htmlRes.ok, false);
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.ip, undefined);

      // Wrong auth returns 407 and never leaks credentials
      const badAuthRes = await probeHealthTargetOnce({
        target: traceTarget,
        proxyHref: `http://wrong:${SECRET_PASS}@${goodProxy.hostPort}`,
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(badAuthRes.ok, false);
      assert.equal(badAuthRes.status, 407);
      assert.equal(JSON.stringify(badAuthRes).includes(SECRET_PASS), false);
    } finally {
      await Promise.all([
        traceStub.close(),
        jsonStub.close(),
        textStub.close(),
        hangStub.close(),
        goodProxy.close(),
        htmlProxy.close(),
      ]);
    }
  });
});

describe("exit-health: probeDirectHealth", () => {
  it("fetches direct public IP baseline, skips failing or private targets, and prefers DispatcherHub fallback", async () => {
    const failingStub = await startHttpStub((_req, res) => {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("down");
    });
    const privateStub = await startHttpStub((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ip: "192.168.1.1" }));
    });
    const publicStub = await startHttpStub((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ip=198.51.100.77\nloc=DE\ncolo=FRA\n");
    });

    const undiciLike = undici as unknown as UndiciModuleLike;
    const realDefault = undiciLike.getGlobalDispatcher();
    try {
      const targets: HealthTarget[] = [
        { id: "down", url: `${failingStub.url}/`, parse: "text-ip" },
        { id: "private", url: `${privateStub.url}/`, parse: "json-ip" },
        { id: "public", url: `${publicStub.url}/cdn-cgi/trace`, parse: "trace" },
      ];

      const direct = await probeDirectHealth({
        targets,
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(direct.ok, true);
      assert.equal(direct.ip, "198.51.100.77");
      assert.equal(direct.loc, "DE");
      assert.equal(direct.colo, "FRA");
      assert.equal(direct.targetId, "public");

      // Hub fallback usage: if hub is installed on undici, probeDirectHealth uses hub.getFallback()
      resetHubForTests();
      let usedFallback = false;
      const fakeFallback: DispatcherLike = {
        dispatch(opts, handler) {
          usedFallback = true;
          return realDefault.dispatch(opts, handler);
        },
      };
      const fakeUndici: UndiciModuleLike = {
        ...undici,
        getGlobalDispatcher: () => fakeFallback,
        setGlobalDispatcher: (d: unknown) => undici.setGlobalDispatcher(d as never),
      } as unknown as UndiciModuleLike;
      const hub = getOrCreateDispatcherHub();
      hub.ensureInstalled(fakeUndici);

      const viaFallback = await probeDirectHealth({
        targets: [targets[2]],
        undici: undiciLike,
        timeoutMs: 1_000,
      });
      assert.equal(viaFallback.ok, true);
      assert.equal(viaFallback.ip, "198.51.100.77");
      assert.equal(usedFallback, true);
    } finally {
      resetHubForTests();
      undiciLike.setGlobalDispatcher(realDefault);
      await Promise.all([failingStub.close(), privateStub.close(), publicStub.close()]);
    }
  });
});

describe("exit-health: probeExitHealth", () => {
  it("aggregates multi-target multi-round probes into ok, slow, unreachable, hijack (direct match, private IP, 407/HTML), and unknown", async () => {
    const traceCalls: number[] = [];
    const jsonCalls: number[] = [];
    let currentStubIp = "203.0.113.88";
    let returnParseableEmpty = false;

    const traceStub = await startHttpStub((_req, res) => {
      traceCalls.push(Date.now());
      if (returnParseableEmpty) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("fl=123\nh=trace.local\nloc=NL\ncolo=AMS\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`fl=123\nip=${currentStubIp}\nloc=US\ncolo=SJC\n`);
    });
    const jsonStub = await startHttpStub((_req, res) => {
      jsonCalls.push(Date.now());
      if (returnParseableEmpty) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ip: currentStubIp }));
    });
    const deadStub = await startHttpStub((_req, res) => {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("bad gateway");
    });

    const goodProxy = await startProxyStub({ expectedAuth: `${SECRET_USER}:${SECRET_PASS}` });
    const slowProxy = await startProxyStub({ delayMs: 60 });
    const hijack407Proxy = await startProxyStub({ mode: "hijack-407" });
    const hijackHtmlProxy = await startProxyStub({ mode: "hijack-200-html" });

    // Grab an unused closed local port for genuine ECONNREFUSED unreachable test
    const deadProxy = await startProxyStub();
    const deadHostPort = deadProxy.hostPort;
    await deadProxy.close();

    const targets: HealthTarget[] = [
      { id: "trace", url: `${traceStub.url}/cdn-cgi/trace`, parse: "trace" },
      { id: "json", url: `${jsonStub.url}/`, parse: "json-ip" },
      { id: "partial-down", url: `${deadStub.url}/`, parse: "text-ip" },
    ];
    const undiciLike = undici as unknown as UndiciModuleLike;
    const directIp = "198.51.100.1";

    try {
      // 1. Healthy exit across 2 rounds even when 1 of 3 targets fails
      const okRes = await probeExitHealth({
        href: `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`,
        targets,
        rounds: 2,
        timeoutMs: 1_000,
        slowMs: 500,
        directIp,
        undici: undiciLike,
      });
      assert.equal(okRes.outcome, "ok");
      assert.equal(okRes.display, goodProxy.hostPort);
      assert.equal(okRes.href, `http://${goodProxy.hostPort}/`);
      assert.equal(okRes.exitIp, "203.0.113.88");
      assert.equal(okRes.directIp, directIp);
      assert.equal(okRes.loc, "US");
      assert.equal(okRes.colo, "SJC");
      assert.equal(typeof okRes.latencyMs, "number");
      assert.equal(traceCalls.length, 2);
      assert.equal(jsonCalls.length, 2);
      assert.equal(JSON.stringify(okRes).includes(SECRET_PASS), false);

      // 2. Slow exit (latency > slowMs)
      const slowRes = await probeExitHealth({
        href: `http://${slowProxy.hostPort}`,
        targets: [targets[0], targets[1]],
        rounds: 2,
        timeoutMs: 1_000,
        slowMs: 40,
        directIp,
        undici: undiciLike,
      });
      assert.equal(slowRes.outcome, "slow");
      assert.equal(slowRes.exitIp, "203.0.113.88");
      assert.ok((slowRes.latencyMs ?? 0) > 40);

      // 3. Unreachable exit (closed port)
      const unreachableRes = await probeExitHealth({
        href: `http://${SECRET_USER}:${SECRET_PASS}@${deadHostPort}`,
        targets: [targets[0], targets[1]],
        rounds: 2,
        timeoutMs: 500,
        directIp,
        undici: undiciLike,
      });
      assert.equal(unreachableRes.outcome, "unreachable");
      assert.ok(unreachableRes.error);
      assert.equal(JSON.stringify(unreachableRes).includes(SECRET_PASS), false);

      // 4. Hijack: exit IP equals direct IP (transparent proxy)
      currentStubIp = directIp;
      const transparentHijack = await probeExitHealth({
        href: `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`,
        targets: [targets[0], targets[1]],
        rounds: 2,
        timeoutMs: 1_000,
        directIp,
        undici: undiciLike,
      });
      assert.equal(transparentHijack.outcome, "hijack");
      assert.equal(transparentHijack.exitIp, directIp);

      // 5. Hijack: exit IP is private/loopback
      currentStubIp = "10.20.30.40";
      const privateHijack = await probeExitHealth({
        href: `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`,
        targets: [targets[0], targets[1]],
        rounds: 1,
        timeoutMs: 1_000,
        directIp,
        undici: undiciLike,
      });
      assert.equal(privateHijack.outcome, "hijack");
      assert.equal(privateHijack.exitIp, "10.20.30.40");

      // 6. Hijack: 407 wall and HTML interstitial
      currentStubIp = "203.0.113.88";
      const wall407 = await probeExitHealth({
        href: `http://${hijack407Proxy.hostPort}`,
        targets: [targets[0]],
        rounds: 1,
        timeoutMs: 1_000,
        directIp,
        undici: undiciLike,
      });
      assert.equal(wall407.outcome, "hijack");

      const wallHtml = await probeExitHealth({
        href: `http://${hijackHtmlProxy.hostPort}`,
        targets: [targets[0], targets[1]],
        rounds: 1,
        timeoutMs: 1_000,
        directIp,
        undici: undiciLike,
      });
      assert.equal(wallHtml.outcome, "hijack");

      // 7. Unknown: responses parseable but no public IP could be extracted
      returnParseableEmpty = true;
      const unknownRes = await probeExitHealth({
        href: `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`,
        targets: [targets[0], targets[1]],
        rounds: 1,
        timeoutMs: 1_000,
        directIp,
        undici: undiciLike,
      });
      assert.equal(unknownRes.outcome, "unknown");
      assert.equal(unknownRes.loc, "NL");
      assert.equal(unknownRes.colo, "AMS");
    } finally {
      await Promise.all([
        traceStub.close(),
        jsonStub.close(),
        deadStub.close(),
        goodProxy.close(),
        slowProxy.close(),
        hijack407Proxy.close(),
        hijackHtmlProxy.close(),
      ]);
    }
  });
});

describe("exit-health: runExitHealth", () => {
  it("enforces concurrency <= 2, auto-probes direct baseline, supports only filter, abort, and redacts credentials", async () => {
    let activeProxies = 0;
    let maxActiveProxies = 0;
    let completedProxies = 0;

    const ipStub = await startHttpStub((req, res) => {
      const via = req.headers["x-test-proxy"];
      const ip = via ? `203.0.113.${via}` : "198.51.100.1";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ip }));
    });

    const startTrackedProxy = async (id: string, mode: "ok" | "transparent" | "slow" = "ok") => {
      return startHttpStub((req, res) => {
        activeProxies += 1;
        maxActiveProxies = Math.max(maxActiveProxies, activeProxies);
        const finish = () => {
          activeProxies -= 1;
          completedProxies += 1;
        };
        const auth = req.headers["proxy-authorization"];
        const expected = `Basic ${Buffer.from(`${SECRET_USER}:${SECRET_PASS}`).toString("base64")}`;
        if (auth !== expected) {
          res.writeHead(407, { "content-type": "text/html" });
          res.end("<html>407</html>");
          finish();
          return;
        }
        const run = () => {
          const headers: Record<string, string> = {};
          if (mode !== "transparent") headers["x-test-proxy"] = id;
          fetch(req.url ?? ipStub.url, { headers })
            .then(async (up) => {
              const body = await up.text();
              res.writeHead(up.status, { "content-type": "application/json" });
              res.end(body);
            })
            .catch((err) => {
              res.writeHead(502);
              res.end(String(err));
            })
            .finally(finish);
        };
        setTimeout(run, mode === "slow" ? 65 : 20).unref();
      });
    };

    const p1 = await startTrackedProxy("11", "ok");
    const p2 = await startTrackedProxy("12", "transparent");
    const p3 = await startTrackedProxy("13", "slow");
    const p4 = await startTrackedProxy("14", "ok");

    const targets: HealthTarget[] = [{ id: "ip", url: `${ipStub.url}/`, parse: "json-ip" }];
    const undiciLike = undici as unknown as UndiciModuleLike;
    const endpoints: ProxyProbeEndpoint[] = [
      { href: `http://${SECRET_USER}:${SECRET_PASS}@${p1.hostPort}`, display: `${SECRET_USER}:${SECRET_PASS}@${p1.hostPort}` },
      { href: `http://${SECRET_USER}:${SECRET_PASS}@${p2.hostPort}`, display: p2.hostPort },
      { href: `http://${SECRET_USER}:${SECRET_PASS}@${p3.hostPort}`, display: p3.hostPort },
      { href: `http://${SECRET_USER}:${SECRET_PASS}@${p4.hostPort}`, display: p4.hostPort },
    ];

    try {
      // 1. Bounded concurrency <= 2 even when caller requests 10; auto directIp baseline
      const full = await runExitHealth(endpoints, {
        targets,
        rounds: 1,
        timeoutMs: 1_000,
        slowMs: 45,
        concurrency: 10,
        undici: undiciLike,
      });
      assert.ok(maxActiveProxies <= 2, `expected maxActiveProxies <= 2, got ${maxActiveProxies}`);
      assert.equal(full.aborted, false);
      assert.equal(full.probed, 4);
      assert.equal(full.skipped, 0);
      assert.equal(full.directIp, "198.51.100.1");
      assert.equal(full.rows.length, 4);

      assert.equal(full.rows[0].display, p1.hostPort);
      assert.equal(full.rows[0].href, `http://${p1.hostPort}/`);
      assert.equal(full.rows[0].outcome, "ok");
      assert.equal(full.rows[0].exitIp, "203.0.113.11");

      assert.equal(full.rows[1].outcome, "hijack");
      assert.equal(full.rows[1].exitIp, "198.51.100.1");

      assert.equal(full.rows[2].outcome, "slow");
      assert.equal(full.rows[3].outcome, "ok");

      const serialized = JSON.stringify(full);
      assert.equal(serialized.includes(SECRET_PASS), false);
      assert.equal(serialized.includes(SECRET_USER), false);

      // 2. `only` display filter
      const filtered = await runExitHealth(endpoints, {
        targets,
        rounds: 1,
        timeoutMs: 1_000,
        only: [p2.hostPort, p4.hostPort],
        directIp: "198.51.100.1",
        undici: undiciLike,
      });
      assert.equal(filtered.aborted, false);
      assert.equal(filtered.probed, 2);
      assert.equal(filtered.skipped, 2);
      assert.deepEqual(
        filtered.rows.map((r) => r.display),
        [p2.hostPort, p4.hostPort],
      );

      // 3. Abort mid-run
      const baseCompleted = completedProxies;
      const aborted = await runExitHealth(endpoints, {
        targets,
        rounds: 1,
        concurrency: 1,
        timeoutMs: 1_000,
        directIp: "198.51.100.1",
        undici: undiciLike,
        isAborted: () => completedProxies >= baseCompleted + 1,
      });
      assert.equal(aborted.aborted, true);
      assert.equal(aborted.probed, 1);
      assert.equal(aborted.skipped, 3);
      assert.equal(aborted.rows.length, 1);

      // 4. String endpoints + invalid proxy URL redacts credentials cleanly
      const mixed = await runExitHealth(
        [
          `http://${SECRET_USER}:${SECRET_PASS}@${p1.hostPort}`,
          `socks4://${SECRET_USER}:${SECRET_PASS}@203.0.113.99:1080`,
        ],
        {
          targets,
          rounds: 1,
          timeoutMs: 1_000,
          directIp: "198.51.100.1",
          undici: undiciLike,
        },
      );
      assert.equal(mixed.probed, 2);
      assert.equal(mixed.rows[0].outcome, "ok");
      assert.equal(mixed.rows[1].outcome, "unreachable");
      assert.equal(mixed.rows[1].display, "203.0.113.99:1080");
      assert.equal(JSON.stringify(mixed).includes(SECRET_PASS), false);
      assert.equal(JSON.stringify(mixed).includes(SECRET_USER), false);
    } finally {
      await Promise.all([ipStub.close(), p1.close(), p2.close(), p3.close(), p4.close()]);
    }
  });

  it("supports custom DispatcherLike without undici.request and canonical IPv6 direct-IP hijack comparison", async () => {
    const ipv6JsonStub = await startHttpStub((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ip: "2001:0db8:0000:0000:0000:0000:0000:0001" }));
    });
    const proxy = await startProxyStub();
    const undiciLike = undici as unknown as UndiciModuleLike;

    try {
      // Custom DispatcherLike without undici.request
      const customDispatcher: DispatcherLike = {
        dispatch(_opts, handler) {
          const h = handler as {
            onHeaders?: (status: number, headers: unknown[]) => boolean;
            onData?: (chunk: Buffer) => boolean;
            onComplete?: () => void;
          };
          h.onHeaders?.(200, []);
          h.onData?.(Buffer.from("198.51.100.200\n"));
          h.onComplete?.();
          return true;
        },
      };
      const fakeNoRequestUndici: UndiciModuleLike = {
        getGlobalDispatcher: () => customDispatcher,
        setGlobalDispatcher: () => {},
      };
      const viaDispatcher = await probeHealthTargetOnce({
        target: { id: "t", url: "http://127.0.0.1:9/ip", parse: "text-ip" },
        undici: fakeNoRequestUndici,
        dispatcher: customDispatcher,
        timeoutMs: 500,
      });
      assert.equal(viaDispatcher.ok, true);
      assert.equal(viaDispatcher.ip, "198.51.100.200");

      // IPv6 canonical equality triggers hijack when exitIp == directIp in expanded vs compressed form
      const ipv6Hijack = await probeExitHealth({
        href: `http://${proxy.hostPort}`,
        targets: [{ id: "json", url: `${ipv6JsonStub.url}/`, parse: "json-ip" }],
        rounds: 1,
        timeoutMs: 1_000,
        directIp: "2001:db8::1",
        undici: undiciLike,
      });
      assert.equal(ipv6Hijack.outcome, "hijack");
    } finally {
      await Promise.all([ipv6JsonStub.close(), proxy.close()]);
    }
  });
});
