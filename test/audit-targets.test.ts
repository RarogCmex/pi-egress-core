import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CANONICAL_PROVIDER_ORIGINS,
  DEFAULT_PROVIDER_TARGETS,
  getProviderTarget,
  PROVIDER_TARGETS,
  resolveAuditTargets,
} from "../dist/index.js";

describe("canonical keyless probe target table (audit-targets)", () => {
  it("contains all 16 canonical providers with up-to-date expectations including DeepSeek json 401", () => {
    assert.equal(PROVIDER_TARGETS.length, 16);
    assert.equal(DEFAULT_PROVIDER_TARGETS, PROVIDER_TARGETS);

    const canonicalKeys = Object.keys(CANONICAL_PROVIDER_ORIGINS).sort();
    const targetIds = PROVIDER_TARGETS.map((t) => t.id).sort();
    assert.deepEqual(targetIds, canonicalKeys);

    const deepseek = getProviderTarget("deepseek");
    assert.ok(deepseek);
    assert.equal(deepseek.url, "https://api.deepseek.com/models");
    assert.equal(deepseek.expectation, "json");
    assert.deepEqual(deepseek.okStatuses, [401]);

    const fireworks = getProviderTarget("fireworks");
    assert.ok(fireworks);
    assert.equal(fireworks.url, "https://api.fireworks.ai/inference/v1/models");
    assert.equal(fireworks.expectation, "json");
    assert.deepEqual(fireworks.okStatuses, [401]);

    const together = getProviderTarget("together");
    assert.equal(together?.expectation, "any");
    assert.deepEqual(together?.okStatuses, [401]);

    const cohere = getProviderTarget("cohere");
    assert.equal(cohere?.expectation, "any");
    assert.deepEqual(cohere?.okStatuses, [401, 403]);
  });

  it("supports custom target overrides, custom --target endpoints, and --require validation", () => {
    // Override an existing provider target cleanly without mutating PROVIDER_TARGETS
    const overridden = resolveAuditTargets({
      providers: ["deepseek", "nvidia"],
      targetOverrides: {
        deepseek: { url: "http://127.0.0.1:4010/models", expectation: "json", okStatuses: [200, 401] },
      },
      require: "deepseek",
    });
    assert.equal(overridden.error, undefined);
    assert.equal(overridden.targets.length, 2);
    assert.equal(overridden.targets[0].url, "http://127.0.0.1:4010/models");
    assert.deepEqual(overridden.targets[0].okStatuses, [200, 401]);
    assert.deepEqual(overridden.requireIds, ["deepseek"]);
    assert.equal(getProviderTarget("deepseek")?.url, "https://api.deepseek.com/models");

    // Custom URL target without built-in providers
    const customOnly = resolveAuditTargets({
      customTarget: {
        id: "custom",
        label: "Local Stub",
        url: "http://127.0.0.1:4011/v1/models",
        expectation: "json",
        okStatuses: [401],
      },
    });
    assert.equal(customOnly.error, undefined);
    assert.deepEqual(customOnly.targets.map((t) => t.id), ["custom"]);
    assert.deepEqual(customOnly.requireIds, ["custom"]);

    // Unknown providers reported while valid ones still resolve
    const partial = resolveAuditTargets({
      providers: ["groq", "nonexistent"],
      defaultProviders: ["nvidia"],
    });
    assert.equal(partial.error, undefined);
    assert.deepEqual(partial.targets.map((t) => t.id), ["groq"]);
    assert.deepEqual(partial.unknown, ["nonexistent"]);
    assert.deepEqual(partial.requireIds, ["groq"]);

    // Error when --require is not among resolved targets
    const badReq = resolveAuditTargets({
      providers: ["nvidia"],
      require: "openai",
    });
    assert.match(badReq.error ?? "", /openai/);

    // Error when no known targets remain
    const none = resolveAuditTargets({ providers: ["nope"] });
    assert.match(none.error ?? "", /nope/);
  });
});
