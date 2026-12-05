import { readFileSync, statSync } from "node:fs";
import { writeFileAtomic0600 } from "./fs-utils.js";
import { isPrivateOrLoopbackHost, normalizeOrigin } from "./host.js";
import { parseProxyList, type ProxyEndpoint } from "./proxy-url.js";

export const DEFAULT_EGRESS_FILE_NAME = "egress.json";

export const CANONICAL_PROVIDER_ORIGINS: Readonly<Record<string, string>> = Object.freeze({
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
});

export const KNOWN_PROVIDER_ORIGIN_SET: ReadonlySet<string> = new Set(Object.values(CANONICAL_PROVIDER_ORIGINS));

export function resolveProviderOrigin(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  const key = provider.trim().toLowerCase();
  if (!key) return undefined;
  return CANONICAL_PROVIDER_ORIGINS[key];
}

export type GlobalDefaultScope = "providers" | "all-public";

export interface EgressDefaults {
  directFallback: boolean;
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
}

export const DEFAULT_EGRESS_DEFAULTS: Readonly<EgressDefaults> = Object.freeze({
  directFallback: false,
  headersTimeoutMs: 20_000,
  bodyTimeoutMs: 60_000,
});

export interface EgressRouteObject {
  pool: string;
  directFallback?: boolean;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
}

export type EgressRouteEntry = string | EgressRouteObject;

export interface EgressConfigData {
  pools: Record<string, string[]>;
  compatiblePluginDefault: string | null;
  globalDefault: string | null;
  globalDefaultScope: GlobalDefaultScope;
  defaults: EgressDefaults;
  routes: Record<string, EgressRouteEntry>;
}

