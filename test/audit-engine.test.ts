import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as undici from "undici";
import {
  auditProxyPool,
  DEFAULT_EGRESS_DEFAULTS,
  EgressConfig,
  probeExitAgainstTargets,
  runProxyPoolAuditCli,
  type ProbeTarget,
  type UndiciModuleLike,
} from "../dist/index.js";

const SECRET_USER = "aliceUser";
const SECRET_PASS = "Sup3rS3cr3tPass!";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-egress-audit-test-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    hostPort: `127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Local HTTP proxy stub supporting absolute-URI forwarding to local HTTP target stubs,
 * optional Proxy-Authorization verification, simulated 407 walls, HTML interstitials,
 * and artificial delays.
 */
async function startProxyStub(options: {
  expectedAuth?: string;
  mode?: "forward" | "hijack-407" | "hijack-200-html" | "hang";
  delayMs?: number;
  hangMs?: number;
}): Promise<StubServer> {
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
      res.end("<html>Vendor Interstitial</html>");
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
      fetch(parsed.toString(), { method: req.method ?? "GET" })
        .then(async (upstream) => {
          const body = await upstream.text();
          res.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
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

describe("audit-engine programmatic APIs over local HTTP/proxy stubs", () => {
  it("probes exits against multi-provider targets, applies --require vs advisory notes, and detects hijack/mismatch/slow/hang", async () => {
    const nvidiaStub = await startHttpStub((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    const deepseekStub = await startHttpStub((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Authentication Fails (governor)" } }));
    });
    const staleStub = await startHttpStub((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Path not found" }));
    });

    const goodProxy = await startProxyStub({ expectedAuth: `${SECRET_USER}:${SECRET_PASS}` });
    const slowProxy = await startProxyStub({ delayMs: 60 });
    const hijackProxy = await startProxyStub({ mode: "hijack-407" });
    const hangProxy = await startProxyStub({ mode: "hang", hangMs: 2_500 });

    const targets: ProbeTarget[] = [
      { id: "nvidia", label: "NVIDIA", url: `${nvidiaStub.url}/v1/models`, expectation: "json", okStatuses: [200, 401] },
      { id: "deepseek", label: "DeepSeek", url: `${deepseekStub.url}/models`, expectation: "json", okStatuses: [401] },
      { id: "stale", label: "Stale", url: `${staleStub.url}/v1/models`, expectation: "json", okStatuses: [401] },
    ];

    try {
      const undiciLike = undici as unknown as UndiciModuleLike;

      // 1. Good proxy with required=nvidia and secondary=stale -> overall ok with advisory note
      const singleProbe = await probeExitAgainstTargets({
        proxyHref: `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`,
        targets: [targets[0], targets[1], targets[2]],
        requireIds: ["nvidia", "deepseek"],
        rounds: 2,
        timeoutMs: 1_000,
        slowMs: 500,
        roundDelayMs: 5,
        undici: undiciLike,
      });
      assert.equal(singleProbe.combined.verdict, "ok");
      assert.equal(singleProbe.combined.notes.length, 1);
      assert.match(singleProbe.combined.notes[0], /^stale: mismatch/);
      assert.equal(JSON.stringify(singleProbe).includes(SECRET_PASS), false);

      // 2. Full pool audit covering ok, slow, hijack (407), and hang
      const audit = await auditProxyPool({
        entries: [
          `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`,
          `http://${SECRET_USER}:${SECRET_PASS}@${slowProxy.hostPort}`,
          `http://${SECRET_USER}:${SECRET_PASS}@${hijackProxy.hostPort}`,
          `http://${SECRET_USER}:${SECRET_PASS}@${hangProxy.hostPort}`,
        ],
        poolSource: "test-pool",
        targets: [targets[0], targets[2]],
        requireIds: "nvidia",
        rounds: 2,
        timeoutMs: 180,
        slowMs: 40,
        roundDelayMs: 5,
        concurrency: 2,
        includeBaseline: false,
        undici: undiciLike,
      });

      const byDisplay = new Map(audit.results.map((r) => [r.display, r]));
      assert.equal(byDisplay.get(goodProxy.hostPort)?.verdict, "ok");
      assert.equal(byDisplay.get(goodProxy.hostPort)?.notes.length, 1);
      assert.equal(byDisplay.get(slowProxy.hostPort)?.verdict, "slow");
      assert.equal(byDisplay.get(hijackProxy.hostPort)?.verdict, "hijack");
      assert.equal(byDisplay.get(hangProxy.hostPort)?.verdict, "hang");

      assert.equal(audit.unstable.includes(goodProxy.hostPort), false);
      assert.equal(audit.unstable.includes(hijackProxy.hostPort), true);

      const serialized = JSON.stringify(audit);
      assert.equal(serialized.includes(SECRET_PASS), false);
      assert.equal(serialized.includes(SECRET_USER), false);
    } finally {
      await Promise.all([
        nvidiaStub.close(),
        deepseekStub.close(),
        staleStub.close(),
        goodProxy.close(),
        slowProxy.close(),
        hijackProxy.close(),
        hangProxy.close(),
      ]);
    }
  });
});

