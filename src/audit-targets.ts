import type { BodyExpectation, ProbeTarget } from "./proxy-intake.js";

export const PROVIDER_TARGETS: readonly ProbeTarget[] = Object.freeze([
  Object.freeze({
    id: "nvidia",
    label: "NVIDIA NIM",
    url: "https://integrate.api.nvidia.com/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([200, 401]),
  }),
  Object.freeze({
    id: "openai",
    label: "OpenAI",
    url: "https://api.openai.com/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([401]),
  }),
  Object.freeze({
    id: "anthropic",
    label: "Anthropic",
    url: "https://api.anthropic.com/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([401, 403]),
  }),
  Object.freeze({
    id: "openrouter",
    label: "OpenRouter",
    url: "https://openrouter.ai/api/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([200, 401]),
  }),
  Object.freeze({
    id: "google",
    label: "Google Generative Language",
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    expectation: "json",
    okStatuses: Object.freeze([200, 400, 403]),
  }),
  Object.freeze({
    id: "groq",
    label: "Groq",
    url: "https://api.groq.com/openai/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([401]),
  }),
  Object.freeze({
    id: "deepinfra",
    label: "DeepInfra",
    url: "https://api.deepinfra.com/v1/openai/models",
    expectation: "json",
    okStatuses: Object.freeze([200, 401]),
  }),
  Object.freeze({
    id: "together",
    label: "Together AI",
    url: "https://api.together.xyz/v1/models",
    expectation: "any",
    okStatuses: Object.freeze([401]),
  }),
  Object.freeze({
    id: "mistral",
    label: "Mistral AI",
    url: "https://api.mistral.ai/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([401]),
  }),
  Object.freeze({
    id: "deepseek",
    label: "DeepSeek",
    url: "https://api.deepseek.com/models",
    expectation: "json",
    okStatuses: Object.freeze([401]),
  }),
  Object.freeze({
    id: "xai",
    label: "xAI",
    url: "https://api.x.ai/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([401]),
  }),
  Object.freeze({
    id: "cerebras",
    label: "Cerebras",
    url: "https://api.cerebras.ai/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([401, 403]),
  }),
  Object.freeze({
    id: "sambanova",
    label: "SambaNova",
    url: "https://api.sambanova.ai/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([200, 401]),
  }),
  Object.freeze({
    id: "cohere",
    label: "Cohere",
    url: "https://api.cohere.com/v1/models",
    expectation: "any",
    okStatuses: Object.freeze([401, 403]),
  }),
  Object.freeze({
    id: "fireworks",
    label: "Fireworks AI",
    url: "https://api.fireworks.ai/inference/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([401]),
  }),
  Object.freeze({
    id: "huggingface",
    label: "Hugging Face Router",
    url: "https://router.huggingface.co/v1/models",
    expectation: "json",
    okStatuses: Object.freeze([200, 401]),
  }),
]);

export const DEFAULT_PROVIDER_TARGETS = PROVIDER_TARGETS;

export type TargetOverrideMap = Readonly<Record<string, Partial<ProbeTarget>>>;

export function getProviderTarget(
  id: string,
  overrides?: TargetOverrideMap | readonly ProbeTarget[],
): ProbeTarget | undefined {
  const key = id.trim().toLowerCase();
  if (!key) return undefined;
  if (Array.isArray(overrides)) {
    const custom = overrides.find((t) => t.id.toLowerCase() === key);
    if (custom) return { ...custom, okStatuses: custom.okStatuses ? [...custom.okStatuses] : undefined };
  }
  const base = PROVIDER_TARGETS.find((t) => t.id === key);
  const overrideObj = overrides && !Array.isArray(overrides) ? (overrides as TargetOverrideMap)[key] : undefined;
  if (!base && !overrideObj) return undefined;
  if (!base && overrideObj) {
    if (!overrideObj.url) return undefined;
    return {
      id: key,
      label: overrideObj.label ?? key,
      url: overrideObj.url,
      expectation: overrideObj.expectation ?? "json",
      okStatuses: overrideObj.okStatuses ? [...overrideObj.okStatuses] : undefined,
    };
  }
  const resolved: ProbeTarget = {
    id: base!.id,
    label: overrideObj?.label ?? base!.label,
    url: overrideObj?.url ?? base!.url,
    expectation: overrideObj?.expectation ?? base!.expectation,
    okStatuses: overrideObj?.okStatuses
      ? [...overrideObj.okStatuses]
      : base!.okStatuses
        ? [...base!.okStatuses]
        : undefined,
  };
  return resolved;
}

