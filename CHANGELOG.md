# Changelog

Version 3.2.0 uses upstream Zod4.6.7 and shared-types3.0 internally. Public
capture interfaces and legacy event formats remain compatible. Clean installed
Node/Browser consumers qualify the exact shared archives; no advisory exception
is required for the migrated SDK dependency graph.

## [Unreleased]

## [3.8.1] - 2026-12-31

### Added

- `@debugbundle/sdk-browser`: Add unload-safe `pagehide`, bfcache, and `visibilitychange` session summary flushing (`browser-lifecycle-hooks.ts`), first-touch external referrer and UTM attribution (`analytics-attribution.ts`), country code normalization (`analytics-country.ts`), `document.prerendering` deferral, enhanced headless/crawler/automated-browser bot classification (`analytics-bot.ts`, `bot-classification.ts`), and lifecycle hook branch coverage tests.
- Adopt `@debugbundle/shared-types@3.18.0` across `@debugbundle/sdk-browser` and `@debugbundle/sdk-node`.

## [3.7.5] - 2026-12-30

- Add branch coverage tests for browser `exception-evidence.ts` non-string own `stack` values, `DOMException` causes under native defaults, and module-load `Error.prototype.stack` accessor identity checking.

## [3.7.4] - 2026-12-30

- `@debugbundle/sdk-node`: Skip 4xx Fastify errors in `onError` (handled as `request_event` instead of `backend_exception`), wrap `onError` fail-open with proxy-safe integer `statusCode` validation and `finally { done?.(); }`, allow stock Node 24+/26 built-in `ErrorPrepareStackTrace` (with proxy-safe identity check), accept proxy-free `Error.prototype` subclasses (`FastifyError`) and native `DOMException` getters, and accept materialized own `stack` strings.
- `@debugbundle/sdk-browser`: Separate `fetch()` invocation from post-response telemetry so instrumentation cannot mask responses or rejections, eagerly capture `Error.prototype.stack` / `DOMException.prototype.stack` getters at module load with identity checks (never invoking post-load hostile getters), flag non-string own `stack` data values as unsafe, avoid double-calling `Error.prepareStackTrace` in `formatCallerSentinel`, and support materialized own cause stacks.

## [3.7.3] - 2026-12-28

### Security

- Scope the `@debugbundle/sdk-browser` `/v1/sdk/config` `sessionStorage` cache key with a non-reversible digest of `projectToken` so multiple DebugBundle projects sharing the same origin, `service`, and `environment` in one browser tab never reuse each other's cached remote config (while continuing to keep raw project tokens out of `sessionStorage`).

## [3.7.2] - 2026-12-25

### Fixed

- Deep-clone validated `beforeSend` replacement events into the local realm in `@debugbundle/sdk-browser` (`applyBrowserBeforeSend`) so nested cross-realm plain objects (e.g. `payload.browser` created inside iframes or `node:vm` contexts) preserve local prototypes through `@debugbundle/redaction`'s `sanitizeTelemetry`.

## [3.7.1] - 2026-12-25

### Fixed

- Accept cross-realm plain objects (such as objects created inside iframes or `node:vm` contexts and assigned in `beforeSend`) in `isPlainObject` across `@debugbundle/sdk-browser` and `@debugbundle/sdk-node`, while continuing to reject class instances, `Date`, `Map`, and other non-plain objects.

## [3.7.0] - 2026-12-25

### Added

- Add negotiated `client_noise_shield` filtering and 1-per-session `error_suppressed` rollup reporting in `@debugbundle/sdk-browser`, plus 5-minute `sessionStorage` + `If-None-Match` ETag caching for `/v1/sdk/config`.
- Add `failure_hint: "stale_deploy_chunk"` on chunk load failures, `online: navigator.onLine` on browser network errors, inline/eval CSP breadcrumbs, local rage-click breadcrumbs, and an opt-in `@debugbundle/sdk-browser/analytics` subpath export.
- Add V8 `heap_used_limit_ratio` sampling on exception capture and optional `compressBatches: true` gzip transport in `@debugbundle/sdk-node`.
- Adopt `@debugbundle/shared-types@3.17.0` and `@debugbundle/redaction@2.10.0` across both SDK packages.

### Changed

