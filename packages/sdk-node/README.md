# @debugbundle/sdk-node

Node.js SDK for DebugBundle.

![npm](https://img.shields.io/npm/v/%40debugbundle%2Fsdk-node?label=npm)
![License](https://img.shields.io/badge/license-Apache--2.0-blue)

Use this package to capture backend exceptions, request metadata, structured logs, runtime context, and probe data from Node.js services. It also ships browser relay handlers for full-stack apps that use `@debugbundle/sdk-browser`.

Requires Node.js 22 or newer.

## Installation

```bash
npm install @debugbundle/sdk-node
```

Keep `@debugbundle/sdk-node` and `@debugbundle/sdk-browser` on the same SDK release version. The core-owned `@debugbundle/shared-types` and `@debugbundle/redaction` packages are independently versioned; use the compatible versions declared by the SDK rather than matching their version numbers.

## Initialize

<a id="quick-start"></a>

Initialize once at server startup with `DEBUGBUNDLE_PROJECT_TOKEN` set in the server environment. Initialization registers the process exception and rejection hooks; request middleware belongs in the framework setup below.

```typescript
import { debugbundle } from "@debugbundle/sdk-node";

debugbundle.init({
  projectToken: process.env.DEBUGBUNDLE_PROJECT_TOKEN,
  environment: "production",
  service: "api"
});
```

## Integrations

Express, Fastify, Next.js, pino, winston, bunyan and browser relay handlers are supported.

### Capture setup details

Handled errors, logs, messages, and probes can be captured explicitly:

```ts
debugbundle.captureException(error);
debugbundle.captureLog("payment retry failed", "warning", { orderId });
debugbundle.captureMessage("checkout worker started");
debugbundle.probe("checkout.cart", { itemCount: cart.items.length });

await debugbundle.flush();
```

### Frameworks and Logging

The SDK supports vanilla Node.js plus Express, Fastify, and Next.js integration helpers. It can capture uncaught exceptions, unhandled rejections, request context, response status and duration, and supported logger output.

Logger capture is intentionally in-process. DebugBundle attaches to logger transports or handlers; it does not read application log files.

### Browser Relay

Use a same-origin relay when pairing this package with `@debugbundle/sdk-browser` so browser JavaScript never receives the server-side project token.

| Runtime | Import |
| --- | --- |
| Generic Node.js | `@debugbundle/sdk-node/relay` |
| Express | `@debugbundle/sdk-node/relay/express` |
| Fastify | `@debugbundle/sdk-node/relay/fastify` |
| Next.js API route | `@debugbundle/sdk-node/relay/nextjs` |

See <https://debugbundle.com/docs/sdks/browser-relay>.

Relay behavior summary:

- same-origin is the default when `allowedOrigins` is omitted
- split frontend/backend hosts should set explicit allowed origins
- relay adapters answer allowed CORS `OPTIONS` preflight and add matching CORS headers to allowed POST responses
- requests must use `Content-Type: application/json`
- request bodies are capped at `256 KB`
- per-IP rate limiting is enabled
- browser-supplied credentials and trust-sensitive fields are stripped
- local-only mode writes accepted batches to `.debugbundle/local/events/`
- connected mode can durably spool accepted batches before forwarding
- forwarding always uses the server-side project token
- disabling the relay or omitting a usable token leaves the host app running and the SDK status degraded or disconnected

## First-event verification

Use an explicit setup event in a development or staging application, then confirm the matching service and environment in a received event or incident. Initialization, a healthy status and an empty queue are not delivery receipts. Keep the application running long enough for delivery; use bounded flushing only in tests or controlled teardown, never in a request handler.

Minimal application check:

```ts
import { debugbundle } from "@debugbundle/sdk-node";

debugbundle.init({
  projectToken: process.env.DEBUGBUNDLE_PROJECT_TOKEN,
  service: "checkout-api",
  environment: "development",
  endpoint: "http://127.0.0.1:3004/v1/events"
});

debugbundle.captureMessage("debugbundle node smoke", "warning");
await debugbundle.flush();
console.log(debugbundle.status());
```

Repository-level verification uses the same clean-install smoke path as CI and release:

```bash
pnpm build
pnpm smoke:packed
```

For connected delivery, confirm the event in DebugBundle and inspect its incident with the CLI. For local-file delivery, run `debugbundle process` followed by `debugbundle inspect <incident-id>`. A local file or mock endpoint receipt proves only that destination; it does not prove cloud acceptance.

## Configuration

| Option | Default | Purpose |
| --- | --- | --- |
| `projectToken` | none | Write-only DebugBundle project token. Required unless the SDK is disabled. |
| `service` | auto-detected or `node-service` | Service name shown on incidents and bundles. |
| `environment` | `NODE_ENV` or `development` | Runtime environment such as `production`, `staging`, or `development`. |
| `projectMode` | `connected` | Use `local-only` to write events to `.debugbundle/local/events/`. |
| `endpoint` | `https://api.debugbundle.com/v1/events` | Ingestion endpoint for connected mode or self-hosting. |
| `enabled` | `true` | Disable all capture without removing instrumentation. |
| `redactFields` | common sensitive fields | Additional field names to redact (broad segment-aware matching; additive to mandatory credential rules). |
| `redactExactFields` | `[]` | Additional exact field/query-parameter names to redact (ASCII case-insensitive whole-key matching, punctuation significant; e.g. `tag` masks `tag` without masking `tag_name`). Additive to mandatory credential rules and shares the 128-key / 64-char custom limit with `redactFields`. |
| `logLevel` | `warning` | Minimum captured log severity. |
| `sampleRate` | `1.0` | Fraction of events to keep before transport. |
| `batchSize` | `50` | Events per batch before flushing. |
| `flushInterval` | `2000` | Flush interval in milliseconds. |
| `maxBufferedEvents` | `1000` | Total queued and in-flight event cap. Under pressure, lower-priority logs and ordinary requests yield to exceptions and failed requests; equal-priority replacements are sampled after the first replacement. A full in-flight batch cannot be displaced. Queue losses are summarized after capacity returns. |
| `maxBufferedBytes` | `8388608` (8 MiB) | Total serialized bytes owned by queued and in-flight events. An event larger than the available byte budget is discarded; queued lower-priority events can be evicted for higher-priority evidence. |
| `localEventsDir` | `.debugbundle/local/events` | Local file transport directory. |
| `requestTimeoutMs` | `5000` | HTTP transport timeout in milliseconds. |
| `maxProbeLabels` | `50` | Maximum distinct probe labels buffered in memory. |
| `maxProbeEntriesPerLabel` | `10` | Maximum entries retained per probe label. |
| `probeFlushOnError` | `true` | Attach buffered probe data to captured exceptions. |
| `captureConsole` | `false` | Wrap `console.error` and `console.warn`. |
| `autoDetectLoggers` | `true` | Detect supported logger integrations when possible. |
| `logger` | none | Optional logger instance to attach during initialization. |
| `transport` | auto-selected | Custom transport function for tests or advanced routing. |
| `fetchImpl` | global `fetch` | Custom Fetch implementation. |
| `beforeSend` | none | Synchronous-return hook deferred until after capture returns and bounded admission; return an event to keep it or `null` to drop it. |
| `resolveModule` | Node resolution | Custom module resolver for logger auto-detection. |
| `onDiagnostic` | none | Callback for SDK internal diagnostics. |

### Configuration source precedence

1. Explicit `init(...)` fields win.
2. Omitted `environment` and `service` values fall back to runtime detection or the package defaults.
3. Capture-policy fields and project capture rules are server-owned and arrive from `GET /v1/sdk/config`; they are not accepted from local SDK config.

Use process environment, framework config, or your own typed startup config to supply `projectToken`, `service`, and `environment` before calling `init(...)`.

### Local beforeSend hook

Use `beforeSend` for app-owned final redaction or tenant-specific suppression. Version 3 runs it after capture returns and privacy-safe bounded admission, before final project capture rules, sampling, suppression and transport. Callbacks execute on the JavaScript event loop and must return promptly. Queue pressure may drop an event before its callback runs. See the [version 3 migration guide](https://github.com/debugbundle/debugbundle-js/blob/main/MIGRATION-3.0.md).

```ts
debugbundle.init({
  projectToken: process.env.DEBUGBUNDLE_PROJECT_TOKEN,
  service: "checkout-api",
  environment: "production",
  beforeSend(event) {
    if (event.event_type === "log_event" && event.payload.message.includes("expected healthcheck")) {
      return null;
    }

    return event;
  }
});
```

If the hook throws or returns an invalid event, the SDK keeps the original event and emits an internal diagnostic. Use project capture rules first for operational noise because they are centralized and enforced by ingestion and worker backstops.

## Logger filtering

Node logger integrations capture records after native source filtering: Pino levels/silent mode/log-method hooks, Bunyan levels, and Winston levels/silent mode/format filters. Bunyan enabled queries do not create events. Native output, results and exceptions are preserved, and SDK callback failures cannot interrupt logging. Destination-specific transport filters are separate from DebugBundle's own minimum capture level. Use `captureLog()` for explicit reporting independent of automatic logger capture.

## Runtime evidence (3.2.0)

Version 3.2.0 adds bounded native `Error.cause`/`AggregateError` evidence, normalized frames and owned request/command/job context. `captureExceptionEvidence` defaults to true, but additional fields are emitted only after complete-path capability proof. Existing config and ACK requests opt in with `debugbundle_evidence=1`; absent, invalid or downgraded support restores the legacy error shape. Native accessors, proxies and custom stack formatters are not executed for new inspection. Fatal capture has a smaller budget and bypasses application hooks.

Explicit recovery requires `captureRecoveryObservations: true`, verified `recovery_v1` support and capture-policy permission. Use fresh UUID v4 `failureRef` and `attemptId` values, never user IDs or URLs. Pass the reference with the original capture context, then call `captureRecovery({ failureRef, attemptId, state, evidenceScope? })`. An active `runWithOperationContext({ kind: "job" | "command" | "request", name?, limitMs? }, callback)` supplies the operation scope. Without an active scope, provide an explicit operation/page scope. The callback's result/error is preserved; concurrent operations are isolated and elapsed time is monotonic. Existing Express/Fastify/Next request owners end on completion/close.

States are `attempt_started`, `attempt_completed`, `attempt_failed`, `recovery_observed`, and `failure_persisted`. Only the application's explicit `recovery_observed` establishes recovery; HTTP 200 and attempt completion do not. Optional fields are a technical `operation` label, `statusCode`, and `durationMs`. No arbitrary diagnostic data is accepted. Normal privacy, rules, sampling, ACK/retry and queue policy still apply. Diagnostic tracking accounts at most 50 failure scopes, five attempts and 20 observations per failure and 64 KiB including pending offline payloads/metadata. Canonical `beforeSend` identity/type replacements remain supported and transfer that ownership.

`evidenceCapabilities: { version: 1, features: [...] }` is an explicit assertion that every receiver/relay/local reader supports the listed features, not a version guess or policy override. Subsequent discovery can revoke it. Browser relay handlers have the same optional pin, preserve strict evidence fields and intersect with verified downstream support. Opted-in relay replies retain legacy string `errors` and add indexed `evidence_errors`. Only a negotiated `invalid_event` rejection can retry a stripped original error; policy/security rejections and standalone contexts never use that fallback. Local-only/file transport needs an explicitly verified reader pin.

HTTP batches count actual UTF-8 JSON and their wrapper against the receiver's 256 KiB limit. Finalized tails return to the existing bounded queue with their hook cache; acknowledgements refer only to the submitted chunk. Optional metadata shrinks first. A valid hook replacement that still cannot fit is withheld, preserving application redaction; only invalid or throwing hooks use the established original fallback. Built-in local file transport retains its existing larger-event semantics. Evicted recovery observations release their pending diagnostic ownership.

Relays count server metadata before forwarding, split downstream chunks and share one monotonic five-second forwarding deadline. Native upstream HTTP requires a canonical acknowledgement even for a legacy browser request. A durable spool receives a private, exclusively created delivery marker only after complete canonical acceptance of every chunk; missing/partial replies and pre-existing marker symlinks leave retained files intact. Server tokens are excluded from `onAccept` callbacks.

These APIs are available in 3.2.0. Runtime-floor, installed-framework and packaged-artifact qualification is recorded in the coordinated release train.

## Remote capture rules

Active project capture rules arrive through `GET /v1/sdk/config` and are applied locally when the Node runtime can do so without changing application behavior:

- `drop` discards matching events before transport; when a hook is configured, final rule evaluation follows protected admission and that hook
- `sample` discards matching events only when the deterministic sampling decision resolves to sampled out
- `demote` still ships today and relies on ingestion/worker backstop enforcement, because the Node SDK does not have a browser-style breadcrumb/context downgrade channel yet

This keeps the project-wide rule contract consistent with the browser SDK while leaving room for richer backend-local demotion later.

## Service naming guidance

Use separate service names for each deployable surface in one DebugBundle project. A common pattern is:

- browser frontend: `checkout-web`
- backend API: `checkout-api`
- worker: `checkout-worker`

When the browser sends through this relay, keep the browser service name browser-specific unless you intentionally override it for a shared edge/backend surface.

## Safe startup behavior

- Connected mode without a usable `projectToken` must not crash the host process.
- `status()` reports `disconnected` or `degraded` when capture cannot ship successfully.
- Local-only mode stays valid without a remote token and writes event files instead.
- Failed or rejected transport responses never bubble uncaught exceptions into application code.

## Safety Guarantees

- SDK failures are caught internally.
- The SDK does not block the request/response cycle for ingestion.
- Sensitive fields are redacted before transport.
- Duplicate event storms are suppressed locally.
- Local-only mode writes event files atomically.

Persistent context is sanitized as a complete snapshot, with at most 50 keys and 128 characters per key. Combined scanning is capped at 256 KiB; unsafe updates are withheld. Protocol credentials used for signed probe activation are read separately from captured telemetry.

## Documentation

- Node.js SDK docs: <https://debugbundle.com/docs/sdks/node>
- SDK overview: <https://debugbundle.com/docs/sdks>
- Browser relay: <https://debugbundle.com/docs/sdks/browser-relay>
- Repository: <https://github.com/debugbundle/debugbundle-js>

## License

Apache-2.0.

### Hook size limits

A hook replacement whose optional exception evidence exceeds the combined 32 KiB
UTF-8 JSON budget keeps its replacement message and other primary fields. The SDK
omits the oversized optional evidence and its typed reference, recording
`context.evidence_limits`. Ordinary custom context remains intact. A size limit
must not restore text removed by the hook; an otherwise valid replacement that
cannot fit later ownership or transport limits is withheld. Malformed returns and
throwing hooks retain the established protected-original fallback.

### Internal SDK diagnostics

Internal diagnostics are optional and local through `onDiagnostic`; the SDK has no separate maintainer-reporting channel. Callback failures and rejected native Promises are contained, and diagnostic-context logs are excluded from SDK capture. Default and custom `redactFields` apply; metadata over 4 KiB UTF-8 JSON is omitted and output is capped at ten diagnostics per client configuration per 60-second window. Callbacks run synchronously and must return promptly; async return values are not awaited, and at most one unsettled diagnostic Promise is observed per client configuration. Normal application capture is independent of this output.

## Server security decisions

[Application Security](https://debugbundle.com/docs/application-security/) checks eligible request events automatically and routes qualifying medium, high, and critical findings through your existing project alert rules. This requires no new SDK call or source secret. To add backend decisions, check that your installed SDK provides the security helper below and create a server source under **Project → Security**. For identity-free framework decisions or anonymous failed sign-ins only, pass `security: { sourceSecret }` without a reference key.

Use `frameworkDecision(action)` on the server security helper for a final `sign_in_failed`, `access_denied`, `account_locked` or `csrf_rejected` decision without an identity. Report each decision once. Do not infer identity or lockouts from an HTTP status.

For a connected HTTPS Node server, pass `security: { sourceSecret, referenceKey, keyVersion: 1, tenant }` to `debugbundle.init`. Use a separate source secret from **Project → Security** and an independent 32-byte lowercase hex reference key. At the application decision call `debugbundle.security.signInFailed({ accountRef })`, `debugbundle.security.accessDenied({ actorRef, action: "data_export" })` or `debugbundle.security.credentialRevokedUse({ credentialRef })`. Unknown accounts can omit the reference.

The private sender queues up to 100 decisions, sends up to 25 at a time and retries ambiguous delivery once. If you supply `security.allow(name)`, return `true` synchronously to admit a decision. Ordinary `beforeSend` hooks, custom transports, files and relays never receive these events. Local-only mode disables the private sender in every environment.

At shutdown, call `await debugbundle.flush()` to wait for both queues, including decisions queued during an earlier send. Check `debugbundle.security.dropped` before disposing or reinitialising the SDK. Those operations clear waiting decisions and reset the counter.

Use only opaque internal record IDs after an authoritative backend decision. Supported privileged actions are `data_export`, `role_change` and `api_key_create`. Never pass a credential, submitted username, email or IP address. A revoked credential must already have been recognised by the verifier. Instrument each decision once.