export interface ValidateEgressConfigResult {
  config?: EgressConfigData;
  errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function validateEgressConfig(input: unknown): ValidateEgressConfigResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { errors: ["egress.json root must be a JSON object"] };
  }

  const pools: Record<string, string[]> = {};
  if (input.pools !== undefined) {
    if (!isPlainObject(input.pools)) {
      errors.push('"pools" must be an object mapping pool names to proxy string arrays');
    } else {
      for (const [rawName, rawList] of Object.entries(input.pools)) {
        const name = rawName.trim();
        if (!name) {
          errors.push("Pool name must be a non-empty string");
          continue;
        }
        if (name === "direct") {
          errors.push('Pool name "direct" is reserved');
          continue;
        }
        if (!Array.isArray(rawList)) {
          errors.push(`Pool "${name}" must be an array of proxy URL strings`);
          continue;
        }
        const entries: string[] = [];
        for (let i = 0; i < rawList.length; i += 1) {
          const item = rawList[i];
          if (typeof item !== "string" || item.trim().length === 0) {
            errors.push(`Pool "${name}" entry [${i}] must be a non-empty string`);
          } else {
            entries.push(item.trim());
          }
        }
        pools[name] = entries;
      }
    }
  }

  let compatiblePluginDefault: string | null = "main";
  if (input.compatiblePluginDefault !== undefined) {
    if (input.compatiblePluginDefault === null) {
      compatiblePluginDefault = null;
    } else if (typeof input.compatiblePluginDefault === "string" && input.compatiblePluginDefault.trim().length > 0) {
      compatiblePluginDefault = input.compatiblePluginDefault.trim();
    } else {
      errors.push('"compatiblePluginDefault" must be a non-empty string or null');
    }
  }

  let globalDefault: string | null = null;
  if (input.globalDefault !== undefined) {
    if (input.globalDefault === null) {
      globalDefault = null;
    } else if (typeof input.globalDefault === "string" && input.globalDefault.trim().length > 0) {
      globalDefault = input.globalDefault.trim();
    } else {
      errors.push('"globalDefault" must be a non-empty string or null');
    }
  }

  let globalDefaultScope: GlobalDefaultScope = "providers";
  if (input.globalDefaultScope !== undefined) {
    if (input.globalDefaultScope === "providers" || input.globalDefaultScope === "all-public") {
      globalDefaultScope = input.globalDefaultScope;
    } else {
      errors.push('"globalDefaultScope" must be "providers" or "all-public"');
    }
  }

  const defaults: EgressDefaults = { ...DEFAULT_EGRESS_DEFAULTS };
  if (input.defaults !== undefined) {
    if (!isPlainObject(input.defaults)) {
      errors.push('"defaults" must be an object');
    } else {
      if (input.defaults.directFallback !== undefined) {
        if (typeof input.defaults.directFallback !== "boolean") {
          errors.push('"defaults.directFallback" must be a boolean');
        } else {
          defaults.directFallback = input.defaults.directFallback;
        }
      }
      if (input.defaults.headersTimeoutMs !== undefined) {
        const val = input.defaults.headersTimeoutMs;
        if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
          errors.push('"defaults.headersTimeoutMs" must be a positive number');
        } else {
          defaults.headersTimeoutMs = Math.round(val);
        }
      }
      if (input.defaults.bodyTimeoutMs !== undefined) {
        const val = input.defaults.bodyTimeoutMs;
        if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
          errors.push('"defaults.bodyTimeoutMs" must be a positive number');
        } else {
          defaults.bodyTimeoutMs = Math.round(val);
        }
      }
    }
  }

  const routes: Record<string, EgressRouteEntry> = {};
  if (input.routes !== undefined) {
    if (!isPlainObject(input.routes)) {
      errors.push('"routes" must be an object');
    } else {
      for (const [rawKey, rawRule] of Object.entries(input.routes)) {
        const key = rawKey.trim();
        if (!key) {
          errors.push("Route key must be a non-empty string");
          continue;
        }
        if (typeof rawRule === "string") {
          const pool = rawRule.trim();
          if (!pool) {
            errors.push(`Route "${key}" target must be a non-empty string`);
            continue;
          }
          routes[key] = pool;
        } else if (isPlainObject(rawRule)) {
          if (typeof rawRule.pool !== "string" || rawRule.pool.trim().length === 0) {
            errors.push(`Route "${key}.pool" must be a non-empty string`);
            continue;
          }
          const rule: EgressRouteObject = { pool: rawRule.pool.trim() };
          if (rawRule.directFallback !== undefined) {
            if (typeof rawRule.directFallback !== "boolean") {
              errors.push(`Route "${key}.directFallback" must be a boolean`);
              continue;
            }
            rule.directFallback = rawRule.directFallback;
          }
          if (rawRule.headersTimeoutMs !== undefined) {
            if (typeof rawRule.headersTimeoutMs !== "number" || !Number.isFinite(rawRule.headersTimeoutMs) || rawRule.headersTimeoutMs <= 0) {
              errors.push(`Route "${key}.headersTimeoutMs" must be a positive number`);
              continue;
            }
            rule.headersTimeoutMs = Math.round(rawRule.headersTimeoutMs);
          }
          if (rawRule.bodyTimeoutMs !== undefined) {
            if (typeof rawRule.bodyTimeoutMs !== "number" || !Number.isFinite(rawRule.bodyTimeoutMs) || rawRule.bodyTimeoutMs <= 0) {
              errors.push(`Route "${key}.bodyTimeoutMs" must be a positive number`);
              continue;
            }
            rule.bodyTimeoutMs = Math.round(rawRule.bodyTimeoutMs);
          }
          routes[key] = rule;
        } else {
          errors.push(`Route "${key}" must be a pool string, "direct", or route config object`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return { errors };
  }

  return {
    config: {
      pools,
      compatiblePluginDefault,
      globalDefault,
      globalDefaultScope,
      defaults,
      routes,
    },
    errors: [],
  };
}

export function parseEgressConfig(rawJson: string): ValidateEgressConfigResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return { errors: [`Invalid egress.json JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  return validateEgressConfig(parsed);
}

export interface ResolvedPoolEndpoints {
  found: boolean;
  endpoints: ProxyEndpoint[];
  hrefs: string[];
  displays: string[];
  errors: string[];
  unresolved: string[];
}

export type EgressResolutionVia = "route" | "compatiblePluginDefault" | "globalDefault";

export type EgressRouteResolution =
  | { kind: "bypass" }
  | { kind: "no-config" }
  | { kind: "out-of-scope" }
  | { kind: "direct"; via: EgressResolutionVia | "no-config" }
  | { kind: "missing-pool"; pool: string; via: EgressResolutionVia }
  | {
      kind: "pool";
      pool: string;
      via: EgressResolutionVia;
      endpoints: ProxyEndpoint[];
      hrefs: string[];
      displays: string[];
      directFallback: boolean;
      headersTimeoutMs: number;
      bodyTimeoutMs: number;
      parseErrors: string[];
      unresolved: string[];
    };

export interface EgressConfigOptions {
  path: string;
  env?: Record<string, string | undefined>;
  onWarn?: (message: string) => void;
  platform?: NodeJS.Platform;
}

interface NormalizedRouteMatch {
  rule: EgressRouteObject;
  matchedKey: string;
}

function toRouteObject(entry: EgressRouteEntry): EgressRouteObject {
  return typeof entry === "string" ? { pool: entry } : entry;
}

function matchRouteEntry(
  routes: Record<string, EgressRouteEntry>,
  query: { origin?: string; provider?: string },
): NormalizedRouteMatch | undefined {
  const normalizedOrigin = normalizeOrigin(query.origin) ?? resolveProviderOrigin(query.provider);
  let urlObj: URL | undefined;
  if (normalizedOrigin && normalizedOrigin !== "*") {
    try {
      urlObj = new URL(normalizedOrigin);
    } catch {
      urlObj = undefined;
    }
  }
  const queryHost = urlObj?.host.toLowerCase();
  const queryHostname = urlObj?.hostname.toLowerCase();
  const queryProvider = query.provider?.trim().toLowerCase();

  let exactOriginMatch: NormalizedRouteMatch | undefined;
  let hostMatch: NormalizedRouteMatch | undefined;
  let hostnameMatch: NormalizedRouteMatch | undefined;
  let aliasMatch: NormalizedRouteMatch | undefined;

  for (const [rawKey, entry] of Object.entries(routes)) {
    const key = rawKey.trim();
    const keyLower = key.toLowerCase();
    const rule = toRouteObject(entry);

    // 1. Key is an explicit URL origin
    if (key.includes("://")) {
      const keyOrigin = normalizeOrigin(key);
      if (keyOrigin && normalizedOrigin && keyOrigin === normalizedOrigin && !exactOriginMatch) {
        exactOriginMatch = { rule, matchedKey: rawKey };
      }
      continue;
    }

    // 2. Key is a canonical provider alias
    const aliasOrigin = resolveProviderOrigin(keyLower);
    if (aliasOrigin) {
      if (
        ((queryProvider && keyLower === queryProvider) || (normalizedOrigin && aliasOrigin === normalizedOrigin)) &&
        !aliasMatch
      ) {
        aliasMatch = { rule, matchedKey: rawKey };
      }
      continue;
    }

    // 3. Key is host:port or hostname
    if (queryHost && keyLower === queryHost && !hostMatch) {
      hostMatch = { rule, matchedKey: rawKey };
    } else if (queryHostname && keyLower === queryHostname && !hostnameMatch) {
      hostnameMatch = { rule, matchedKey: rawKey };
    }
  }

  return exactOriginMatch ?? hostMatch ?? hostnameMatch ?? aliasMatch;
}

function extractRouteOrigins(routes: Record<string, EgressRouteEntry>): Set<string> {
  const out = new Set<string>();
  for (const rawKey of Object.keys(routes)) {
    const key = rawKey.trim();
    const aliasOrigin = resolveProviderOrigin(key);
    if (aliasOrigin) {
      out.add(aliasOrigin);
      continue;
    }
    if (key.includes("://")) {
      const norm = normalizeOrigin(key);
      if (norm && norm !== "*") out.add(norm);
      continue;
    }
    const httpsNorm = normalizeOrigin(`https://${key}`);
    if (httpsNorm) out.add(httpsNorm);
    const httpNorm = normalizeOrigin(`http://${key}`);
    if (httpNorm) out.add(httpNorm);
  }
  return out;
}

export class EgressConfig {
  readonly path: string;
  private readonly env: Record<string, string | undefined>;
  private readonly onWarn?: (message: string) => void;
  private readonly platform: NodeJS.Platform;

  private lastValid: EgressConfigData | undefined;
  private lastMtimeMs: number | undefined;
  private lastSize: number | undefined;
  private lastIno: number | undefined;
  private lastParseErrors: string[] = [];
  private warnedPerms = false;
  private warnedParse = false;
  private warnedVanished = false;
  private warnedPoolIssues = new Set<string>();

  constructor(options: EgressConfigOptions) {
    this.path = options.path;
    this.env = options.env ?? process.env;
    this.onWarn = options.onWarn;
    this.platform = options.platform ?? process.platform;
  }

  exists(): boolean {
    if (this.lastValid) return true;
    try {
      statSync(this.path);
      return true;
    } catch {
      return false;
    }
  }

  parseErrors(): string[] {
    return [...this.lastParseErrors];
  }

  load(): EgressConfigData | undefined {
    let mtimeMs: number;
    let size: number;
    let ino: number;
    let mode: number;
    try {
      const st = statSync(this.path);
      mtimeMs = st.mtimeMs;
      size = st.size;
      ino = st.ino;
      mode = st.mode;
    } catch {
      if (this.lastValid) {
        if (!this.warnedVanished) {
          this.warnedVanished = true;
          this.onWarn?.(`pi-egress: config file vanished (${this.path}); retaining last valid configuration`);
        }
        return this.lastValid;
      }
      this.lastParseErrors = [];
      return undefined;
    }

    if (
      this.lastValid &&
      this.lastMtimeMs === mtimeMs &&
      this.lastSize === size &&
      this.lastIno === ino
    ) {
      return this.lastValid;
    }

    if (this.platform !== "win32" && (mode & 0o077) !== 0 && !this.warnedPerms) {
      this.warnedPerms = true;
      this.onWarn?.(
        `pi-egress: ${this.path} has permissions ${(mode & 0o777).toString(8)} wider than 0600; consider chmod 600`,
      );
    }

    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (err) {
      const msg = `pi-egress: failed to read ${this.path}: ${err instanceof Error ? err.message : String(err)}`;
      this.lastParseErrors = [msg];
      if (!this.warnedParse) {
        this.warnedParse = true;
        this.onWarn?.(msg);
      }
      return this.lastValid;
    }

    const parsed = parseEgressConfig(raw);
    if (!parsed.config) {
      this.lastParseErrors = parsed.errors;
      if (!this.warnedParse) {
        this.warnedParse = true;
        this.onWarn?.(`pi-egress: invalid ${this.path}: ${parsed.errors.join("; ")}`);
      }
      // Update stat stamp only if we retain lastValid? Wait: keep checking if modified,
      // and do NOT cache invalid stat as valid so future edits reload cleanly.
      return this.lastValid;
    }

    this.lastValid = parsed.config;
    this.lastMtimeMs = mtimeMs;
    this.lastSize = size;
    this.lastIno = ino;
    this.lastParseErrors = [];
    this.warnedParse = false;
    this.warnedVanished = false;
    return this.lastValid;
  }

  save(config: EgressConfigData): EgressConfigData {
    const validated = validateEgressConfig(config);
    if (!validated.config) {
      throw new Error(`Invalid egress config: ${validated.errors.join("; ")}`);
    }
    const serialized = `${JSON.stringify(validated.config, null, 2)}\n`;
    writeFileAtomic0600(this.path, serialized);

    this.lastValid = validated.config;
    this.lastParseErrors = [];
    this.warnedParse = false;
    this.warnedVanished = false;
    try {
      const st = statSync(this.path);
      this.lastMtimeMs = st.mtimeMs;
      this.lastSize = st.size;
      this.lastIno = st.ino;
    } catch {
      // ignore
    }
    return validated.config;
  }

  resolvePool(poolName: string, envOverride?: Record<string, string | undefined>): ResolvedPoolEndpoints {
    const cfg = this.load();
    if (!cfg || !poolName || poolName === "direct") {
      return { found: false, endpoints: [], hrefs: [], displays: [], errors: [], unresolved: [] };
    }
    const rawList = cfg.pools[poolName];
    if (!rawList) {
      return { found: false, endpoints: [], hrefs: [], displays: [], errors: [], unresolved: [] };
    }
    const env = envOverride ?? this.env;
    const parsed = parseProxyList(rawList, { env });

    for (const item of parsed.unresolved) {
      const key = `unresolved:${poolName}:${item}`;
      if (!this.warnedPoolIssues.has(key)) {
        this.warnedPoolIssues.add(key);
        this.onWarn?.(`pi-egress: unresolved env variable in pool "${poolName}": ${item}`);
      }
    }
    for (const err of parsed.errors) {
      const key = `error:${poolName}:${err}`;
      if (!this.warnedPoolIssues.has(key)) {
        this.warnedPoolIssues.add(key);
        this.onWarn?.(`pi-egress: invalid proxy in pool "${poolName}": ${err}`);
      }
    }

    return {
      found: true,
      endpoints: parsed.endpoints,
      hrefs: parsed.hrefs,
      displays: parsed.displays,
      errors: parsed.errors,
      unresolved: parsed.unresolved,
    };
  }

  resolveForCompatiblePlugin(
    query: { provider?: string; origin?: string },
    envOverride?: Record<string, string | undefined>,
  ): EgressRouteResolution {
    const normalizedOrigin = normalizeOrigin(query.origin) ?? resolveProviderOrigin(query.provider);
    if (normalizedOrigin && normalizedOrigin !== "*") {
      const hostname = new URL(normalizedOrigin).hostname;
      if (isPrivateOrLoopbackHost(hostname)) {
        return { kind: "bypass" };
      }
    }

    const cfg = this.load();
    if (!cfg) return { kind: "no-config" };

    const matched = matchRouteEntry(cfg.routes, query);
    if (matched) {
      return this.resolveRule(cfg, matched.rule, "route", envOverride);
    }

    const fallbackPool = cfg.compatiblePluginDefault;
    if (!fallbackPool || fallbackPool === "direct") {
      return { kind: "direct", via: "compatiblePluginDefault" };
    }

    return this.resolveRule(cfg, { pool: fallbackPool }, "compatiblePluginDefault", envOverride);
  }

  resolveForGlobalPlugin(
    query: { origin: string; provider?: string; knownProviderOrigins?: ReadonlySet<string> },
    envOverride?: Record<string, string | undefined>,
  ): EgressRouteResolution {
    const normalizedOrigin = normalizeOrigin(query.origin);
    if (!normalizedOrigin || normalizedOrigin === "*") {
      return { kind: "direct", via: "no-config" };
    }
    const hostname = new URL(normalizedOrigin).hostname;
    if (isPrivateOrLoopbackHost(hostname)) {
      return { kind: "bypass" };
    }

    const cfg = this.load();
    if (!cfg) return { kind: "no-config" };

    const matched = matchRouteEntry(cfg.routes, query);
    if (matched) {
      return this.resolveRule(cfg, matched.rule, "route", envOverride);
    }

    const globalPool = cfg.globalDefault;
    if (!globalPool || globalPool === "direct") {
      return { kind: "direct", via: "globalDefault" };
    }

    if (cfg.globalDefaultScope === "providers") {
      const routeOrigins = extractRouteOrigins(cfg.routes);
      const inKnown =
        KNOWN_PROVIDER_ORIGIN_SET.has(normalizedOrigin) ||
        routeOrigins.has(normalizedOrigin) ||
        (query.knownProviderOrigins?.has(normalizedOrigin) ?? false);
      if (!inKnown) {
        return { kind: "out-of-scope" };
      }
    }

    return this.resolveRule(cfg, { pool: globalPool }, "globalDefault", envOverride);
  }

  private resolveRule(
    cfg: EgressConfigData,
    rule: EgressRouteObject,
    via: EgressResolutionVia,
    envOverride?: Record<string, string | undefined>,
  ): EgressRouteResolution {
    if (rule.pool === "direct") {
      return { kind: "direct", via };
    }
    const resolved = this.resolvePool(rule.pool, envOverride);
    if (!resolved.found) {
      return { kind: "missing-pool", pool: rule.pool, via };
    }
    return {
      kind: "pool",
      pool: rule.pool,
      via,
      endpoints: resolved.endpoints,
      hrefs: resolved.hrefs,
      displays: resolved.displays,
      directFallback: rule.directFallback ?? cfg.defaults.directFallback,
      headersTimeoutMs: rule.headersTimeoutMs ?? cfg.defaults.headersTimeoutMs,
      bodyTimeoutMs: rule.bodyTimeoutMs ?? cfg.defaults.bodyTimeoutMs,
      parseErrors: resolved.errors,
      unresolved: resolved.unresolved,
    };
  }
}