- Eliminate runtime `zod` from `@debugbundle/sdk-browser` via a zero-dependency structural validator (`shared-lite.ts`) and mark `@debugbundle/sdk-browser` `"sideEffects": false` for dramatic browser bundle size reduction.
- Defer `PassiveResourceCollector` sanitization/validation into a lightweight raw ring buffer, avoid `Error` stack allocation on routine 200 OK `fetch`, eliminate double `protectBrowserEvent` / `protectNodeEvent` passes, and check `shouldCaptureLog` before redaction in Node logger hooks.

### Fixed

- Patch `XMLHttpRequest.prototype` in place (preserving `instanceof`, static constants, and arity), stream-cap cloned `fetch` error bodies asynchronously with a 5 ms budget, leave `fetch(new Request(...))` untouched when no trace header is needed, wrap DOM/history/console listeners in `try/catch` with `{ passive: true }`, and include resource URL/tag in `buildBrowserSuppressionKey`.
- Chain `SIGINT`/`SIGTERM`/`uncaughtException` safely in `@debugbundle/sdk-node`, `.unref()` periodic timers, cap `loggerRestorers` with `WeakRef` to prevent `pino-http` leaks, invoke Fastify `onResponse` `done()`, and drop Express `res.end` mutation.

## [3.6.0] - 2026-12-22

### Added

- Add `analytics.routeChange(input?)` for manual SPA route transitions (emits `page_view` on first call and `route_change` with `previous_route` and backtrack friction on subsequent distinct paths).
- Add fail-closed `analytics.normalizeRoute?: (path: string) => string | null` for both automatic and manual route views.
- Add `filterBots` (default `true`) on both Browser analytics and `createAnalyticsFlowClient` to suppress automated `navigator.webdriver` and crawler traffic without affecting debug capture, `#dbflow=` cleanup, or `withdraw()`.
- Add opt-in `autoAttribution` (default `false`) on `createAnalyticsFlowClient` and export `readBrowserFlowAttribution` and `clearStoredBrowserFlowAttribution` helpers for sanitized UTM/referrer attribution.

### Changed

- Add 30-minute sliding tab-scoped session continuity in `sessionStorage` for `standard` analytics mode so reloads and OAuth redirects remain in a single session; cleared on `setConsent(false)` or remote `strict` mode.
- Expand browser and OS User-Agent parsing (Edge, Opera, Samsung Internet, iOS `CriOS`/`FxiOS`, ChromeOS).
- Advance `@debugbundle/sdk-node` with the version-aligned family (`3.6.0`); Node runtime APIs remain unchanged and compatible with published `@debugbundle/shared-types@3.13.0` and `@debugbundle/redaction@2.9.0`.

## [3.5.0] - 2026-12-14

- Tag browser telemetry with `device.automated: true` when `navigator.webdriver === true`, and add the opt-in `captureResourceErrors` configuration option on `@debugbundle/sdk-browser` (default `true`) to disable passive asset load error capture when desired.
- Adopt `@debugbundle/shared-types@3.13.0` (`@debugbundle/redaction@2.9.0` retained) across both SDK packages.

## [3.4.0] - 2026-12-13

- Add optional server security decisions, identity-free reporting and Next.js request capture to Node. Adopt shared types 3.11.0 and redaction 2.9.0 in both SDKs. Redact security source secrets and reference keys in telemetry.

## [3.3.0] - 2026-11-25

- Add exact-key privacy rules to Browser and Node capture and preserve validated protocol fields.
- Capture Browser page teardown via pagehide and reset visibility after pageshow, including back-forward cache restores.
- Use published shared-types 3.9.0 and redaction 2.8.0.

## [3.2.4] - 2026-11-15

- Preserve custom console return values through Node/Browser capture wrappers so diagnostic Promise rejection and stalled-work bounds still apply with console capture enabled.

- Contain Browser local diagnostic console failures and recapture, sanitise bounded response/endpoint detail, and bound warning deduplication and pending Promise observation while preserving existing local warnings and ACK decisions.

- Contain Node diagnostic callback rejection/recapture and hostile error formatting; honour custom privacy fields and bound diagnostic metadata/emission without changing capture or hook semantics.

- Extend Node/Browser hook regressions to reject malformed oversized evidence and cover mixed evidence fields.

