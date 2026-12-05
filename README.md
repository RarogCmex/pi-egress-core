# @rarogcmex/pi-egress-core

Zero-dependency, runtime-agnostic shared egress core and process-wide `DispatcherHub` v1 for the `pi-plugins` family.

Provides provider-independent proxy pooling, exit rotation and quarantine, `undici` dispatcher hub multiplexing, layered transport ring composition, request timeout watchdogs, transparent transport retries, and keyless proxy intake, audit, and acceptance engines — compiled to standalone ESM JavaScript + TypeScript declarations (`dist/`) with **zero runtime dependencies** and **no `peerDependencies`**.

## Requirements

- **Node.js `>=22.19.0`**
- No `tsc` or npm registry authentication required by consumers (`dist/` is committed to the repository and included in the package).

## Installation

Add `@rarogcmex/pi-egress-core` directly from GitHub tag `v0.1.2` in your `package.json`:

```json
{
  "dependencies": {
    "@rarogcmex/pi-egress-core": "github:RarogCmex/pi-egress-core#v0.1.2"
  }
}
```

Or install via npm:

```bash
npm install --omit=dev --omit=peer github:RarogCmex/pi-egress-core#v0.1.2
```

Because `dependencies` is `{}` and there are no `peerDependencies`, `pi install git:...` and `pi update` resolve and run the package immediately on Node 22+ native ESM without build steps.

## Architecture & Key Guarantees

- **Zero runtime dependencies & zero `pi` peer dependencies:** Only Node built-ins (`node:fs`, `node:net`, `node:os`, `node:path`, `node:module`, `node:process`) are imported at runtime. An `undici` module instance (from `pi` or a caller) is resolved or injected explicitly via `resolvePiUndici()`.
- **Single-depth process-wide `DispatcherHub` v1:** Shared across plugins via `Symbol.for("pi.egress.hub.v1")`. Prevents wrapper-chain growth across multi-plugin setups and `/reload`, arbitrates per-origin priority tiers (`100` > `50` > `10` > `1`), and unconditionally bypasses loopback and private/RFC1918 hosts.
- **Per-origin state isolation:** Shared `egress-state.json` scopes `cooldownUntil`, `pinned`, and `routeAvoidUntil` strictly by `origin`, preventing cross-provider quarantine leaks while merging cleanly across concurrent child processes.
- **Credential hygiene:** Userinfo (`user:pass`) is redacted from display identities (`maskProxy`), error messages (`redactProxyCredentials`), state files, and audit/acceptance reports. Config files are written atomically with mode `0600`.

## Exported Modules & APIs

All public symbols are re-exported from the package root (`@rarogcmex/pi-egress-core`):

### 1. `DispatcherHub` v1, `undici` Resolution, & Portable Filesystem Helpers (`hub`, `undici`, `host`, `fs-utils`)

- `HUB_SYMBOL` (`Symbol.for("pi.egress.hub.v1")`), `HUB_PRIORITIES` (`SPECIALIZED_PROVIDER: 100`, `TRANSPORT_WRAPPER: 50`, `EGRESS_ROUTE: 10`, `GLOBAL_DEFAULT: 1`)
- `getOrCreateDispatcherHub(globalObject?)` — returns the singleton v1 `DispatcherHub` (`register`, `unregister`, `ensureInstalled`, `listRoutes`, `getFallback`)
- `resetHubForTests(options?)` — isolated hub reset helper for tests
- `resolvePiUndici(options?)` — resolves `undici` from the host entrypoint (`argv[1]` / `mainFilename`, following symlinks) with actionable diagnostics
- `normalizeOrigin(input)`, `isPrivateOrLoopbackHost(host)` — origin normalization and unconditional bypass checks (`localhost`, `127.0.0.0/8`, `::1`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `*.local`, etc.)
- `writeFileAtomic0600(targetPath, content)`, `renamePortable(tmp, target)`, `resolveAgentDir(env?)` — Windows-safe atomic `0600` file persistence and `PI_CODING_AGENT_DIR` resolution

### 2. `EgressConfig` (`egress-config`)

Shared `~/.pi/agent/egress.json` loader, validator, hot-reloader, and router:

- `EgressConfig` — `mtime`-based hot-reload, single-warning resilience if JSON becomes temporarily invalid or missing, POSIX `0600` permission checks, and atomic `0600` writes
- `validateEgressConfig(input)`, `parseEgressConfig(raw)`
- `resolveProviderOrigin(provider)`, `CANONICAL_PROVIDER_ORIGINS`, `KNOWN_PROVIDER_ORIGIN_SET` (16 canonical LLM provider aliases)
- Supports `$ENV`, `${ENV}`, and `$$` interpolation in pool entries, `compatiblePluginDefault` (default `"main"`), explicit-only `globalDefault` (default `null`), `globalDefaultScope` (`"providers"` | `"all-public"`), `"direct"` route exclusions, and unconditional loopback/private bypass

### 3. `ProxyPool`, `ProxyRotator`, & URL Hygiene (`proxy-pool`, `proxy-url`)

- `ProxyPool` — strict 5-tier single-source precedence ladder (never merged across tiers):
  1. Provider inline env (`*_PROXIES`)
  2. Provider custom file env (`*_PROXIES_FILE`)
  3. Provider default file (`<agentDir>/<provider>-proxies.json`)
  4. Provider legacy single env (`*_PROXY`)
  5. Shared `<agentDir>/egress.json` (`routes` or `compatiblePluginDefault`)