export interface ResolveAuditTargetsOptions {
  providers?: readonly string[];
  defaultProviders?: readonly string[];
  customTarget?: ProbeTarget | string;
  customExpectation?: BodyExpectation;
  customOkStatuses?: readonly number[];
  customTargets?: readonly ProbeTarget[];
  targetOverrides?: TargetOverrideMap | readonly ProbeTarget[];
  require?: string | readonly string[];
}

export interface ResolveAuditTargetsResult {
  targets: ProbeTarget[];
  requireIds: string[];
  unknown: string[];
  error?: string;
}

export function resolveAuditTargets(options: ResolveAuditTargetsOptions = {}): ResolveAuditTargetsResult {
  const requested = (options.providers ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const defaults = (options.defaultProviders ?? ["nvidia"]).map((s) => s.trim().toLowerCase()).filter(Boolean);

  const customList: ProbeTarget[] = [];
  if (options.customTarget) {
    if (typeof options.customTarget === "string") {
      customList.push({
        id: "custom",
        label: options.customTarget,
        url: options.customTarget,
        expectation: options.customExpectation ?? "json",
        okStatuses: options.customOkStatuses ? [...options.customOkStatuses] : undefined,
      });
    } else {
      customList.push({
        ...options.customTarget,
        okStatuses: options.customTarget.okStatuses ? [...options.customTarget.okStatuses] : undefined,
      });
    }
  }
  if (options.customTargets) {
    for (const t of options.customTargets) {
      customList.push({
        ...t,
        okStatuses: t.okStatuses ? [...t.okStatuses] : undefined,
      });
    }
  }

  const ids = requested.length > 0 ? requested : customList.length > 0 ? [] : defaults;
  const targets: ProbeTarget[] = [];
  const unknown: string[] = [];
  const seenIds = new Set<string>();

  for (const id of ids) {
    if (seenIds.has(id)) continue;
    const found = getProviderTarget(id, options.targetOverrides);
    if (found) {
      seenIds.add(found.id);
      targets.push(found);
    } else {
      unknown.push(id);
    }
  }

  for (const custom of customList) {
    const existingIdx = targets.findIndex((t) => t.id === custom.id);
    if (existingIdx >= 0) {
      targets[existingIdx] = custom;
    } else {
      targets.push(custom);
    }
  }

  if (targets.length === 0) {
    return {
      targets: [],
      requireIds: [],
      unknown,
      error: `unknown providers: ${unknown.join(", ") || "(none)"}`,
    };
  }

  const rawRequire =
    options.require === undefined
      ? [targets[0].id]
      : typeof options.require === "string"
        ? options.require
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : options.require.map((s) => s.trim().toLowerCase()).filter(Boolean);

  const requireIds = rawRequire.length > 0 ? rawRequire : [targets[0].id];
  const targetIds = new Set(targets.map((t) => t.id));
  const missingRequire = requireIds.filter((id) => !targetIds.has(id));
  if (missingRequire.length > 0) {
    return {
      targets,
      requireIds,
      unknown,
      error: `--require ${missingRequire.join(", ")} is not among selected targets (${targets.map((t) => t.id).join(", ")})`,
    };
  }

  return { targets, requireIds, unknown };
}