- Preserve application `beforeSend` redaction when optional exception evidence exceeds the combined 32 KiB UTF-8 JSON limit. Reduce optional evidence before invalid-return fallback, retain the replacement primary and ordinary custom context, and remove a related typed reference. Exact-boundary and malformed-return regressions cover the unchanged receiving contract.


## [3.2.3] - 2026-11-15

- Align installation, initialization, integrations, first-event verification and configuration documentation with the shared SDK pattern. Keep credentials, delivery modes and runtime lifecycle requirements explicit.
- Runtime APIs and capture behavior are unchanged; this patch updates distributed documentation and package version metadata.


## [3.2.2] - 2026-11-09

- Redact standalone organisation invitation and ownership-transfer credentials from free text before retention or transport, using the shared 27-case privacy corpus. Preserve capture APIs, event schemas and supported platform floors.
- Existing installations adopt this protection when explicitly upgraded.

## [3.2.1] - 2026-11-06

- Snapshot native logger context through bounded data slots without invoking application getters, proxy traps or serializers; preserve the primary exception when metadata is unavailable.
- Final audit: preserve repeated native log records and captures following rejected hooks, retain generic log messages, roll back partial logger attachment, and bootstrap pinned Corepack for the maintained Node 26 Docker lane.

- Preserve native Error/cause evidence in accepted Pino, Bunyan, Winston and generic error logger records instead of generic log incidents. Retain log context and deduplicate native logger/framework reports within owned operations. Browser console remains breadcrumb-only.
- Existing event schemas remain compatible; complete exception inputs may create new future fingerprints. The Browser package advances with the aligned family and retains its breadcrumb capture behaviour.

## [3.2.0] - 2026-11-01

### Added

- Bounded native cause/aggregate evidence, frame provenance and request/operation metadata, with smaller fatal evidence and hook bypass.
- Explicit opt-in recovery observations and revocable scopes; passive Browser resource/CSP diagnostics and selected `currentSrc` attribution.
- Complete-path capability discovery on existing requests, closed relay DTOs and a single protected-original downgrade after negotiated rejection.

### Fixed

- Keep recovery optional on the existing structural Browser SDK interface while factories and the concrete SDK expose the complete new method; preserve custom older implementations.
- Split finalized Node and Browser network batches by actual JSON bytes as well as event count, preserving chunk-local acknowledgements, primary errors and existing local-file semantics.
- Release diagnostic receipts when sender hook growth evicts pending observations; preserve canonical hook identity/type replacement and authoritative policy.
- Bound relay forwarding across downstream chunks, require canonical native acknowledgements and mark a spool delivered only after complete acceptance.
- Create private delivery markers exclusively without following pre-existing symlinks or overwriting other files.

## [3.1.0] - 2026-10-05

### Added

- Export `createAnalyticsFlowClient` from the Browser SDK for public project acquisition and activation flows, with ordered steps, expiring cross-origin handoffs, tab-scoped continuity, and programmatic capture controls.
- Bound flow requests, queued operations, and response bodies; reject unsafe attribution before transport and return safe inactive clients for invalid initialization.

### Fixed

- Clear queued browser analytics and prevent retry or lifecycle replay after consent withdrawal, while preserving independent debug capture.
- Republish the Node SDK at the coordinated 3.1.0 version without changing its runtime behavior or adding backend flow helpers.

## [3.0.3] - 2026-09-26

### Fixed

- Honor service-failure Retry-After hints in Node and both browser delivery paths; preserve no-hint retry timing and use safe fallback for nonfinite custom hints.
- Require a valid canonical acknowledgement from built-in HTTP delivery; retain the full batch and back off for missing or malformed responses. Preserve bodyless file and explicit custom transport compatibility.
- Cap transport retry hints at five minutes before scheduling retries, including custom transport results.

## [3.0.2] - 2026-09-25

### Fixed

- Require canonical acknowledgements for built-in direct browser ingestion while preserving bodyless custom-transport and legacy-relay compatibility.
- Keep acknowledged events charged to the bounded queue while an overlapping sender still owns them, and prevent late retry responses from resurrecting acknowledged events.
- Honor lifecycle rate-limit backoff, cap Retry-After at five minutes, stop after authorization rejection, and include existing keepalive requests in the shared explicit-flush deadline.
- Share the 60-KiB lifecycle budget across debug and analytics, including repeated callbacks and pending requests. Accepted relay beacons retain their reservation because they expose no completion signal; ordinary delivery remains available.
- Clarify mandatory default redaction and optional application-hook responsibility. Node is republished at the coordinated 3.0.2 version without a Node runtime implementation change.

