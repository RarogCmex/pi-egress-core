import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyProbeResults,
  bodyMatchesExpectation,
  canonicalProxyEntry,
  classifyProxyProbe,
  combineVerdicts,
  fastestOk,
  mergeAccepted,
  normalizeProxyEntry,
  parseCandidateList,
  planIntake,
  PROXY_CHECK_CONCURRENCY,
  PROXY_PROBE_TIMEOUT_MS,
  ProxyRotator,
  pruneByDisplay,
  runProxyProbes,
  samplePassed,
  strictVerdict,
  targetAcceptsStatus,
  type IntakeCandidate,
  type IntakeSample,
  type IntakeVerdictResult,
} from "../dist/index.js";

const PASS = "s3cr3tPASS";
const FOUR_FIELD = `203.0.113.10:3128:pooluser:${PASS}`;
const HTTP_URL = `http://pooluser:${PASS}@203.0.113.10:3128`;

describe("proxy-intake normalization, canonicalization, and candidate list parsing", () => {
  it("normalizes host:port:user:pass entries and supports swapAuth without mutating full URLs", () => {
    const made = normalizeProxyEntry(FOUR_FIELD);
    assert.equal(made.normalized, true);
    assert.equal(made.url, `http://pooluser:${encodeURIComponent(PASS)}@203.0.113.10:3128`);

    const swapped = normalizeProxyEntry(FOUR_FIELD, { swapAuth: true });
    assert.equal(swapped.normalized, true);
    assert.equal(swapped.url, `http://${PASS}:pooluser@203.0.113.10:3128`);

    const fullUrl = normalizeProxyEntry(HTTP_URL);
    assert.equal(fullUrl.normalized, false);
    assert.equal(fullUrl.url, HTTP_URL);

    const bare = normalizeProxyEntry("203.0.113.11:8080");
    assert.equal(bare.normalized, false);
    assert.equal(bare.url, "203.0.113.11:8080");

    const nonNumericPort = normalizeProxyEntry("203.0.113.12:port:user:pass");
    assert.equal(nonNumericPort.normalized, false);

    assert.equal(normalizeProxyEntry(`  ${FOUR_FIELD}  `).url, made.url);
  });

  it("canonicalizes proxy entries, strips default ports and trailing slash, normalizes socks5h, and redacts errors", () => {
    const withDefaultPort = canonicalProxyEntry(`http://pooluser:${PASS}@p.exit.example:80`);
    assert.equal(withDefaultPort.error, undefined);
    assert.equal(withDefaultPort.url, `http://pooluser:${PASS}@p.exit.example`);
    assert.equal(withDefaultPort.display, "p.exit.example");

    const socks5h = canonicalProxyEntry(`socks5h://pooluser:${PASS}@203.0.113.13:1080`);
    assert.equal(socks5h.error, undefined);
    assert.equal(socks5h.url, `socks5://pooluser:${PASS}@203.0.113.13:1080`);
    assert.equal(socks5h.display, "203.0.113.13:1080");

    const socks4 = canonicalProxyEntry(`socks4://pooluser:${PASS}@203.0.113.14:1080`);
    assert.ok(socks4.error);
    assert.equal(socks4.display, "203.0.113.14:1080");
    assert.equal(String(socks4.error).includes(PASS), false);

    const garbage = canonicalProxyEntry(`http://pooluser:${PASS}@`);
    assert.ok(garbage.error);
    assert.equal(JSON.stringify(garbage).includes(PASS), false);
  });

  it("parses JSON object, JSON array, and line-delimited candidate lists", () => {
    const fromObject = parseCandidateList(`{"proxies":["${HTTP_URL}","socks5://u:p@203.0.113.15:1080"]}`);
    assert.equal(fromObject.error, undefined);
    assert.deepEqual(fromObject.entries, [HTTP_URL, "socks5://u:p@203.0.113.15:1080"]);

    const fromArray = parseCandidateList(`["${HTTP_URL}"]`);
    assert.deepEqual(fromArray.entries, [HTTP_URL]);

    const fromLines = parseCandidateList(`# comment\n${HTTP_URL}\n\n  socks5://u:p@203.0.113.16:1080  \n`);
    assert.deepEqual(fromLines.entries, [HTTP_URL, "socks5://u:p@203.0.113.16:1080"]);

    assert.ok(parseCandidateList("{ not json").error);
    assert.ok(parseCandidateList('{"proxies":"not-array"}').error);
    assert.ok(parseCandidateList('{"proxies":[123]}').error);
    assert.deepEqual(parseCandidateList('{"proxies":[]}'), { entries: [] });
  });
});

