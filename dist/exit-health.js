import { createRequire } from "node:module";
import { isIPv4, isIPv6 } from "node:net";
import { closeAuditAgents } from "./audit-engine.js";
import { isPrivateOrLoopbackHost } from "./host.js";
import { HUB_SYMBOL } from "./hub.js";
import { createBareProxyAgent } from "./proxy-ring.js";
import { maskProxy, parseProxyUrl, redactProxyCredentials } from "./proxy-url.js";
import { resolvePiUndici } from "./undici.js";
export const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
export const DEFAULT_HEALTH_SLOW_MS = 5_000;
export const DEFAULT_HEALTH_ROUNDS = 2;
export const DEFAULT_EXIT_HEALTH_CONCURRENCY = 2;
export const MAX_EXIT_HEALTH_CONCURRENCY = 2;
export const HEALTH_TARGETS = Object.freeze([
    Object.freeze({
        id: "cloudflare-trace",
        url: "https://www.cloudflare.com/cdn-cgi/trace",
        parse: "trace",
    }),
    Object.freeze({
        id: "cloudflare-dns-trace",
        url: "https://1.1.1.1/cdn-cgi/trace",
        parse: "trace",
    }),
    Object.freeze({
        id: "ipify",
        url: "https://api.ipify.org?format=json",
        parse: "json-ip",
    }),
    Object.freeze({
        id: "aws-checkip",
        url: "https://checkip.amazonaws.com",
        parse: "text-ip",
    }),
]);
function stripIpDecorations(raw) {
    let ip = raw.trim().toLowerCase();
    if (ip.startsWith("[") && ip.endsWith("]")) {
        ip = ip.slice(1, -1);
    }
    const zoneIdx = ip.indexOf("%");
    if (zoneIdx !== -1) {
        ip = ip.slice(0, zoneIdx);
    }
    return ip;
}
function isNonPublicIpv4Octets(a, b) {
    if (a === 100 && b >= 64 && b <= 127)
        return true; // 100.64.0.0/10 (CGNAT RFC 6598)
    if (a >= 224)
        return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
    return false;
}
export function isPrivateIp(rawIp) {
    if (typeof rawIp !== "string")
        return false;
    const ip = stripIpDecorations(rawIp);
    if (!ip)
        return false;
    if (isIPv4(ip)) {
        if (isPrivateOrLoopbackHost(ip))
            return true;
        const [a, b] = ip.split(".").map((part) => Number.parseInt(part, 10));
        return isNonPublicIpv4Octets(a, b);
    }
    if (isIPv6(ip)) {
        if (isPrivateOrLoopbackHost(ip))
            return true;
        // IPv6 multicast ff00::/8
        if (ip.startsWith("ff")) {
            const firstColon = ip.indexOf(":");
            const head = firstColon === -1 ? ip : ip.slice(0, firstColon);
            const word = Number.parseInt(head, 16);
            if (!Number.isNaN(word) && (word & 0xff00) === 0xff00)
                return true;
        }
        // ::ffff:a.b.c.d or ::ffff:xxxx:yyyy CGNAT / multicast
        if (ip.startsWith("::ffff:")) {
            const tail = ip.slice("::ffff:".length);
            if (isIPv4(tail)) {
                const [a, b] = tail.split(".").map((part) => Number.parseInt(part, 10));
                return isNonPublicIpv4Octets(a, b);
            }
        }
        return false;
    }
    return false;
}
const PROXY_407_ERROR_RE = /Proxy Authentication Required \(407\)|Proxy response \(407\) !== 200/;
const TRACE_KEY_RE = /^[A-Za-z0-9_]+$/;
const HTML_PREFIX_RE = /^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<title\b|<)/i;
function normalizeIp(raw) {
    if (typeof raw !== "string")
        return undefined;
    const trimmed = raw.trim();
    if (!trimmed)
        return undefined;
    const stripped = stripIpDecorations(trimmed);
    if (isIPv4(stripped))
        return stripped;
    if (isIPv6(stripped))
        return stripped;
    return undefined;
}
function resolveHealthUndici(injected) {
    if (injected)
        return injected;
    const fromPi = resolvePiUndici();
    if (fromPi.undici)
        return fromPi.undici;
    try {
        const req = createRequire(import.meta.url);
        const mod = req("undici");
        if (mod && typeof mod.getGlobalDispatcher === "function")
            return mod;
    }
    catch {
        // ignore
    }
    return undefined;
}
function combineTimeoutSignal(timeoutMs, externalSignal) {
    const timerSignal = AbortSignal.timeout(timeoutMs);
    if (!externalSignal)
        return timerSignal;
    return AbortSignal.any([externalSignal, timerSignal]);
}
async function dispatchGetFallback(dispatcher, rawUrl, timeoutMs, signal) {
    const url = new URL(rawUrl);
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason ?? new Error("Aborted"));
            return;
        }
        let settled = false;
        let statusCode = 0;
        const chunks = [];
        const onAbort = () => {
            if (settled)
                return;
            settled = true;
            reject(signal.reason ?? new Error("Request aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const cleanup = () => {
            signal.removeEventListener("abort", onAbort);
        };
        try {
            dispatcher.dispatch({
                origin: url.origin,
                path: `${url.pathname}${url.search}`,
                method: "GET",
                headersTimeout: timeoutMs,
                bodyTimeout: timeoutMs,
                signal,
            }, {
                onConnect() { },
                onResponseStart(_ctrl, status) {
                    statusCode = status;
                },
                onHeaders(status) {
                    statusCode = status;
                    return true;
                },
                onResponseData(_ctrl, chunk) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                },
                onData(chunk) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    return true;
                },
                onResponseEnd() {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    resolve({ statusCode, bodyText: Buffer.concat(chunks).toString("utf8") });
                },
                onComplete() {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    resolve({ statusCode, bodyText: Buffer.concat(chunks).toString("utf8") });
                },
                onResponseError(_ctrl, err) {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    reject(err);
                },
                onError(err) {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    reject(err);
                },
            });
        }
        catch (err) {
            if (!settled) {
                settled = true;
                cleanup();
                reject(err);
            }
        }
    });
}
function parseTargetBody(body, mode) {
    const trimmed = body.trim();
    if (mode === "trace") {
        if (HTML_PREFIX_RE.test(trimmed)) {
            return { ok: false, error: "Unexpected HTML response for trace target" };
        }
        const map = new Map();
        for (const line of body.split(/\r?\n/)) {
            const clean = line.trim();
            if (!clean)
                continue;
            const eq = clean.indexOf("=");
            if (eq <= 0)
                continue;
            const key = clean.slice(0, eq).trim();
            if (!TRACE_KEY_RE.test(key))
                continue;
            map.set(key, clean.slice(eq + 1).trim());
        }
        if (map.size === 0) {
            return { ok: false, error: "Unparseable trace response" };
        }
        const ip = normalizeIp(map.get("ip"));
        const loc = map.get("loc") || undefined;
        const colo = map.get("colo") || undefined;
        return { ok: true, ip, loc, colo };
    }
    if (mode === "json-ip") {
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        }
        catch {
            return { ok: false, error: "Unexpected non-JSON response" };
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { ok: false, error: "Unexpected JSON shape for ip target" };
        }
        const ip = normalizeIp(parsed.ip);
        return { ok: true, ip };
    }
    // mode === "text-ip"
    if (HTML_PREFIX_RE.test(trimmed)) {
        return { ok: false, error: "Unexpected HTML response for text-ip target" };
    }
    const ip = normalizeIp(trimmed);
    return { ok: true, ip };
}
export async function probeHealthTargetOnce(options) {
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS);
    const now = options.now ?? Date.now;
    const startedAt = now();
    const ownCache = !options.agentCache;
    const agentCache = options.agentCache ?? new Map();
    try {
        let dispatcher = options.dispatcher;
        const undici = resolveHealthUndici(options.undici);
        if (options.proxyHref && !dispatcher) {
            if (!undici) {
                return {
                    ok: false,
                    latencyMs: Math.max(0, now() - startedAt),
                    error: "undici module is not available for proxy health probe",
                };
            }
            let cached = agentCache.get(options.proxyHref);
            if (!cached) {
                cached = createBareProxyAgent(undici, options.proxyHref);
                agentCache.set(options.proxyHref, cached);
            }
            dispatcher = cached;
        }
        const signal = combineTimeoutSignal(timeoutMs, options.signal);
        let statusCode;
        let bodyText;
        if (undici && typeof undici.request === "function") {
            const init = {
                method: "GET",
                headersTimeout: timeoutMs,
                bodyTimeout: timeoutMs,
                signal,
            };
            if (dispatcher)
                init.dispatcher = dispatcher;
            const res = await undici.request(options.target.url, init);
            statusCode = res.statusCode;
            bodyText = await res.body.text();
        }
        else if (dispatcher) {
            const res = await dispatchGetFallback(dispatcher, options.target.url, timeoutMs, signal);
            statusCode = res.statusCode;
            bodyText = res.bodyText;
        }
        else {
            return {
                ok: false,
                latencyMs: Math.max(0, now() - startedAt),
                error: "Neither undici.request nor dispatcher is available",
            };
        }
        const latencyMs = Math.max(0, now() - startedAt);
        if (statusCode < 200 || statusCode >= 300) {
            return {
                ok: false,
                status: statusCode,
                latencyMs,
                error: `HTTP ${statusCode}`,
            };
        }
        const parsed = parseTargetBody(bodyText, options.target.parse);
        if (!parsed.ok) {
            return {
                ok: false,
                status: statusCode,
                latencyMs,
                error: parsed.error,
            };
        }
        return {
            ok: true,
            status: statusCode,
            ip: parsed.ip,
            loc: parsed.loc,
            colo: parsed.colo,
            latencyMs,
        };
    }
    catch (err) {
        const latencyMs = Math.max(0, now() - startedAt);
        const msg = err instanceof Error ? err.message : String(err);
        const redacted = redactProxyCredentials(msg).slice(0, 120);
        if (PROXY_407_ERROR_RE.test(msg)) {
            return {
                ok: false,
                status: 407,
                latencyMs,
                error: redacted,
            };
        }
        return {
            ok: false,
            latencyMs,
            error: redacted,
        };
    }
    finally {
        if (ownCache && agentCache.size > 0) {
            await closeAuditAgents(agentCache);
        }
    }
}
function getHubFallbackDispatcher() {
    const hub = globalThis[HUB_SYMBOL];
    return hub?.getFallback?.();
}
export async function probeDirectHealth(options = {}) {
    const targets = options.targets && options.targets.length > 0 ? options.targets : HEALTH_TARGETS;
    const dispatcher = options.dispatcher ?? getHubFallbackDispatcher();
    let lastError;
    for (const target of targets) {
        if (options.signal?.aborted || options.isAborted?.()) {
            return { ok: false, error: "aborted" };
        }
        const res = await probeHealthTargetOnce({
            target,
            undici: options.undici,
            dispatcher,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
            now: options.now,
        });
        if (res.ok && res.ip) {
            if (!isPrivateIp(res.ip)) {
                return {
                    ok: true,
                    ip: res.ip,
                    loc: res.loc,
                    colo: res.colo,
                    latencyMs: res.latencyMs,
                    targetId: target.id,
                };
            }
            lastError = `Direct target ${target.id} returned private IP ${res.ip}`;
            continue;
        }
        lastError = res.error ?? (res.ok ? `Direct target ${target.id} returned no IP` : `Direct target ${target.id} failed`);
    }
    return {
        ok: false,
        error: lastError ?? "Failed to determine direct public IP",
    };
}
function stripCredentialsFromHref(rawHref) {
    const parsed = parseProxyUrl(rawHref);
    if (!parsed.url)
        return undefined;
    const copy = new URL(parsed.url.toString());
    copy.username = "";
    copy.password = "";
    return copy.toString();
}
function canonicalIp(raw) {
    const clean = stripIpDecorations(raw);
    if (isIPv6(clean)) {
        try {
            const host = new URL(`http://[${clean}]`).hostname;
            return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
        }
        catch {
            return clean;
        }
    }
    return clean;
}
function ipsEqual(a, b) {
    return canonicalIp(a) === canonicalIp(b);
}
function medianLatency(values) {
    if (values.length === 0)
        return undefined;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1)
        return Math.round(sorted[mid]);
    return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}