## [3.0.1] - 2026-09-25

### Fixed

- Use authenticated keepalive fetch for direct browser ingestion during page lifecycle delivery. A credential-free beacon cannot satisfy the ingestion API's bearer-token requirement.
- Keep browser lifecycle request bodies below 60 KiB. Relay beacons and keepalive requests send a bounded subset, retain the remainder for ordinary delivery while the page survives, and leave oversized individual events to the ordinary transport. A throwing relay beacon falls back to keepalive without escaping into the host page.
- Correct browser delivery documentation to state the best-effort shutdown boundary. The Node package is republished at the coordinated 3.0.1 version without a Node runtime change.

## [3.0.0] - 2026-09-25

### Breaking changes

- Optional JavaScript `beforeSend` callbacks move after capture returns; application closures remain on the event loop and must return promptly. Privacy-safe bounded admission, final policy enforcement and charged replacements protect queue memory under overload. Browser unload skips pending hooks. See `MIGRATION-3.0.md`.
- Node/browser 3.0 packaging preserves the independently versioned core dependencies instead of inventing matching major versions.

### Fixed

- Make Node file transport defer disk operations and publish complete files exclusively; bound Node queued plus in-flight event count and bytes, favor retained exceptions and failed requests under lower-priority pressure, reject filtered logs before sampling, and isolate old in-flight sends and configuration fetches after reinitialization. Sample equal-priority replacements when a queue is saturated, so an all-ERROR or all-exception burst does not run application hooks for every discarded record; emit bounded per-class queue-pressure aggregates when capacity returns.
- Bound browser debug and analytics transport queues by event count and bytes, including events held by a stalled send; retain exception and failed-request capacity ahead of ordinary traffic, cap individual sends at 256 events, drain stable queues on explicit flush, and coalesce flush scheduling.
- Enforce the configured browser fetch and keepalive fallback deadline, including response-body decoding, and retain events for retry when delivery times out instead of treating a timed-out body as acknowledged.
- Ignore late responses from a previous browser transport configuration. While its sender is still held, the next configuration sheds new telemetry until that sender settles, keeping host memory bounded; an accepted unload beacon likewise pauses new capture until any concurrent sender finishes.
- Coalesce repeated page-unload keepalive fallbacks into one pending request per lane and defer ordinary sends until it settles; a burst of lifecycle callbacks can no longer allocate duplicate held fetches or overlap an ordinary send for the same events.
- Include bounded duplicate-exception suppression summaries on automatic timer sends and unload beacons, including when a summary becomes due while an ordinary sender is still pending.
- Preserve already-queued ERROR records during an all-ERROR browser burst, reject equal-priority overflow without repeatedly inspecting retained records, and emit one bounded queue-pressure summary after capacity returns, with a 30-second report interval. The summary counts pressure across debug event types without retaining dropped message text, including when an exception burst evicts an unsent summary.
- Limit Node and browser suppression fingerprint state and emit one overflow aggregate for excess identities.

## [2.0.0] - 2026-09-21

### Security

- Enforce the mandatory `telemetry-privacy-v1` baseline before capture retention, after `beforeSend`, before transport, and across the browser relay so sensitive values cannot bypass local scrubbing through custom hooks or relay ingestion.

### Changed

- Apply browser queue preflight before public log/exception construction and hooks, retaining the existing priority, in-flight ownership and pressure-summary behavior. Independent analytics capture and bounded local breadcrumbs remain available.

- Treat existing `redactFields` configuration as additive to the mandatory privacy baseline. Applications that previously relied on those fields replacing built-in rules should review their configuration.
- Align the Node and Browser SDKs with `@debugbundle/shared-types@2.0.0` and `@debugbundle/redaction@2.0.0`; the four packages form one coordinated JavaScript privacy release.

## [1.8.0] - 2026-09-16

### Fixed

- Compare browser resource URLs against the captured page origin when evaluating first-party rules. Missing origin stays unknown; protocol-relative external targets preserve their host while credentials/query/fragment are removed. Existing capture payloads remain compatible with Bundle v1.