describe("proxy-intake planning, merging, and pruning", () => {
  it("plans intake with pool canonicalization, deduplication, display conflicts, and credential redaction", () => {
    const pool = [
      "http://pooluser:otherPASS@203.0.113.20:8080",
      `http://pooluser:${PASS}@203.0.113.21:80`,
      "socks4://u:p@203.0.113.22:1080",
      "http://pooluser:otherPASS@203.0.113.20:8080",
    ];
    const candidates = [
      "http://newuser:newPASS@203.0.113.30:9000",
      "http://pooluser:otherPASS@203.0.113.20:8080",
      "http://another:newPASS@203.0.113.21:80",
      "http://newuser:newPASS@203.0.113.30:9000",
      "socks4://u:p@203.0.113.31:1080",
      FOUR_FIELD,
    ];
    const plan = planIntake({ pool, candidates });

    assert.deepEqual(plan.canonicalPool, [
      "http://pooluser:otherPASS@203.0.113.20:8080",
      `http://pooluser:${PASS}@203.0.113.21`,
    ]);
    assert.equal(plan.poolDropped.length, 2);
    const droppedByDisplay = new Map(plan.poolDropped.map((d) => [d.display, d.reason]));
    assert.ok(droppedByDisplay.get("203.0.113.22:1080"));
    assert.match(droppedByDisplay.get("203.0.113.20:8080") ?? "", /duplicate host:port/);
    assert.equal(plan.poolCanonicalized.find((c) => c.display === "203.0.113.21")?.changed, true);
    assert.equal(plan.poolCanonicalized.find((c) => c.display === "203.0.113.20:8080")?.changed, false);

    assert.deepEqual(
      plan.toProbe.map((c) => c.display).sort(),
      ["203.0.113.10:3128", "203.0.113.21", "203.0.113.30:9000"].sort(),
    );
    assert.equal(plan.toProbe.find((c) => c.display === "203.0.113.10:3128")?.normalized, true);
    assert.equal(plan.toProbe.find((c) => c.display === "203.0.113.21")?.displayConflict, true);
    assert.equal(plan.toProbe.find((c) => c.display === "203.0.113.30:9000")?.displayConflict, false);

    assert.deepEqual(plan.alreadyInPool.find((a) => a.display === "203.0.113.20:8080"), {
      display: "203.0.113.20:8080",
      sameCreds: true,
    });
    assert.deepEqual(plan.alreadyInPool.find((a) => a.display === "203.0.113.21"), {
      display: "203.0.113.21",
      sameCreds: false,
    });
    assert.deepEqual(plan.duplicatesInList, ["203.0.113.30:9000"]);
    assert.deepEqual(plan.invalid.map((i) => i.display), ["203.0.113.31:1080"]);

    const maskedReport = JSON.stringify({
      toProbe: plan.toProbe.map((c) => ({
        display: c.display,
        normalized: c.normalized,
        displayConflict: c.displayConflict,
        sourceMasked: c.sourceMasked,
      })),
      alreadyInPool: plan.alreadyInPool,
      duplicatesInList: plan.duplicatesInList,
      invalid: plan.invalid,
      poolCanonicalized: plan.poolCanonicalized,
      poolDropped: plan.poolDropped,
    });
    assert.equal(maskedReport.includes(PASS), false);
    assert.equal(maskedReport.includes("newPASS"), false);
    assert.equal(maskedReport.includes("otherPASS"), false);
  });

  it("merges accepted exits with display conflict protection and prunes safely without emptying pool", () => {
    const canonicalPool = ["http://pooluser:otherPASS@203.0.113.20:8080"];
    const fresh: IntakeCandidate = {
      url: "http://newuser:newPASS@203.0.113.30:9000",
      display: "203.0.113.30:9000",
      normalized: false,
      displayConflict: false,
      sourceMasked: "http://203.0.113.30:9000",
    };
    const conflicting: IntakeCandidate = {
      ...fresh,
      url: "http://another:newPASS@203.0.113.20:8080",
      display: "203.0.113.20:8080",
      displayConflict: true,
    };

    const added = mergeAccepted({ canonicalPool, accepted: [fresh] });
    assert.deepEqual(added.added, ["203.0.113.30:9000"]);
    assert.equal(added.entries.length, 2);

    const refused = mergeAccepted({ canonicalPool, accepted: [conflicting] });
    assert.deepEqual(refused.added, []);
    assert.equal(refused.refused.length, 1);
    assert.match(refused.refused[0].reason, /--replace-display/);
    assert.deepEqual(refused.entries, canonicalPool);

    const replaced = mergeAccepted({ canonicalPool, accepted: [conflicting], replaceConflicting: true });
    assert.equal(replaced.replaced.length, 1);
    assert.equal(replaced.entries.length, 1);
    assert.equal(replaced.entries[0], conflicting.url);

    const noop = mergeAccepted({
      canonicalPool,
      accepted: [{ ...fresh, url: canonicalPool[0], display: "203.0.113.20:8080" }],
    });
    assert.deepEqual(noop.added, []);
    assert.deepEqual(noop.refused, []);
    assert.equal(noop.entries.length, 1);

    const prunePool = ["http://u:p@203.0.113.40:1080", "socks5://u:p@203.0.113.41:1080"];
    const pruned = pruneByDisplay({ canonicalPool: prunePool, drop: ["203.0.113.40:1080", "203.0.113.99:1"] });
    assert.deepEqual(pruned.dropped, ["203.0.113.40:1080"]);
    assert.deepEqual(pruned.unknown, ["203.0.113.99:1"]);
    assert.deepEqual(pruned.entries, ["socks5://u:p@203.0.113.41:1080"]);

    const wipe = pruneByDisplay({ canonicalPool: prunePool, drop: ["203.0.113.40:1080", "203.0.113.41:1080"] });
    assert.equal(wipe.refused, "pruning would empty the pool");
    assert.deepEqual(wipe.entries, prunePool);
    assert.deepEqual(wipe.dropped, []);

    assert.deepEqual(pruneByDisplay({ canonicalPool: [], drop: ["203.0.113.40:1080"] }).entries, []);
  });
});

