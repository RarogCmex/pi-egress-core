import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANONICAL_PROVIDER_ORIGINS,
  DEFAULT_EGRESS_DEFAULTS,
  EgressConfig,
  parseEgressConfig,
  resolveProviderOrigin,
  validateEgressConfig,
} from "../dist/index.js";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = mkdtempSync(join(tmpdir(), "pi-egress-config-test-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const res = fn(dir);
    if (res && typeof (res as Promise<void>).then === "function") {
      return (res as Promise<void>).finally(cleanup);
    }
    cleanup();
  } catch (err) {
    cleanup();
    throw err;
  }
}

describe("validateEgressConfig and parseEgressConfig", () => {
  it("applies exact defaults when optional fields are omitted", () => {
    const parsed = parseEgressConfig("{}");
    assert.deepEqual(parsed.errors, []);
    assert.deepEqual(parsed.config, {
      pools: {},
      compatiblePluginDefault: "main",
      globalDefault: null,
      globalDefaultScope: "providers",
      defaults: { ...DEFAULT_EGRESS_DEFAULTS },
      routes: {},
    });
    assert.equal(parsed.config?.compatiblePluginDefault, "main");
    assert.equal(parsed.config?.globalDefault, null);
    assert.equal(parsed.config?.globalDefaultScope, "providers");
    assert.deepEqual(parsed.config?.defaults, {
      directFallback: false,
      headersTimeoutMs: 20_000,
      bodyTimeoutMs: 60_000,
    });
  });

  it("validates pools, defaults, globalDefaultScope, and route objects", () => {
    const raw = JSON.stringify({
      pools: {
        main: ["socks5://user:${PASS}@host1:1080", "http://host2:8080"],
        "us-clean": ["http://host3:8080"],
      },
      compatiblePluginDefault: "us-clean",
      globalDefault: "main",
      globalDefaultScope: "all-public",
      defaults: {
        directFallback: true,
        headersTimeoutMs: 15_000,
        bodyTimeoutMs: 45_000,
      },
      routes: {
        google: "us-clean",
        openai: { pool: "us-clean", directFallback: false, headersTimeoutMs: 25_000 },
        "api.deepseek.com": "direct",
      },
    });
    const parsed = parseEgressConfig(raw);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.config?.compatiblePluginDefault, "us-clean");
    assert.equal(parsed.config?.globalDefault, "main");
    assert.equal(parsed.config?.globalDefaultScope, "all-public");
    assert.deepEqual(parsed.config?.routes.openai, {
      pool: "us-clean",
      directFallback: false,
      headersTimeoutMs: 25_000,
    });
  });

  it("rejects malformed JSON and invalid schema shapes cleanly", () => {
    assert.ok(parseEgressConfig("{bad json").errors.length > 0);
    assert.ok(validateEgressConfig([]).errors.length > 0);
    assert.ok(validateEgressConfig({ pools: { direct: ["http://a:1"] } }).errors.length > 0);
    assert.ok(validateEgressConfig({ pools: { main: ["  "] } }).errors.length > 0);
    assert.ok(validateEgressConfig({ pools: { main: "not-array" } }).errors.length > 0);
    assert.ok(validateEgressConfig({ globalDefaultScope: "everything" }).errors.length > 0);
    assert.ok(validateEgressConfig({ defaults: { directFallback: "yes" } }).errors.length > 0);
    assert.ok(validateEgressConfig({ defaults: { headersTimeoutMs: 0 } }).errors.length > 0);
    assert.ok(validateEgressConfig({ defaults: { bodyTimeoutMs: -10 } }).errors.length > 0);
    assert.ok(validateEgressConfig({ routes: { google: 123 } }).errors.length > 0);
    assert.ok(validateEgressConfig({ routes: { google: { pool: "" } } }).errors.length > 0);
    assert.ok(validateEgressConfig({ compatiblePluginDefault: 42 }).errors.length > 0);
  });
});

