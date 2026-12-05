import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROXY_QUARANTINE_MS,
  PROXY_ROUTE_AVOID_MS,
  ProxyRotator,
  type ProxyEndpointStatus,
} from "../dist/index.js";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-egress-rotator-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ProxyRotator core selection, quarantine, route avoidance, and latency", () => {
  it("returns direct on empty pool and picks single exit even when cooling", () => {
    const r = new ProxyRotator({ random: () => 0 });
    r.setPool([]);
    assert.deepEqual(r.pick(0, { rotationEnabled: true }), { kind: "direct" });
    assert.deepEqual(r.pick(0, { rotationEnabled: false }), { kind: "direct" });

    r.setPool(["http://solo:8080/"]);
    assert.deepEqual(r.pick(0, { rotationEnabled: true }), { kind: "proxy", href: "http://solo:8080/" });
    r.markConnectFailed("http://solo:8080/", 0);
    assert.deepEqual(r.pick(1_000, { rotationEnabled: true }), { kind: "proxy", href: "http://solo:8080/" });
  });

  it("supports pin, pinByDisplay, and fallback to first remaining on pool removal", () => {
    const r = new ProxyRotator({ random: () => 0 });
    r.setPool(["http://u:secret@a:1/", "http://b:2/"]);
    assert.equal(r.pin("http://b:2/"), true);
    assert.equal(r.pinnedHref(), "http://b:2/");
    assert.deepEqual(r.pick(0, { rotationEnabled: true }), { kind: "proxy", href: "http://b:2/" });

    assert.equal(r.pinByDisplay("a:1"), true);
    assert.equal(r.pinnedHref(), "http://u:secret@a:1/");
    assert.equal(r.pinByDisplay("unknown:1"), false);
    assert.equal(r.pin("http://not-in-pool:1/"), false);
    assert.equal(r.pinnedHref(), "http://u:secret@a:1/");

    r.setPool(["http://b:2/"]);
    assert.equal(r.pinnedHref(), "http://b:2/");
  });

  it("locks pin when rotationEnabled is false without ring shift, skip, or least-in-flight", () => {
    const r = new ProxyRotator({ random: () => 0.99 });
    r.setPool(["http://a:1/", "http://b:2/", "http://c:3/"]);
    assert.deepEqual(r.pick(0, { rotationEnabled: false }), { kind: "proxy", href: "http://a:1/" });
    r.markConnectFailed("http://a:1/", 0);
    r.noteInFlight("http://a:1/");
    r.noteInFlight("http://a:1/");
    assert.deepEqual(r.pick(1_000, { rotationEnabled: false }), { kind: "proxy", href: "http://a:1/" });

    r.pinByDisplay("c:3");
    assert.deepEqual(r.pick(2_000, { rotationEnabled: false }), { kind: "proxy", href: "http://c:3/" });
  });

  it("selects least-in-flight among ready exits with pin winning ties and circular ring shift", () => {
    const pool = ["http://a:1/", "http://b:2/", "http://c:3/"];
    const rShift = new ProxyRotator({ random: () => 0.34 }); // offset 1 -> starts at b
    rShift.setPool(pool);
    assert.deepEqual(rShift.pick(0, { rotationEnabled: true }), { kind: "proxy", href: "http://b:2/" });

    const r = new ProxyRotator({ random: () => 0 });
    r.setPool(["http://a:1/", "http://b:2/"]);
    const p1 = r.pick(0, { rotationEnabled: true });
    assert.deepEqual(p1, { kind: "proxy", href: "http://a:1/" });
    r.noteInFlight("http://a:1/");
    assert.deepEqual(r.pick(0, { rotationEnabled: true }), { kind: "proxy", href: "http://b:2/" });

    // Tie in inFlight -> pin wins
    r.pin("http://a:1/");
    r.noteInFlight("http://b:2/");
    assert.deepEqual(r.pick(0, { rotationEnabled: true }), { kind: "proxy", href: "http://a:1/" });
    r.releaseInFlight("http://a:1/");
    r.releaseInFlight("http://a:1/");
    assert.equal(r.inFlightCount("http://a:1/"), 0);
  });

  it("quarantines exits with TTL, falls back to nearest-expiry when all cooling, and tracks latency via markOk", () => {
    const r = new ProxyRotator({ random: () => 0 });
    r.setPool(["http://a:1/", "http://b:2/"]);
    r.pin("http://a:1/");
    r.markConnectFailed("http://a:1/", 1_000);
    assert.equal(r.cooldownLeft("http://a:1/", 1_000), PROXY_QUARANTINE_MS);
    assert.deepEqual(r.pick(2_000, { rotationEnabled: true }), { kind: "proxy", href: "http://b:2/" });

    // All cooling -> nearest expiry (a expires at 61_000, b expires at 80_000 -> picks a)
    r.markConnectFailed("http://b:2/", 20_000);
    assert.deepEqual(r.pick(25_000, { rotationEnabled: true }), { kind: "proxy", href: "http://a:1/" });

    // markOk records exit quality latency and clears quarantine
    r.markOk("http://a:1/", 145, 26_000);
    assert.equal(r.cooldownLeft("http://a:1/", 26_000), 0);
    const status = r.statusFor(26_000);
    assert.equal(status.find((s) => s.display === "a:1")?.lastLatencyMs, 145);
    assert.equal(status.find((s) => s.display === "a:1")?.state, "ready");
  });

  it("applies modelId x exit TTL route avoidance without quarantining other models", () => {
    const r = new ProxyRotator({ random: () => 0 });
    r.setPool(["http://a:1/", "http://b:2/"]);
    assert.deepEqual(r.pick(0, { rotationEnabled: true, modelId: "m1" }), { kind: "proxy", href: "http://a:1/" });

    const left = r.noteRequestTimeout("m1", "http://a:1/", 1_000);
    assert.equal(left, PROXY_ROUTE_AVOID_MS);
    assert.deepEqual(r.pick(2_000, { rotationEnabled: true, modelId: "m1" }), { kind: "proxy", href: "http://b:2/" });
    assert.equal(r.routeAvoidLeft("m2", "http://a:1/", 2_000), 0);

    // Falls back to avoided exit when all others are in cooldown
    r.markConnectFailed("http://b:2/", 2_000);
    assert.deepEqual(r.pick(3_000, { rotationEnabled: true, modelId: "m1" }), { kind: "proxy", href: "http://a:1/" });

    r.clearRequestTimeout("m1", "http://a:1/");
    assert.equal(r.routeAvoidLeft("m1", "http://a:1/", 3_000), 0);
  });
});

