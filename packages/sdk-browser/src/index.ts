import { BrowserInternalDiagnostics, inBrowserDiagnostic } from "./internal-diagnostics.js";
import { sanitizeTelemetry } from "@debugbundle/redaction";
import type { EventEnvelope } from "@debugbundle/shared-types";
import { createEventEnvelope } from "./shared-lite.js";
import {
  ClientNoiseShieldTracker,
  LocalRageClickTracker,
  matchClientNoiseShield
} from "./client-noise-shield.js";
import { BrowserEvidenceController } from "./evidence-controller.js";
import { createBrowserDiagnosticEvent } from "./diagnostic-capture.js";
import { createBrowserExceptionEvent } from "./capture-exception.js";
import { BrowserAnalyticsController } from "./analytics.js";
import { applyBrowserBeforeSend } from "./before-send.js";
import {
  isImmediateRequestIncidentStatus,
  shouldCaptureBrowserNetworkRequest,
  shouldCaptureFailedBrowserNetworkRequest,
  shouldCaptureRequestStatus
} from "./capture-helpers.js";
import { applyBrowserCaptureRules, buildBrowserSuppressionKey } from "./event-pipeline.js";
import { collectDeviceInfo, installConsoleHook, installNetworkHook, restoreXmlHttpRequestPrototype } from "./hooks.js";
import { captureNativeError, captureNativeRejection } from "./native-error-hooks.js";
import { countFormFields, readNativeField, readStructuralTarget } from "./native-fields.js";
import { createBrowserSuppressionEvent, EventSuppressionTracker } from "./suppression.js";
import { BrowserEventTransport } from "./event-transport.js";
import { BrowserProbeController } from "./probes.js";
import { protectBrowserEvent } from "./privacy.js";
import {
  buildSelector,
  createFetchTransport,
  getConsoleSource,
  getDocumentSource,
  getFetchSource,
  getHistorySource,
  getLocationSource,
  getWindowSource,
  createBrowserTraceId,
  normalizeBoolean,
  normalizeLogLevel,
  normalizeNetworkFilter,
  normalizePositiveNumber,
  normalizeSampleRate,
  normalizeTracePropagationTargets,
  normalizeUnknownRecord,
  resolveBrowserTransport,
} from "./runtime.js";
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_FLUSH_INTERVAL_MS,
  DEFAULT_LOG_LEVEL,
  DEFAULT_MAX_BREADCRUMBS,
  DEFAULT_MAX_EVENTS_PER_SESSION,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SAMPLE_RATE,
  DEFAULT_SESSION_SAMPLE_RATE,
  LOG_LEVEL_ORDER,
  SDK_NAME,
  SDK_SCHEMA_VERSION,
  SDK_VERSION,
  type ActiveConfig,
  type BrowserBreadcrumb,
  type BrowserCorrelationFields,
  type BrowserDeviceInfo,
  type BrowserAnalyticsEventEnvelope,
  type BrowserFetch,
  type BrowserLogLevel,
  type BrowserRemoteProbeDirective,
  type BrowserRemoteProbeState,
  type BrowserXmlHttpRequestConstructor,
  type CaptureBrowserExceptionContext,
  type CaptureBrowserRecoveryInput,
  type DebugBundleBrowserInitConfig,
  type DebugBundleBrowserEvidenceSdk,
  type DebugBundleBrowserTransportEvent
} from "./types.js";

export type {
  CaptureBrowserExceptionContext,
  CaptureBrowserRecoveryInput,
  DebugBundleBrowserInitConfig,
  DebugBundleBrowserSdk,
  DebugBundleBrowserEvidenceSdk,
  DebugBundleBrowserAnalytics,
  DebugBundleBrowserAnalyticsConfig,
  DebugBundleBrowserTransportEvent,
  BrowserRequestMetadata,
  DebugBundleBrowserTransport,
  DebugBundleBrowserTransportRequest,
  DebugBundleBrowserTransportResponse
} from "./types.js";
export type { BrowserBeforeSendHook } from "./before-send.js";

