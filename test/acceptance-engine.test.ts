import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as undici from "undici";
import {
  DEFAULT_EGRESS_DEFAULTS,
  EgressConfig,
  runProxyPoolAcceptance,
  runProxyPoolAcceptanceCli,
  type UndiciModuleLike,
} from "../dist/index.js";

const SECRET_USER = "acceptUser";
const SECRET_PASS = "AcceptPass99!";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-egress-accept-test-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function getDeadPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function startProxyStub(delayMs = 0): Promise<{ hostPort: string; close: () => Promise<void> }> {
  const srv = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const auth = req.headers["proxy-authorization"];
    const expected = `Basic ${Buffer.from(`${SECRET_USER}:${SECRET_PASS}`).toString("base64")}`;
    if (auth !== expected) {
      res.writeHead(407, { "content-type": "text/plain" });
      res.end("407");
      return;
    }
    const respond = () => {
      const targetUrl = req.url ?? "/";
      fetch(targetUrl)
        .then(async (r) => {
          const body = await r.text();
          res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
          res.end(body);
        })
        .catch((err) => {
          res.writeHead(502);
          res.end(String(err));
        });
    };
    if (delayMs > 0) setTimeout(respond, delayMs).unref();
    else respond();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  return {
    hostPort: `127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe("acceptance-engine programmatic and CLI runner", () => {
  it("verifies scheme parsing synthetically when no pool source is configured", async () => {
    await withTempDir(async (dir) => {
      const outLines: string[] = [];
      const code = await runProxyPoolAcceptanceCli([], {
        provider: "nvidia",
        envPrefix: "NVIDIA_NIM",
        defaultPoolPath: join(dir, "missing.json"),
        agentDir: dir,
        env: {},
        undici: undici as unknown as UndiciModuleLike,
        stdout: (l) => outLines.push(l),
        stderr: (l) => outLines.push(l),
      });
      assert.equal(code, 0);
      assert.match(outLines.join("\n"), /synthetic/i);
    });
  });

  it("runs bounded-concurrency acceptance probes over local stubs, pins fastest ok, quarantines dead exit, and redacts credentials", async () => {
    const targetSrv = createHttpServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    await new Promise<void>((resolve) => targetSrv.listen(0, "127.0.0.1", resolve));
    const targetPort = (targetSrv.address() as AddressInfo).port;
    const probeUrl = `http://127.0.0.1:${targetPort}/v1/models`;

    const fastProxy = await startProxyStub(5);
    const slowProxy = await startProxyStub(60);
    const deadPort = await getDeadPort();

    try {
      await withTempDir(async (dir) => {
        const undiciLike = undici as unknown as UndiciModuleLike;
        const result = await runProxyPoolAcceptance({
          provider: "nvidia",
          envPrefix: "NVIDIA_NIM",
          defaultPoolPath: join(dir, "missing.json"),
          agentDir: dir,
          probeUrl,
          timeoutMs: 1_000,
          concurrency: 2,
          env: {
            NVIDIA_NIM_PROXIES: [
              `http://${SECRET_USER}:${SECRET_PASS}@${slowProxy.hostPort}`,
              `http://${SECRET_USER}:${SECRET_PASS}@127.0.0.1:${deadPort}`,
              `http://${SECRET_USER}:${SECRET_PASS}@${fastProxy.hostPort}`,
            ].join(","),
            NVIDIA_NIM_PROXY: "http://legacy-should-not-merge:1",
          },
          undici: undiciLike,
        });

        assert.equal(result.ok, true);
        assert.equal(result.syntheticOnly, false);
        assert.equal(result.schemeCheck.passed, true);
        assert.equal(result.legacyMerged, false);
        assert.equal(result.maxObservedConcurrency <= 2, true);
        assert.equal(result.pinnedDisplay, fastProxy.hostPort);

        const statusByDisplay = new Map(result.statuses.map((s) => [s.display, s]));
        assert.equal(statusByDisplay.get(fastProxy.hostPort)?.pinned, true);
        assert.equal(statusByDisplay.get(fastProxy.hostPort)?.state, "ready");
        assert.equal(statusByDisplay.get(`127.0.0.1:${deadPort}`)?.state, "cooldown");

        const serialized = JSON.stringify(result);
        assert.equal(serialized.includes(SECRET_PASS), false);
        assert.equal(serialized.includes(SECRET_USER), false);

        // Also test via CLI with egress.json pool selection (--egress-pool)
        const egressPath = join(dir, "egress.json");
        new EgressConfig({ path: egressPath }).save({
          pools: {
            main: [
              `http://${SECRET_USER}:${SECRET_PASS}@${fastProxy.hostPort}`,
              `http://${SECRET_USER}:${SECRET_PASS}@${slowProxy.hostPort}`,
            ],
          },
          compatiblePluginDefault: "main",
          globalDefault: null,
          globalDefaultScope: "providers",
          defaults: { ...DEFAULT_EGRESS_DEFAULTS },
          routes: {},
        });
        const cliOut: string[] = [];
        const cliErr: string[] = [];
        const exitCode = await runProxyPoolAcceptanceCli(
          ["--egress-config", egressPath, "--egress-pool", "main", "--probe-url", probeUrl, "--timeout", "1000"],
          {
            provider: "groq",
            envPrefix: "GROQ",
            agentDir: dir,
            env: {},
            undici: undiciLike,
            stdout: (l) => cliOut.push(l),
            stderr: (l) => cliErr.push(l),
          },
        );
        assert.equal(exitCode, 0);
        const allCli = `${cliOut.join("\n")}\n${cliErr.join("\n")}`;
        assert.equal(allCli.includes(SECRET_PASS), false);
        assert.equal(allCli.includes(SECRET_USER), false);
        assert.match(cliOut.join("\n"), new RegExp(`pin -> ${fastProxy.hostPort.replace(/\./g, "\\.")}`));

        // Also test pool file via --pool
        const poolFile = join(dir, "custom-pool.json");
        writeFileSync(
          poolFile,
          JSON.stringify({ proxies: [`http://${SECRET_USER}:${SECRET_PASS}@${fastProxy.hostPort}`] }),
        );
        const fileOut: string[] = [];
        const fileCode = await runProxyPoolAcceptanceCli(
          ["--pool", poolFile, "--probe-url", probeUrl, "--json"],
          {
            provider: "nvidia",
            undici: undiciLike,
            stdout: (l) => fileOut.push(l),
          },
        );
        assert.equal(fileCode, 0);
        const parsedJson = JSON.parse(fileOut.join("\n")) as { pinnedDisplay?: string; ok: boolean };
        assert.equal(parsedJson.ok, true);
        assert.equal(parsedJson.pinnedDisplay, fastProxy.hostPort);
      });
    } finally {
      await Promise.all([
        fastProxy.close(),
        slowProxy.close(),
        new Promise<void>((resolve) => targetSrv.close(() => resolve())),
      ]);
    }
  });
});