describe("Per-origin egress-state.json, legacy state persistence, and cross-process merge", () => {
  it("strictly isolates cooldownUntil, pinned, and routeAvoidUntil by origin in egress-state.json without writing userinfo", () =>
    withTempDir((dir) => {
      const stateFile = join(dir, "egress-state.json");
      const pool = ["http://user1:supersecret@a:1/", "http://user2:anothersecret@b:2/"];
      const now = Date.now();

      const googleRotator = new ProxyRotator({ random: () => 0 });
      googleRotator.attachSharedState(stateFile, {
        mode: "egress",
        origin: "https://generativelanguage.googleapis.com",
      });
      googleRotator.setPool(pool);

      const nvidiaRotator = new ProxyRotator({ random: () => 0 });
      nvidiaRotator.attachSharedState(stateFile, {
        mode: "egress",
        origin: "https://integrate.api.nvidia.com",
      });
      nvidiaRotator.setPool(pool);

      // Google quarantines a:1, pins b:2, avoids model-g|b:2
      googleRotator.markConnectFailed("http://user1:supersecret@a:1/", now);
      googleRotator.pinByDisplay("b:2");
      googleRotator.noteRequestTimeout("model-g", "http://user2:anothersecret@b:2/", now);

      // NVIDIA must be completely unaffected by Google's quarantine, pin, or routeAvoid
      const nvidiaStatus = nvidiaRotator.statusFor(now);
      assert.equal(nvidiaStatus.find((s) => s.display === "a:1")?.state, "ready");
      assert.equal(nvidiaRotator.routeAvoidLeft("model-g", "http://user2:anothersecret@b:2/", now), 0);
      assert.deepEqual(nvidiaRotator.pick(now, { rotationEnabled: true }), {
        kind: "proxy",
        href: "http://user1:supersecret@a:1/",
      });

      // Second Google rotator reads shared state from egress-state.json
      const googleRotator2 = new ProxyRotator({ random: () => 0 });
      googleRotator2.attachSharedState(stateFile, {
        mode: "egress",
        origin: "https://generativelanguage.googleapis.com",
      });
      googleRotator2.setPool(pool);
      const googleStatus2 = googleRotator2.statusFor(now);
      assert.equal(googleStatus2.find((s) => s.display === "a:1")?.state, "cooldown");
      assert.equal(googleStatus2.find((s) => s.display === "b:2")?.pinned, true);
      assert.ok(googleRotator2.routeAvoidLeft("model-g", "http://user2:anothersecret@b:2/", now) > 0);

      // Strict credential hygiene and 0600 permissions on disk
      const rawText = readFileSync(stateFile, "utf8");
      assert.equal(rawText.includes("supersecret"), false);
      assert.equal(rawText.includes("anothersecret"), false);
      assert.equal(rawText.includes("user1"), false);
      if (process.platform !== "win32") {
        assert.equal(statSync(stateFile).mode & 0o777, 0o600);
      }

      const parsed = JSON.parse(rawText) as {
        cooldownUntil: Record<string, Record<string, number>>;
        pinned: Record<string, string>;
        routeAvoidUntil: Record<string, Record<string, number>>;
      };
      assert.deepEqual(Object.keys(parsed.cooldownUntil["https://generativelanguage.googleapis.com"]), ["a:1"]);
      assert.equal(parsed.cooldownUntil["https://integrate.api.nvidia.com"], undefined);
      assert.equal(parsed.pinned["https://generativelanguage.googleapis.com"], "b:2");
      assert.deepEqual(Object.keys(parsed.routeAvoidUntil["https://generativelanguage.googleapis.com"]), ["model-g|b:2"]);
    }));

  it("merges egress-state.json and legacy state across child processes and honors kill switches", () =>
    withTempDir((dir) => {
      const egressState = join(dir, "egress-state.json");
      const childFixture = join("test", "fixtures", "egress-state-child.ts");
      const pool = ["http://u:secret@a:1/", "http://u:secret@b:2/", "http://u:secret@c:3/"];
      const groqOrigin = "https://api.groq.com";
      const nvidiaOrigin = "https://integrate.api.nvidia.com";
      const now = Date.now();

      // Parent quarantines a:1 and pins b:2 for groq
      const parent = new ProxyRotator({ random: () => 0 });
      parent.attachSharedState(egressState, { mode: "egress", origin: groqOrigin });
      parent.setPool(pool);
      parent.markConnectFailed(pool[0], now);
      parent.pinByDisplay("b:2");

      // Child 1 (same origin groq) quarantines c:3 -> sees parent's a:1 + pin b:2 AND writes c:3
      const res1 = spawnSync(
        process.execPath,
        [childFixture, "egress", egressState, groqOrigin, JSON.stringify(pool), "quarantine", pool[2]],
        { encoding: "utf8" },
      );
      assert.equal(res1.status, 0, res1.stderr);
      const out1 = JSON.parse(res1.stdout) as { status: ProxyEndpointStatus[]; pinnedHref?: string };
      assert.equal(out1.status.find((s) => s.display === "a:1")?.state, "cooldown");
      assert.equal(out1.status.find((s) => s.display === "c:3")?.state, "cooldown");
      assert.equal(out1.pinnedHref, pool[1]);

      // Parent now sees child's c:3 quarantine merged into its view
      const parentStatus = parent.statusFor(Date.now());
      assert.equal(parentStatus.find((s) => s.display === "a:1")?.state, "cooldown");
      assert.equal(parentStatus.find((s) => s.display === "c:3")?.state, "cooldown");

      // Child 2 (different origin nvidia) sees ALL exits ready (zero cross-origin poisoning)
      const res2 = spawnSync(
        process.execPath,
        [childFixture, "egress", egressState, nvidiaOrigin, JSON.stringify(pool), "read"],
        { encoding: "utf8" },
      );
      assert.equal(res2.status, 0, res2.stderr);
      const out2 = JSON.parse(res2.stdout) as { status: ProxyEndpointStatus[]; pinnedBeforePick?: string; pinnedHref?: string };
      assert.equal(out2.status.every((s) => s.state === "ready"), true);
      assert.equal(out2.pinnedBeforePick, undefined);

      // Child 2b (same origin groq) avoids model-z|b:2 -> Child 2c picks another exit for model-z
      const resAvoid = spawnSync(
        process.execPath,
        [childFixture, "egress", egressState, groqOrigin, JSON.stringify(pool), "avoid", `model-z|${pool[1]}`],
        { encoding: "utf8" },
      );
      assert.equal(resAvoid.status, 0, resAvoid.stderr);
      const resPickModel = spawnSync(
        process.execPath,
        [childFixture, "egress", egressState, groqOrigin, JSON.stringify(pool), "pick-model", "model-z"],
        { encoding: "utf8" },
      );
      assert.equal(resPickModel.status, 0, resPickModel.stderr);
      const outPickModel = JSON.parse(resPickModel.stdout) as { picked: { kind: string; href?: string } };
      // a:1 and c:3 are in cooldown, b:2 is ready but routeAvoided? Since only b:2 is ready,
      // fallback picks b:2; let's verify when d:4 is also ready that b:2 is skipped!
      assert.equal(outPickModel.picked.kind, "proxy");

      const poolWithD = [...pool, "http://u:secret@d:4/"];
      const resPickModelD = spawnSync(
        process.execPath,
        [childFixture, "egress", egressState, groqOrigin, JSON.stringify(poolWithD), "pick-model", "model-z"],
        { encoding: "utf8" },
      );
      assert.equal(resPickModelD.status, 0, resPickModelD.stderr);
      const outPickModelD = JSON.parse(resPickModelD.stdout) as { picked: { kind: string; href?: string } };
      assert.equal(outPickModelD.picked.href, "http://u:secret@d:4/");

      // Child 3 (same origin groq) with PI_EGRESS_NO_STATE=1 ignores shared state completely
      const res3 = spawnSync(
        process.execPath,
        [childFixture, "egress", egressState, groqOrigin, JSON.stringify(pool), "read"],
        { encoding: "utf8", env: { ...process.env, PI_EGRESS_NO_STATE: "1" } },
      );
      assert.equal(res3.status, 0, res3.stderr);
      const out3 = JSON.parse(res3.stdout) as { status: ProxyEndpointStatus[]; pinnedHref?: string };
      assert.equal(out3.status.every((s) => s.state === "ready"), true);

      // Legacy *-proxies-state.json across child processes + legacy kill switch
      const legacyState = join(dir, "groq-proxies-state.json");
      const legacyParent = new ProxyRotator({ random: () => 0 });
      legacyParent.attachSharedState(legacyState, { mode: "legacy" });
      legacyParent.setPool(pool);
      legacyParent.markConnectFailed(pool[0], Date.now());

      const resLegacy = spawnSync(
        process.execPath,
        [childFixture, "legacy", legacyState, groqOrigin, JSON.stringify(pool), "read"],
        { encoding: "utf8" },
      );
      assert.equal(resLegacy.status, 0, resLegacy.stderr);
      const outLegacy = JSON.parse(resLegacy.stdout) as { status: ProxyEndpointStatus[] };
      assert.equal(outLegacy.status.find((s) => s.display === "a:1")?.state, "cooldown");

      const resLegacyDisabled = spawnSync(
        process.execPath,
        [childFixture, "legacy", legacyState, groqOrigin, JSON.stringify(pool), "read"],
        { encoding: "utf8", env: { ...process.env, TEST_SHARED_PROXY: "0" } },
      );
      assert.equal(resLegacyDisabled.status, 0, resLegacyDisabled.stderr);
      const outLegacyDisabled = JSON.parse(resLegacyDisabled.stdout) as { status: ProxyEndpointStatus[] };
      assert.equal(outLegacyDisabled.status.every((s) => s.state === "ready"), true);
    }));

  it("clears remote quarantine on markOk and reconciles removed exits per origin", () =>
    withTempDir((dir) => {
      const stateFile = join(dir, "egress-state.json");
      const pool = ["http://a:1/", "http://b:2/"];
      const now = Date.now();

      const groq1 = new ProxyRotator({ random: () => 0 });
      groq1.attachSharedState(stateFile, { mode: "egress", origin: "https://api.groq.com" });
      groq1.setPool(pool);
      groq1.markConnectFailed("http://a:1/", now);

      const nvidia = new ProxyRotator({ random: () => 0 });
      nvidia.attachSharedState(stateFile, { mode: "egress", origin: "https://integrate.api.nvidia.com" });
      nvidia.setPool(pool);
      nvidia.markConnectFailed("http://a:1/", now);

      // Second Groq rotator proves a:1 is reachable via markOk -> clears Groq's quarantine without touching NVIDIA's
      const groq2 = new ProxyRotator({ random: () => 0 });
      groq2.attachSharedState(stateFile, { mode: "egress", origin: "https://api.groq.com" });
      groq2.setPool(pool);
      groq2.markOk("http://a:1/", 50, now + 1_000);

      const groq3 = new ProxyRotator({ random: () => 0 });
      groq3.attachSharedState(stateFile, { mode: "egress", origin: "https://api.groq.com" });
      groq3.setPool(pool);
      assert.equal(groq3.statusFor(now + 1_000).find((s) => s.display === "a:1")?.state, "ready");
      assert.equal(nvidia.statusFor(now + 1_000).find((s) => s.display === "a:1")?.state, "cooldown");

      // Reconcile removing b:2 on groq after pinning b:2 -> removes b:2 for groq while keeping nvidia's a:1
      groq3.pinByDisplay("b:2");
      groq3.setPool(["http://a:1/"]);
      const raw = JSON.parse(readFileSync(stateFile, "utf8")) as {
        cooldownUntil: Record<string, Record<string, number>>;
        pinned: Record<string, string>;
      };
      assert.equal(raw.pinned["https://api.groq.com"], undefined);
      assert.deepEqual(Object.keys(raw.cooldownUntil["https://integrate.api.nvidia.com"]), ["a:1"]);
    }));

  it("handles corrupted state files gracefully without crashing pick", () =>
    withTempDir((dir) => {
      const broken = join(dir, "egress-state.json");
      writeFileSync(broken, "{not json", "utf8");
      const r = new ProxyRotator({ random: () => 0 });
      r.attachSharedState(broken, { mode: "egress", origin: "https://api.groq.com" });
      r.setPool(["http://a:1/", "http://b:2/"]);
      assert.deepEqual(r.pick(0, { rotationEnabled: true }), { kind: "proxy", href: "http://a:1/" });
    }));
});