### Changed

- Align the JavaScript SDK family with shared packages 1.8.0 and additive Bundle v1 resource evidence. Node capture behavior is unchanged.

## [1.7.2] - 2026-09-15

### Fixed

- Respect Pino levels, silent mode and log-method hooks; Bunyan levels and enabled probes; Winston levels, silent mode and format filters. Capture each accepted record once.
- Preserve native logger results and errors, isolate recursive capture and SDK callback failures, and safely detach cached/child emitters.

### Changed

- Align Browser SDK and shared dependencies at 1.7.2; browser runtime behavior is unchanged.


## [1.7.1] - 2026-09-14

### Fixed

- Preserve native and cross-realm browser errors, promise rejection reasons, source coordinates and resource identity through guarded fixed-field reads.
- Capture structural click/form breadcrumbs from native DOM fields without reading form values or page text; cap form inspection and preserve page-cache lifecycle behavior.
- Strip credentials, query and fragment from HTTP(S) stack locations, including URLs containing parentheses, while retaining file/line/column; avoid synthetic listener stacks when the browser provides no application error.

## [1.7.0] - 2026-09-13

### Changed

- License the Node and Browser SDKs under Apache 2.0 and ship the complete license in both npm artifacts.
- Consume Apache-licensed shared types and redaction packages at 1.7.0.
- Publish through GitHub Actions trusted publishing without a long-lived npm token.

## [1.6.0] - 2026-07-28

### Fixed

- Reconcile Node and Browser connected ingestion acknowledgements per event, retaining retryable rejections and preventing rejected-only batches from reporting successful delivery.
- Keep browser unload delivery beacon-first while applying acknowledgement reconciliation to the keepalive fallback.
- Remove a consent-withdrawal race that could briefly retain the standard analytics visitor value during asynchronous initialization.

### Changed

- Run browser-global and relay test files serially for deterministic isolation on constrained CI runners.
- Enforce at least 80% statements, branches, functions, and lines for every executable source file in CI and release verification.
- Align the Node and Browser SDKs with `@debugbundle/shared-types@1.6.0` and `@debugbundle/redaction@1.6.0`.

## [1.5.0] - 2026-07-17

### Added

- Corrected the semantic release line for the AnalyticsBundle browser capability: opt-in analytics event capture, journey markers, structural actions, visitor identity, restrictive remote settings, friction signals, and isolated analytics transport are available as a backward-compatible minor release.

## [1.4.1] - 2026-07-16

### Added

- Added `debugbundle.analytics.marker(name, dimensions?)` for bounded, privacy-sanitized semantic journey markers and one unload-safe `session_summary` analytics event on a non-persisted page exit.
- Added default-off `analytics.trackActions` structural browser action capture. It emits fixed generic action keys without target text, selectors, IDs, URLs, attributes, or input values, independently from debug click breadcrumbs.
- Direct browser SDKs now hydrate bounded project analytics settings from the existing SDK-config response as a restrictive overlay that cannot enable analytics or widen local capture.
- Direct browser `analytics.privacyMode: "standard"` now derives a project-scoped first-party anonymous visitor hash for returning-visitor metrics without persisting or emitting the project token or raw visitor value. It falls back safely to session-only capture when browser storage or Web Crypto is unavailable and removes the stored value when consent is withdrawn or settings force strict privacy.
- Added bounded browser friction markers behind `analytics.trackFrictionSignals`: repeated clicks, eligible non-interactive dead clicks, and quick route reversals emit fixed marker keys only, with ephemeral in-memory timing/object identity and restrictive remote settings support.

### Changed

- Aligned the published JS SDK family to `@debugbundle/shared-types@1.4.1` and `@debugbundle/redaction@1.4.1` for the AnalyticsBundle release.

## [1.4.0] - 2026-06-20

### Changed

- Aligned the published JS SDK family to `@debugbundle/shared-types@1.4.0` and `@debugbundle/redaction@1.4.0` so the released Node and Browser SDK packages consume the latest capture-rule suggestion contract and bundle metadata updates from core.

## [1.3.1] - 2026-06-19

### Fixed
- Normalized canonical event-envelope emission across the broader SDK release train by aligning the published JS SDK family to `@debugbundle/shared-types@1.3.1` and `@debugbundle/redaction@1.3.1`.

