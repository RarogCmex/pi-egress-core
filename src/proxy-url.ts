export const ALLOWED_PROXY_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "socks5:"]);

export interface ParsedProxyUrl {
  url?: URL;
  href?: string;
  display?: string;
  error?: string;
}

export interface ProxyEndpoint {
  url: URL;
  href: string;
  display: string;
  raw: string;
}

export interface ParseProxyListOptions {
  env?: Record<string, string | undefined>;
}

export interface ParseProxyListResult {
  endpoints: ProxyEndpoint[];
  hrefs: string[];
  displays: string[];
  errors: string[];
  unresolved: string[];
}

const ENV_NAME_RE = /[A-Za-z_][A-Za-z0-9_]*/y;
const HAS_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

export function normalizeProxyScheme(scheme: string): string {
  const hasColon = scheme.endsWith(":");
  const bare = (hasColon ? scheme.slice(0, -1) : scheme).trim().toLowerCase();
  const normalized = bare === "socks5h" || bare === "socks" ? "socks5" : bare;
  return hasColon ? `${normalized}:` : normalized;
}

export function redactProxyCredentials(text: string): string {
  return text.replace(/\/\/[^@/\s]*@/g, "//").replace(/(^|[\s"'(])[^\s/@:]+:[^\s@]+@/g, "$1");
}

export function maskProxy(href: string | URL): string {
  if (href instanceof URL) {
    if (href.host) return href.host;
    return redactProxyCredentials(href.toString());
  }
  const trimmed = String(href).trim();
  if (!trimmed) return "";
  try {
    if (HAS_SCHEME_RE.test(trimmed)) {
      const url = new URL(trimmed);
      if (url.host) return url.host;
    } else if (!/\s/.test(trimmed)) {
      const url = new URL(`http://${trimmed}`);
      if (url.host) return url.host;
    }
  } catch {
    // fall back to credential redaction below
  }
  return redactProxyCredentials(trimmed);
}

export function parseProxyUrl(raw: string | undefined): ParsedProxyUrl {
  const value = raw?.trim();
  if (!value) {
    return { error: "Proxy URL is empty" };
  }
  const shown = redactProxyCredentials(value);
  const candidate = HAS_SCHEME_RE.test(value) ? value : `http://${value}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { error: `Invalid proxy URL: ${shown}` };
  }
  const normalizedProtocol = normalizeProxyScheme(url.protocol);
  if (normalizedProtocol !== url.protocol) {
    url.protocol = normalizedProtocol;
  }
  if (!ALLOWED_PROXY_SCHEMES.has(url.protocol)) {
    const scheme = url.protocol.replace(/:$/, "");
    return { error: `Unsupported proxy scheme "${scheme}" in: ${shown}` };
  }
  if (!url.hostname) {
    return { error: `Invalid proxy URL (missing host): ${shown}` };
  }
  return {
    url,
    href: url.toString(),
    display: maskProxy(url),
  };
}

export function interpolateEnvValue(
  raw: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch !== "$") {
      out += ch;
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === "$") {
      out += "$";
      i += 2;
      continue;
    }
    if (next === "{") {
      const end = raw.indexOf("}", i + 2);
      if (end < 0) return undefined;
      const name = raw.slice(i + 2, end);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
      const value = env[name];
      if (value === undefined) return undefined;
      out += value;
      i = end + 1;
      continue;
    }
    ENV_NAME_RE.lastIndex = i + 1;
    const match = ENV_NAME_RE.exec(raw);
    if (!match || match.index !== i + 1) return undefined;
    const value = env[match[0]];
    if (value === undefined) return undefined;
    out += value;
    i += 1 + match[0].length;
  }
  return out;
}

export function parseProxyList(
  input: string | readonly string[] | undefined,
  options: ParseProxyListOptions = {},
): ParseProxyListResult {
  const rawItems: string[] =
    input === undefined
      ? []
      : typeof input === "string"
        ? input
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : input.map((s) => s.trim()).filter((s) => s.length > 0);

  const endpoints: ProxyEndpoint[] = [];
  const hrefs: string[] = [];
  const displays: string[] = [];
  const errors: string[] = [];
  const unresolved: string[] = [];
  const seenDisplays = new Set<string>();

  for (const raw of rawItems) {
    const resolved = options.env ? interpolateEnvValue(raw, options.env) : raw;
    if (resolved === undefined || !resolved.trim()) {
      unresolved.push(redactProxyCredentials(raw));
      continue;
    }
    const parsed = parseProxyUrl(resolved);
    if (!parsed.url || !parsed.href || !parsed.display) {
      errors.push(parsed.error ?? `Invalid proxy URL: ${redactProxyCredentials(resolved)}`);
      continue;
    }
    if (seenDisplays.has(parsed.display)) {
      continue;
    }
    seenDisplays.add(parsed.display);
    endpoints.push({
      url: parsed.url,
      href: parsed.href,
      display: parsed.display,
      raw,
    });
    hrefs.push(parsed.href);
    displays.push(parsed.display);
  }

  return { endpoints, hrefs, displays, errors, unresolved };
}