export class BrowserSdk implements DebugBundleBrowserEvidenceSdk {
  private config: ActiveConfig | null = null;
  private readonly evidence = new BrowserEvidenceController();
  private breadcrumbs: BrowserBreadcrumb[] = [];
  private persistentContext: Record<string, unknown> = {};
  private deviceInfo: BrowserDeviceInfo | null = null;
  private browserSessionId: string | null = null;
  private analyticsInitialization: Promise<void> | null = null;
  private registeredListeners: Array<() => void> = [];
  private originalPushState: ((state: unknown, title: string, url?: string | URL | null) => void) | null = null;
  private originalReplaceState: ((state: unknown, title: string, url?: string | URL | null) => void) | null = null;
  private originalFetch: BrowserFetch | null = null;
  private originalXmlHttpRequest: BrowserXmlHttpRequestConstructor | null = null;
  private originalConsoleError: ((...args: unknown[]) => void) | null = null;
  private originalConsoleWarn: ((...args: unknown[]) => void) | null = null;
  private sessionSampledIn = true;
  private sessionEventCount = 0;
  private pageUnloading = false;
  private readonly internalDiagnostics = new BrowserInternalDiagnostics();
  private readonly pendingEventOptions = new WeakMap<EventEnvelope, { applyRules: boolean; countTowardSession: boolean; capturedAt: number }>();
  private readonly protectedEvents = new WeakSet<EventEnvelope>();
  private readonly suppressionTracker = new EventSuppressionTracker();
  private readonly clientNoiseShieldTracker = new ClientNoiseShieldTracker();
  private readonly localRageClicks = new LocalRageClickTracker();
  private readonly probeController = new BrowserProbeController({
    getConfig: () => this.config,
    isDebugRejected: () => this.eventTransport.debugRejected,
    isSessionSampledIn: () => this.sessionSampledIn,
    emitProbeEvent: ({ label, data, directive }) => this.emitProbeEvent(label, data, directive),
    applyRemoteAnalytics: (config) => this.analyticsController.applyRemoteSettings(config),
    observeEvidence: (payload, valid = true) => { this.evidence.observe(payload, true, valid); this.evidence.update(this.config, this.remoteProbeState); }
  });
  private readonly eventTransport = new BrowserEventTransport({
    beforeDebugFlush: () => this.enqueueSuppressionAggregates(),
    prepareDebugEvent: (event) => this.prepareDebugEvent(event),
    onDebugResponse: (payload, validAcknowledgement) => { this.probeController.updateFromIngestionResponse(payload);
      return this.evidence.observe(payload, this.config?.discoverEvidence === true, validAcknowledgement); },
    finalizeDebugEvent: (event) => event.event_type === "analytics_event" ? event : this.evidence.reconcile(event, event, this.config, this.remoteProbeState),
    onDebugEventReleased: (event) => { if (event.event_type !== "analytics_event") this.evidence.release(event); },
    onUnauthorized: (lane, statusCode, endpoint, body) => {
      this.internalDiagnostics.unauthorized(
        lane,
        statusCode,
        endpoint,
        body,
        this.config?.redactFields ?? [],
        this.config?.redactExactFields ?? []
      );
    },
    onAcknowledgementDiagnostic: (lane, code, detail) => {
      this.internalDiagnostics.acknowledgement(
        lane,
        code,
        detail,
        this.config?.redactFields ?? [],
        this.config?.redactExactFields ?? []
      );
    }
  });
  private readonly analyticsController = new BrowserAnalyticsController({
    getConfig: () => this.config,
    getDeviceInfo: () => this.deviceInfo,
    getCurrentRoute: () => this.getCurrentRoute(),
    getSessionId: () => this.browserSessionId ?? createBrowserTraceId(),
    enqueue: (event) => this.enqueueAnalyticsEvent(event),
    clearQueuedAnalytics: () => this.eventTransport.clearAnalytics()
  });

  public readonly analytics = this.analyticsController.api;

  private get remoteProbeState(): BrowserRemoteProbeState {
    return this.probeController.state;
  }

  public get status(): "healthy" | "degraded" | "disconnected" {
    return this.eventTransport.status;
  }

  public get lastEventAt(): number | null {
    return this.eventTransport.lastEventAt;
  }