describe("audit-engine CLI subcommands (audit, add, prune, normalize, providers) and egress.json pools", () => {
  it("runs audit, add, prune, normalize, providers, and --list-providers offline with 0600 writes and zero credential leaks", async () => {
    const targetStub = await startHttpStub((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "keyless ok" }));
    });
    const egressStub = await startHttpStub((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ip: "198.51.100.77" }));
    });
    const goodProxy = await startProxyStub({ expectedAuth: `${SECRET_USER}:${SECRET_PASS}` });
    const secondProxy = await startProxyStub({ expectedAuth: `${SECRET_USER}:${SECRET_PASS}` });
    const hijackProxy = await startProxyStub({ mode: "hijack-200-html" });

    try {
      await withTempDir(async (dir) => {
        const poolFile = join(dir, "nvidia-proxies.json");
        const reportDir = join(dir, "reports");
        writeFileSync(
          poolFile,
          JSON.stringify({
            proxies: [
              `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}/`,
              `http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`, // duplicate to normalize
            ],
          }),
          { mode: 0o600 },
        );

        const undiciLike = undici as unknown as UndiciModuleLike;
        const targetOverrides = {
          nvidia: { url: `${targetStub.url}/v1/models`, expectation: "json" as const, okStatuses: [401] },
          deepseek: { url: `${targetStub.url}/models`, expectation: "json" as const, okStatuses: [401] },
        };

        const runCli = async (argv: string[]) => {
          const outLines: string[] = [];
          const errLines: string[] = [];
          const code = await runProxyPoolAuditCli(argv, {
            defaultProvider: "nvidia",
            defaultPoolPath: poolFile,
            targetOverrides,
            egressUrl: `${egressStub.url}/?format=json`,
            reportDir,
            roundDelayMs: 5,
            undici: undiciLike,
            cwd: dir,
            stdout: (l) => outLines.push(l),
            stderr: (l) => errLines.push(l),
          });
          const allText = `${outLines.join("\n")}\n${errLines.join("\n")}`;
          assert.equal(allText.includes(SECRET_PASS), false, "CLI output must never contain proxy password");
          assert.equal(allText.includes(SECRET_USER), false, "CLI output must never contain proxy username");
          return { code, stdout: outLines.join("\n"), stderr: errLines.join("\n") };
        };

        // 1. --list-providers
        const listRes = await runCli(["--list-providers"]);
        assert.equal(listRes.code, 0);
        assert.match(listRes.stdout, /deepseek\s+json\s+401/);

        // 2. normalize --write
        const normRes = await runCli(["normalize", "--write", "--out", join(reportDir, "norm.json")]);
        assert.equal(normRes.code, 0);
        const normPool = JSON.parse(readFileSync(poolFile, "utf8")) as { proxies: string[] };
        assert.deepEqual(normPool.proxies, [`http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`]);
        if (process.platform !== "win32") {
          assert.equal(statSync(poolFile).mode & 0o777, 0o600);
        }

        // 3. audit with --egress and report verification
        const auditReportPath = join(reportDir, "audit.json");
        const auditRes = await runCli([
          "audit",
          "--providers",
          "nvidia,deepseek",
          "--require",
          "nvidia",
          "--rounds",
          "2",
          "--timeout",
          "1000",
          "--slow-ms",
          "800",
          "--egress",
          "--no-baseline",
          "--fail-on-unstable",
          "--out",
          auditReportPath,
        ]);
        assert.equal(auditRes.code, 0);
        assert.equal(existsSync(auditReportPath), true);
        const reportText = readFileSync(auditReportPath, "utf8");
        assert.equal(reportText.includes(SECRET_PASS), false);
        const auditReport = JSON.parse(reportText) as { results: Array<{ display: string; verdict: string; egress?: string }> };
        assert.equal(auditReport.results[0].display, goodProxy.hostPort);
        assert.equal(auditReport.results[0].verdict, "ok");
        assert.equal(auditReport.results[0].egress, "198.51.100.77");

        // 4. add --candidates with host:port:user:pass (--swap-auth) + bad hijack exit
        const candidatesPath = join(dir, "candidates.txt");
        writeFileSync(
          candidatesPath,
          [
            `${secondProxy.hostPort}:${SECRET_PASS}:${SECRET_USER}`, // swapped order -> needs --swap-auth
            `http://${SECRET_USER}:${SECRET_PASS}@${hijackProxy.hostPort}`, // hijack -> rejected
          ].join("\n"),
        );
        const addRes = await runCli([
          "add",
          "--candidates",
          candidatesPath,
          "--swap-auth",
          "--rounds",
          "2",
          "--timeout",
          "1000",
          "--no-baseline",
          "--write",
          "--out",
          join(reportDir, "add.json"),
        ]);
        assert.equal(addRes.code, 0);
        const afterAdd = JSON.parse(readFileSync(poolFile, "utf8")) as { proxies: string[] };
        assert.equal(afterAdd.proxies.length, 2);
        assert.ok(afterAdd.proxies.some((u) => u.includes(secondProxy.hostPort)));
        assert.equal(afterAdd.proxies.some((u) => u.includes(hijackProxy.hostPort)), false);

        // Verify backup files created with 0600
        const backups = readdirSync(dir).filter((f) => f.startsWith("nvidia-proxies.json.bak-"));
        assert.ok(backups.length >= 2);
        if (process.platform !== "win32") {
          for (const bak of backups) {
            assert.equal(statSync(join(dir, bak)).mode & 0o777, 0o600);
          }
        }

        // 5. providers --via <display>
        const provRes = await runCli([
          "providers",
          "--providers",
          "nvidia,deepseek",
          "--via",
          goodProxy.hostPort,
          "--timeout",
          "1000",
          "--out",
          join(reportDir, "providers.json"),
        ]);
        assert.equal(provRes.code, 0);
        assert.match(provRes.stdout, /2\/2/);

        // 6. prune --drop (and refuse empty wipe)
        const wipeRes = await runCli([
          "prune",
          "--drop",
          `${goodProxy.hostPort},${secondProxy.hostPort}`,
          "--no-out",
        ]);
        assert.equal(wipeRes.code, 1);

        const pruneRes = await runCli([
          "prune",
          "--drop",
          secondProxy.hostPort,
          "--write",
          "--out",
          join(reportDir, "prune.json"),
        ]);
        assert.equal(pruneRes.code, 0);
        const afterPrune = JSON.parse(readFileSync(poolFile, "utf8")) as { proxies: string[] };
        assert.deepEqual(afterPrune.proxies, [`http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`]);

        // 7. egress.json pool selection (--egress-config + --egress-pool)
        const egressPath = join(dir, "egress.json");
        const egressCfg = new EgressConfig({ path: egressPath });
        egressCfg.save({
          pools: {
            main: [`http://${SECRET_USER}:${SECRET_PASS}@${goodProxy.hostPort}`],
            alt: [`http://${SECRET_USER}:${SECRET_PASS}@${secondProxy.hostPort}`],
          },
          compatiblePluginDefault: "main",
          globalDefault: null,
          globalDefaultScope: "providers",
          defaults: { ...DEFAULT_EGRESS_DEFAULTS },
          routes: { deepseek: "main" },
        });
        chmodSync(egressPath, 0o600);

        const egressAddCandidates = join(dir, "egress-add.json");
        writeFileSync(
          egressAddCandidates,
          JSON.stringify({ proxies: [`http://${SECRET_USER}:${SECRET_PASS}@${secondProxy.hostPort}`] }),
        );
        const egressAddRes = await runCli([
          "add",
          "--egress-config",
          egressPath,
          "--egress-pool",
          "main",
          "--candidates",
          egressAddCandidates,
          "--rounds",
          "1",
          "--timeout",
          "1000",
          "--no-baseline",
          "--write",
          "--no-out",
        ]);
        assert.equal(egressAddRes.code, 0);
        const reloaded = egressCfg.load()!;
        assert.equal(reloaded.pools.main.length, 2);
        assert.equal(reloaded.pools.alt.length, 1);
        assert.equal(reloaded.routes.deepseek, "main");
      });
    } finally {
      await Promise.all([
        targetStub.close(),
        egressStub.close(),
        goodProxy.close(),
        secondProxy.close(),
        hijackProxy.close(),
      ]);
    }
  });

  it("catches CONNECT 407 tunnel hijack, handles --replace-display, --json mode, and unknown commands cleanly", async () => {
    // CONNECT stub rejecting tunnel setup with 407
    const connect407Server = createHttpServer((_req, res) => {
      res.writeHead(407, { "content-type": "text/html" });
      res.end("<html>407</html>");
    });
    connect407Server.on("connect", (_req, socket) => {
      socket.end(
        "HTTP/1.1 407 Proxy Authentication Required\r\n" +
          "Content-Type: text/html\r\n" +
          "Content-Length: 14\r\n" +
          "Connection: close\r\n\r\n" +
          "<html>407</html>",
      );
    });
    await new Promise<void>((resolve) => connect407Server.listen(0, "127.0.0.1", resolve));
    const connect407Port = (connect407Server.address() as AddressInfo).port;
    const connect407HostPort = `127.0.0.1:${connect407Port}`;

    const targetStub = await startHttpStub((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    const goodProxy = await startProxyStub({ expectedAuth: `${SECRET_USER}:newPass42` });

    try {
      const undiciLike = undici as unknown as UndiciModuleLike;
      const connectAudit = await auditProxyPool({
        entries: [`http://${SECRET_USER}:${SECRET_PASS}@${connect407HostPort}`],
        targets: [
          {
            id: "custom",
            label: "HTTPS Tunnel Target",
            url: "https://127.0.0.1:65432/v1/models",
            expectation: "json",
            okStatuses: [401],
          },
        ],
        rounds: 2,
        timeoutMs: 1_000,
        roundDelayMs: 5,
        includeBaseline: false,
        undici: undiciLike,
      });
      assert.equal(connectAudit.results.length, 1);
      assert.equal(connectAudit.results[0].verdict, "hijack");
      assert.equal(JSON.stringify(connectAudit).includes(SECRET_PASS), false);

      await withTempDir(async (dir) => {
        const poolFile = join(dir, "pool.json");
        writeFileSync(poolFile, JSON.stringify({ proxies: [`http://oldUser:oldPass@${goodProxy.hostPort}`] }));
        const candFile = join(dir, "cand.json");
        writeFileSync(candFile, JSON.stringify({ proxies: [`http://${SECRET_USER}:newPass42@${goodProxy.hostPort}`] }));

        // Dry-run without --replace-display refuses conflict
        const dryOut: string[] = [];
        const dryCode = await runProxyPoolAuditCli(
          [
            "add",
            "--pool",
            poolFile,
            "--candidates",
            candFile,
            "--target",
            `${targetStub.url}/v1/models`,
            "--expect",
            "json",
            "--ok-status",
            "401",
            "--rounds",
            "1",
            "--no-baseline",
            "--no-out",
            "--json",
          ],
          { undici: undiciLike, stdout: (l) => dryOut.push(l), stderr: (l) => dryOut.push(l) },
        );
        assert.equal(dryCode, 0);
        const dryParsed = JSON.parse(dryOut.join("\n")) as {
          merged: { refused: Array<{ display: string }>; total: number };
        };
        assert.equal(dryParsed.merged.refused.length, 1);
        assert.equal(dryParsed.merged.total, 1);
        assert.equal(dryOut.join("\n").includes("newPass42"), false);
        assert.equal(dryOut.join("\n").includes("oldPass"), false);

        // With --replace-display --write: swaps credentials on existing host:port
        const repCode = await runProxyPoolAuditCli(
          [
            "add",
            "--pool",
            poolFile,
            "--candidates",
            candFile,
            "--target",
            `${targetStub.url}/v1/models`,
            "--expect",
            "json",
            "--ok-status",
            "401",
            "--rounds",
            "1",
            "--no-baseline",
            "--no-out",
            "--replace-display",
            "--write",
          ],
          { undici: undiciLike, stdout: () => {}, stderr: () => {} },
        );
        assert.equal(repCode, 0);
        const updated = JSON.parse(readFileSync(poolFile, "utf8")) as { proxies: string[] };
        assert.deepEqual(updated.proxies, [`http://${SECRET_USER}:newPass42@${goodProxy.hostPort}`]);

        // Unknown CLI verb returns 1
        const badCode = await runProxyPoolAuditCli(["bogus-cmd"], {
          undici: undiciLike,
          stdout: () => {},
          stderr: () => {},
        });
        assert.equal(badCode, 1);
      });
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => connect407Server.close(() => resolve())),
        targetStub.close(),
        goodProxy.close(),
      ]);
    }
  });
});