describe("proxy-intake strict verdicts and multi-provider aggregation", () => {
  const sample = (round: number, ms: number, extra: Partial<IntakeSample> = {}): IntakeSample => ({
    round,
    ms,
    status: 401,
    bodyOk: true,
    contentType: "application/json",
    ...extra,
  });
  const criteria = { rounds: 3, slowMs: 12_000, timeoutMs: 20_000 };

  it("enforces all rounds without hidden retries, detects slow/hijack/mismatch, and passes single spikes", () => {
    const allOk = strictVerdict([sample(1, 600), sample(2, 150), sample(3, 160)], criteria);
    assert.equal(allOk.verdict, "ok");
    assert.equal(allOk.passed, 3);
    assert.deepEqual(allOk.latencies, [600, 150, 160]);
    assert.equal(samplePassed(sample(1, 600)), true);

    const oneHang = strictVerdict(
      [sample(1, 600), sample(2, 20_001, { status: undefined, bodyOk: undefined, error: "timeout" }), sample(3, 150)],
      criteria,
    );
    assert.equal(oneHang.verdict, "hang");
    assert.equal(oneHang.passed, 2);
    assert.match(oneHang.reason, /2\/3 probes answered within 20000ms/);

    const short = strictVerdict([sample(1, 600)], criteria);
    assert.equal(short.verdict, "hang");
    assert.equal(short.passed, 1);

    const slow = strictVerdict([sample(1, 13_000), sample(2, 14_000), sample(3, 12_500)], criteria);
    assert.equal(slow.verdict, "slow");
    assert.match(slow.reason, /all 3 probes slower than 12000ms/);

    const oneSpike = strictVerdict([sample(1, 19_000), sample(2, 150), sample(3, 160)], criteria);
    assert.equal(oneSpike.verdict, "ok");

    const hijack = strictVerdict(
      [sample(1, 300, { status: 407, bodyOk: false, contentType: "text/html" })],
      criteria,
    );
    assert.equal(hijack.verdict, "hijack");
    assert.equal(hijack.passed, 0);
    assert.match(hijack.reason, /HTTP 407 body is not the expected payload/);
    assert.match(hijack.reason, /text\/html/);

    assert.equal(strictVerdict([], criteria).verdict, "hang");
  });

  it("validates expectation and status lists and classifies status mismatch separately from hijack", () => {
    assert.equal(bodyMatchesExpectation('{"data":[]}', "json"), true);
    assert.equal(bodyMatchesExpectation("[1,2]", "json"), true);
    assert.equal(bodyMatchesExpectation("<html>407 Proxy Authentication Required</html>", "json"), false);
    assert.equal(bodyMatchesExpectation("", "json"), false);
    assert.equal(bodyMatchesExpectation("<html>ok</html>", "any"), true);
    assert.equal(bodyMatchesExpectation("", "any"), true);

    assert.equal(targetAcceptsStatus({ okStatuses: [401, 403] }, 401), true);
    assert.equal(targetAcceptsStatus({ okStatuses: [401, 403] }, 404), false);
    assert.equal(targetAcceptsStatus({}, 404), true);

    const stale = strictVerdict([sample(1, 300, { status: 404, statusOk: false })], criteria);
    assert.equal(stale.verdict, "mismatch");
    assert.match(stale.reason, /not an expected status for this target/);
    assert.equal(stale.passed, 0);
    assert.equal(samplePassed(sample(1, 300, { statusOk: false })), false);
  });

  it("aggregates multi-provider verdicts solely by required provider(s) while attaching secondary notes", () => {
    const ok: IntakeVerdictResult = { verdict: "ok", reason: "3/3 probes ok", passed: 3, latencies: [100, 100, 100] };
    const hang: IntakeVerdictResult = { verdict: "hang", reason: "0/3 probes answered", passed: 0, latencies: [] };
    const hijack: IntakeVerdictResult = {
      verdict: "hijack",
      reason: "HTTP 407 body is not the expected payload",
      passed: 0,
      latencies: [],
    };

    const withNote = combineVerdicts({ nvidia: ok, openrouter: hang }, "nvidia");
    assert.equal(withNote.verdict, "ok");
    assert.equal(withNote.notes.length, 1);
    assert.match(withNote.notes[0], /^openrouter: hang/);

    const requiredFailed = combineVerdicts({ nvidia: hang, openrouter: ok }, "nvidia");
    assert.equal(requiredFailed.verdict, "hang");
    assert.deepEqual(requiredFailed.notes, []);

    assert.equal(combineVerdicts({ openrouter: ok }, "nvidia").verdict, "unknown");

    // Multi-provider require array: both required must pass; secondary failure becomes advisory note
    const multiOk = combineVerdicts({ nvidia: ok, deepseek: ok, google: hijack }, ["nvidia", "deepseek"]);
    assert.equal(multiOk.verdict, "ok");
    assert.equal(multiOk.notes.length, 1);
    assert.match(multiOk.notes[0], /^google: hijack/);

    const multiFail = combineVerdicts({ nvidia: ok, deepseek: hijack, google: hang }, ["nvidia", "deepseek"]);
    assert.equal(multiFail.verdict, "hijack");
    assert.match(multiFail.reason, /deepseek/);
    assert.equal(multiFail.notes.length, 1);
    assert.match(multiFail.notes[0], /^google: hang/);
  });
});