  public init(config: DebugBundleBrowserInitConfig): void {
    this.dispose();

    const enabled = config.enabled ?? true;
    const resolvedTransport = resolveBrowserTransport({
      endpoint: config.endpoint,
      projectToken: config.projectToken,
      transportMode: config.transportMode
    });

    if (!enabled || resolvedTransport.mode === "disabled" || resolvedTransport.endpoint === null) {
      return;
    }

    this.config = {
      projectToken: resolvedTransport.projectToken,
      environment: config.environment?.trim() || "development",
      service: config.service?.trim() || "browser-app",
      enabled,
      redactFields: config.redactFields ?? ["password", "secret", "token", "authorization", "cookie", "ssn", "credit_card"],
      redactExactFields: config.redactExactFields ?? [],
      tracePropagationTargets: normalizeTracePropagationTargets(config.tracePropagationTargets),
      sampleRate: normalizeSampleRate(config.sampleRate, DEFAULT_SAMPLE_RATE),
      batchSize: normalizePositiveNumber(config.batchSize, DEFAULT_BATCH_SIZE),
      flushInterval: normalizePositiveNumber(config.flushInterval, DEFAULT_FLUSH_INTERVAL_MS),
      endpoint: resolvedTransport.endpoint,
      logLevel: normalizeLogLevel(config.logLevel ?? DEFAULT_LOG_LEVEL),
      maxBreadcrumbs: normalizePositiveNumber(config.maxBreadcrumbs, DEFAULT_MAX_BREADCRUMBS),
      breadcrumbsOnErrorOnly: normalizeBoolean(config.breadcrumbsOnErrorOnly, true),
      captureNetwork: normalizeBoolean(config.captureNetwork, true),
      captureClicks: normalizeBoolean(config.captureClicks, true),
      captureRouteChanges: normalizeBoolean(config.captureRouteChanges, true),
      captureConsole: normalizeBoolean(config.captureConsole, false),
      captureResourceErrors:
        config.captureResourceErrors === "visible_only" ||
        config.captureResourceErrors === "context_only" ||
        config.captureResourceErrors === "off"
          ? config.captureResourceErrors
          : "all",
      networkFilter: normalizeNetworkFilter(config.networkFilter),
      sessionSampleRate: normalizeSampleRate(config.sessionSampleRate, DEFAULT_SESSION_SAMPLE_RATE),
      maxEventsPerSession: normalizePositiveNumber(config.maxEventsPerSession, DEFAULT_MAX_EVENTS_PER_SESSION),
      maxProbeLabels: normalizePositiveNumber(config.maxProbeLabels, 50),
      maxProbeEntriesPerLabel: normalizePositiveNumber(config.maxProbeEntriesPerLabel, 10),
      probeFlushOnError: normalizeBoolean(config.probeFlushOnError, true),
      requestTimeoutMs: normalizePositiveNumber(config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
      captureExceptionEvidence: config.captureExceptionEvidence ?? true,
      captureRecoveryObservations: config.captureRecoveryObservations ?? false,
      captureResourceObservations: config.captureResourceObservations ?? true,
      discoverEvidence: config.transport === undefined,
      requestsAnalyticsConfig: config.analytics?.enabled === true,
      captureRules: [],
      fetchImpl: getFetchSource(),
      transport: config.transport ?? createFetchTransport(),
      requireAcknowledgement: config.transport === undefined && resolvedTransport.mode === "direct",
      transportMode: resolvedTransport.mode,
      ...(config.beforeSend === undefined ? {} : { beforeSend: config.beforeSend })
    };

    this.evidence.configure(config);
    this.evidence.setLateCapture(
      (source, payload) => this.config === null ? null :
        createBrowserDiagnosticEvent(this.config, payload, source.correlation, source.service),
      (event) => this.enqueueEvent(event),
      (data) => {
        this.addBreadcrumb({
          ts: new Date().toISOString(),
          breadcrumb_type: "console_log",
          data
        });
      }
    );
    this.evidence.update(this.config, this.remoteProbeState);
    this.eventTransport.configure(this.config);
    this.sessionSampledIn = this.config.sessionSampleRate >= 1 || Math.random() < this.config.sessionSampleRate;
    this.sessionEventCount = 0;
    this.pageUnloading = false;
    this.browserSessionId = createBrowserTraceId();
    this.deviceInfo = collectDeviceInfo();
    const deferAnalyticsCapture =
      this.config.requestsAnalyticsConfig &&
      this.config.transportMode === "direct" &&
      this.config.projectToken !== null &&
      this.config.fetchImpl !== null;
    this.analyticsController.configure(config.analytics, { deferCapture: deferAnalyticsCapture });
    const remoteInitialization = this.probeController.initialize();
    this.installBrowserHooks();
    if (deferAnalyticsCapture) {
      const activeConfig = this.config;
      this.analyticsInitialization = remoteInitialization.finally(() => {
        if (this.config !== activeConfig) {
          return;
        }
        this.analyticsController.markCaptureReady();
      });
    } else {
      this.analyticsController.captureSessionStart();
      this.analyticsController.captureInitialPageView();
    }
  }

  public captureException(error: unknown, context: CaptureBrowserExceptionContext = {}): void {
    if (inBrowserDiagnostic()) return;
    const config = this.config;
    if (config === null || !this.eventTransport.canCaptureDebug("frontend_exception")) {
      return;
    }

    try {
      const event = createBrowserExceptionEvent({ error, context, config, device: this.deviceInfo,
        breadcrumbs: this.consumeBreadcrumbs(), probeData: config.probeFlushOnError ? this.probeController.consumeBufferedData() : { version: 1, items: [] },
        route: this.getCurrentRoute(), correlation: this.createCorrelation(), evidence: this.evidence.proof });
      const reference = this.evidence.proof.supports("recovery_v1") ? this.evidence.reference(context) : null;
      if (reference !== null) event.context = { ...event.context, evidence_reference: reference };
      this.evidence.prepareException(event, context, config, this.remoteProbeState);

      this.removeEmptyProjectToken(event, config);

      this.enqueueEvent(event);
    } catch {
      return;
    }
  }

  public captureError(error: unknown, context: CaptureBrowserExceptionContext = {}): void {
    this.captureException(error, context);
  }

  public captureRecovery(input: CaptureBrowserRecoveryInput): void {
    if (inBrowserDiagnostic()) return;
    const config = this.config;
    if (config === null || !this.shouldCaptureNonExceptionEvent() || !this.eventTransport.canCaptureDebug("diagnostic_context")) return;
    try {
      this.evidence.captureRecovery(input, config, this.remoteProbeState,
        (payload) => createBrowserDiagnosticEvent(config, payload, this.createCorrelation()), (event) => this.enqueueEvent(event));
    } catch { /* Optional observations never escape into application code. */ }
  }

  public captureLog(message: string, level: BrowserLogLevel, context: Record<string, unknown> = {}): void {
    if (inBrowserDiagnostic()) return;
    const config = this.config;
    if (config === null || !this.shouldCaptureNonExceptionEvent()) {
      return;
    }

    if (LOG_LEVEL_ORDER[level] < LOG_LEVEL_ORDER[config.logLevel]) {
      return;
    }
    if (!this.eventTransport.canCaptureDebug("log_event", level)) return;

    try {
      const protectedAttributes = sanitizeTelemetry({
        ...this.persistentContext,
        ...normalizeUnknownRecord(context)
      }, { additionalKeys: config.redactFields, exactKeys: config.redactExactFields });
      if (!protectedAttributes.ok || protectedAttributes.value === null ||
          Array.isArray(protectedAttributes.value) || typeof protectedAttributes.value !== "object") return;
      const attributes = protectedAttributes.value;

      const event = createEventEnvelope({
        schema_version: SDK_SCHEMA_VERSION,
        event_type: "log_event",
        ...this.getProjectTokenFields(config),
        sdk_name: SDK_NAME,
        sdk_version: SDK_VERSION,
        service: {
          name: config.service,
          runtime: "browser",
          framework: null,
          environment: config.environment
        },
        occurred_at: new Date().toISOString(),
        correlation: this.createCorrelation(),
        payload: {
          level,
          message,
          attributes
        }
      });

      this.removeEmptyProjectToken(event, config);

      this.enqueueEvent(event);
    } catch {
      return;
    }
  }

  public captureRequest(request: unknown, response?: unknown, context?: Record<string, unknown>): void {
    if (inBrowserDiagnostic()) return;
    void request;
    void response;
    void context;
  }

  public captureMessage(message: string, level: BrowserLogLevel = "info", context: Record<string, unknown> = {}): void {
    this.captureLog(message, normalizeLogLevel(level), context);
  }

  public setContext(key: string, value: unknown): void {
    const config = this.config;
    if (config === null || typeof key !== "string" || key.length > 128 || key.trim().length === 0) {
      return;
    }

    try {
      const result = sanitizeTelemetry(
        { ...this.persistentContext, [key]: value },
        { additionalKeys: config.redactFields, exactKeys: config.redactExactFields }
      );
      if (!result.ok || result.value === null || Array.isArray(result.value) || typeof result.value !== "object") return;
      this.persistentContext = result.value;
    } catch {
      return;
    }
  }

  public probe(label: string, data: unknown): void {
    if (inBrowserDiagnostic()) return;
    this.probeController.capture(label, data);
  }

  public async flush(): Promise<void> {
    if (inBrowserDiagnostic()) return;
    await this.analyticsInitialization;
    this.enqueueSuppressionAggregates();
    await this.eventTransport.flush();
  }

  public dispose(): void {
    this.eventTransport.reset();
    this.evidence.reset();
    this.breadcrumbs = [];
    this.persistentContext = {};
    this.deviceInfo = null;
    this.browserSessionId = null;
    this.analyticsInitialization = null;
    this.config = null;
    this.sessionSampledIn = true;
    this.sessionEventCount = 0;
    this.pageUnloading = false;
    this.internalDiagnostics.reset();
    this.suppressionTracker.reset();
    this.clientNoiseShieldTracker.reset();
    this.localRageClicks.reset();
    this.probeController.reset();
    this.analyticsController.reset();

    while (this.registeredListeners.length > 0) {
      this.registeredListeners.pop()?.();
    }

    const historySource = getHistorySource();
    if (this.originalPushState !== null && historySource !== null) {
      historySource.pushState = this.originalPushState;
      this.originalPushState = null;
    }

    if (this.originalReplaceState !== null && historySource !== null) {
      historySource.replaceState = this.originalReplaceState;
      this.originalReplaceState = null;
    }

    const consoleSource = getConsoleSource();
    if (consoleSource !== null && this.originalConsoleError !== null) {
      consoleSource.error = this.originalConsoleError;
      this.originalConsoleError = null;
    }

    if (consoleSource !== null && this.originalConsoleWarn !== null) {
      consoleSource.warn = this.originalConsoleWarn;
      this.originalConsoleWarn = null;
    }

    if (this.originalFetch !== null) {
      (globalThis as Record<string, unknown>)["fetch"] = this.originalFetch;
      this.originalFetch = null;
    }

    if (this.originalXmlHttpRequest !== null) {
      restoreXmlHttpRequestPrototype(this.originalXmlHttpRequest);
      this.originalXmlHttpRequest = null;
    }
  }

  private installBrowserHooks(): void {
    const windowSource = getWindowSource();
    if (windowSource !== null) {
      const onPageHide = (event: unknown): void => {
        try {
          this.pageUnloading = true;
          if (readNativeField(event, "persisted") !== true) {
            this.analyticsController.captureSessionSummary();
          }
          this.flushViaBeacon();
        } catch {
          /* Never disrupt host pagehide lifecycle. */
        }
      };
      const onPageShow = (): void => {
        this.pageUnloading = false;
      };
      const onError = (event: unknown): void => {
        try {
          if (!this.eventTransport.canCaptureDebug("frontend_exception")) return;
          captureNativeError(event, (error, context) => this.captureException(error, context), {
            pageUnloading: this.pageUnloading,
            captureResourceErrors: this.config?.captureResourceErrors ?? "all",
            onResourceBreadcrumb: (data) => {
              this.addBreadcrumb({
                ts: new Date().toISOString(),
                breadcrumb_type: "console_log",
                data
              });
            }
          });
        } catch {
          /* Never throw inside window error listener. */
        }
      };
      const onUnhandledRejection = (event: unknown): void => {
        try {
          if (!this.eventTransport.canCaptureDebug("frontend_exception")) return;
          captureNativeRejection(event, (error, context) => this.captureException(error, context));
        } catch {
          /* Never throw inside unhandledrejection listener. */
        }
      };

      windowSource.addEventListener("pagehide", onPageHide);
      windowSource.addEventListener("pageshow", onPageShow);
      windowSource.addEventListener("error", onError, true);
      windowSource.addEventListener("unhandledrejection", onUnhandledRejection);

      this.registeredListeners.push(() => windowSource.removeEventListener("pagehide", onPageHide));
      this.registeredListeners.push(() => windowSource.removeEventListener("pageshow", onPageShow));
      this.registeredListeners.push(() => windowSource.removeEventListener("error", onError, true));
      this.registeredListeners.push(() => windowSource.removeEventListener("unhandledrejection", onUnhandledRejection));
    }

    const documentSource = getDocumentSource();
    if (documentSource !== null) {
      const onClick = (event: unknown): void => {
        try {
          const captureDebugClick = this.config?.captureClicks === true;
          const captureAnalyticsAction = this.analyticsController.shouldCaptureStructuralActions();
          const captureAnalyticsFriction = this.analyticsController.shouldCaptureFrictionSignals();
          if (!captureDebugClick && !captureAnalyticsAction && !captureAnalyticsFriction) {
            return;
          }

          const targetIdentity = readNativeField(event, "target");
          const target = readStructuralTarget(targetIdentity);
          if (captureDebugClick) {
            const selector = buildSelector(target);
            if (selector !== null) {
              const nowMs = Date.now();
              this.addBreadcrumb({
                ts: new Date(nowMs).toISOString(),
                breadcrumb_type: "click",
                data: {
                  selector
                }
              });
              if (this.localRageClicks.recordClick(selector, nowMs)) {
                this.addBreadcrumb({
                  ts: new Date(nowMs).toISOString(),
                  breadcrumb_type: "click",
                  data: {
                    selector,
                    source: "rage_click"
                  }
                });
              }
            }
          }

          if (captureAnalyticsAction) {
            this.analyticsController.captureStructuralAction(target);
          }
          if (captureAnalyticsFriction) {
            this.analyticsController.captureFrictionClick(target, targetIdentity);
          }
        } catch {
          /* Never disrupt host click handling. */
        }
      };

      const onSubmit = (event: unknown): void => {
        try {
          const targetIdentity = readNativeField(event, "target");
          const target = readStructuralTarget(targetIdentity);
          const selector = buildSelector(target) ?? "form";
          const fieldCount = countFormFields(targetIdentity);

          this.addBreadcrumb({
            ts: new Date().toISOString(),
            breadcrumb_type: "form_submit",
            data: {
              form: selector,
              field_count: fieldCount
            }
          });
        } catch {
          /* Never disrupt host form submission. */
        }
      };

      const onVisibilityChange = (): void => {
        try {
          if (documentSource.visibilityState === "hidden") {
            this.flushViaBeacon();
          }
        } catch {
          /* Never disrupt host visibilitychange handling. */
        }
      };

      const docEvents = documentSource as unknown as {
        addEventListener(type: string, listener: (e: unknown) => void, options?: boolean | AddEventListenerOptions): void;
        removeEventListener(type: string, listener: (e: unknown) => void, options?: boolean | EventListenerOptions): void;
      };
      docEvents.addEventListener("click", onClick, { passive: true });
      docEvents.addEventListener("submit", onSubmit, { passive: true });
      documentSource.addEventListener("visibilitychange", onVisibilityChange);

      this.registeredListeners.push(() => docEvents.removeEventListener("click", onClick));
      this.registeredListeners.push(() => docEvents.removeEventListener("submit", onSubmit));
      this.registeredListeners.push(() => documentSource.removeEventListener("visibilitychange", onVisibilityChange));
    }

    const historySource = getHistorySource();
    if (historySource !== null) {
      this.originalPushState = historySource.pushState.bind(historySource);
      this.originalReplaceState = historySource.replaceState.bind(historySource);

      historySource.pushState = (state: unknown, title: string, url?: string | URL | null): void => {
        this.originalPushState?.(state, title, url);
        try { this.captureRouteChange(url); } catch { /* Never disrupt history.pushState. */ }
      };

      historySource.replaceState = (state: unknown, title: string, url?: string | URL | null): void => {
        this.originalReplaceState?.(state, title, url);
        try { this.captureRouteChange(url); } catch { /* Never disrupt history.replaceState. */ }
      };
    }

    const consoleHooks = installConsoleHook(this.config, (breadcrumb) => {
      this.addBreadcrumb(breadcrumb);
    });
    this.originalConsoleError = consoleHooks.originalConsoleError;
    this.originalConsoleWarn = consoleHooks.originalConsoleWarn;

    const networkHooks = installNetworkHook(
      this.config,
      (breadcrumb) => {
        this.addBreadcrumb(breadcrumb);
      },
      (breadcrumb) => {
        this.captureNetworkRequestFailure(breadcrumb);
      },
      (url, statusCode, durationMs) => shouldCaptureBrowserNetworkRequest(this.config, url, statusCode, durationMs),
      (url, durationMs) => shouldCaptureFailedBrowserNetworkRequest(this.config, url, durationMs),
      () => this.getCurrentRoute()
    );
    this.originalFetch = networkHooks.originalFetch;
    this.originalXmlHttpRequest = networkHooks.originalXmlHttpRequest;
  }

  private createCorrelation(): BrowserCorrelationFields {
    return {
      request_id: null,
      trace_id: null,
      session_id: this.browserSessionId,
      user_id_hash: null
    };
  }

  private addBreadcrumb(breadcrumb: BrowserBreadcrumb): void {
    if (inBrowserDiagnostic()) return;
    const config = this.config;
    if (config === null || this.eventTransport.debugRejected || !this.shouldCaptureBreadcrumb()) {
      return;
    }

    if (config.breadcrumbsOnErrorOnly !== true && !this.eventTransport.canCaptureDebug("frontend_breadcrumb")) return;
    const protectedBreadcrumb = sanitizeTelemetry(breadcrumb, {
      additionalKeys: config.redactFields,
      exactKeys: config.redactExactFields
    });
    if (!protectedBreadcrumb.ok || protectedBreadcrumb.value === null ||
        Array.isArray(protectedBreadcrumb.value) || typeof protectedBreadcrumb.value !== "object") return;
    breadcrumb = protectedBreadcrumb.value as unknown as BrowserBreadcrumb;

    if (config.breadcrumbsOnErrorOnly !== true) {
      this.enqueueEvent(this.createBreadcrumbEvent(breadcrumb));
      return;
    }

    this.breadcrumbs.push(breadcrumb);
    this.sessionEventCount += 1;
    while (this.breadcrumbs.length > config.maxBreadcrumbs) {
      this.breadcrumbs.shift();
    }
  }

  private consumeBreadcrumbs(): BrowserBreadcrumb[] {
    const breadcrumbs = [...this.breadcrumbs];
    this.breadcrumbs = [];
    return breadcrumbs;
  }

  private captureRouteChange(url?: string | URL | null): void {
    if (this.config?.captureRouteChanges !== true) {
      return;
    }

    const route =
      typeof url === "string"
        ? url
        : url instanceof URL
          ? url.pathname
          : this.getCurrentRoute();

    if (route === null) {
      return;
    }

    this.addBreadcrumb({
      ts: new Date().toISOString(),
      breadcrumb_type: "route_change",
      route,
      data: {
        route
      }
    });
    this.analyticsController.captureRouteChange(route);
  }

  private createBreadcrumbEvent(breadcrumb: BrowserBreadcrumb): EventEnvelope {
    const config = this.config;
    if (config === null) {
      throw new Error("Browser SDK not initialized");
    }

    return this.createSdkEventEnvelope(config, {
      schema_version: SDK_SCHEMA_VERSION,
      event_type: "frontend_breadcrumb",
      ...this.getProjectTokenFields(config),
      sdk_name: SDK_NAME,
      sdk_version: SDK_VERSION,
      service: {
        name: config.service,
        runtime: "browser",
        framework: null,
        environment: config.environment
      },
      occurred_at: breadcrumb.ts,
      correlation: this.createCorrelation(),
      payload: {
        breadcrumb_type: breadcrumb.breadcrumb_type,
        route: breadcrumb.route ?? this.getCurrentRoute(),
        data: breadcrumb.data
      }
    });
  }

  private emitProbeEvent(
    label: string,
    data: Record<string, unknown>,
    directive: BrowserRemoteProbeDirective
  ): void {
    const config = this.config;
    if (config === null || !this.eventTransport.canCaptureDebug("probe_event")) {
      return;
    }
    this.enqueueEvent(
      this.createSdkEventEnvelope(config, {
        schema_version: SDK_SCHEMA_VERSION,
        event_type: "probe_event",
        ...this.getProjectTokenFields(config),
        sdk_name: SDK_NAME,
        sdk_version: SDK_VERSION,
        service: {
          name: config.service,
          runtime: "browser",
          framework: null,
          environment: config.environment
        },
        occurred_at: new Date().toISOString(),
        correlation: this.createCorrelation(),
        payload: {
          label,
          data,
          activation_id: directive.activationId,
          probe_label_pattern: directive.labelPattern
        }
      }),
      false
    );
  }

  private captureNetworkRequestFailure(breadcrumb: BrowserBreadcrumb): void {
    const config = this.config;
    if (config === null || breadcrumb.breadcrumb_type !== "network_request") {
      return;
    }

    const data = breadcrumb.data;
    const statusCode = typeof data["status_code"] === "number" ? data["status_code"] : 0;
    if (
      !shouldCaptureRequestStatus(
        statusCode,
        this.remoteProbeState.requestFailurePreset,
        this.remoteProbeState.requestCaptureEvents,
        this.remoteProbeState.immediateClientErrorStatuses,
        typeof data["url"] === "string" ? data["url"] : undefined,
        typeof data["method"] === "string" ? data["method"] : undefined,
        this.remoteProbeState.immediateClientErrorPathRules
      )
    ) {
      return;
    }

    if (!this.eventTransport.canCaptureDebug("request_event", undefined, statusCode)) return;
    const rawUrl = typeof data["url"] === "string" && data["url"].length > 0 ? data["url"] : "/";
    const method = typeof data["method"] === "string" && data["method"].length > 0 ? data["method"] : "GET";
    const durationMs = typeof data["duration_ms"] === "number" && Number.isFinite(data["duration_ms"])
      ? data["duration_ms"]
      : 0;
    const requestTarget = this.resolveRequestTarget(rawUrl);

    this.enqueueEvent(
      this.createSdkEventEnvelope(config, {
        schema_version: SDK_SCHEMA_VERSION,
        event_type: "request_event",
        ...this.getProjectTokenFields(config),
        sdk_name: SDK_NAME,
        sdk_version: SDK_VERSION,
        service: {
          name: config.service,
          runtime: "browser",
          framework: null,
          environment: config.environment
        },
        occurred_at: breadcrumb.ts,
        correlation: this.createCorrelation(),
        payload: {
          method,
          path: requestTarget.path,
          query: requestTarget.query,
          headers: {},
          response_status: statusCode,
          duration_ms: durationMs,
          ...(Object.prototype.hasOwnProperty.call(data, "request_body") ? { body: data["request_body"] } : {}),
          ...(typeof data["response_headers"] === "object" && data["response_headers"] !== null
            ? { response_headers: data["response_headers"] as Record<string, unknown> }
            : {}),
          ...(Object.prototype.hasOwnProperty.call(data, "response_body") ? { response_body: data["response_body"] } : {})
        }
      }),
      false
    );
  }

  private resolveRequestTarget(rawUrl: string): { path: string; query: Record<string, string> } {
    const locationSource = getLocationSource();
    const baseHref = typeof locationSource?.href === "string" && locationSource.href.length > 0 ? locationSource.href : undefined;

    try {
      const parsedUrl = baseHref === undefined ? new URL(rawUrl) : new URL(rawUrl, baseHref);
      return {
        path: parsedUrl.pathname || "/",
        query: Object.fromEntries(parsedUrl.searchParams.entries())
      };
    } catch {
      return { path: rawUrl.startsWith("/") ? rawUrl : "/", query: {} };
    }
  }

  private getCurrentRoute(): string | null {
    const locationSource = getLocationSource();
    if (locationSource === null) {
      return null;
    }

    return typeof locationSource.pathname === "string" ? locationSource.pathname : null;
  }

  private enqueueEvent(event: EventEnvelope, countTowardSession = true): void {
    this.admitDebugEvent(event, countTowardSession, true);
  }

  private enqueueAnalyticsEvent(event: BrowserAnalyticsEventEnvelope): void {
    this.eventTransport.enqueueAnalytics(event);
  }

  private enqueueInternalEvent(event: DebugBundleBrowserTransportEvent, countTowardSession = true): void {
    if (event.event_type !== "analytics_event") this.admitDebugEvent(event, countTowardSession, false);
  }

  private admitDebugEvent(event: EventEnvelope, countTowardSession: boolean, applyRules: boolean): void {
    const config = this.config;
    if (config === null || this.eventTransport.debugRejected) { this.evidence.release(event); return; }
    const protectedInput = protectBrowserEvent(event, config.redactFields, config.redactExactFields);
    if (protectedInput === null) { this.evidence.release(event); return; }
    this.protectedEvents.add(protectedInput);
    this.evidence.inheritIdentity(event, protectedInput);
    this.pendingEventOptions.set(protectedInput, { applyRules, countTowardSession, capturedAt: Date.now() });
    // Without an application hook retain the established immediate policy path.
    // Hook-bearing events remain privacy-safe in the same bounded transport queue.
    const resolved = config.beforeSend === undefined ? this.prepareDebugEvent(protectedInput) : protectedInput;
    if (resolved !== null) this.eventTransport.enqueueDebug(resolved, config.beforeSend !== undefined);
  }

  private prepareDebugEvent(event: DebugBundleBrowserTransportEvent): DebugBundleBrowserTransportEvent | null {
    if (event.event_type === "analytics_event") return event;
    const result = this.prepareDebugReplacement(event);
    return this.evidence.reconcile(event, result, this.config, this.remoteProbeState);
  }

  private prepareDebugReplacement(event: EventEnvelope): EventEnvelope | null {
    const options = this.pendingEventOptions.get(event);
    if (options === undefined) return event;
    this.pendingEventOptions.delete(event);
    const config = this.config;
    if (config === null) return null;
    const replacement = config.beforeSend === undefined ? event : applyBrowserBeforeSend(event, config.beforeSend);
    if (replacement === null || this.config !== config) return null;
    // Skip redundant second protectBrowserEvent traversal when beforeSend is absent and input was already protected.
    const protectedResult =
      replacement === event && this.protectedEvents.has(event)
        ? event
        : protectBrowserEvent(replacement, config.redactFields, config.redactExactFields);
    if (protectedResult === null) return null;
    // A valid replacement cannot bypass authoritative level or session policy.
    if (protectedResult.event_type === "log_event" &&
        LOG_LEVEL_ORDER[normalizeLogLevel(protectedResult.payload.level)] < LOG_LEVEL_ORDER[config.logLevel]) return null;
    if (options.countTowardSession && protectedResult.event_type !== "frontend_exception" &&
        !this.shouldCaptureNonExceptionEvent()) return null;
    let resolvedEvent = protectedResult;
    if (options.applyRules) {
      const shieldMatch = matchClientNoiseShield(
        protectedResult,
        this.probeController.clientNoiseShield,
        this.pageUnloading
      );
      if (shieldMatch !== null) {
        this.clientNoiseShieldTracker.record(shieldMatch.shieldKey, shieldMatch.sampleTitle, options.capturedAt);
        this.eventTransport.scheduleDebug();
        return null;
      }
      const result = applyBrowserCaptureRules({ config, event: protectedResult,
        currentRoute: protectedResult.event_type === "frontend_exception" ? protectedResult.payload.route ?? null : null,
        now: new Date(options.capturedAt).toISOString() });
      if (result.breadcrumb !== null) this.addBreadcrumb(result.breadcrumb);
      if (result.event === null || !this.shouldCaptureBySampleRate(result.event)) return null;
      resolvedEvent = result.event;
      const key = buildBrowserSuppressionKey(resolvedEvent);
      if (key !== null && !this.suppressionTracker.shouldCapture(key, options.capturedAt)) {
        this.eventTransport.scheduleDebug();
        return null;
      }
    }
    if (options.countTowardSession && resolvedEvent.event_type !== "frontend_exception") this.sessionEventCount += 1;
    return resolvedEvent;
  }

  private shouldCaptureBySampleRate(event: EventEnvelope): boolean {
    const config = this.config;
    if (config === null) {
      return false;
    }

    if (
      event.event_type === "frontend_exception" ||
      event.event_type === "error_suppressed" ||
      (
        event.event_type === "request_event" &&
        isImmediateRequestIncidentStatus(
          event.payload.response_status,
          this.remoteProbeState.requestFailurePreset,
          this.remoteProbeState.immediateClientErrorStatuses,
          event.payload.path,
          event.payload.method,
          this.remoteProbeState.immediateClientErrorPathRules
        )
      )
    ) {
      return true;
    }

    return config.sampleRate >= 1 || Math.random() <= config.sampleRate;
  }

  private flushViaBeacon(): void {
    this.analyticsController.prepareForUnload();
    this.enqueueSuppressionAggregates();
    this.eventTransport.flushViaBeacon();
  }

  private shouldCaptureNonExceptionEvent(): boolean {
    const config = this.config;
    if (config === null) {
      return false;
    }

    return this.sessionSampledIn && this.sessionEventCount < config.maxEventsPerSession;
  }

  private shouldCaptureBreadcrumb(): boolean {
    return this.shouldCaptureNonExceptionEvent();
  }

  private getProjectTokenFields(config: ActiveConfig): Record<string, string> {
    if (config.projectToken === null) {
      return {};
    }

    return {
      project_token: config.projectToken
    };
  }

  private createSdkEventEnvelope(
    config: ActiveConfig,
    input: Parameters<typeof createEventEnvelope>[0]
  ): EventEnvelope {
    const event = createEventEnvelope(input);
    this.removeEmptyProjectToken(event, config);
    return event;
  }

  private removeEmptyProjectToken(event: EventEnvelope, config: ActiveConfig): void {
    if (config.projectToken !== null) {
      return;
    }

    delete (event as Record<string, unknown>)["project_token"];
  }

  private enqueueSuppressionAggregates(): void {
    const config = this.config;
    if (config === null) {
      return;
    }

    for (const aggregate of this.suppressionTracker.drainAggregates(Date.now())) {
      this.enqueueInternalEvent(createBrowserSuppressionEvent(config, aggregate), false);
    }
    for (const shieldEvent of this.clientNoiseShieldTracker.drainEvents(config)) {
      this.enqueueInternalEvent(shieldEvent, false);
    }
  }

}

export function createDebugBundleBrowserSdk(): DebugBundleBrowserEvidenceSdk {
  return new BrowserSdk();
}

export {
  clearStoredBrowserFlowAttribution,
  createAnalyticsFlowClient,
  readBrowserFlowAttribution
} from "./analytics-flows.js";
export type {
  AnalyticsFlowAttribution,
  AnalyticsFlowClient,
  AnalyticsFlowClientOptions
} from "./analytics-flows.js";