describe("canonical provider aliases", () => {
  it("resolves all 16 canonical provider aliases to their canonical origins", () => {
    const expected: Record<string, string> = {
      nvidia: "https://integrate.api.nvidia.com",
      google: "https://generativelanguage.googleapis.com",
      groq: "https://api.groq.com",
      openai: "https://api.openai.com",
      anthropic: "https://api.anthropic.com",
      openrouter: "https://openrouter.ai",
      deepseek: "https://api.deepseek.com",
      xai: "https://api.x.ai",
      cerebras: "https://api.cerebras.ai",
      together: "https://api.together.xyz",
      mistral: "https://api.mistral.ai",
      deepinfra: "https://api.deepinfra.com",
      sambanova: "https://api.sambanova.ai",
      cohere: "https://api.cohere.com",
      fireworks: "https://api.fireworks.ai",
      huggingface: "https://router.huggingface.co",
    };
    assert.equal(Object.keys(CANONICAL_PROVIDER_ORIGINS).length, 16);
    for (const [alias, origin] of Object.entries(expected)) {
      assert.equal(CANONICAL_PROVIDER_ORIGINS[alias], origin);
      assert.equal(resolveProviderOrigin(alias), origin);
      assert.equal(resolveProviderOrigin(alias.toUpperCase()), origin);
    }
    assert.equal(resolveProviderOrigin("unknown-provider"), undefined);
  });
});

describe("EgressConfig file persistence, permissions, hot-reload, and resilience", () => {
  it("writes atomically with 0600 permissions and reloads on mtime change", () =>
    withTempDir((dir) => {
      const configPath = join(dir, "nested", "egress.json");
      const cfg = new EgressConfig({ path: configPath, env: { PASS: "s3cr3t" } });
      assert.equal(cfg.load(), undefined);

      cfg.save({
        pools: {
          main: ["socks5://user:${PASS}@1.2.3.4:1080", "http://5.6.7.8:8080"],
        },
        compatiblePluginDefault: "main",
        globalDefault: null,
        globalDefaultScope: "providers",
        defaults: { directFallback: false, headersTimeoutMs: 20_000, bodyTimeoutMs: 60_000 },
        routes: { groq: "main" },
      });

      if (process.platform !== "win32") {
        assert.equal(statSync(configPath).mode & 0o777, 0o600);
      }
      // Raw placeholder ${PASS} is preserved on disk rather than expanded secret
      assert.ok(readFileSync(configPath, "utf8").includes("${PASS}"));

      const loaded = cfg.load();
      assert.ok(loaded);
      assert.deepEqual(cfg.resolvePool("main").hrefs, [
        "socks5://user:s3cr3t@1.2.3.4:1080",
        "http://5.6.7.8:8080/",
      ]);

      // Modify file with new mtime -> hot-reloads
      const past = new Date(Date.now() - 10_000);
      utimesSync(configPath, past, past);
      cfg.load();
      writeFileSync(
        configPath,
        JSON.stringify({
          pools: { main: ["http://9.9.9.9:8080"] },
        }),
        { mode: 0o600 },
      );
      const future = new Date(Date.now() + 10_000);
      utimesSync(configPath, future, future);

      const reloaded = cfg.load();
      assert.ok(reloaded);
      assert.deepEqual(cfg.resolvePool("main").hrefs, ["http://9.9.9.9:8080/"]);
    }));

  it("warns once on POSIX permissions wider than 0600 without blocking load", () =>
    withTempDir((dir) => {
      if (process.platform === "win32") return;
      const configPath = join(dir, "egress.json");
      writeFileSync(configPath, JSON.stringify({ pools: { main: ["http://1.2.3.4:8080"] } }), { mode: 0o644 });
      chmodSync(configPath, 0o644);

      const warnings: string[] = [];
      const cfg = new EgressConfig({ path: configPath, onWarn: (m) => warnings.push(m) });
      assert.ok(cfg.load());
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes("0600") || warnings[0].includes("600"), warnings[0]);

      // Second load does not repeat the permission warning
      assert.ok(cfg.load());
      assert.equal(warnings.length, 1);

      // Stricter permissions like 0400 must not trigger wider-than-0600 warning
      const strictPath = join(dir, "strict.json");
      writeFileSync(strictPath, JSON.stringify({ pools: { main: ["http://1.2.3.4:8080"] } }), { mode: 0o400 });
      chmodSync(strictPath, 0o400);
      const strictWarnings: string[] = [];
      const strictCfg = new EgressConfig({ path: strictPath, onWarn: (m) => strictWarnings.push(m) });
      assert.ok(strictCfg.load());
      assert.equal(strictWarnings.length, 0);
    }));

  it("retains last valid config and warns once when file becomes invalid JSON or vanishes mid-session", () =>
    withTempDir((dir) => {
      const configPath = join(dir, "egress.json");
      writeFileSync(configPath, JSON.stringify({ pools: { main: ["http://1.2.3.4:8080"] } }), { mode: 0o600 });
      const past = new Date(Date.now() - 20_000);
      utimesSync(configPath, past, past);

      const warnings: string[] = [];
      const cfg = new EgressConfig({ path: configPath, onWarn: (m) => warnings.push(m) });
      assert.deepEqual(cfg.resolvePool("main").hrefs, ["http://1.2.3.4:8080/"]);
      assert.equal(warnings.length, 0);

      // Corrupt JSON mid-session -> keep previous config + warn once
      writeFileSync(configPath, "{broken", "utf8");
      const t1 = new Date(Date.now() + 5_000);
      utimesSync(configPath, t1, t1);
      assert.deepEqual(cfg.resolvePool("main").hrefs, ["http://1.2.3.4:8080/"]);
      assert.equal(warnings.length, 1);

      writeFileSync(configPath, "{still broken", "utf8");
      const t2 = new Date(Date.now() + 10_000);
      utimesSync(configPath, t2, t2);
      assert.deepEqual(cfg.resolvePool("main").hrefs, ["http://1.2.3.4:8080/"]);
      assert.equal(warnings.length, 1);

      // File vanishes mid-session -> keep previous config + warn once
      rmSync(configPath);
      assert.deepEqual(cfg.resolvePool("main").hrefs, ["http://1.2.3.4:8080/"]);
      assert.equal(warnings.length, 2);
      assert.deepEqual(cfg.resolvePool("main").hrefs, ["http://1.2.3.4:8080/"]);
      assert.equal(warnings.length, 2);

      // File reappears valid -> loads new config cleanly
      writeFileSync(configPath, JSON.stringify({ pools: { main: ["http://2.2.2.2:8080"] } }), { mode: 0o600 });
      const t3 = new Date(Date.now() + 15_000);
      utimesSync(configPath, t3, t3);
      assert.deepEqual(cfg.resolvePool("main").hrefs, ["http://2.2.2.2:8080/"]);
    }));
});

