import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DEFAULT_EGRESS_FILE_NAME, EgressConfig, resolveProviderOrigin, } from "./egress-config.js";
import { fileStamp, writeFileAtomic0600 } from "./fs-utils.js";
import { normalizeOrigin } from "./host.js";
import { maskProxy, parseProxyList, redactProxyCredentials } from "./proxy-url.js";
export const DEFAULT_STATE_FILE_NAME = "egress-state.json";
export const PROXY_QUARANTINE_MS = 60_000;
export const PROXY_ROUTE_AVOID_MS = 60_000;
export function isSharedStateEnabled(env = process.env, legacySharedProxyEnvVar) {
    const globalDisable = env.PI_EGRESS_NO_STATE?.trim();
    if (globalDisable && /^(1|true|yes|on)$/i.test(globalDisable)) {
        return false;
    }
    if (legacySharedProxyEnvVar) {
        const legacyVal = env[legacySharedProxyEnvVar]?.trim();
        if (legacyVal && /^(0|false|no|off)$/i.test(legacyVal)) {
            return false;
        }
    }
    return true;
}
export function parseProxiesFileContent(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (err) {
        return { error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { error: "Proxies file root must be a JSON object" };
    }
    const proxies = parsed.proxies;
    if (!Array.isArray(proxies)) {
        return { error: 'Proxies file must contain a "proxies" array' };
    }
    const out = [];
    for (const entry of proxies) {
        if (typeof entry !== "string") {
            return { error: 'All entries in "proxies" must be strings' };
        }
        const trimmed = entry.trim();
        if (!trimmed) {
            return { error: 'Entries in "proxies" must be non-empty strings' };
        }
        out.push(trimmed);
    }
    return { proxies: out };
}
export class ProxyPool {
    opts;
    env;
    label;
    origin;
    defaultPath;
    egressConfig;
    inlineEnvVar;
    fileEnvVar;
    legacyEnvVar;
    sharedProxyEnvVar;
    loaded;
    loadedFrom;
    lastParseErrors = [];
    lastEgressResolution;
    warnedParse = false;
    warnedVanished = false;
    warnedPerms = false;
    warnedEntry = new Set();
    constructor(opts) {
        this.opts = opts;
        this.env = opts.env ?? process.env;
        this.label = opts.label ?? (opts.provider ? `pi-${opts.provider}` : "pi-egress");
        this.origin = normalizeOrigin(opts.origin) ?? resolveProviderOrigin(opts.provider);
        const prefix = opts.envPrefix?.trim();
        this.inlineEnvVar = opts.envNames?.inline ?? (prefix ? `${prefix}_PROXIES` : undefined);
        this.fileEnvVar = opts.envNames?.file ?? (prefix ? `${prefix}_PROXIES_FILE` : undefined);
        this.legacyEnvVar = opts.envNames?.legacy ?? (prefix ? `${prefix}_PROXY` : undefined);
        this.sharedProxyEnvVar = opts.envNames?.sharedProxy ?? (prefix ? `${prefix}_SHARED_PROXY` : undefined);
        this.defaultPath =
            opts.defaultPath ??
                (opts.agentDir && opts.provider ? join(opts.agentDir, `${opts.provider}-proxies.json`) : undefined);
        if (opts.egressConfig) {
            this.egressConfig = opts.egressConfig;
        }
        else if (opts.egressConfigPath || opts.agentDir) {
            const egressPath = opts.egressConfigPath ?? join(opts.agentDir, DEFAULT_EGRESS_FILE_NAME);
            this.egressConfig = new EgressConfig({
                path: egressPath,
                env: this.env,
                onWarn: opts.onWarn,
            });
        }
    }
    inlineRaw() {
        if (!this.inlineEnvVar)
            return undefined;
        const val = this.env[this.inlineEnvVar]?.trim();
        return val ? val : undefined;
    }
    customFilePath() {
        if (!this.fileEnvVar)
            return undefined;
        const val = this.env[this.fileEnvVar]?.trim();
        return val ? val : undefined;
    }
    legacyRaw() {
        if (!this.legacyEnvVar)
            return undefined;
        const val = this.env[this.legacyEnvVar]?.trim();
        return val ? val : undefined;
    }
    defaultFileIfActive() {
        if (!this.defaultPath)
            return undefined;
        try {
            statSync(this.defaultPath);
            return this.defaultPath;
        }
        catch {
            if (this.loadedFrom === this.defaultPath)
                return this.defaultPath;
            return undefined;
        }
    }
    resolveEgress() {
        if (!this.egressConfig || !this.egressConfig.exists())
            return undefined;
        if (this.opts.egressMode === "global" && this.origin) {
            return this.egressConfig.resolveForGlobalPlugin({ origin: this.origin, provider: this.opts.provider }, this.env);
        }
        return this.egressConfig.resolveForCompatiblePlugin({ provider: this.opts.provider, origin: this.origin }, this.env);
    }
    hasSource() {
        return this.winningSource() !== undefined;
    }
    winningSource() {
        if (this.inlineRaw() && this.inlineEnvVar) {
            return { kind: "inline", envVar: this.inlineEnvVar };
        }
        const customFile = this.customFilePath();
        if (customFile && this.fileEnvVar) {
            return { kind: "file", path: customFile, envVar: this.fileEnvVar };
        }
        const defaultFile = this.defaultFileIfActive();
        if (defaultFile) {
            return { kind: "defaultFile", path: defaultFile };
        }
        if (this.legacyRaw() && this.legacyEnvVar) {
            return { kind: "legacy", envVar: this.legacyEnvVar };
        }
        const egressRes = this.resolveEgress();
        if (egressRes && this.egressConfig && egressRes.kind !== "no-config") {
            if (egressRes.kind === "pool") {
                return {
                    kind: "egress",
                    path: this.egressConfig.path,
                    via: egressRes.via,
                    pool: egressRes.pool,
                    direct: false,
                };
            }
            if (egressRes.kind === "missing-pool") {
                return {
                    kind: "egress",
                    path: this.egressConfig.path,
                    via: egressRes.via,
                    pool: egressRes.pool,
                    direct: true,
                };
            }
            return {
                kind: "egress",
                path: this.egressConfig.path,
                via: egressRes.kind === "direct" ? egressRes.via : "no-config",
                direct: true,
            };
        }
        return undefined;
    }
    describe() {
        const src = this.winningSource();
        if (!src)
            return "—";
        switch (src.kind) {
            case "inline":
                return src.envVar;
            case "file":
                return `${src.envVar} (${src.path})`;
            case "defaultFile":
                return basename(src.path);
            case "legacy":
                return src.envVar;
            case "egress":
                return src.pool ? `egress.json (${src.pool})` : "egress.json (direct)";
        }
    }
    parseErrors() {
        return [...this.lastParseErrors];
    }
    resolvedEgress() {
        return this.lastEgressResolution;
    }
    sharedStateTarget() {
        if (!isSharedStateEnabled(this.env, this.sharedProxyEnvVar)) {
            return undefined;
        }
        const src = this.winningSource();
        if (!src)
            return undefined;
        if (src.kind === "egress") {
            if (!this.origin)
                return undefined;
            const dir = this.opts.agentDir ?? dirname(src.path);
            return {
                mode: "egress",
                path: join(dir, DEFAULT_STATE_FILE_NAME),
                origin: this.origin,
                sharedProxyEnvVar: this.sharedProxyEnvVar,
            };
        }
        const baseDir = this.opts.agentDir ?? (this.defaultPath ? dirname(this.defaultPath) : undefined);
        if (!baseDir)
            return undefined;
        const providerName = this.opts.provider ?? "proxy";
        return {
            mode: "legacy",
            path: join(baseDir, `${providerName}-proxies-state.json`),
            sharedProxyEnvVar: this.sharedProxyEnvVar,
        };
    }
    refresh() {
        // Tier 1: inline env (*_PROXIES)
        const inline = this.inlineRaw();
        if (inline && this.inlineEnvVar) {
            this.lastEgressResolution = undefined;
            return this.resolveList(inline, this.inlineEnvVar);
        }
        // Tier 2: custom file env (*_PROXIES_FILE)
        const customFile = this.customFilePath();
        if (customFile) {
            this.lastEgressResolution = undefined;
            return this.refreshFromFile(customFile, false);
        }
        // Tier 3: default provider file (<agentDir>/<provider>-proxies.json)
        const defaultFile = this.defaultFileIfActive();
        if (defaultFile) {
            this.lastEgressResolution = undefined;
            return this.refreshFromFile(defaultFile, true);
        }
        // Tier 4: legacy single env (*_PROXY)
        const legacy = this.legacyRaw();
        if (legacy && this.legacyEnvVar) {
            this.lastEgressResolution = undefined;
            return this.resolveList([legacy], this.legacyEnvVar);
        }
        // Tier 5: egress.json
        const egressRes = this.resolveEgress();
        this.lastEgressResolution = egressRes;
        if (egressRes?.kind === "pool") {
            this.lastParseErrors = egressRes.parseErrors;
            return egressRes.hrefs;
        }
        this.lastParseErrors = this.egressConfig?.parseErrors() ?? [];
        return [];
    }
    refreshFromFile(path, allowRetainOnVanish) {
        let mtimeMs;
        let size;
        let ino;
        let mode;
        try {
            const st = statSync(path);
            mtimeMs = st.mtimeMs;
            size = st.size;
            ino = st.ino;
            mode = st.mode;
        }
        catch (err) {
            if (this.loaded && this.loadedFrom === path) {
                this.warnVanished(path);
                this.lastParseErrors = this.loaded.parseErrors;
                return this.loaded.hrefs;
            }
            if (!allowRetainOnVanish) {
                this.warnParseOnce(`${this.label}: unable to read proxy file ${path}: ${err instanceof Error ? err.message : String(err)}`);
            }
            this.lastParseErrors = [];
            return [];
        }
        if (this.loaded &&
            this.loadedFrom === path &&
            this.loaded.mtimeMs === mtimeMs &&
            this.loaded.size === size &&
            this.loaded.ino === ino) {
            this.lastParseErrors = this.loaded.parseErrors;
            return this.loaded.hrefs;
        }
        if (process.platform !== "win32" && (mode & 0o077) !== 0 && !this.warnedPerms) {
            this.warnedPerms = true;
            this.opts.onWarn?.(`${this.label}: ${path} has permissions ${(mode & 0o777).toString(8)} wider than 0600; consider chmod 600`);
        }
        let raw;
        try {
            raw = readFileSync(path, "utf8");
        }
        catch (err) {
            this.warnParseOnce(`${this.label}: failed to read ${path}: ${err instanceof Error ? err.message : String(err)}`);
            this.lastParseErrors = this.loaded?.parseErrors ?? [];
            return this.loaded?.hrefs ?? [];
        }
        const parsed = parseProxiesFileContent(raw);
        if (!parsed.proxies) {
            this.warnParseOnce(`${this.label}: invalid ${path}: ${parsed.error ?? "unknown error"}`);
            this.lastParseErrors = this.loaded?.parseErrors ?? [];
            return this.loaded?.hrefs ?? [];
        }
        const resolved = this.resolveEntries(parsed.proxies, path);
        this.loaded = {
            hrefs: resolved.hrefs,
            parseErrors: resolved.parseErrors,
            mtimeMs,
            size,
            ino,
        };
        this.loadedFrom = path;
        this.lastParseErrors = resolved.parseErrors;
        this.warnedParse = false;
        this.warnedVanished = false;
        return resolved.hrefs;
    }
    warnParseOnce(message) {
        if (this.warnedParse)
            return;
        this.warnedParse = true;
        this.opts.onWarn?.(message);
    }
    warnVanished(path) {
        if (this.warnedVanished)
            return;
        this.warnedVanished = true;
        this.opts.onWarn?.(`${this.label}: proxy file vanished (${path}); retaining ${this.loaded?.hrefs.length ?? 0} cached proxies`);
    }
    resolveList(input, source) {
        const resolved = this.resolveEntries(input, source);
        this.lastParseErrors = resolved.parseErrors;
        return resolved.hrefs;
    }
    resolveEntries(input, source) {
        const parsed = parseProxyList(input, { env: this.env });
        for (const item of parsed.unresolved) {
            this.warnEntryOnce(`unresolved:${source}:${item}`, `unresolved env variable in ${source}: ${item}`);
        }
        for (const err of parsed.errors) {
            this.warnEntryOnce(`error:${source}:${err}`, `${source}: ${err}`);
        }
        return {
            hrefs: parsed.hrefs,
            parseErrors: parsed.errors,
        };
    }
    warnEntryOnce(id, message) {
        if (this.warnedEntry.has(id))
            return;
        this.warnedEntry.add(id);
        this.opts.onWarn?.(`${this.label}: ${redactProxyCredentials(message)}`);
    }
}
function isPlainRecord(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
export class ProxyRotator {
    pool = [];
    ring = [];
    cooldownUntil = new Map();
    lastLatency = new Map();
    inFlight = new Map();
    routeAvoidUntil = new Map();
    pinned;
    explicitPinSet = false;
    sharedPath;
    sharedMode = "legacy";
    sharedOrigin;
    sharedStamp = "";
    random;
    quarantineMs;
    routeAvoidMs;
    constructor(opts) {
        this.random = opts?.random ?? Math.random;
        this.quarantineMs = opts?.quarantineMs ?? PROXY_QUARANTINE_MS;
        this.routeAvoidMs = opts?.routeAvoidMs ?? PROXY_ROUTE_AVOID_MS;
    }
    attachSharedState(path, options = {}) {
        const env = options.env ?? process.env;
        if (!isSharedStateEnabled(env, options.sharedProxyEnvVar)) {
            this.detachSharedState();
            return;
        }
        const mode = options.mode ?? (options.origin ? "egress" : "legacy");
        if (mode === "egress") {
            const normOrigin = normalizeOrigin(options.origin);
            if (!normOrigin || normOrigin === "*") {
                throw new TypeError(`Egress shared state requires a valid origin, got: ${String(options.origin)}`);
            }
            this.sharedOrigin = normOrigin;
        }
        else {
            this.sharedOrigin = undefined;
        }
        this.sharedPath = path;
        this.sharedMode = mode;
        this.sharedStamp = "";
    }
    detachSharedState() {
        this.sharedPath = undefined;
        this.sharedOrigin = undefined;
        this.sharedStamp = "";
    }
    setPool(hrefs) {
        const next = [...new Set(hrefs)];
        const changed = next.length !== this.pool.length || next.some((h, i) => h !== this.pool[i]);
        this.pool = next;
        this.ring = this.circularShift(next);
        if (!changed)
            return;
        const poolSet = new Set(next);
        if (this.pinned && !poolSet.has(this.pinned)) {
            this.pinned = next[0];
        }
        for (const href of [...this.cooldownUntil.keys()]) {
            if (!poolSet.has(href))
                this.cooldownUntil.delete(href);
        }
        for (const href of [...this.lastLatency.keys()]) {
            if (!poolSet.has(href))
                this.lastLatency.delete(href);
        }
        for (const href of [...this.inFlight.keys()]) {
            if (!poolSet.has(href))
                this.inFlight.delete(href);
        }
        for (const key of [...this.routeAvoidUntil.keys()]) {
            const sep = key.indexOf("\u0000");
            const href = sep >= 0 ? key.slice(sep + 1) : "";
            if (!poolSet.has(href))
                this.routeAvoidUntil.delete(key);
        }
        this.reconcileSharedWithPool();
    }
    circularShift(hrefs) {
        if (hrefs.length < 2)
            return [...hrefs];
        const offset = Math.floor(this.random() * hrefs.length);
        if (offset <= 0 || offset >= hrefs.length)
            return [...hrefs];
        return hrefs.slice(offset).concat(hrefs.slice(0, offset));
    }
    pin(href) {
        if (!this.pool.includes(href))
            return false;
        this.mergeShared(Date.now());
        this.pinned = href;
        this.explicitPinSet = true;
        if (this.sharedMode === "egress") {
            this.persistShared(Date.now(), { pinChanged: true });
        }
        return true;
    }
    hrefForDisplay(display) {
        const wanted = display.trim();
        return this.pool.find((h) => maskProxy(h) === wanted);
    }
    pinByDisplay(display) {
        const href = this.hrefForDisplay(display);
        if (!href)
            return false;
        return this.pin(href);
    }
    pinnedHref() {
        if (this.pinned && this.pool.includes(this.pinned))
            return this.pinned;
        return undefined;
    }
    effectivePin() {
        return this.pinnedHref() ?? this.pool[0];
    }
    cooldownLeft(href, now) {
        return Math.max(0, (this.cooldownUntil.get(href) ?? 0) - now);
    }
    inFlightCount(href) {
        return this.inFlight.get(href) ?? 0;
    }
    noteInFlight(href) {
        this.inFlight.set(href, (this.inFlight.get(href) ?? 0) + 1);
    }
    releaseInFlight(href) {
        const left = (this.inFlight.get(href) ?? 0) - 1;
        if (left <= 0)
            this.inFlight.delete(href);
        else
            this.inFlight.set(href, left);
    }
    routeAvoidLeft(modelId, href, now) {
        return Math.max(0, (this.routeAvoidUntil.get(`${modelId}\u0000${href}`) ?? 0) - now);
    }
    noteRequestTimeout(modelId, href, now = Date.now()) {
        if (!this.pool.includes(href) || !modelId)
            return 0;
        this.mergeShared(now);
        const until = now + this.routeAvoidMs;
        this.routeAvoidUntil.set(`${modelId}\u0000${href}`, until);
        if (this.sharedMode === "egress") {
            this.persistShared(now);
        }
        return until - now;
    }
    clearRequestTimeout(modelId, href, now = Date.now()) {
        if (!modelId)
            return;
        this.mergeShared(now);
        const hadLocal = this.routeAvoidUntil.delete(`${modelId}\u0000${href}`);
        if (this.sharedMode === "egress" && this.sharedPath && (hadLocal || this.pool.includes(href))) {
            this.persistShared(now, { clearedRouteAvoids: new Set([`${modelId}|${maskProxy(href)}`]) });
        }
    }
    markConnectFailed(href, now = Date.now()) {
        if (!this.pool.includes(href))
            return;
        this.mergeShared(now);
        this.cooldownUntil.set(href, now + this.quarantineMs);
        this.persistShared(now);
    }
    markOk(href, latencyMs, now = Date.now()) {
        if (!this.pool.includes(href))
            return;
        this.mergeShared(now);
        this.lastLatency.set(href, latencyMs);
        const hadCooldown = (this.cooldownUntil.get(href) ?? 0) > 0;
        this.cooldownUntil.delete(href);
        if (hadCooldown) {
            this.persistShared(now, { clearedCooldowns: new Set([maskProxy(href)]) });
        }
    }
    pick(now, options) {
        this.mergeShared(now);
        if (this.pool.length === 0)
            return { kind: "direct" };
        if (!options.rotationEnabled) {
            const locked = this.pinnedHref() ?? this.pool[0];
            this.pinned = locked;
            return { kind: "proxy", href: locked };
        }
        const pinned = this.pinnedHref();
        let ready = this.ring.filter((h) => this.cooldownLeft(h, now) === 0);
        const modelId = options.modelId;
        if (modelId !== undefined && ready.length > 1) {
            const un = ready.filter((h) => this.routeAvoidLeft(modelId, h, now) === 0);
            if (un.length > 0)
                ready = un;
        }
        if (ready.length > 0) {
            let minInFlight = Infinity;
            for (const h of ready)
                minInFlight = Math.min(minInFlight, this.inFlightCount(h));
            const freest = ready.filter((h) => this.inFlightCount(h) === minInFlight);
            const chosen = pinned && freest.includes(pinned) ? pinned : freest[0];
            this.pinned = chosen;
            return { kind: "proxy", href: chosen };
        }
        let nearest = this.ring[0];
        let nearestLeft = this.cooldownLeft(nearest, now);
        for (const h of this.ring) {
            const left = this.cooldownLeft(h, now);
            if (left < nearestLeft) {
                nearest = h;
                nearestLeft = left;
            }
        }
        this.pinned = nearest;
        return { kind: "proxy", href: nearest };
    }
    statusFor(now) {
        this.mergeShared(now);
        const pinned = this.effectivePin();
        return this.pool.map((href) => {
            const cooldownLeftMs = this.cooldownLeft(href, now);
            return {
                display: maskProxy(href),
                state: cooldownLeftMs > 0 ? "cooldown" : "ready",
                cooldownLeftMs,
                pinned: href === pinned,
                lastLatencyMs: this.lastLatency.get(href),
                inFlight: this.inFlightCount(href),
            };
        });
    }
    mergeShared(now) {
        if (!this.sharedPath)
            return;
        const stamp = fileStamp(this.sharedPath);
        if (!stamp || stamp === this.sharedStamp)
            return;
        this.sharedStamp = stamp;
        let raw;
        try {
            raw = JSON.parse(readFileSync(this.sharedPath, "utf8"));
        }
        catch {
            return;
        }
        if (!isPlainRecord(raw))
            return;
        const byDisplay = new Map();
        for (const href of this.pool) {
            const display = maskProxy(href);
            const list = byDisplay.get(display) ?? [];
            list.push(href);
            byDisplay.set(display, list);
        }
        if (this.sharedMode === "legacy") {
            const cooldownObj = isPlainRecord(raw.cooldownUntil) ? raw.cooldownUntil : undefined;
            if (!cooldownObj)
                return;
            for (const [display, until] of Object.entries(cooldownObj)) {
                if (typeof until !== "number" || until <= now)
                    continue;
                for (const href of byDisplay.get(display) ?? []) {
                    const existing = this.cooldownUntil.get(href) ?? 0;
                    if (until > existing)
                        this.cooldownUntil.set(href, until);
                }
            }
            return;
        }
        const origin = this.sharedOrigin;
        if (!origin)
            return;
        const cooldownRoot = isPlainRecord(raw.cooldownUntil) ? raw.cooldownUntil : undefined;
        const originCooldowns = cooldownRoot && isPlainRecord(cooldownRoot[origin]) ? cooldownRoot[origin] : undefined;
        if (originCooldowns) {
            for (const [display, until] of Object.entries(originCooldowns)) {
                if (typeof until !== "number" || until <= now)
                    continue;
                for (const href of byDisplay.get(display) ?? []) {
                    const existing = this.cooldownUntil.get(href) ?? 0;
                    if (until > existing)
                        this.cooldownUntil.set(href, until);
                }
            }
        }
        const avoidRoot = isPlainRecord(raw.routeAvoidUntil) ? raw.routeAvoidUntil : undefined;
        const originAvoids = avoidRoot && isPlainRecord(avoidRoot[origin]) ? avoidRoot[origin] : undefined;
        if (originAvoids) {
            for (const [compound, until] of Object.entries(originAvoids)) {
                if (typeof until !== "number" || until <= now)
                    continue;
                const sep = compound.lastIndexOf("|");
                if (sep <= 0)
                    continue;
                const modelId = compound.slice(0, sep);
                const display = compound.slice(sep + 1);
                for (const href of byDisplay.get(display) ?? []) {
                    const key = `${modelId}\u0000${href}`;
                    const existing = this.routeAvoidUntil.get(key) ?? 0;
                    if (until > existing)
                        this.routeAvoidUntil.set(key, until);
                }
            }
        }
        const pinnedRoot = isPlainRecord(raw.pinned) ? raw.pinned : undefined;
        const originPin = pinnedRoot ? pinnedRoot[origin] : undefined;
        if (typeof originPin === "string") {
            const matched = byDisplay.get(originPin)?.[0];
            if (matched) {
                this.pinned = matched;
                this.explicitPinSet = true;
            }
        }
    }
    persistShared(now, options) {
        if (!this.sharedPath)
            return;
        const poolDisplays = new Set(this.pool.map((h) => maskProxy(h)));
        if (this.sharedMode === "legacy") {
            let existing = {};
            try {
                const parsed = JSON.parse(readFileSync(this.sharedPath, "utf8"));
                if (isPlainRecord(parsed))
                    existing = parsed;
            }
            catch {
                // missing or corrupt -> start fresh
            }
            const cooldowns = {};
            if (isPlainRecord(existing.cooldownUntil)) {
                for (const [display, until] of Object.entries(existing.cooldownUntil)) {
                    if (typeof until !== "number" || until <= now)
                        continue;
                    if (!poolDisplays.has(display))
                        continue;
                    if (options?.clearedCooldowns?.has(display))
                        continue;
                    cooldowns[display] = until;
                }
            }
            for (const href of this.pool) {
                const until = this.cooldownUntil.get(href) ?? 0;
                if (until <= now)
                    continue;
                const display = maskProxy(href);
                if (options?.clearedCooldowns?.has(display))
                    continue;
                cooldowns[display] = Math.max(cooldowns[display] ?? 0, until);
            }
            try {
                writeFileAtomic0600(this.sharedPath, JSON.stringify({ cooldownUntil: cooldowns }));
                this.sharedStamp = fileStamp(this.sharedPath) ?? "";
            }
            catch {
                // best effort
            }
            return;
        }
        const origin = this.sharedOrigin;
        if (!origin)
            return;
        let existingRaw = {};
        try {
            const parsed = JSON.parse(readFileSync(this.sharedPath, "utf8"));
            if (isPlainRecord(parsed))
                existingRaw = parsed;
        }
        catch {
            // missing or corrupt -> start fresh
        }
        const nextCooldownRoot = {};
        if (isPlainRecord(existingRaw.cooldownUntil)) {
            for (const [k, v] of Object.entries(existingRaw.cooldownUntil)) {
                if (k !== origin && isPlainRecord(v)) {
                    nextCooldownRoot[k] = { ...v };
                }
            }
        }
        const existingOriginCooldowns = isPlainRecord(existingRaw.cooldownUntil) && isPlainRecord(existingRaw.cooldownUntil[origin])
            ? existingRaw.cooldownUntil[origin]
            : {};
        const originCooldowns = {};
        for (const [display, until] of Object.entries(existingOriginCooldowns)) {
            if (typeof until !== "number" || until <= now)
                continue;
            if (!poolDisplays.has(display))
                continue;
            if (options?.clearedCooldowns?.has(display))
                continue;
            originCooldowns[display] = until;
        }
        for (const href of this.pool) {
            const until = this.cooldownUntil.get(href) ?? 0;
            if (until <= now)
                continue;
            const display = maskProxy(href);
            if (options?.clearedCooldowns?.has(display))
                continue;
            originCooldowns[display] = Math.max(originCooldowns[display] ?? 0, until);
        }
        if (Object.keys(originCooldowns).length > 0) {
            nextCooldownRoot[origin] = originCooldowns;
        }
        const nextPinnedRoot = {};
        if (isPlainRecord(existingRaw.pinned)) {
            for (const [k, v] of Object.entries(existingRaw.pinned)) {
                if (k !== origin && typeof v === "string") {
                    nextPinnedRoot[k] = v;
                }
            }
        }
        if (options?.pinChanged || this.explicitPinSet) {
            if (this.pinned && this.pool.includes(this.pinned)) {
                nextPinnedRoot[origin] = maskProxy(this.pinned);
            }
        }
        else if (isPlainRecord(existingRaw.pinned)) {
            const existingPin = existingRaw.pinned[origin];
            if (typeof existingPin === "string" && poolDisplays.has(existingPin)) {
                nextPinnedRoot[origin] = existingPin;
            }
        }
        const nextAvoidRoot = {};
        if (isPlainRecord(existingRaw.routeAvoidUntil)) {
            for (const [k, v] of Object.entries(existingRaw.routeAvoidUntil)) {
                if (k !== origin && isPlainRecord(v)) {
                    nextAvoidRoot[k] = { ...v };
                }
            }
        }
        const existingOriginAvoids = isPlainRecord(existingRaw.routeAvoidUntil) && isPlainRecord(existingRaw.routeAvoidUntil[origin])
            ? existingRaw.routeAvoidUntil[origin]
            : {};
        const originAvoids = {};
        for (const [compound, until] of Object.entries(existingOriginAvoids)) {
            if (typeof until !== "number" || until <= now)
                continue;
            const sep = compound.lastIndexOf("|");
            if (sep <= 0)
                continue;
            const display = compound.slice(sep + 1);
            if (!poolDisplays.has(display))
                continue;
            if (options?.clearedRouteAvoids?.has(compound))
                continue;
            originAvoids[compound] = until;
        }
        for (const [key, until] of this.routeAvoidUntil.entries()) {
            if (until <= now)
                continue;
            const sep = key.indexOf("\u0000");
            if (sep <= 0)
                continue;
            const modelId = key.slice(0, sep);
            const href = key.slice(sep + 1);
            if (!this.pool.includes(href))
                continue;
            const compound = `${modelId}|${maskProxy(href)}`;
            if (options?.clearedRouteAvoids?.has(compound))
                continue;
            originAvoids[compound] = Math.max(originAvoids[compound] ?? 0, until);
        }
        if (Object.keys(originAvoids).length > 0) {
            nextAvoidRoot[origin] = originAvoids;
        }
        const payload = {
            cooldownUntil: nextCooldownRoot,
            pinned: nextPinnedRoot,
            routeAvoidUntil: nextAvoidRoot,
        };
        try {
            writeFileAtomic0600(this.sharedPath, JSON.stringify(payload));
            this.sharedStamp = fileStamp(this.sharedPath) ?? "";
        }
        catch {
            // best effort
        }
    }
    reconcileSharedWithPool() {
        if (!this.sharedPath)
            return;
        let parsedRaw;
        try {
            parsedRaw = JSON.parse(readFileSync(this.sharedPath, "utf8"));
        }
        catch {
            return;
        }
        if (!isPlainRecord(parsedRaw))
            return;
        const poolDisplays = new Set(this.pool.map((h) => maskProxy(h)));
        const now = Date.now();
        if (this.sharedMode === "legacy") {
            const existing = parsedRaw;
            if (!isPlainRecord(existing.cooldownUntil))
                return;
            const cooldownUntil = {};
            let changed = false;
            for (const [display, until] of Object.entries(existing.cooldownUntil)) {
                if (typeof until !== "number" || until <= now || !poolDisplays.has(display)) {
                    changed = true;
                    continue;
                }
                cooldownUntil[display] = until;
            }
            if (!changed)
                return;
            try {
                writeFileAtomic0600(this.sharedPath, JSON.stringify({ cooldownUntil }));
                this.sharedStamp = "";
            }
            catch {
                // best effort
            }
            return;
        }
        const origin = this.sharedOrigin;
        if (!origin)
            return;
        let changed = false;
        const nextCooldownRoot = {};
        if (isPlainRecord(parsedRaw.cooldownUntil)) {
            for (const [k, v] of Object.entries(parsedRaw.cooldownUntil)) {
                if (k !== origin && isPlainRecord(v)) {
                    nextCooldownRoot[k] = { ...v };
                }
            }
            if (isPlainRecord(parsedRaw.cooldownUntil[origin])) {
                const cleaned = {};
                for (const [display, until] of Object.entries(parsedRaw.cooldownUntil[origin])) {
                    if (typeof until !== "number" || until <= now || !poolDisplays.has(display)) {
                        changed = true;
                        continue;
                    }
                    cleaned[display] = until;
                }
                if (Object.keys(cleaned).length > 0)
                    nextCooldownRoot[origin] = cleaned;
            }
        }
        const nextPinnedRoot = {};
        if (isPlainRecord(parsedRaw.pinned)) {
            for (const [k, v] of Object.entries(parsedRaw.pinned)) {
                if (k !== origin && typeof v === "string") {
                    nextPinnedRoot[k] = v;
                }
            }
            const originPin = parsedRaw.pinned[origin];
            if (typeof originPin === "string") {
                if (poolDisplays.has(originPin)) {
                    nextPinnedRoot[origin] = originPin;
                }
                else {
                    changed = true;
                }
            }
        }
        const nextAvoidRoot = {};
        if (isPlainRecord(parsedRaw.routeAvoidUntil)) {
            for (const [k, v] of Object.entries(parsedRaw.routeAvoidUntil)) {
                if (k !== origin && isPlainRecord(v)) {
                    nextAvoidRoot[k] = { ...v };
                }
            }
            if (isPlainRecord(parsedRaw.routeAvoidUntil[origin])) {
                const cleaned = {};
                for (const [compound, until] of Object.entries(parsedRaw.routeAvoidUntil[origin])) {
                    const sep = compound.lastIndexOf("|");
                    const display = sep > 0 ? compound.slice(sep + 1) : "";
                    if (typeof until !== "number" || until <= now || !display || !poolDisplays.has(display)) {
                        changed = true;
                        continue;
                    }
                    cleaned[compound] = until;
                }
                if (Object.keys(cleaned).length > 0)
                    nextAvoidRoot[origin] = cleaned;
            }
        }
        if (!changed)
            return;
        try {
            writeFileAtomic0600(this.sharedPath, JSON.stringify({
                cooldownUntil: nextCooldownRoot,
                pinned: nextPinnedRoot,
                routeAvoidUntil: nextAvoidRoot,
            }));
            this.sharedStamp = "";
        }
        catch {
            // best effort
        }
    }
}
