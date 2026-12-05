import { isIPv4, isIPv6 } from "node:net";
export function normalizeOrigin(input) {
    if (input === undefined || input === null)
        return undefined;
    let raw;
    if (input instanceof URL) {
        raw = input.href;
    }
    else if (typeof input === "string") {
        raw = input.trim();
    }
    else {
        return undefined;
    }
    if (!raw)
        return undefined;
    if (raw === "*")
        return "*";
    try {
        const url = new URL(raw);
        if (url.protocol !== "http:" && url.protocol !== "https:")
            return undefined;
        if (url.origin === "null")
            return undefined;
        return url.origin;
    }
    catch {
        return undefined;
    }
}
function extractHostname(rawHost) {
    let host = rawHost.trim().toLowerCase();
    if (!host)
        return "";
    if (host.startsWith("[")) {
        const closeIdx = host.indexOf("]");
        if (closeIdx !== -1) {
            host = host.slice(1, closeIdx);
        }
    }
    else {
        const firstColon = host.indexOf(":");
        if (firstColon !== -1 && host.indexOf(":", firstColon + 1) === -1) {
            host = host.slice(0, firstColon);
        }
    }
    const zoneIdx = host.indexOf("%");
    if (zoneIdx !== -1) {
        host = host.slice(0, zoneIdx);
    }
    return host.replace(/\.+$/, "");
}
function isPrivateOrLoopbackIpv4Octets(a, b) {
    if (a === 0)
        return true; // 0.0.0.0/8 (unspecified / this network)
    if (a === 10)
        return true; // 10.0.0.0/8 (RFC1918)
    if (a === 127)
        return true; // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254)
        return true; // 169.254.0.0/16 (link-local)
    if (a === 172 && b >= 16 && b <= 31)
        return true; // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 168)
        return true; // 192.168.0.0/16 (RFC1918)
    return false;
}
function parseIpv6Words(ip) {
    let normalized = ip;
    const lastColon = normalized.lastIndexOf(":");
    let ipv4Tail;
    if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
        const tail = normalized.slice(lastColon + 1);
        if (!isIPv4(tail))
            return undefined;
        const octets = tail.split(".").map((part) => Number.parseInt(part, 10));
        ipv4Tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
        normalized = normalized.slice(0, lastColon);
    }
    const doubleColonParts = normalized.split("::");
    if (doubleColonParts.length > 2)
        return undefined;
    const parseGroups = (part) => part === "" ? [] : part.split(":").map((g) => Number.parseInt(g, 16));
    if (doubleColonParts.length === 2) {
        const head = parseGroups(doubleColonParts[0]);
        const tail = parseGroups(doubleColonParts[1]);
        const missing = 8 - head.length - tail.length - (ipv4Tail ? 2 : 0);
        if (missing < 0)
            return undefined;
        return [...head, ...new Array(missing).fill(0), ...tail, ...(ipv4Tail ?? [])];
    }
    const groups = [...parseGroups(normalized), ...(ipv4Tail ?? [])];
    return groups.length === 8 ? groups : undefined;
}
function isPrivateOrLoopbackIpv6(ip) {
    const words = parseIpv6Words(ip);
    if (!words)
        return false;
    const [w0, w1, w2, w3, w4, w5, w6, w7] = words;
    // :: (unspecified) and ::1 (loopback)
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && (w7 === 0 || w7 === 1)) {
        return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) {
        return isPrivateOrLoopbackIpv4Octets((w6 >> 8) & 0xff, w6 & 0xff);
    }
    // fe80::/10 (link-local)
    if ((w0 & 0xffc0) === 0xfe80)
        return true;
    // fc00::/7 (unique local address)
    if ((w0 & 0xfe00) === 0xfc00)
        return true;
    return false;
}
export function isPrivateOrLoopbackHost(rawHost) {
    if (typeof rawHost !== "string")
        return false;
    const host = extractHostname(rawHost);
    if (!host)
        return false;
    if (host === "localhost" || host.endsWith(".localhost"))
        return true;
    if (host === "local" || host.endsWith(".local"))
        return true;
    if (isIPv4(host)) {
        const [a, b] = host.split(".").map((part) => Number.parseInt(part, 10));
        return isPrivateOrLoopbackIpv4Octets(a, b);
    }
    if (isIPv6(host)) {
        return isPrivateOrLoopbackIpv6(host);
    }
    return false;
}
