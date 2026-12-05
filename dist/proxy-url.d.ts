export declare const ALLOWED_PROXY_SCHEMES: ReadonlySet<string>;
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
export declare function normalizeProxyScheme(scheme: string): string;
export declare function redactProxyCredentials(text: string): string;
export declare function maskProxy(href: string | URL): string;
export declare function parseProxyUrl(raw: string | undefined): ParsedProxyUrl;
export declare function interpolateEnvValue(raw: string, env?: Record<string, string | undefined>): string | undefined;
export declare function parseProxyList(input: string | readonly string[] | undefined, options?: ParseProxyListOptions): ParseProxyListResult;