function mostFrequentIp(ips) {
    if (ips.length === 0)
        return undefined;
    const counts = new Map();
    for (const ip of ips) {
        counts.set(ip, (counts.get(ip) ?? 0) + 1);
    }
    let best = ips[0];
    let bestCount = 0;
    for (const [ip, count] of counts) {
        if (count > bestCount) {
            best = ip;
            bestCount = count;
        }
    }
    return best;
}
export async function probeExitHealth(options) {
    const parsed = parseProxyUrl(options.href);
    const display = options.display ? maskProxy(options.display) : parsed.display ?? maskProxy(options.href);
    const safeHref = stripCredentialsFromHref(parsed.href ?? options.href);
    let directIp = options.directIp ? normalizeIp(options.directIp) : undefined;
    if (!directIp && options.probeDirect) {
        const directRes = await probeDirectHealth({
            targets: options.targets,
            timeoutMs: options.timeoutMs,
            undici: options.undici,
            dispatcher: options.directDispatcher,
            signal: options.signal,
            isAborted: options.isAborted,
            now: options.now,
        });
        if (directRes.ok && directRes.ip)
            directIp = directRes.ip;
    }
    if (!parsed.href) {
        return {
            display,
            ...(safeHref ? { href: safeHref } : {}),
            outcome: "unreachable",
            ...(directIp ? { directIp } : {}),
            error: redactProxyCredentials(parsed.error ?? "Invalid proxy URL"),
        };
    }
    const targets = options.targets && options.targets.length > 0 ? options.targets : HEALTH_TARGETS;
    const rounds = Math.max(1, Math.floor(options.rounds ?? DEFAULT_HEALTH_ROUNDS));
    const slowMs = Math.max(1, options.slowMs ?? DEFAULT_HEALTH_SLOW_MS);
    const concurrency = Math.min(MAX_EXIT_HEALTH_CONCURRENCY, Math.max(1, Math.floor(options.concurrency ?? DEFAULT_EXIT_HEALTH_CONCURRENCY)));
    const isAborted = options.isAborted ?? (() => false);
    const ownCache = !options.agentCache;
    const agentCache = options.agentCache ?? new Map();
    const queue = [];
    for (let round = 1; round <= rounds; round++) {
        for (const target of targets) {
            queue.push({ target, round });
        }
    }
    const attempts = [];
    let cursor = 0;
    try {
        const worker = async () => {
            for (;;) {
                if (options.signal?.aborted || isAborted())
                    break;
                if (cursor >= queue.length)
                    break;
                const job = queue[cursor];
                cursor += 1;
                const res = await probeHealthTargetOnce({
                    target: job.target,
                    proxyHref: parsed.href,
                    undici: options.undici,
                    timeoutMs: options.timeoutMs,
                    signal: options.signal,
                    agentCache,
                    now: options.now,
                });
                attempts.push(res);
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, worker));
    }
    finally {
        if (ownCache && agentCache.size > 0) {
            await closeAuditAgents(agentCache);
        }
    }
    if (attempts.length === 0) {
        return {
            display,
            ...(safeHref ? { href: safeHref } : {}),
            outcome: "unknown",
            ...(directIp ? { directIp } : {}),
            error: "aborted",
        };
    }
    const loc = attempts.find((a) => a.loc)?.loc;
    const colo = attempts.find((a) => a.colo)?.colo;
    const ipAttempts = attempts.filter((a) => typeof a.ip === "string");
    // 1. Check for hijack via private IP or transparent direct-IP match
    const privateHit = ipAttempts.find((a) => isPrivateIp(a.ip));
    if (privateHit) {
        return {
            display,
            ...(safeHref ? { href: safeHref } : {}),
            outcome: "hijack",
            exitIp: privateHit.ip,
            ...(directIp ? { directIp } : {}),
            ...(loc ? { loc } : {}),
            ...(colo ? { colo } : {}),
            ...(privateHit.latencyMs !== undefined ? { latencyMs: privateHit.latencyMs } : {}),
            error: `Exit IP ${privateHit.ip} is private/non-public`,
        };
    }
    if (directIp) {
        const transparentHit = ipAttempts.find((a) => ipsEqual(a.ip, directIp));
        if (transparentHit) {
            return {
                display,
                ...(safeHref ? { href: safeHref } : {}),
                outcome: "hijack",
                exitIp: transparentHit.ip,
                directIp,
                ...(loc ? { loc } : {}),
                ...(colo ? { colo } : {}),
                ...(transparentHit.latencyMs !== undefined ? { latencyMs: transparentHit.latencyMs } : {}),
                error: `Exit IP ${transparentHit.ip} matches direct IP`,
            };
        }
    }
    // 2. Public IP extracted and != directIp -> ok or slow
    if (ipAttempts.length > 0) {
        const exitIp = mostFrequentIp(ipAttempts.map((a) => a.ip));
        const latencies = ipAttempts
            .map((a) => a.latencyMs)
            .filter((ms) => typeof ms === "number");
        const latencyMs = medianLatency(latencies);
        const outcome = latencyMs !== undefined && latencyMs > slowMs ? "slow" : "ok";
        return {
            display,
            ...(safeHref ? { href: safeHref } : {}),
            outcome,
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(exitIp ? { exitIp } : {}),
            ...(directIp ? { directIp } : {}),
            ...(loc ? { loc } : {}),
            ...(colo ? { colo } : {}),
        };
    }
    // 3. No valid IP extracted: distinguish parseable-without-IP (unknown), hijack wall (407/HTML), and unreachable
    const parseableAttempts = attempts.filter((a) => a.ok);
    if (parseableAttempts.length > 0) {
        const latencies = parseableAttempts
            .map((a) => a.latencyMs)
            .filter((ms) => typeof ms === "number");
        const latencyMs = medianLatency(latencies);
        return {
            display,
            ...(safeHref ? { href: safeHref } : {}),
            outcome: "unknown",
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...(directIp ? { directIp } : {}),
            ...(loc ? { loc } : {}),
            ...(colo ? { colo } : {}),
            error: "Responses were parseable but no public IP could be extracted",
        };
    }
    const wallAttempt = attempts.find((a) => a.status === 407 ||
        (a.status !== undefined && a.status >= 200 && a.status < 300 && !a.ok));
    if (wallAttempt) {
        return {
            display,
            ...(safeHref ? { href: safeHref } : {}),
            outcome: "hijack",
            ...(directIp ? { directIp } : {}),
            error: redactProxyCredentials(wallAttempt.error ?? `HTTP ${wallAttempt.status ?? 407}`),
        };
    }
    const firstErr = attempts.find((a) => a.error)?.error ?? "All health targets failed";
    return {
        display,
        ...(safeHref ? { href: safeHref } : {}),
        outcome: "unreachable",
        ...(directIp ? { directIp } : {}),
        error: redactProxyCredentials(firstErr),
    };
}
export async function runExitHealth(endpoints, options = {}) {
    const normalized = endpoints.map((item) => {
        if (typeof item === "string") {
            return { href: item, display: maskProxy(item) };
        }
        return {
            href: item.href,
            display: maskProxy(item.display || item.href),
        };
    });
    const onlyRaw = options.only === undefined
        ? []
        : (typeof options.only === "string" ? [options.only] : [...options.only])
            .map((s) => maskProxy(s))
            .filter(Boolean);
    const onlySet = onlyRaw.length > 0 ? new Set(onlyRaw) : undefined;
    const selected = onlySet ? normalized.filter((ep) => onlySet.has(ep.display)) : normalized;
    const isAborted = options.isAborted ?? (() => false);
    if (options.signal?.aborted || isAborted()) {
        return {
            rows: [],
            aborted: true,
            probed: 0,
            skipped: normalized.length,
        };
    }
    let directIp = options.directIp ? normalizeIp(options.directIp) : undefined;
    if (!directIp && options.probeDirect !== false && selected.length > 0) {
        const directRes = await probeDirectHealth({
            targets: options.targets,
            timeoutMs: options.timeoutMs,
            undici: options.undici,
            dispatcher: options.directDispatcher,
            signal: options.signal,
            isAborted,
            now: options.now,
        });
        if (directRes.ok && directRes.ip) {
            directIp = directRes.ip;
        }
    }
    const concurrency = Math.min(MAX_EXIT_HEALTH_CONCURRENCY, Math.max(1, Math.floor(options.concurrency ?? DEFAULT_EXIT_HEALTH_CONCURRENCY)));
    const rows = new Array(selected.length).fill(undefined);
    let cursor = 0;
    let wasAborted = false;
    const worker = async () => {
        for (;;) {
            if (options.signal?.aborted || isAborted()) {
                wasAborted = true;
                break;
            }
            if (cursor >= selected.length)
                break;
            const index = cursor;
            cursor += 1;
            const endpoint = selected[index];
            rows[index] = await probeExitHealth({
                href: endpoint.href,
                display: endpoint.display,
                targets: options.targets,
                rounds: options.rounds,
                timeoutMs: options.timeoutMs,
                slowMs: options.slowMs,
                concurrency: 1,
                directIp,
                probeDirect: false,
                undici: options.undici,
                isAborted,
                signal: options.signal,
                now: options.now,
            });
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, selected.length)) }, worker));
    const compact = rows.filter((r) => r !== undefined);
    const probed = compact.length;
    const skipped = normalized.length - probed;
    const unprobedSelected = selected.length - probed;
    return {
        rows: compact,
        ...(directIp ? { directIp } : {}),
        aborted: wasAborted || unprobedSelected > 0,
        probed,
        skipped,
    };
}