describe("EgressConfig routing: compatiblePluginDefault, globalDefault, globalDefaultScope, and direct overrides", () => {
  it("resolves routes by provider alias, hostname, and exact origin with direct overrides", () =>
    withTempDir((dir) => {
      const configPath = join(dir, "egress.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          pools: {
            main: ["http://main1:8080"],
            "us-clean": ["http://us1:8080"],
            custom: ["http://custom1:8080"],
          },
          compatiblePluginDefault: "main",
          routes: {
            google: "us-clean",
            "api.deepseek.com": "direct",
            "https://api.openai.com": { pool: "us-clean", directFallback: true, headersTimeoutMs: 30_000 },
            "custom.example.com:8443": "custom",
          },
        }),
        { mode: 0o600 },
      );
      const cfg = new EgressConfig({ path: configPath });

      // Compatible plugin: explicit route by provider alias
      const googleRes = cfg.resolveForCompatiblePlugin({
        provider: "google",
        origin: "https://generativelanguage.googleapis.com",
      });
      assert.equal(googleRes.kind, "pool");
      if (googleRes.kind === "pool") {
        assert.equal(googleRes.pool, "us-clean");
        assert.equal(googleRes.via, "route");
        assert.deepEqual(googleRes.hrefs, ["http://us1:8080/"]);
        assert.equal(googleRes.directFallback, false);
        assert.equal(googleRes.headersTimeoutMs, 20_000);
      }

      // Compatible plugin: implicit compatiblePluginDefault ("main") when no route matches
      const groqRes = cfg.resolveForCompatiblePlugin({
        provider: "groq",
        origin: "https://api.groq.com",
      });
      assert.equal(groqRes.kind, "pool");
      if (groqRes.kind === "pool") {
        assert.equal(groqRes.pool, "main");
        assert.equal(groqRes.via, "compatiblePluginDefault");
        assert.deepEqual(groqRes.hrefs, ["http://main1:8080/"]);
      }

      // Route by hostname with "direct"
      const dsRes = cfg.resolveForCompatiblePlugin({
        provider: "deepseek",
        origin: "https://api.deepseek.com",
      });
      assert.equal(dsRes.kind, "direct");

      // Global plugin with route override options
      const oaiRes = cfg.resolveForGlobalPlugin({ origin: "https://api.openai.com" });
      assert.equal(oaiRes.kind, "pool");
      if (oaiRes.kind === "pool") {
        assert.equal(oaiRes.pool, "us-clean");
        assert.equal(oaiRes.directFallback, true);
        assert.equal(oaiRes.headersTimeoutMs, 30_000);
        assert.equal(oaiRes.bodyTimeoutMs, 60_000);
      }

      // Route by host:port
      const customRes = cfg.resolveForGlobalPlugin({ origin: "https://custom.example.com:8443" });
      assert.equal(customRes.kind, "pool");
      if (customRes.kind === "pool") {
        assert.equal(customRes.pool, "custom");
      }
    }));

  it("enforces globalDefault (null by default) and globalDefaultScope ('providers' vs 'all-public')", () =>
    withTempDir((dir) => {
      const configPath = join(dir, "egress.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          pools: { main: ["http://main1:8080"] },
          globalDefault: null,
          routes: {
            "api.anthropic.com": "main",
          },
        }),
        { mode: 0o600 },
      );
      const cfg = new EgressConfig({ path: configPath });

      // Explicit route still applies even when globalDefault is null
      assert.equal(cfg.resolveForGlobalPlugin({ origin: "https://api.anthropic.com" }).kind, "pool");
      // Unmatched provider is direct when globalDefault is null
      assert.equal(cfg.resolveForGlobalPlugin({ origin: "https://api.openai.com" }).kind, "direct");

      // Enable globalDefault: "main" with default scope ("providers")
      cfg.save({
        pools: { main: ["http://main1:8080"] },
        compatiblePluginDefault: "main",
        globalDefault: "main",
        globalDefaultScope: "providers",
        defaults: { directFallback: false, headersTimeoutMs: 20_000, bodyTimeoutMs: 60_000 },
        routes: { "api.deepseek.com": "direct" },
      });

      assert.equal(cfg.resolveForGlobalPlugin({ origin: "https://api.openai.com" }).kind, "pool");
      assert.equal(cfg.resolveForGlobalPlugin({ origin: "https://api.deepseek.com" }).kind, "direct");
      assert.equal(cfg.resolveForGlobalPlugin({ origin: "https://news.ycombinator.com" }).kind, "out-of-scope");
      // Custom provider origins passed from pi's model registry are in scope
      assert.equal(
        cfg.resolveForGlobalPlugin({
          origin: "https://custom-llm.example.com",
          knownProviderOrigins: new Set(["https://custom-llm.example.com"]),
        }).kind,
        "pool",
      );

      // Switch to globalDefaultScope: "all-public"
      cfg.save({
        pools: { main: ["http://main1:8080"] },
        compatiblePluginDefault: "main",
        globalDefault: "main",
        globalDefaultScope: "all-public",
        defaults: { directFallback: false, headersTimeoutMs: 20_000, bodyTimeoutMs: 60_000 },
        routes: { "api.deepseek.com": "direct" },
      });
      assert.equal(cfg.resolveForGlobalPlugin({ origin: "https://news.ycombinator.com" }).kind, "pool");
      assert.equal(cfg.resolveForGlobalPlugin({ origin: "https://api.deepseek.com" }).kind, "direct");
    }));

  it("unconditionally bypasses loopback and private hosts regardless of routes or globalDefaultScope", () =>
    withTempDir((dir) => {
      const configPath = join(dir, "egress.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          pools: { main: ["http://main1:8080"] },
          compatiblePluginDefault: "main",
          globalDefault: "main",
          globalDefaultScope: "all-public",
          routes: {
            "localhost": "main",
            "127.0.0.1:11434": "main",
            "http://192.168.1.10:8080": "main",
          },
        }),
        { mode: 0o600 },
      );
      const cfg = new EgressConfig({ path: configPath });

      for (const origin of [
        "http://localhost:11434",
        "http://127.0.0.1:11434",
        "http://192.168.1.10:8080",
        "http://10.0.0.5:8080",
        "http://[::1]:8080",
        "http://ollama.local:11434",
      ]) {
        assert.equal(cfg.resolveForGlobalPlugin({ origin }).kind, "bypass", origin);
        assert.equal(cfg.resolveForCompatiblePlugin({ origin }).kind, "bypass", origin);
      }
    }));

  it("redacts credentials in unresolved env warnings when resolving pools", () =>
    withTempDir((dir) => {
      const configPath = join(dir, "egress.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          pools: {
            main: ["http://u:mysecret@$MISSING_PROXY_HOST:8080", "http://1.2.3.4:8080"],
          },
        }),
        { mode: 0o600 },
      );
      const warnings: string[] = [];
      const cfg = new EgressConfig({ path: configPath, env: {}, onWarn: (m) => warnings.push(m) });
      const res = cfg.resolvePool("main");
      assert.deepEqual(res.hrefs, ["http://1.2.3.4:8080/"]);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes("mysecret"), false);
      assert.equal(warnings[0].includes("MISSING_PROXY_HOST"), true);
    }));
});
