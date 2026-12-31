# @debugbundle/sdk-browser

Browser SDK for DebugBundle.

![npm](https://img.shields.io/npm/v/%40debugbundle%2Fsdk-browser?label=npm)
![License](https://img.shields.io/badge/license-Apache--2.0-blue)

Use this package to capture frontend exceptions, breadcrumbs, first-party request failures, browser device context, trace headers, and probe data. The recommended transport is a browser relay served by your backend.

## Installation

```bash
npm install @debugbundle/sdk-browser
```

Keep `@debugbundle/sdk-browser` and `@debugbundle/sdk-node` on the same SDK release version. The core-owned `@debugbundle/shared-types` and `@debugbundle/redaction` packages are independently versioned; use the compatible versions declared by the SDK rather than matching their version numbers.

## Initialize

<a id="quick-start"></a>

Initialize once in the browser entry point. Configure the matching backend relay route first; this relative URL does not create a server endpoint. Keep the backend project token on the server.

```typescript
import { createDebugBundleBrowserSdk } from "@debugbundle/sdk-browser";

const debugbundle = createDebugBundleBrowserSdk();
debugbundle.init({
  transportMode: "relay",
  endpoint: "/debugbundle/browser",
  environment: "production",
  service: "web"
});
```

## Integrations

Browser-native capture works with React, Next.js client components, Vue, Angular, Svelte and vanilla applications. Use a backend browser relay for this setup.

### Capture setup details

The browser SDK starts capture only after `init()` is called. Importing the package has no side effects.

Lifecycle delivery is best effort. Relay mode uses a credential-free beacon when possible; direct-cloud mode uses authenticated `fetch(keepalive)` because ingestion requires a bearer header. Each SDK instance shares a 60-KiB lifecycle budget across debug and analytics requests. Keepalive capacity is released when its request settles. An accepted beacon has no completion signal, so its bytes remain reserved for that instance; ordinary delivery remains available. Other page code can consume the browser's shared quota. Events that do not fit, or whose keepalive request fails, remain queued for ordinary delivery while the page stays active. Closing the page can still lose pending events.

### What It Captures

- Frontend exceptions and unhandled promise rejections
- Recent breadcrumbs from clicks, route changes, console warnings/errors, and first-party network requests
- First-party request failures that should become incident signals
- Browser and device context such as user agent, viewport, screen, locale, connection type, and color scheme
- `X-DebugBundle-Trace-Id` headers on allowed outgoing requests for frontend/backend correlation
- Always-on probe ring buffers that flush with exceptions

Breadcrumbs are kept in memory and attached to frontend exceptions by default. They are not independently shipped unless configured.

Browser-native `window.error` and resource-load failures include sanitized `browser_event` metadata when the browser exposes it: event kind, message/file/line/column, opaque-error flag, technical resource target details, and page lifecycle state. URLs are stripped to origin plus path for absolute URLs or path only for relative URLs.

Global `unhandledrejection` captures include a bounded `rejection_reason` summary when the browser exposes the original reason. Error reasons preserve name/message, string reasons preserve a truncated preview, object reasons may preserve sanitized name/message plus type preview, and null/undefined reasons are represented explicitly.

The Browser SDK exposes a synchronous-return `beforeSend` hook for app-owned final redaction or local suppression. Version 3 defers invocation until capture returns and privacy-safe bounded admission; application callbacks must return promptly on the JavaScript event loop. Use project capture rules first for known operational noise because they are centralized and auditable, and use `networkFilter` for network breadcrumb/request capture choices.

Network wrapping is designed to preserve normal browser behavior. The SDK supports `fetch()` calls with `string`, `URL`, and `Request` inputs, and preserves caller headers provided as `Headers`, header tuple arrays, or records. When trace propagation is enabled for a request, the SDK adds `X-DebugBundle-Trace-Id` to the effective header set without dropping existing headers such as `Authorization`.

## First-event verification

Use an explicit setup event in a development or staging application, then confirm the matching service and environment in a received event or incident. Initialization, a healthy status and an empty queue are not delivery receipts. Keep the application running long enough for delivery; use bounded flushing only in tests or controlled teardown, never in a request handler.

Minimal application check:

```ts
import { createDebugBundleBrowserSdk } from "@debugbundle/sdk-browser";

const debugbundle = createDebugBundleBrowserSdk();

debugbundle.init({
  transportMode: "relay",
  endpoint: "/debugbundle/browser",
  service: "checkout-web",
  environment: "development"
});

debugbundle.captureException(new Error("debugbundle browser smoke"));
await debugbundle.flush();
console.log(debugbundle.status());
```

Repository-level verification runs the same clean-install smoke used by CI and release:

```bash
pnpm build
pnpm smoke:packed
```

For connected delivery, confirm the event in DebugBundle and inspect its incident with the CLI. For a relay using backend local files, run `debugbundle process` and `debugbundle inspect <incident-id>` in the backend repository. A local file or mock endpoint receipt proves only that destination; it does not prove cloud acceptance.

## Configuration

| Option | Default | Purpose |
| --- | --- | --- |
| `endpoint` | derived from transport | Relay or ingestion endpoint. |
| `transportMode` | inferred | Explicit `"relay"` or `"direct"` transport selection. Use `"relay"` for absolute backend relay URLs. |
| `projectToken` | none | Direct cloud write-only token for frontend-only deployments. Omit when using relay. |
| `service` | `browser-app` | Frontend service name shown on incidents and bundles. |
| `environment` | `development` | Runtime environment such as `production`, `staging`, or `development`. |
| `enabled` | `true` | Disable all capture without removing instrumentation. |
| `redactFields` | common sensitive fields | Additional field names to redact (broad segment-aware matching; validated SDK protocol fields remain protected per `SEC-23a`). |
| `redactExactFields` | `[]` | Exact field/query-parameter names to redact (ASCII case-insensitive whole-key matching, punctuation significant; e.g. `tag` masks `tag` without masking `tag_name`). Additive to mandatory credential rules. |
| `sampleRate` | `1.0` | Per-event sampling rate. |
| `sessionSampleRate` | `1.0` | Per-session capture sampling rate. |
| `batchSize` | `10` | Events per batch before flushing; each send is capped at 256 events so a stalled send retains room for higher-priority events within the 512-event debug queue. |
| `flushInterval` | `3000` | Flush interval in milliseconds. |
| `logLevel` | `warning` | Minimum captured browser log severity. |
| `maxBreadcrumbs` | `10` | Breadcrumb ring-buffer size. |
| `breadcrumbsOnErrorOnly` | `true` | Attach breadcrumbs to exceptions instead of shipping them independently. |
| `captureNetwork` | `true` | Capture first-party network breadcrumbs and failure signals. |
| `captureClicks` | `true` | Capture click breadcrumbs. |
| `captureRouteChanges` | `true` | Capture route-change breadcrumbs. |
| `captureResourceErrors` | `true` | Capture passive browser asset load failure events; set `false` to opt out locally while keeping JS exceptions and unhandled rejections enabled. |
| `captureConsole` | `false` | Capture console warnings and errors. |
| `networkFilter` | default failure filtering | Include or exclude requests by URL, status, or response time. |
| `maxEventsPerSession` | `100` | Cap non-exception events per browser session. |
| `tracePropagationTargets` | same-origin | URLs allowed to receive `X-DebugBundle-Trace-Id`. |
| `maxProbeLabels` | `50` | Maximum distinct probe labels buffered in memory. |
| `maxProbeEntriesPerLabel` | `10` | Maximum entries retained per probe label. |
| `probeFlushOnError` | `true` | Attach buffered probe data to captured exceptions. |
| `requestTimeoutMs` | `5000` | Built-in fetch and keepalive fallback deadline in milliseconds, capped at 60,000. Custom transports must honor their `timeout_ms` request field. |

| `transport` | fetch transport | Custom transport function for tests or advanced routing. |
| `beforeSend` | none | Synchronous-return hook deferred until after capture returns and bounded admission; return an event to keep it or `null` to drop it. |

If the SDK is reconfigured while an old send is still pending, new events are discarded until that send settles. This bounds retained telemetry across configurations; custom transports should honor `timeout_ms` so recovery is prompt.
Repeated unload callbacks share one pending keepalive request per transport lane; ordinary sends resume after it settles. A failed request leaves its events queued for ordinary retry while the page remains active.
Explicit `flush()` waits for existing ordinary and keepalive sends under its shared finite deadline. Records acknowledged by one overlapping sender remain charged to the queue budget until the other sender releases them; late responses cannot requeue records already acknowledged. Both delivery paths honor rate-limit backoff and cap `Retry-After` at five minutes. Built-in direct ingestion requires a valid acknowledgement body; custom transports and legacy relays retain their documented bodyless HTTP-success fallback.
Duplicate-exception suppression summaries are included by automatic timer sends and page-unload delivery as well as explicit `flush()`.
The debug queue has a 512-event/8-MiB cap. Public log and exception capture reject known full-queue pressure before event construction, application context reads, or `beforeSend`; the same priority policy still allows eligible incidents to replace unsent lower-priority events. Accepted hooks run after capture returns, and final serialization enforces the exact byte limit before the next hook is invoked. Under pressure it keeps exceptions and failed requests ahead of ordinary traffic and retains existing ERROR records instead of repeatedly replacing them with later equal-priority logs. Dropped or displaced debug events are counted in one metadata-only `error_suppressed` queue-pressure summary when capacity returns, at most once per 30 seconds. If a later exception burst evicts the unsent summary, its count is retained for the next report. A page that closes before recovery can lose this best-effort summary.

`tracePropagationTargets` is separate from the relay `endpoint`. Same-origin application requests receive trace headers by default. For split frontend/backend deployments, add the backend API origin, such as `https://api.example.com`, when cross-origin first-party requests should receive `X-DebugBundle-Trace-Id` and be eligible for policy-driven request-failure promotion. Third-party absolute URLs are not traced by default.

### AnalyticsBundle Capture

Analytics is opt-in and remains separate from debug capture:

```ts
debugbundle.init({
  transportMode: "relay",
  endpoint: "/debugbundle/browser",
  service: "checkout-web",
  environment: "production",
  analytics: {
    enabled: true,
    trackActions: true
  }
});

debugbundle.analytics.marker("checkout.validation_failed", {
  attempt_bucket: 3
});
```

`marker()` emits a bounded `journey_marker` with a privacy-safe marker key and optional low-cardinality dimensions. `trackActions: true` additionally emits generic structural action keys such as `click.button` and `click.link`; it is independent from debug `captureClicks` and never retains target text, selectors, IDs, URLs, attributes, or form values. `trackFrictionSignals` defaults to true and emits only fixed `friction.repeated_click`, `friction.dead_click`, and `friction.backtrack` markers from bounded in-memory click timing and route reversal heuristics; it never serializes target-derived data. The SDK emits one `session_summary` per page visit on `pagehide` (including back-forward cache transitions, re-arming on bfcache `pageshow`) or the first `visibilitychange` to `hidden`, flushing synchronously via keepalive fetch on direct transport or the configured relay lifecycle path. External HTTP(S) referrers exclude exact same-host self-referrals, preserve cross-subdomain referrers, and persist first-touch referrer/UTM attribution in `sessionStorage` in `standard` mode (cleared on consent withdrawal or reset) and in memory across SPA navigations in `strict` mode. When trusted server edge geo headers are unavailable, the SDK maps the browser's IANA timezone to a coarse ISO-2 `country_code` fallback (omitting `UTC`/`Etc/*`/ambiguous zones and never transmitting raw timezone strings or IP addresses). With `filterBots: true` (default), analytics capture defers during `document.prerendering` until activation and suppresses automated/headless browsers and crawlers without affecting debug capture.

For direct-cloud installs, `privacyMode: "standard"` keeps an opaque first-party anonymous visitor value in browser storage under a key derived from the SHA-256 digest of the public write-only project token. Events contain only a separate SHA-256-derived `visitor_id_hash`, enabling returning-visitor metrics without persisting or emitting the token or raw value. The SDK removes that value when consent is withdrawn or server settings force strict privacy. `analytics.setConsent(false)` also clears pending and queued analytics, retires in-flight analytics retries, and prevents later unload delivery while leaving debug capture active. If browser storage or Web Crypto is unavailable, it safely falls back to session-only analytics. Relay installs remain session-only for visitor identity until the relay has an authenticated project-scope bootstrap; the relay/ingestion path still enforces project settings.

For direct-cloud installs, the SDK explicitly requests the project analytics capture block from `GET /v1/sdk/config` once during initialization. That server block can only restrict a local analytics opt-in: it can disable capture, turn off page/route/action capture, require explicit consent, or force strict privacy. It cannot enable analytics or broaden capture. Relay installs do not fetch it because the browser must not hold a project token.

Handled HTTP responses do not need to throw an exception to become request incidents. A failed response can emit a standalone `request_event` when it is first-party for trace propagation and matches the active capture preset, `immediate_client_error_statuses`, or an `immediate_client_error_path_rules` entry. Unpromoted `4xx` responses remain breadcrumbs/context.

### Local beforeSend hook

Use `beforeSend` for app-owned local policy such as final redaction, tenant-specific suppression, or filtering a browser signal that should never leave the page. Cheap level and policy checks and bounded admission run first. The hook then runs after capture returns, before final project capture rules, sampling, suppression, and transport. It executes on the JavaScript event loop, so the application callback must return promptly.

```ts
debugbundle.init({
  transportMode: "relay",
  endpoint: "/debugbundle/browser",
  service: "web",
  environment: "production",
  beforeSend(event) {
    if (event.event_type === "frontend_exception" && event.payload.message === "Expected local-only error") {
      return null;
    }

    return event;
  }
});
```

If the hook throws or returns an invalid event, the SDK keeps the original event. Browser SDK failures are swallowed so host pages keep running.

## Runtime evidence (3.2.0)

Version 3.2.0 adds normalized runtime frames, safe native causes where an engine Error brand check is available, responsive media `currentSrc`, passive resource timing/CSP observations and explicit recovery. Retained outer stack text stays available when native traversal is unsupported. Aggregate arrays are not traversed where array proxies cannot be safely rejected. No cause getter/custom formatter is invoked by additional inspection. Actual browser-engine qualification remains a release gate.

`captureExceptionEvidence` and `captureResourceObservations` default to true behind complete-path capability proof; `captureRecoveryObservations` defaults to false. Minimal capture policy disables passive and standalone diagnostic capture. Existing config/ACK requests carry `debugbundle_evidence=1`; capture does not introduce a discovery request or polling. Because relay mode skips init-time `/v1/sdk/config` polling, passive CSP and resource-timing capture stays inactive until the first relay ACK unless you explicitly pin `evidenceCapabilities` on verified relay deployments (for example `evidenceCapabilities: { exceptionEvidence: true, resourceObservations: true }`). A manual `evidenceCapabilities` pin asserts every relay/receiver/reader in the path, including local processing. Later discovery can revoke it. Keep the Node relay and Browser distributions coordinated.

To report recovery, enable its option, supply a fresh UUID v4 `failureRef` in the original `captureException(error, { failureRef })`, and call `captureRecovery({ failureRef, attemptId, state, evidenceScope? })` with a fresh UUID v4 attempt ID. Page scope is automatic; explicit operation/page scopes are accepted. States are `attempt_started`, `attempt_completed`, `attempt_failed`, `recovery_observed`, and `failure_persisted`. HTTP completion and status 200 leave recovery unknown; the application must explicitly observe semantic recovery. Optional data is limited to a technical `operation`, `statusCode`, and `durationMs`.

`createDebugBundleBrowserSdk()` returns `DebugBundleBrowserEvidenceSdk` with the recovery method available. The existing structural `DebugBundleBrowserSdk` interface keeps this new method optional so older custom implementations remain assignable; consumers of that base interface can check for the method before calling it.

Passive observation retains sanitized DTOs only: at most 20 entries/32 KiB/30 seconds, with one coalesced late context per failure. It does not scan the historical performance buffer, resize/clear that buffer, change CSP, retain DOM nodes or issue diagnostic requests. Zero/unexposed resource status is unknown; CSP document status is separate. Report-only is not a block. Repeated URLs, redirects and redaction collisions remain ambiguous. The original error is sent immediately. Typed diagnostic tracking is independently capped at 50 failures, five attempts/20 observations per failure and 64 KiB including pending offline payloads and correlation metadata. Disposal disconnects observers/listeners and clears expiry/coalescing timers.

These APIs are available in 3.2.0. Ordinary capture, analytics lanes, probe activation, policy, privacy, sampling and hook replacement behaviour remain authoritative.

## Transport Modes

| Mode | Configuration | Use when |
| --- | --- | --- |
| Relay | `transportMode: "relay"`, plus `/debugbundle/browser` or an absolute backend relay URL | Recommended for full-stack apps. Browser events go to your backend first. |
| Direct cloud | `projectToken` plus the hosted endpoint | Frontend-only apps without a backend. Use a dedicated write-only token with allowed-origin restrictions. |

For relay setup, see <https://debugbundle.com/docs/sdks/browser-relay>.

### Configuration source precedence

1. Explicit `init(...)` fields win.
2. Omitted values fall back to package defaults such as `service: "browser-app"` and `environment: "development"`.
3. Capture-policy fields are server-owned and arrive from `GET /v1/sdk/config`; they are not accepted from local browser config.

Relay mode should configure only `transportMode`, the relay endpoint, and service/environment names. The same-origin relay path case, such as `/debugbundle/browser`, is inferred as relay for compatibility. Absolute backend relay URLs require `transportMode: "relay"` so the browser SDK stays credential-free and sends the relay batch shape. Direct-cloud mode requires a dedicated public write-only token and a real ingestion endpoint URL.

## Service naming guidance

Keep the browser service name distinct from backend deployables inside the same DebugBundle project. A common pattern is `checkout-web` for the browser frontend and `checkout-api` for the backend relay host.

When you send through a relay, the browser service name should stay browser-owned. The backend relay should not overwrite it unless you intentionally want a shared surface name.

## Explicit Capture

```ts
debugbundle.captureException(error, { route: window.location.pathname });
debugbundle.captureLog("checkout warning", "warning", { cartId });
debugbundle.captureMessage("user started checkout");
debugbundle.probe("checkout.cart", { itemCount: cart.items.length });

await debugbundle.flush();
```

## Safety and Privacy

- SDK failures are caught internally and do not break the host page.
- Sensitive fields are redacted before transport.
- Duplicate event storms are suppressed locally.
- Browser project tokens are never needed when using relay mode.
- Breadcrumb and probe buffers are in-memory only.

Persistent context is sanitized as a complete snapshot, with at most 256 keys and 128 characters per key, and a 256 KiB combined budget. Unsafe updates are withheld while the previous protected context remains available.

## Safe startup behavior

- Relay mode keeps browser-visible credentials out of the page and does not require a token in frontend config.
- Invalid relay paths or missing direct-cloud credentials fail closed without crashing the host page.
- `status()` exposes whether the SDK is healthy, degraded, or disconnected.
- Auth-rejected direct-cloud responses stop pretending capture is healthy and clear buffered events only after the endpoint explicitly rejects the token.

## Documentation

- Browser SDK docs: <https://debugbundle.com/docs/sdks/browser>
- Browser relay: <https://debugbundle.com/docs/sdks/browser-relay>
- SDK overview: <https://debugbundle.com/docs/sdks>
- Repository: <https://github.com/debugbundle/debugbundle-js>

## License

Apache-2.0.

## Browser error evidence

The global hooks retain native and cross-realm error messages, original application stacks and browser source coordinates where available. Resource failures retain a sanitized resource URL. Existing bounded click/form breadcrumbs contain structural selectors and a field count, never form values or page text. Form inspection stops after 1,000 controls. Native getter and instrumentation failures are swallowed.

HTTP(S) stack locations and browser-event page/resource URLs omit credentials, query and fragment. Source file/line/column remain useful. When a browser exposes only `Script error.` for a cross-origin script, its withheld message/stack cannot be recovered by a relay. Configure script CORS and `crossorigin="anonymous"` together where appropriate, initialize capture before application scripts, or pass the real error from an application error boundary. No synthetic SDK listener stack is presented as application evidence.


### Browser resource noise

Resource failures retain their target and page evidence; the server derives resource titles and cross-route grouping without a new capture payload or Bundle version. Noise rules should match the exact resource host/path, service and environment. Treat tracker blocking as a possible cause, not proof of a browser extension or network blocker. Google sign-in and application assets should remain actionable unless an operator explicitly decides otherwise.

Resource `first_party` evaluation compares the captured page and target origins (including scheme and port), rather than assuming every absolute URL is third-party. Absolute targets without a page origin stay unknown; root-relative targets remain same-origin. The SDK preserves external protocol-relative target hosts and strips credentials/query/fragment. Server enforcement remains authoritative for installed older SDKs; SDK-side drop/sample support can reduce transmission after compatible rules are adopted.

### Version 3 callback timing

Version 3 defers optional `beforeSend` callbacks until capture returns. Callbacks still execute on the browser event loop and must return promptly. Pending and finalized events share a bounded queue; overload may drop pending events before their hook runs. Unload delivery includes only finalized events, so call `await sdk.flush()` before intentional navigation when possible. See [the version 3 migration guide](https://github.com/debugbundle/debugbundle-js/blob/main/MIGRATION-3.0.md).

## Public acquisition and activation flows

Flows are a project feature for your own products. Use them for main site → blog,
site → auth → app, onboarding, or another ordered acquisition/activation workflow.
They do not depend on DebugBundle accounts, incidents, GitHub login, or operator settings.

Create a named flow in **Project → Analytics → Flows**, or use the API/CLI/MCP.
Each flow has 2–8 ordered steps, each with a key, name, and exact HTTPS origin
(HTTP localhost is allowed). Several steps may use the same origin. All participating
sites use the **same flow analytics project** and a public write-only project token
whose origin allowlist includes those sites. They may use separate projects for debug
capture. Configure separate products under their own project flows.

| Method | Path | Permission |
|---|---|---|
| `GET` | `/v1/projects/{id}/analytics/flows` | Project reader |
| `PUT` | `/v1/projects/{id}/analytics/flows/{key}` | Owner/admin; create or replace |
| `DELETE` | `/v1/projects/{id}/analytics/flows/{key}` | Owner/admin; archive |
| `GET` | `/v1/projects/{id}/analytics/flows/{key}/report?window=30d` | Project reader |
| `POST` | `/v1/analytics/flows/{id}/{key}/{start,step,handoff,arrive,withdraw}` | Project token and allowed Origin |

Example definition (`PUT` body; path key must match):

```json
{
  "flow_key": "onboarding",
  "display_name": "Site to signed-in app",
  "kind": "acquisition",
  "timeout_minutes": 60,
  "steps": [
    {"step_key":"visit","display_name":"Site visit","origin":"https://www.example.com"},
    {"step_key":"auth","display_name":"Auth page","origin":"https://auth.example.com"},
    {"step_key":"login","display_name":"Login completed","origin":"https://auth.example.com"},
    {"step_key":"app","display_name":"App opened","origin":"https://app.example.com"}
  ]
}
```

Keys use lowercase letters, numbers, dots, underscores and hyphens, starting with a
letter (maximum 64 characters). Names are at most 120 characters. Expiry is 10–1440
minutes, default 60. Active definition limits follow the project's saved-funnel tier
scale, with at most 100 retained definitions per project. Identical saves are idempotent;
edits or reactivation start a new version. Reports use only the current version.

### Browser SDK integration

The public `createAnalyticsFlowClient` helper is available in Browser SDK 3.1.0 and later.
Enable project analytics first. This separate helper uses direct API transport with a
public project token; it does not inherit another SDK instance's consent or relay.
By default `filterBots` is `true` (skipping automated/crawler browsers while still scrubbing
handoff URL fragments). Pass `autoAttribution: true` or call `readBrowserFlowAttribution()`
to attach safe `utm_source` / external referrer hostname and `utm_campaign` labels automatically.
For manual SPA analytics routing with normalized templates, use `sdk.analytics.routeChange({ path })`
or `analytics.normalizeRoute` so only the initial view counts as an entrance and later navigations
record route transitions; in `standard` mode, tab-scoped session continuity keeps reloads and OAuth
roundtrips in one session until consent is withdrawn or 30 minutes of inactivity elapse.

```ts
import {
  createAnalyticsFlowClient,
  readBrowserFlowAttribution
} from '@debugbundle/sdk-browser';

const flow = createAnalyticsFlowClient({
  endpoint: 'https://api.debugbundle.com',
  projectId: '<flow-project-uuid>',
  projectToken: 'dbundle_proj_...',
  flowKey: 'onboarding',
  enabled: true,
  consentRequired: true
});

// Apply your integration's current capture policy programmatically.
flow.setConsent(captureAllowed);
```

The helper supplies no checkbox, popup, or banner. `enabled` defaults to false and
`consentRequired` defaults to true. If the integration sets `consentRequired: false`,
it may start automatically; a server project setting that requires consent still
rejects requests without `setConsent(true)`. Connect policy changes to this helper
as well as your regular analytics client. `setConsent(false)` immediately stops queued
work, aborts active requests, clears local continuity, and attempts server withdrawal.
`await flow.withdraw()` performs the same cleanup. Previously accepted aggregate
observations remain. Network failure can delay physical server cleanup until expiry.

On the main site:

```ts
await flow.start('visit', { source: 'newsletter', campaign: 'launch' });
const linkedUrl = await flow.handoff('auth', 'https://auth.example.com/login');
// Navigate only when your application would normally navigate; retain a fallback.
window.location.assign(linkedUrl ?? 'https://auth.example.com/login');
```

On the dedicated auth origin, initialize the same project/flow client and apply the
current capture policy, then:

```ts
const linked = await flow.arrive();
if (!linked) await flow.start('auth'); // explicitly unlinked, never a linked conversion

// Your normal OAuth flow may now leave this origin and return to it.
// Mark the next step only after your application confirms authentication succeeded.
if (loginSucceeded) {
  await flow.step('login');
  const linkedUrl = await flow.handoff('app', 'https://app.example.com/welcome');
  window.location.assign(linkedUrl ?? 'https://app.example.com/welcome');
}
```

On the app origin, call `arrive()` after applying the current capture policy; use
`start('app')` if you want to count a missing link as an unlinked app observation.
For a main-site → blog flow, define only those two steps and use exactly the same
`start` → `handoff` → `arrive` sequence. For same-origin custom steps, call `step(key)`
after the relevant action succeeds. The API accepts explicit observations; it does
not independently verify business outcomes or infer login success from redirects.

Continuity uses expiring **sessionStorage**, scoped to the tab, project and flow.
It is not a cross-site localStorage identity. Auth context can survive a same-tab
external OAuth round trip back to the auth origin. The helper does not change OAuth
`state` or send a handoff to the identity provider. Different tabs/devices are not
stitched automatically. If an intermediary is uninstrumented, your integration must
preserve the final destination's decorated URL inside its own validated return URL;
do not forward analytics tokens as arbitrary provider parameters.

The handoff uses a `dbflow` fragment parameter, removed from browser history by
`arrive()` before transmission. Existing query parameters and other fragment segments
are preserved. Hash routers must arrange for arrival processing before consuming this
parameter. Tokens are random, hashed at rest, bound to the next configured origin and
step, and redeemable once within ten minutes or the flow expiry. The receiver context
rotates. Same-receiver retries are idempotent; another receiver cannot replay it.
There is one outstanding handoff per next step; requesting another replaces it.
Blocked tab storage fails closed. Delivery is best effort with a bounded timeout,
32 pending operations, a 4 KiB response limit, and no persistent event queue. Helpers return `false`/`null`
on failure and never make application navigation or authentication depend on success.
Call `start()` again only after the current context expires or is withdrawn; an active
context represents one run. Keep source/campaign labels categorical, at most 100
characters from letters, numbers, `.`, `_`, `~`, `+`, `-`; never pass personal data.
An omitted source is `unknown`; campaign defaults to an empty string. Unknown attribution fields and values rejected by the existing telemetry privacy policy (including DebugBundle credentials and recognized card numbers) are rejected before capture.

### Direct capture API

Send JSON, `Authorization: Bearer dbundle_proj_...`, and the configured `Origin`.
Browser calls omit credentials. Context and token values are independently generated
32-byte random values encoded as 43-character unpadded base64url strings.

| Operation | JSON body (all also accept optional boolean `consent`) | Success body |
|---|---|---|
| `start` | `context`, `step_key`, optional `source`, `campaign` | `expires_at` |
| `step` | `context`, `step_key` | `recorded: true` |
| `handoff` | `context`, `step_key`, `token` | next `origin`, `expires_at` |
| `arrive` | new receiver `context`, `token` | run `expires_at` |
| `withdraw` | current `context` | `withdrawn: true` |

Unknown fields are rejected. Project-token origin restrictions and the flow step origin
both apply. Withdrawal remains available when analytics is disabled. Replays,
out-of-order steps and expired contexts return `409`; wrong origins/settings/consent
return `403`; invalid project credentials return `401`; malformed input returns `400`.
Start claims one analytics session and event; each other capture operation except
withdrawal claims an event. Stable retries reuse quota claims. Rate/allowance exhaustion
returns `429`. Existing debug ingestion is independent.

HTTP callers can use the same contract, including backend code that deliberately
supplies the configured Origin and context. Backend SDKs do not yet include a flow
helper. A browser observation must not be described as a server-verified conversion.

### Reading reports

`window=7d|30d|90d` (default `30d`) uses full UTC days and an equal previous period.
Counts are grouped by the **start date** of the run. A later step completed after midnight
still belongs to that starting cohort. Results include linked starts/completions,
per-step reached/previous/drop-off/unlinked counts, average seconds from the previous
step, and at most 50 source/campaign pairs with a truncation flag. A run starting at a
later step is unlinked for its entire lifetime and excluded from linked conversions.
Missing observation is unknown, not proof that an action did not occur. Today's starts
appear after the UTC day closes; recent cohorts may still complete until expiry.

Reports read aggregate counters, not raw events or individual journeys. Operational
state expires within 24 hours; rollups follow project aggregate retention. Bounded worker
cleanup continues while progress remains. Project deletion cascades. No global visitor
identity, account identifiers, emails, raw URLs or form content is stored by this feature.

### Hook size limits

A hook replacement whose optional exception evidence exceeds the combined 32 KiB
UTF-8 JSON budget keeps its replacement message and other primary fields. The SDK
omits the oversized optional evidence and its typed reference, recording
`context.evidence_limits`. Ordinary custom context remains intact. A size limit
must not restore text removed by the hook; an otherwise valid replacement that
cannot fit later ownership or transport limits is withheld. Malformed returns and
throwing hooks retain the established protected-original fallback.

### Internal SDK diagnostics

Existing authentication and acknowledgement warnings remain local console output. They are sanitised, capped at ten per 60-second window, and excluded from SDK breadcrumbs/capture during synchronous console output. Custom console return values are preserved so Promise rejection remains contained with console capture enabled. Asynchronous forwarding explicitly started by an application console implementation has no portable browser async-context guard. Response details use bounded protocol codes; at most five rejection reasons are included. Console failures and rejected native Promises cannot change ACK or retry decisions, and at most one pending console Promise is observed per client. No separate maintainer-reporting request is made.