- `ProxyRotator` — circular ring offset, least-in-flight selection, sticky pin (`rotationEnabled`), per-origin TTL quarantine (`PROXY_QUARANTINE_MS = 60_000`), per-`(origin, modelId, display)` route avoidance (`PROXY_ROUTE_AVOID_MS = 60_000`), latency tracking (`markOk`), and atomic cross-process state sync (`egress-state.json` or legacy `*-proxies-state.json`, kill switch `PI_EGRESS_NO_STATE=1`)
- `parseProxyUrl`, `parseProxyList`, `interpolateEnvValue`, `normalizeProxyScheme`, `maskProxy`, `redactProxyCredentials`, `ALLOWED_PROXY_SCHEMES`

### 4. `withProxyRing` (`proxy-ring`)

Per-endpoint onion wrapper preserving inner provider layers (`stackInnerLayers(bare, href)`):

- `withProxyRing(fallback, options)` — pins one exit per incoming dispatch across the entire inner stack, exposes bare control-plane agents (`getPinAgent()`, `getEndpointAgent(href)`), normalizes `socks5h://` / `socks://` to `socks5://`, quarantines only SOCKS5 exits if `Socks5ProxyAgent` is unavailable, enforces `directFallback` (`false` by default), and converts CONNECT-class errors into per-origin quarantines while leaving HTTP 401/403/429/5xx unquarantined
- `createBareProxyAgent`, `normalizeProxyHref`, `hasSocks5Support`, `isConnectClassError`, `describeEndpointFailure`, `CONNECT_ERROR_CODES`

### 5. `withRequestTimeouts` (`request-timeouts`)

Per-attempt watchdog layer over HTTP/HTTPS and `Socks5ProxyAgent` transports:

- `withRequestTimeouts(target, config)` — enforces configurable `headersTimeoutMs` (default `20_000`) and `bodyTimeoutMs` (default `60_000`), emits plugin-scoped timeout codes and `onTimeout` metadata (`modelId`, `origin`) for `(modelId × exit)` route avoidance
- `extractModelIdFromRequestBody`, `isRequestTimeoutError`, `DEFAULT_REQUEST_HEADERS_TIMEOUT_MS`, `DEFAULT_REQUEST_BODY_TIMEOUT_MS`

### 6. `withTransparentRetry` (`transport-retry`)

- `withTransparentRetry(target, config)` — wraps `undici.RetryAgent` with `bufferRequestBody` (making one-shot async-iterable/stream bodies replayable), `AbortSignal` cancellation during backoff, `Retry-After` / `Retry-After-Ms` header handling, and separate 4xx/5xx retry budgets
- `headersToRecord`, `resolveRetryDelayMs`, `makeRetryFunction`, `buildRetryAgentOptions`, `RETRYABLE_STATUSES`

### 7. `proxy-intake` (`proxy-intake`)

Pure, deterministic intake, normalization, verdict, and probe scheduling primitives:

- `normalizeProxyEntry`, `canonicalProxyEntry`, `parseCandidateList`, `planIntake`, `mergeAccepted`, `pruneByDisplay`
- `targetAcceptsStatus`, `bodyMatchesExpectation`, `samplePassed`, `strictVerdict`, `combineVerdicts`
- `classifyProxyProbe`, `fastestOk`, `runProxyProbes`, `applyProbeResults` (`PROXY_PROBE_TIMEOUT_MS = 10_000`, `PROXY_CHECK_CONCURRENCY = 2`)

### 8. `audit-engine` & `audit-targets` (`audit-engine`, `audit-targets`)

Canonical multi-provider keyless audit engine and CLI runner:

- `PROVIDER_TARGETS`, `DEFAULT_PROVIDER_TARGETS`, `getProviderTarget`, `resolveAuditTargets` — canonical keyless probe targets across 16 LLM providers
- `probeTargetOnce`, `probeExitSeries`, `probeExitAgainstTargets`, `auditProxyPool`, `runProxyPoolAuditCli`, `closeAuditAgents` — supports `audit`, `add`, `prune`, `normalize`, and `providers` subcommands, `--require` vs advisory `notes`, hijack/mismatch/slow/hang detection, and `0600` updates for both `*-proxies.json` and `egress.json` pools

### 9. `acceptance-engine` (`acceptance-engine`)

Offline scheme + bounded-concurrency probe acceptance runner:

- `runSchemeChecks()`, `runProxyPoolAcceptance(options)`, `runProxyPoolAcceptanceCli(argv, deps?)`

### 10. `exit-health` (`exit-health`)

Provider-independent transport-level exit health engine (without querying AI provider endpoints):

- `HEALTH_TARGETS` — default non-AI targets (`cloudflare-trace`, `cloudflare-dns-trace`, `ipify`, `aws-checkip`)
- `isPrivateIp(ip)` — rejects IPv4/IPv6 loopback, RFC1918, ULA, link-local, unspecified, CGNAT, and multicast egress IPs
- `probeHealthTargetOnce(options)`, `probeDirectHealth(options)` — direct baseline via hub fallback / plain `undici` and per-target proxy probes via `createBareProxyAgent`
- `probeExitHealth(options)`, `runExitHealth(endpoints, options)` — multi-target, multi-round bounded-concurrency (`<= 2`) abortable health sweep classifying exits as `ok` | `slow` | `unreachable` | `hijack` | `unknown` with credential redaction

## Development & Testing

All tests run completely offline using local loopback stubs and fake `undici` seams with zero live network calls:

```bash
npm install
npm run build        # Compile src/ -> dist/ (.js + .d.ts)
npm run typecheck    # Typecheck src/ and test/
npm test             # Run all offline node:test suites (scripts/run-tests.mjs)
npm run check        # Build + typecheck + test
npm run check:dist   # Build + verify committed dist/ matches TypeScript sources
```

## License

[MIT](LICENSE)
