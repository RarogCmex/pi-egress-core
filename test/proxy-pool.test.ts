import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EgressConfig,
  ProxyPool,
  parseProxiesFileContent,
} from "../dist/index.js";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-egress-proxypool-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeProxiesJson(path: string, proxies: string[], mtimeOffsetMs = 0): void {
  writeFileSync(path, `${JSON.stringify({ proxies }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  if (mtimeOffsetMs !== 0) {
    const t = new Date(Date.now() + mtimeOffsetMs);
    utimesSync(path, t, t);
  }
}

describe("parseProxiesFileContent", () => {
  it("validates { proxies: string[] } and rejects malformed shapes", () => {
    assert.deepEqual(parseProxiesFileContent('{"proxies": [" http://a:1 "]}'), { proxies: ["http://a:1"] });
    assert.deepEqual(parseProxiesFileContent('{"proxies": []}'), { proxies: [] });
    for (const bad of ["{", "[]", "{}", '{"proxies":"x"}', '{"proxies":["a", 1]}', '{"proxies":["  "]}']) {
      const res = parseProxiesFileContent(bad);
      assert.equal(res.proxies, undefined, bad);
      assert.ok(res.error, bad);
    }
  });
});

describe("ProxyPool 5-tier single-source precedence ladder", () => {
  it("enforces strict single-source precedence without merging: inline > file env > default file > legacy env > egress.json", () =>
    withTempDir((dir) => {
      const defaultPath = join(dir, "groq-proxies.json");
      const customPath = join(dir, "custom-proxies.json");
      const egressPath = join(dir, "egress.json");

      writeProxiesJson(defaultPath, ["http://default-file:1"]);
      writeProxiesJson(customPath, ["http://custom-file:2"]);
      writeFileSync(
        egressPath,
        JSON.stringify({
          pools: { main: ["http://egress-main:5"], fast: ["http://egress-fast:6"] },
          routes: { groq: "fast" },
        }),
        { mode: 0o600 },
      );

      // Tier 1: inline env beats everything
      const t1 = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: {
          GROQ_PROXIES: "http://inline:10, http://inline:11",
          GROQ_PROXIES_FILE: customPath,
          GROQ_PROXY: "http://legacy:4",
        },
      });
      assert.equal(t1.winningSource()?.kind, "inline");
      assert.deepEqual(t1.refresh(), ["http://inline:10/", "http://inline:11/"]);
      assert.equal(t1.describe(), "GROQ_PROXIES");

      // Tier 2: custom file env beats default file, legacy env, and egress.json
      const t2 = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: {
          GROQ_PROXIES_FILE: customPath,
          GROQ_PROXY: "http://legacy:4",
        },
      });
      assert.equal(t2.winningSource()?.kind, "file");
      assert.deepEqual(t2.refresh(), ["http://custom-file:2/"]);

      // Tier 3: default provider file beats legacy env and egress.json
      const t3 = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: { GROQ_PROXY: "http://legacy:4" },
      });
      assert.equal(t3.winningSource()?.kind, "defaultFile");
      assert.deepEqual(t3.refresh(), ["http://default-file:1/"]);
      assert.equal(t3.describe(), "groq-proxies.json");

      // Remove default file -> Tier 4: legacy single env beats egress.json
      rmSync(defaultPath);
      const t4 = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: { GROQ_PROXY: "socks5h://u:p@legacy:1080" },
      });
      assert.equal(t4.winningSource()?.kind, "legacy");
      assert.deepEqual(t4.refresh(), ["socks5://u:p@legacy:1080"]);
      assert.equal(t4.describe(), "GROQ_PROXY");

      // Remove legacy env -> Tier 5: egress.json explicit route wins
      const t5 = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: {},
      });
      const src5 = t5.winningSource();
      assert.equal(src5?.kind, "egress");
      if (src5?.kind === "egress") {
        assert.equal(src5.pool, "fast");
        assert.equal(src5.via, "route");
        assert.equal(src5.direct, false);
      }
      assert.deepEqual(t5.refresh(), ["http://egress-fast:6/"]);
    }));

  it("falls back to compatiblePluginDefault ('main' or overridden) in egress.json and respects 'direct' overrides", () =>
    withTempDir((dir) => {
      const egressPath = join(dir, "egress.json");
      const cfg = new EgressConfig({ path: egressPath });
      cfg.save({
        pools: {
          main: ["http://main-exit:8080"],
          alt: ["http://alt-exit:8080"],
        },
        compatiblePluginDefault: "main",
        globalDefault: null,
        globalDefaultScope: "providers",
        defaults: { directFallback: false, headersTimeoutMs: 20_000, bodyTimeoutMs: 60_000 },
        routes: {
          google: "direct",
        },
      });

      // Unrouted provider falls back to compatiblePluginDefault ("main")
      const groqPool = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: {},
      });
      assert.equal(groqPool.winningSource()?.kind, "egress");
      assert.deepEqual(groqPool.refresh(), ["http://main-exit:8080/"]);
      assert.equal(groqPool.sharedStateTarget()?.mode, "egress");
      assert.equal(groqPool.sharedStateTarget()?.path, join(dir, "egress-state.json"));

      // Route marked "direct" overrides compatiblePluginDefault
      const googlePool = new ProxyPool({
        agentDir: dir,
        provider: "google",
        origin: "https://generativelanguage.googleapis.com",
        envPrefix: "GOOGLE",
        env: {},
      });
      const gSrc = googlePool.winningSource();
      assert.equal(gSrc?.kind, "egress");
      if (gSrc?.kind === "egress") {
        assert.equal(gSrc.direct, true);
      }
      assert.deepEqual(googlePool.refresh(), []);

      // Change compatiblePluginDefault to "alt" -> hot-reloaded on mtime change
      const past = new Date(Date.now() - 10_000);
      utimesSync(egressPath, past, past);
      groqPool.refresh();
      writeFileSync(
        egressPath,
        JSON.stringify({
          pools: { main: ["http://main-exit:8080"], alt: ["http://alt-exit:8080"] },
          compatiblePluginDefault: "alt",
        }),
        { mode: 0o600 },
      );
      const future = new Date(Date.now() + 10_000);
      utimesSync(egressPath, future, future);
      assert.deepEqual(groqPool.refresh(), ["http://alt-exit:8080/"]);
    }));

  it("never falls through a failing higher-priority tier (broken custom file does not fall back to egress.json)", () =>
    withTempDir((dir) => {
      writeFileSync(
        join(dir, "egress.json"),
        JSON.stringify({ pools: { main: ["http://egress:8080"] } }),
        { mode: 0o600 },
      );
      const missingCustom = join(dir, "does-not-exist.json");
      const warnings: string[] = [];
      const pool = new ProxyPool({
        agentDir: dir,
        provider: "nvidia",
        origin: "https://integrate.api.nvidia.com",
        envNames: { inline: "NVIDIA_NIM_PROXIES", file: "NVIDIA_NIM_PROXIES_FILE", legacy: "NVIDIA_NIM_PROXY" },
        env: { NVIDIA_NIM_PROXIES_FILE: missingCustom },
        onWarn: (m) => warnings.push(m),
      });
      assert.equal(pool.winningSource()?.kind, "file");
      assert.deepEqual(pool.refresh(), []);
      assert.equal(warnings.length, 1);
    }));

  it("handles hot-reload, POSIX permission warnings, broken/vanished file resilience, deduplication, and redaction", () =>
    withTempDir((dir) => {
      const defPath = join(dir, "nvidia-proxies.json");
      writeProxiesJson(defPath, ["http://u1:secret1@a:1", "a:1", "$MISSING_PROXY", "socks4://u2:secret2@bad:1080"], -10_000);
      if (process.platform !== "win32") {
        chmodSync(defPath, 0o644);
      }

      const warnings: string[] = [];
      const pool = new ProxyPool({
        agentDir: dir,
        provider: "nvidia",
        origin: "https://integrate.api.nvidia.com",
        envNames: {
          inline: "NVIDIA_NIM_PROXIES",
          file: "NVIDIA_NIM_PROXIES_FILE",
          legacy: "NVIDIA_NIM_PROXY",
          sharedProxy: "NVIDIA_NIM_SHARED_PROXY",
        },
        env: {},
        onWarn: (m) => warnings.push(m),
      });

      assert.deepEqual(pool.refresh(), ["http://u1:secret1@a:1/"]);
      assert.equal(pool.parseErrors().length, 1);
      assert.equal(pool.parseErrors()[0].includes("secret2"), false);
      assert.equal(pool.sharedStateTarget()?.mode, "legacy");
      assert.equal(pool.sharedStateTarget()?.path, join(dir, "nvidia-proxies-state.json"));
      for (const w of warnings) {
        assert.equal(w.includes("secret1"), false);
        assert.equal(w.includes("secret2"), false);
      }

      // Invalid JSON mid-session keeps old pool + warns once
      writeFileSync(defPath, "{invalid", "utf8");
      const t1 = new Date(Date.now() + 5_000);
      utimesSync(defPath, t1, t1);
      assert.deepEqual(pool.refresh(), ["http://u1:secret1@a:1/"]);
      const countAfterCorrupt = warnings.length;
      writeFileSync(defPath, "{invalid2", "utf8");
      const t2 = new Date(Date.now() + 10_000);
      utimesSync(defPath, t2, t2);
      assert.deepEqual(pool.refresh(), ["http://u1:secret1@a:1/"]);
      assert.equal(warnings.length, countAfterCorrupt);

      // Vanished file mid-session keeps old pool + warns once
      rmSync(defPath);
      assert.deepEqual(pool.refresh(), ["http://u1:secret1@a:1/"]);
      const countAfterVanish = warnings.length;
      assert.ok(countAfterVanish > countAfterCorrupt);
      assert.deepEqual(pool.refresh(), ["http://u1:secret1@a:1/"]);
      assert.equal(warnings.length, countAfterVanish);
    }));

  it("respects PI_EGRESS_NO_STATE=1 and legacy <PREFIX>_SHARED_PROXY=0 kill switches in sharedStateTarget", () =>
    withTempDir((dir) => {
      writeFileSync(join(dir, "egress.json"), JSON.stringify({ pools: { main: ["http://a:1"] } }), { mode: 0o600 });

      const disabledGlobal = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: { PI_EGRESS_NO_STATE: "1" },
      });
      assert.equal(disabledGlobal.sharedStateTarget(), undefined);

      writeProxiesJson(join(dir, "groq-proxies.json"), ["http://a:1"]);
      const disabledLegacy = new ProxyPool({
        agentDir: dir,
        provider: "groq",
        origin: "https://api.groq.com",
        envPrefix: "GROQ",
        env: { GROQ_SHARED_PROXY: "0" },
      });
      assert.equal(disabledLegacy.sharedStateTarget(), undefined);
    }));
});