## [1.3.0] - 2026-06-17

### Fixed
- Browser SDK fetch wrapping now preserves native `Headers`, header tuple arrays, record headers, and `Request` object headers when adding DebugBundle trace headers.

## [1.2.0] - 2026-06-09

### Added
- Added synchronous `beforeSend` hooks to `@debugbundle/sdk-node` and `@debugbundle/sdk-browser` for app-owned local event filtering or final redaction before buffering.
- Browser unhandled-rejection capture now preserves a bounded `rejection_reason` summary when the browser exposes the original rejection value.

### Changed
- Widened the standalone JS SDK repository tooling engine range to Node.js 24 through Node.js 26 and added Node.js 26 to CI.
- Aligned the published shared-package dependencies to `@debugbundle/shared-types@1.2.0` and `@debugbundle/redaction@1.2.0`.

## [1.1.0] - 2026-06-08

### Added
- Browser and Node remote capture-policy handling now supports path-scoped immediate client-error incident rules so explicitly configured `4xx` routes promote to standalone `request_event` incident signals without widening the status globally.

### Changed
- Unpromoted `4xx` browser and backend request telemetry now remains context-only even under repeated traffic, while `5xx` handling and explicitly promoted client-error behavior are preserved.
- Aligned the published shared-package dependencies to `@debugbundle/shared-types@1.1.0` and `@debugbundle/redaction@1.1.0`.

## [1.0.1] - 2026-06-03

### Added
- Browser SDK global error capture now attaches optional sanitized page lifecycle context and resource-target attributes to `frontend_exception.payload.browser_event`, improving opaque `window_error` and `resource_error` bundles without changing existing event fields.

### Fixed
- Node relay validation now accepts and preserves the enriched browser-native error metadata emitted by the browser SDK.
- Aligned the published shared package dependencies to `@debugbundle/shared-types@1.0.1` and `@debugbundle/redaction@1.0.1`.

## [1.0.0] - 2026-05-31

### Changed
- Promoted `@debugbundle/sdk-node` and `@debugbundle/sdk-browser` to the first stable `1.0.0` JavaScript SDK family release.
- Aligned the published shared package dependencies to `@debugbundle/shared-types@1.0.0` and `@debugbundle/redaction@1.0.0`.

## [0.1.11] - 2026-05-29

### Added
- Explicit browser relay transport selection for split frontend and backend deployments, so absolute relay URLs stay on the relay contract instead of falling back to direct-cloud ingestion.

### Fixed
- Added relay preflight handling and matching CORS headers for explicitly allowed split-host browser relay traffic.

## [0.1.8] - 2026-05-19

### Changed
- Node relay handling now enforces the canonical V1 relay request contract with `Content-Type: application/json` and a `batch` body property only, backed by the shared relay compliance fixtures.

## [0.1.7] - 2026-05-19

### Changed
- Declared Node.js 22 as the minimum supported runtime for `@debugbundle/sdk-node` while keeping the standalone SDK repository tooling pinned to Node.js 24.x.

## [0.1.1] - 2026-05-11

### Changed
- Browser SDK network hooks now promote first-party 5xx `fetch`/`XMLHttpRequest` responses to standalone `request_event` incident signals while retaining the network breadcrumb.
- Node SDK capture-policy fallback defaults now match the service policy presets, including 5xx request capture in minimal and balanced modes.

### Fixed
- Node and browser relay handling now accepts browser-originated `request_event` payloads so relay transport supports promoted 5xx request failures.
- Node request capture preserves 5xx request events even when local request-event capture is otherwise disabled.

## [0.1.0] - 2026-05-07

### Added
- Initial JavaScript SDK monorepo with `@debugbundle/sdk-node` (Node.js backend SDK) and `@debugbundle/sdk-browser` (browser SDK).
- Node.js SDK: core `init`, `captureException`, `captureError`, `captureLog`, `captureRequest`, `captureMessage`, `setContext`, `flush`, and `probe` surface with buffered HTTP transport, client-side redaction, duplicate suppression, and probe ring-buffer management.
- Node.js SDK: Express, Fastify, and Next.js relay middleware for automatic request/response capture and scoped context propagation.
- Browser SDK: core capture surface with `fetch`/`XMLHttpRequest` interception, global error and unhandled-rejection hooks, and console-level log capture.