describe("proxy-intake probe classification, bounded scheduling, and rotator application", () => {
  it("classifies HTTP responses as ok, CONNECT errors as unreachable, and timeouts as unknown", () => {
    assert.equal(classifyProxyProbe({ status: 401 }), "ok");
    assert.equal(classifyProxyProbe({ status: 502 }), "ok");
    assert.equal(classifyProxyProbe({ error: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }), "unreachable");
    assert.equal(
      classifyProxyProbe({ error: Object.assign(new Error("socks5"), { code: "ESOCKS5UNSUPPORTED" }) }),
      "unreachable",
    );
    assert.equal(
      classifyProxyProbe({
        error: Object.assign(new Error("outer"), {
          cause: Object.assign(new Error("inner"), { code: "UND_ERR_SOCKS5_GENERAL_FAILURE" }),
        }),
      }),
      "unreachable",
    );
    assert.equal(
      classifyProxyProbe({
        error: new AggregateError([Object.assign(new Error("v6"), { code: "ENETUNREACH" })], "all failed"),
      }),
      "unreachable",
    );
    assert.equal(
      classifyProxyProbe({
        error: new Error("Proxy response (407) !== 200 when HTTP Tunneling"),
      }),
      "unreachable",
    );
    assert.equal(classifyProxyProbe({ error: new Error("SOCKS5 connection timeout") }), "unreachable");
    assert.equal(
      classifyProxyProbe({ error: Object.assign(new Error("headers"), { code: "UND_ERR_HEADERS_TIMEOUT" }) }),
      "unknown",
    );
  });

  it("runs probes with bounded concurrency, supports abort, redacts errors, and pins fastest ok in ProxyRotator", async () => {
    assert.equal(PROXY_CHECK_CONCURRENCY, 2);
    assert.equal(PROXY_PROBE_TIMEOUT_MS, 10_000);

    let active = 0;
    let maxActive = 0;
    const endpoints = [
      { href: "http://u:secret1@203.0.113.50:8080", display: "203.0.113.50:8080" },
      { href: "http://u:secret2@203.0.113.51:8080", display: "203.0.113.51:8080" },
      { href: "http://u:secret3@203.0.113.52:8080", display: "203.0.113.52:8080" },
      { href: "http://u:secret4@203.0.113.53:8080", display: "203.0.113.53:8080" },
    ];

    const plan = await runProxyProbes(
      endpoints,
      async (ep) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, ep.display.endsWith("51:8080") ? 5 : 25));
        active -= 1;
        if (ep.display.endsWith("52:8080")) {
          return { error: Object.assign(new Error(`connect failed via ${ep.href}`), { code: "ECONNREFUSED" }) };
        }
        return { status: 401 };
      },
      { concurrency: 2 },
    );

    assert.ok(maxActive <= 2);
    assert.equal(plan.aborted, false);
    assert.equal(plan.probed, 4);
    assert.equal(plan.skipped, 0);
    assert.equal(plan.rows.length, 4);
    const deadRow = plan.rows.find((r) => r.display === "203.0.113.52:8080");
    assert.equal(deadRow?.outcome, "unreachable");
    assert.equal(deadRow?.error?.includes("secret3"), false);

    // Force deterministic latency for fastestOk + applyProbeResults
    const rotator = new ProxyRotator();
    rotator.setPool(endpoints.map((e) => e.href));
    const pinnedDisplay = applyProbeResults(rotator, [
      { display: "203.0.113.50:8080", outcome: "ok", latencyMs: 120 },
      { display: "203.0.113.51:8080", outcome: "ok", latencyMs: 18 },
      { display: "203.0.113.52:8080", outcome: "unreachable", error: "refused" },
    ]);
    assert.equal(pinnedDisplay, "203.0.113.51:8080");
    assert.equal(fastestOk(plan.rows)?.outcome, "ok");

    const statuses = rotator.statusFor(Date.now());
    assert.equal(statuses.find((s) => s.display === "203.0.113.51:8080")?.pinned, true);
    assert.equal(statuses.find((s) => s.display === "203.0.113.52:8080")?.state, "cooldown");

    // Abort mid-run skips remaining tail
    let count = 0;
    const abortedPlan = await runProxyProbes(
      endpoints,
      async () => {
        count += 1;
        await new Promise((r) => setTimeout(r, 5));
        return { status: 200 };
      },
      { concurrency: 1, isAborted: () => count >= 2 },
    );
    assert.equal(abortedPlan.aborted, true);
    assert.equal(abortedPlan.probed, 2);
    assert.equal(abortedPlan.skipped, 2);
  });
});
