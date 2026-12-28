import { afterEach, describe, expect, it, vi } from "vitest";
import { createDebugBundleBrowserSdk } from "../../../packages/sdk-browser/src/index.js";
import { buildBrowserSuppressionKey } from "../../../packages/sdk-browser/src/event-pipeline.js";
import {
  ClientNoiseShieldTracker,
  LocalRageClickTracker,
  detectBrowserFailureHint,
  matchClientNoiseShield,
  parseClientNoiseShieldConfig
} from "../../../packages/sdk-browser/src/client-noise-shield.js";
import {
  BrowserProbeController,
  matchesProbeLabelPattern,
  normalizeProbeInput
} from "../../../packages/sdk-browser/src/probes.js";
import {
  collectDeviceInfo,
  restoreXmlHttpRequestPrototype
} from "../../../packages/sdk-browser/src/hooks.js";
import {
  DiagnosticCaptureBudget,
  DiagnosticContextPayloadSchema,
  EventEnvelopeSchema,
  EvidenceDeliveryState,
  EvidenceReferenceIdSchema,
  EvidenceReferenceSchema,
  ExceptionEvidenceV1Schema,
  ExecutionContextSchema,
  ResourceObservationSchema,
  ResourceObservationsSchema,
  SanitizedEvidenceUrlSchema,
  classifyCaptureRuleClientFromUserAgent,
  createEventEnvelope,
  fitEventToIngestionWire,
  parseNormalizedStackFrames,
  stripUnsupportedEvidence,
  truncateUtf8,
  utf8ByteLength,
  validateResolvedCapturePolicyPartial,
  withinUtf8Budget,
  withoutOptionalExceptionEvidence
} from "../../../packages/sdk-browser/src/shared-lite.js";
import type { ActiveConfig } from "../../../packages/sdk-browser/src/types.js";
import type { EventEnvelope } from "@debugbundle/shared-types";

describe("sdk-browser host safety, slim runtime, and client noise shield", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("preserves instanceof, static constants, and exact open() arity on XMLHttpRequest", async () => {
    const openCalls: unknown[][] = [];
    class NativeXhr {
      public static readonly UNSENT = 0;
      public static readonly OPENED = 1;
      public static readonly DONE = 4;
      public status = 200;
      private listeners = new Map<string, Set<() => void>>();

      public open(...args: unknown[]): void {
        openCalls.push(args);
      }
      public setRequestHeader(): void {
        throw new Error("InvalidStateError");
      }
      public addEventListener(event: string, fn: () => void): void {
        const set = this.listeners.get(event) ?? new Set();
        set.add(fn);
        this.listeners.set(event, set);
      }
      public removeEventListener(event: string, fn: () => void): void {
        this.listeners.get(event)?.delete(fn);
      }
      public send(): void {
        for (const fn of this.listeners.get("loadend") ?? []) fn();
      }
    }

    vi.stubGlobal("XMLHttpRequest", NativeXhr);
    vi.stubGlobal("location", { href: "https://app.example.com/shop", pathname: "/shop", search: "" });
    vi.stubGlobal("fetch", null);

    const sdk = createDebugBundleBrowserSdk();
    sdk.init({
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      transport: vi.fn().mockResolvedValue({ status: 202 })
    });

    const xhr = new (globalThis.XMLHttpRequest as unknown as typeof NativeXhr)();
    expect(xhr instanceof NativeXhr).toBe(true);
    expect((globalThis.XMLHttpRequest as unknown as typeof NativeXhr).DONE).toBe(4);
    expect((globalThis.XMLHttpRequest as unknown as typeof NativeXhr).UNSENT).toBe(0);

    // 2-arg open must NOT pass explicit undefined for async; throwing setRequestHeader must not break host.
    expect(() => xhr.open("GET", "https://app.example.com/api/items")).not.toThrow();
    expect(openCalls[0]).toEqual(["GET", "https://app.example.com/api/items"]);

    // 5-arg open must pass all 5 arguments untouched.
    xhr.open("POST", "https://app.example.com/api/items", true, "user", "pass");
    expect(openCalls[1]).toEqual(["POST", "https://app.example.com/api/items", true, "user", "pass"]);
    xhr.send();

    sdk.dispose();
    // Prototype restored cleanly after dispose.
    expect(NativeXhr.prototype.open.name).toBe("open");
  });

  it("returns fetch immediately without blocking on slow ReadableStream error bodies and cancels at cap", async () => {
    let readerCancelled = false;
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    let readCount = 0;
    const streamBody = {
      getReader: () => ({
        read: async () => {
          readCount += 1;
          if (readCount === 1) {
            return { done: false, value: new TextEncoder().encode("x".repeat(5_000)) };
          }
          await secondChunkGate;
          return { done: true, value: undefined };
        },
        cancel: async () => {
          readerCancelled = true;
        }
      })
    };

    const rawResponse = {
      status: 500,
      headers: { get: () => "text/plain" },
      clone: () => ({ status: 500, body: streamBody })
    };
    const fetchMock = vi.fn().mockResolvedValue(rawResponse);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("XMLHttpRequest", null);
    vi.stubGlobal("location", { href: "https://app.example.com/", pathname: "/", search: "" });

    const sdk = createDebugBundleBrowserSdk();
    sdk.init({
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      transport: vi.fn().mockResolvedValue({ status: 202 })
    });

    // fetch must resolve immediately without waiting for releaseSecondChunk!
    const res = await globalThis.fetch("https://app.example.com/api/fail");
    expect(res).toBe(rawResponse);

    await new Promise((r) => setTimeout(r, 10));
    expect(readerCancelled).toBe(true);
    releaseSecondChunk();
    sdk.dispose();
  });

  it("applies server-negotiated client_noise_shield with one compact error_suppressed rollup and tags ChunkLoadError", async () => {
    const sent: EventEnvelope[] = [];
    const transport = vi.fn(async (req: { events: unknown[] }) => {
      for (const e of req.events) sent.push(e as EventEnvelope);
      return {
        status: 202,
        body: {
          accepted: req.events.length,
          rejected: 0,
          errors: [],
          client_noise_shield: {
            enabled: true,
            filter_browser_extensions: true,
            filter_opaque_script_errors: true,
            filter_browser_quirks_and_legacy: true,
            filter_bots_and_crawlers: true,
            drop_hidden_resources: true
          }
        }
      };
    });

    const sdk = createDebugBundleBrowserSdk();
    sdk.init({
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      transport
    });

    // First real chunk error triggers ingestion response that activates client_noise_shield.
    const chunkErr = new Error("Loading chunk 42 failed.");
    chunkErr.name = "ChunkLoadError";
    sdk.captureException(chunkErr);
    await sdk.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.context?.["failure_hint"]).toBe("stale_deploy_chunk");

    // Subsequent extension & quirk errors are filtered client-side and rolled up into compact error_suppressed events.
    const extErr = new Error("Extension injected failure");
    extErr.stack = "Error: Extension injected failure\n    at chrome-extension://abcdef/content.js:10:2";
    sdk.captureException(extErr);
    sdk.captureException(extErr);
    sdk.captureException(new Error("ResizeObserver loop completed with undelivered notifications."));
    await sdk.flush();

    const suppressed = sent.filter((e) => e.event_type === "error_suppressed");
    expect(suppressed).toHaveLength(2);
    expect(
      suppressed.map((e) => {
        const p = e.payload as Record<string, unknown>;
        return {
          reason: p["reason"],
          shield_key: p["shield_key"],
          count: p["suppressed_count"]
        };
      })
    ).toEqual(
      expect.arrayContaining([
        { reason: "client_noise_shield", shield_key: "filter_browser_extensions", count: 2 },
        { reason: "client_noise_shield", shield_key: "filter_browser_quirks_and_legacy", count: 1 }
      ])
    );

    sdk.dispose();
  });

  it("separates distinct resource error URLs in buildBrowserSuppressionKey", () => {
    const base = {
      schema_version: "2026-03-01",
      event_id: "00000000-0000-4000-8000-000000000001",
      event_type: "frontend_exception" as const,
      sdk_name: "@debugbundle/sdk-browser",
      sdk_version: "3.6.0",
      service: { name: "web", runtime: "browser", framework: null, environment: "production" },
      occurred_at: "2026-04-01T00:00:00.000Z",
      payload: {
        name: "Error",
        message: "Browser resource load error",
        stack: "Error: Browser resource load error",
        route: "/",
        browser: { name: "Chrome", version: "120" },
        breadcrumbs: [],
        probe_data: { version: 1 as const, items: [] },
        device: null,
        dom_context: null
      }
    };
    const a: EventEnvelope = {
      ...base,
      payload: {
        ...base.payload,
        browser_event: {
          kind: "resource_error",
          message: null,
          file_name: null,
          line_number: null,
          column_number: null,
          target: { tag_name: "script", source_url: "https://cdn.example.com/a.js" },
          opaque: true
        }
      }
    };
    const b: EventEnvelope = {
      ...base,
      payload: {
        ...base.payload,
        browser_event: {
          kind: "resource_error",
          message: null,
          file_name: null,
          line_number: null,
          column_number: null,
          target: { tag_name: "script", source_url: "https://cdn.example.com/b.js" },
          opaque: true
        }
      }
    };
    expect(buildBrowserSuppressionKey(a)).not.toBe(buildBrowserSuppressionKey(b));
  });

  it("covers parseClientNoiseShieldConfig, matchClientNoiseShield, tracker rollups, and rage clicks", () => {
    expect(parseClientNoiseShieldConfig(null)).toBeNull();
    expect(parseClientNoiseShieldConfig([])).toBeNull();
    expect(parseClientNoiseShieldConfig({ client_noise_shield: null })).toBeNull();
    expect(parseClientNoiseShieldConfig({ client_noise_shield: [] })).toBeNull();
    expect(parseClientNoiseShieldConfig({ client_noise_shield: {} })).toEqual({
      enabled: false,
      filter_bots_and_crawlers: false,
      filter_browser_extensions: false,
      filter_opaque_script_errors: false,
      filter_browser_quirks_and_legacy: false,
      drop_hidden_resources: false
    });
    expect(parseClientNoiseShieldConfig({ client_noise_shield: { filter_bots_and_crawlers: true } })?.enabled).toBe(true);
    expect(
      parseClientNoiseShieldConfig({ client_noise_shield: { enabled: false, filter_bots_and_crawlers: true } })?.enabled
    ).toBe(false);

    expect(detectBrowserFailureHint("ChunkLoadError", "boom")).toBe("stale_deploy_chunk");
    expect(detectBrowserFailureHint("TypeError", "Failed to fetch dynamically imported module")).toBe("stale_deploy_chunk");
    expect(detectBrowserFailureHint("TypeError", "Cannot read properties of undefined")).toBeUndefined();

    const makeFrontendException = (overrides: Record<string, unknown> = {}): EventEnvelope =>
      createEventEnvelope({
        schema_version: "2026-03-01",
        event_type: "frontend_exception",
        sdk_name: "@debugbundle/sdk-browser",
        sdk_version: "3.7.2",
        service: { name: "web", runtime: "browser", framework: null, environment: "production" },
        occurred_at: "2026-04-01T00:00:00.000Z",
        payload: {
          name: "Error",
          message: "Real failure",
          stack: "Error: Real failure\n    at src/app.ts:1:1",
          route: "/",
          browser: { name: "Chrome", version: "120" },
          breadcrumbs: [],
          probe_data: { version: 1, items: [] },
          device: null,
          dom_context: null,
          ...overrides
        }
      });

    const allOn = {
      enabled: true,
      filter_bots_and_crawlers: true,
      filter_browser_extensions: true,
      filter_opaque_script_errors: true,
      filter_browser_quirks_and_legacy: true,
      drop_hidden_resources: true
    };

    const logEvt = createEventEnvelope({
      schema_version: "2026-03-01",
      event_type: "log_event",
      sdk_name: "@debugbundle/sdk-browser",
      sdk_version: "3.7.2",
      service: { name: "web", runtime: "browser", framework: null, environment: "production" },
      occurred_at: "2026-04-01T00:00:00.000Z",
      payload: { level: "error", message: "log", attributes: {} }
    });
    expect(matchClientNoiseShield(logEvt, allOn, false)).toBeNull();
    expect(matchClientNoiseShield(makeFrontendException(), null, false)).toBeNull();
    expect(matchClientNoiseShield(makeFrontendException(), { ...allOn, enabled: false }, false)).toBeNull();
    expect(matchClientNoiseShield(makeFrontendException(), allOn, false)).toBeNull();

    // Bots: automated flag and bot UA
    expect(
      matchClientNoiseShield(
        makeFrontendException({ device: { device_type: "desktop", color_scheme_preference: null, automated: true } }),
        allOn,
        false
      )?.shieldKey
    ).toBe("filter_bots_and_crawlers");
    expect(
      matchClientNoiseShield(
        makeFrontendException({ device: { device_type: "desktop", color_scheme_preference: null, user_agent: "Googlebot/2.1" } }),
        allOn,
        false
      )?.shieldKey
    ).toBe("filter_bots_and_crawlers");

    // Extensions via file_name and target.source_url
    expect(
      matchClientNoiseShield(
        makeFrontendException({
          browser_event: { kind: "window_error", file_name: "moz-extension://id/bg.js", opaque: false }
        }),
        allOn,
        false
      )?.shieldKey
    ).toBe("filter_browser_extensions");
    expect(
      matchClientNoiseShield(
        makeFrontendException({
          browser_event: { kind: "resource_error", target: { tag_name: "script", source_url: "safari-web-extension://id/a.js" } }
        }),
        allOn,
        false
      )?.shieldKey
    ).toBe("filter_browser_extensions");

    // Opaque script errors
    expect(
      matchClientNoiseShield(
        makeFrontendException({
          message: "Script error.",
          browser_event: { kind: "window_error", opaque: true }
        }),
        allOn,
        false
      )?.shieldKey
    ).toBe("filter_opaque_script_errors");

    // Quirks: name match and pageUnloading AbortError / aborted message
    expect(
      matchClientNoiseShield(makeFrontendException({ name: "QuotaExceededError", message: "storage full" }), allOn, false)?.shieldKey
    ).toBe("filter_browser_quirks_and_legacy");
    expect(
      matchClientNoiseShield(makeFrontendException({ name: "AbortError", message: "cancelled" }), allOn, true)?.shieldKey
    ).toBe("filter_browser_quirks_and_legacy");
    expect(
      matchClientNoiseShield(makeFrontendException({ name: "DOMException", message: "The user aborted a request" }), allOn, true)?.shieldKey
    ).toBe("filter_browser_quirks_and_legacy");
    expect(
      matchClientNoiseShield(makeFrontendException({ name: "AbortError", message: "cancelled" }), allOn, false)
    ).toBeNull();

    // Hidden resources
    expect(
      matchClientNoiseShield(
        makeFrontendException({
          browser_event: { kind: "resource_error", page: { visibility_state: "hidden" } }
        }),
        allOn,
        false
      )?.shieldKey
    ).toBe("smart_resource_filtering");
    expect(
      matchClientNoiseShield(
        makeFrontendException({
          browser_event: { kind: "resource_error", page: { visibility_state: "visible" } }
        }),
        allOn,
        false
      )
    ).toBeNull();

    // ClientNoiseShieldTracker with null projectToken, deduped key, and reset()
    const tracker = new ClientNoiseShieldTracker();
    tracker.record("filter_bots_and_crawlers", "Error: bot", 10_000);
    tracker.record("filter_bots_and_crawlers", "Error: bot", 15_000);
    const activeCfg = {
      projectToken: null,
      service: "web",
      environment: "production"
    } as unknown as ActiveConfig;
    const drained = tracker.drainEvents(activeCfg);
    expect(drained).toHaveLength(1);
    expect((drained[0] as Record<string, unknown>)["project_token"]).toBeUndefined();
    expect((drained[0]?.payload as Record<string, unknown>)["window_seconds"]).toBe(5);
    // Already emitted key is skipped until reset()
    tracker.record("filter_bots_and_crawlers", "Error: bot", 20_000);
    expect(tracker.drainEvents(activeCfg)).toHaveLength(0);
    tracker.reset();
    tracker.record("filter_bots_and_crawlers", "Error: bot", 25_000);
    expect(tracker.drainEvents({ ...activeCfg, projectToken: "dbundle_proj_1" })).toHaveLength(1);

    // LocalRageClickTracker
    const rage = new LocalRageClickTracker();
    expect(rage.recordClick("button.buy", 10_000)).toBe(false);
    expect(rage.recordClick("button.buy", 10_200)).toBe(false);
    expect(rage.recordClick("button.buy", 10_400)).toBe(true);
    // Cooldown suppresses immediate re-trigger within 2s
    expect(rage.recordClick("button.buy", 10_500)).toBe(false);
    expect(rage.recordClick("button.buy", 10_600)).toBe(false);
    expect(rage.recordClick("button.buy", 10_700)).toBe(false);
    // Switching selector resets window; after cooldown triggers again
    expect(rage.recordClick("button.other", 14_000)).toBe(false);
    expect(rage.recordClick("button.other", 14_100)).toBe(false);
    expect(rage.recordClick("button.other", 14_200)).toBe(true);
    rage.reset();
    expect(rage.recordClick("button.other", 14_300)).toBe(false);
  });

  it("covers probes sessionStorage cache hit, expiry, ETag 304, invalid cache, and helpers", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); }
    });
    vi.stubGlobal("location", { href: "https://app.example.com/p?_debug_probe=tok123&x=1", pathname: "/p", search: "?_debug_probe=tok123&x=1" });
    const replaceState = vi.fn();
    vi.stubGlobal("history", { replaceState });

    const fetchImpl = vi.fn().mockResolvedValue({
      status: 200,
      headers: { get: (name: string) => (name === "etag" ? '"v1"' : null) },
      json: async () => ({
        probes_enabled: true,
        remote_probes_enabled: true,
        active_probes: [],
        capture_policy: { preset: "balanced" },
        client_noise_shield: { enabled: true, filter_bots_and_crawlers: true }
      })
    });

    const observed: Array<{ payload: unknown; valid: boolean | undefined }> = [];
    const activeConfig = {
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      service: "web",
      environment: "production",
      transportMode: "direct",
      requestsAnalyticsConfig: true,
      requestTimeoutMs: 5_000,
      maxProbeLabels: 5,
      maxProbeEntriesPerLabel: 5,
      redactFields: [],
      redactExactFields: [],
      captureRules: [],
      fetchImpl
    } as unknown as ActiveConfig;

    const controller = new BrowserProbeController({
      getConfig: () => activeConfig,
      isDebugRejected: () => false,
      isSessionSampledIn: () => true,
      emitProbeEvent: vi.fn(),
      applyRemoteAnalytics: vi.fn(),
      observeEvidence: (payload, valid) => { observed.push({ payload, valid }); }
    });

    // 1. Trigger token present -> bypasses cache, strips _debug_probe from URL, caches ETag
    await controller.initialize();
    expect(replaceState).toHaveBeenCalledWith({}, "", "/p?x=1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(controller.clientNoiseShield?.filter_bots_and_crawlers).toBe(true);
    expect(observed[0]?.valid).toBe(true);

    // 2. Fresh sessionStorage cache hit -> skips fetchImpl completely
    vi.stubGlobal("location", { href: "https://app.example.com/p", pathname: "/p", search: "" });
    const controller2 = new BrowserProbeController({
      getConfig: () => activeConfig,
      isDebugRejected: () => false,
      isSessionSampledIn: () => true,
      emitProbeEvent: vi.fn(),
      applyRemoteAnalytics: vi.fn(),
      observeEvidence: (payload, valid) => { observed.push({ payload, valid }); }
    });
    await controller2.initialize();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(controller2.clientNoiseShield?.enabled).toBe(true);

    // 2b. Different projectToken on same origin/service/env -> isolated cache entry without raw token in key
    const otherToken = "dbundle_proj_other_secret_token";
    const otherFetch = vi.fn().mockResolvedValue({
      status: 200,
      headers: { get: () => '"v2"' },
      json: async () => ({
        probes_enabled: false,
        remote_probes_enabled: false,
        active_probes: [],
        capture_policy: { preset: "minimal" },
        client_noise_shield: { enabled: false, filter_bots_and_crawlers: false }
      })
    });
    const otherConfig = { ...activeConfig, projectToken: otherToken, fetchImpl: otherFetch } as unknown as ActiveConfig;
    const controllerOther = new BrowserProbeController({
      getConfig: () => otherConfig,
      isDebugRejected: () => false,
      isSessionSampledIn: () => true,
      emitProbeEvent: vi.fn(),
      applyRemoteAnalytics: vi.fn(),
      observeEvidence: vi.fn()
    });
    await controllerOther.initialize();
    expect(otherFetch).toHaveBeenCalledTimes(1);
    expect(controllerOther.clientNoiseShield?.enabled).toBe(false);
    expect(store.size).toBe(2);
    for (const key of store.keys()) {
      expect(key).not.toContain("dbundle_proj_test");
      expect(key).not.toContain(otherToken);
    }
    controllerOther.reset();
    // Remove second key so step 3 inspects the original activeConfig entry
    const [firstKey] = Array.from(store.keys());
    for (const key of Array.from(store.keys())) {
      if (key !== firstKey) store.delete(key);
    }

    // 3. Expired cache with ETag -> sends If-None-Match and handles 304 Not Modified
    const [cacheKey] = Array.from(store.keys());
    const oldEntry = JSON.parse(store.get(cacheKey!)!) as Record<string, unknown>;
    store.set(cacheKey!, JSON.stringify({ ...oldEntry, cachedAt: Date.now() - 10 * 60 * 1_000 }));
    fetchImpl.mockResolvedValueOnce({ status: 304 });
    await controller2.initialize();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const secondInit = fetchImpl.mock.calls[1]?.[1] as { headers: Record<string, string> };
    expect(secondInit.headers["if-none-match"]).toBe('"v1"');

    // 4. Corrupt cache JSON + invalid evidence config status/fields
    store.set(cacheKey!, "{bad-json");
    fetchImpl.mockResolvedValueOnce({
      status: 200,
      headers: { get: () => null },
      json: async () => ({ probes_enabled: "not-bool", active_probes: "not-array" })
    });
    await controller2.initialize();
    expect(observed.at(-1)?.valid).toBe(false);

    // Helper coverage
    expect(normalizeProbeInput("raw")).toEqual({ value: "raw" });
    expect(normalizeProbeInput({ a: 1 })).toEqual({ a: 1 });
    expect(matchesProbeLabelPattern("*", "x.y")).toBe(true);
    expect(matchesProbeLabelPattern("auth.*", "auth")).toBe(true);
    expect(matchesProbeLabelPattern("auth.*", "auth.login")).toBe(true);
    expect(matchesProbeLabelPattern("auth.login", "auth.logout")).toBe(false);
    controller.reset();
    controller2.reset();
  });

  it("covers hooks XHR URL object, non-first-party, error status 0 offline, fetch errors, and device info", async () => {
    class MockXhr {
      public status = 500;
      public headers: Record<string, string> = {};
      private listeners = new Map<string, Set<() => void>>();
      public open(...args: unknown[]): void { void args; }
      public setRequestHeader(k: string, v: string): void { this.headers[k] = v; }
      public addEventListener(e: string, fn: () => void): void {
        const set = this.listeners.get(e) ?? new Set();
        set.add(fn);
        this.listeners.set(e, set);
      }
      public removeEventListener(e: string, fn: () => void): void { this.listeners.get(e)?.delete(fn); }
      public send(): void {
        for (const fn of this.listeners.get("loadend") ?? []) fn();
      }
    }

    const fetchMock = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
      if (url.includes("/sdk/config")) {
        return { status: 200, headers: { get: () => null }, json: async () => ({}) };
      }
      if (url.endsWith("/api/order")) {
        return {
          status: 400,
          headers: { get: (k: string) => (k === "content-length" ? "18" : k === "x-request-id" ? "req-1" : null) },
          clone: () => ({ status: 400, text: async () => '{"error":"bad_req"}' })
        };
      }
      const rejectRaw = (reason: unknown): Promise<never> =>
        new Promise((_resolve, reject) => {
          const invoke: (val: unknown) => void = reject;
          invoke(reason);
        });
      if (url.endsWith("/api/err1")) return rejectRaw("socket closed");
      if (url.endsWith("/api/err2")) return rejectRaw({ message: "dns failure" });
      return rejectRaw(42);
    });

    vi.stubGlobal("XMLHttpRequest", MockXhr);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("location", { href: "https://app.example.com/checkout", pathname: "/checkout", search: "" });
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 Chrome/120.0.0.0",
      onLine: false,
      webdriver: true,
      maxTouchPoints: 2,
      language: "en-US",
      connection: { effectiveType: "4g" }
    });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));

    const sdk = createDebugBundleBrowserSdk();
    sdk.init({
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      transport: vi.fn().mockResolvedValue({ status: 202 })
    });

    // XHR with URL object (first-party 500 -> trace header injected + failure captured)
    const xhr1 = new (globalThis.XMLHttpRequest as unknown as typeof MockXhr)();
    xhr1.open("POST", new URL("https://app.example.com/api/pay"));
    expect(xhr1.headers["X-DebugBundle-Trace-Id"]).toBeDefined();
    xhr1.send();

    // XHR non-first-party with status 0 (network error while offline)
    const xhr2 = new (globalThis.XMLHttpRequest as unknown as typeof MockXhr)();
    xhr2.status = 0;
    xhr2.open(undefined, "https://thirdparty.example.org/pixel");
    expect(xhr2.headers["X-DebugBundle-Trace-Id"]).toBeUndefined();
    xhr2.send();

    // Fetch with URL object, POST body, text() fallback, and 3 rejection shapes
    await globalThis.fetch(new URL("https://app.example.com/api/order"), { method: "POST", body: '{"item":1}' });
    await expect(globalThis.fetch("https://app.example.com/api/err1")).rejects.toBe("socket closed");
    await expect(globalThis.fetch("https://app.example.com/api/err2")).rejects.toEqual({ message: "dns failure" });
    await expect(globalThis.fetch("https://app.example.com/api/err3")).rejects.toBe(42);

    const device = collectDeviceInfo();
    expect(device.automated).toBe(true);
    expect(device.color_scheme_preference).toBe("dark");
    expect(device.connection_type).toBe("4g");
    expect(device.touch_capable).toBe(true);

    restoreXmlHttpRequestPrototype(null);
    sdk.dispose();
  });

  it("covers shared-lite schemas, validation failures, evidence budget, stack frames, and UA classifier", () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";
    const validUuid2 = "22222222-2222-4222-8222-222222222222";
    const validUuid3 = "33333333-3333-4333-8333-333333333333";

    // UTF-8 helpers (ASCII, 2-byte, 3-byte, 4-byte surrogate pair, budget overflow)
    expect(utf8ByteLength("aé中😀", 20)).toBe(10);
    expect(utf8ByteLength("aé中😀", 5)).toBeNull();
    expect(withinUtf8Budget("hello", 3)).toBe(false);
    expect(truncateUtf8("aé中😀", 6)).toBe("aé中");

    // EvidenceReferenceIdSchema & EvidenceReferenceSchema
    expect(EvidenceReferenceIdSchema.safeParse("not-a-uuid").success).toBe(false);
    expect(EvidenceReferenceIdSchema.safeParse("11111111-1111-1111-8111-111111111111").success).toBe(false);
    expect(EvidenceReferenceSchema.safeParse({ version: 2, failure_ref: validUuid, scope: { kind: "page", page_id: validUuid } }).success).toBe(false);
    expect(EvidenceReferenceSchema.safeParse({ version: 1, failure_ref: validUuid, scope: { kind: "operation", operation_id: validUuid } }).success).toBe(true);
    expect(EvidenceReferenceSchema.safeParse({ version: 1, failure_ref: validUuid, scope: { kind: "unknown" } }).success).toBe(false);

    // SanitizedEvidenceUrlSchema
    expect(SanitizedEvidenceUrlSchema.safeParse("https://example.com/a.js").success).toBe(true);
    expect(SanitizedEvidenceUrlSchema.safeParse("/static/app.js").success).toBe(true);
    expect(SanitizedEvidenceUrlSchema.safeParse("//example.com/a.js").success).toBe(false);
    expect(SanitizedEvidenceUrlSchema.safeParse("https://example.com/a.js?tok=1").success).toBe(false);
    expect(SanitizedEvidenceUrlSchema.safeParse("javascript:alert(1)").success).toBe(false);
    expect(SanitizedEvidenceUrlSchema.safeParse("https://user:pass@example.com/a.js").success).toBe(false);

    // ResourceObservationSchema & ResourceObservationsSchema
    const timingObs = {
      kind: "timing",
      observed_at: "2026-04-01T00:00:00.000Z",
      source_url: "https://cdn.example.com/app.js",
      availability: "observed",
      response_status: 404,
      duration_ms: 12.5,
      transfer_size_bytes: 0
    };
    const cspObs = {
      kind: "csp",
      observed_at: "2026-04-01T00:00:00.000Z",
      source_url: null,
      effective_directive: "script-src",
      disposition: "enforce",
      document_status_code: 200
    };
    expect(ResourceObservationSchema.safeParse(timingObs).success).toBe(true);
    expect(ResourceObservationSchema.safeParse({ ...timingObs, response_status: 999 }).success).toBe(false);
    expect(ResourceObservationSchema.safeParse({ ...timingObs, availability: "bad" }).success).toBe(false);
    expect(ResourceObservationSchema.safeParse(cspObs).success).toBe(true);
    expect(ResourceObservationSchema.safeParse({ ...cspObs, disposition: "allow" }).success).toBe(false);
    expect(ResourceObservationSchema.safeParse({ kind: "other" }).success).toBe(false);
    expect(ResourceObservationsSchema.safeParse({ version: 1, items: [] }).success).toBe(false);
    expect(ResourceObservationsSchema.safeParse({ version: 1, items: [timingObs, cspObs] }).success).toBe(true);

    // DiagnosticContextPayloadSchema
    const recoveryPayload = {
      version: 1 as const,
      kind: "recovery" as const,
      failure_ref: validUuid,
      scope: { kind: "page" as const, page_id: validUuid2 },
      attempt_id: validUuid3,
      state: "attempt_started" as const,
      operation: "retry",
      status_code: 503,
      duration_ms: 10
    };
    expect(DiagnosticContextPayloadSchema.safeParse(recoveryPayload).success).toBe(true);
    expect(DiagnosticContextPayloadSchema.safeParse({ ...recoveryPayload, state: "bad" }).success).toBe(false);
    expect(DiagnosticContextPayloadSchema.safeParse({ ...recoveryPayload, status_code: 99 }).success).toBe(false);
    expect(DiagnosticContextPayloadSchema.safeParse({ ...recoveryPayload, kind: "unknown" }).success).toBe(false);
    expect(
      DiagnosticContextPayloadSchema.safeParse({
        version: 1,
        kind: "resource_observation",
        failure_ref: validUuid,
        scope: { kind: "operation", operation_id: validUuid2 },
        source_event_id: validUuid3,
        observations: { version: 1, items: [timingObs] }
      }).success
    ).toBe(true);

    // ExecutionContextSchema
    expect(ExecutionContextSchema.safeParse({ version: 1, kind: "request", name: "GET /", elapsed_ms: 5, limit_ms: 100 }).success).toBe(true);
    expect(ExecutionContextSchema.safeParse({ version: 1, kind: "other", name: null, elapsed_ms: 5, limit_ms: null }).success).toBe(false);
    expect(ExecutionContextSchema.safeParse({ version: 1, kind: "job", name: null, elapsed_ms: -1, limit_ms: null }).success).toBe(false);

    // ExceptionEvidenceV1Schema (valid, cycle, unreachable, duplicate ID, missing target, >1 causal)
    const makeNode = (id: number, relationships: Array<{ kind: string; target_id: number }> = []) => ({
      id,
      name: "Error",
      message: "msg",
      stack: null,
      trace_origin: "throw",
      parsing_status: "parsed",
      frames: [{ function: "fn", file: "src/a.ts", line: 1, column: 0, classification: "application" }],
      relationships
    });
    expect(
      ExceptionEvidenceV1Schema.safeParse({
        version: 1,
        runtime: "browser",
        root_id: 0,
        truncated: false,
        unavailable_reason: null,
        nodes: [makeNode(0, [{ kind: "cause", target_id: 1 }]), makeNode(1)]
      }).success
    ).toBe(true);
    expect(
      ExceptionEvidenceV1Schema.safeParse({
        version: 1,
        runtime: "browser",
        root_id: 0,
        truncated: false,
        unavailable_reason: null,
        nodes: [makeNode(0, [{ kind: "cause", target_id: 1 }]), makeNode(1, [{ kind: "cause", target_id: 0 }])]
      }).success
    ).toBe(false);
    expect(
      ExceptionEvidenceV1Schema.safeParse({
        version: 1,
        runtime: "browser",
        root_id: 0,
        truncated: false,
        unavailable_reason: null,
        nodes: [makeNode(0), makeNode(1)]
      }).success
    ).toBe(false);
    expect(
      ExceptionEvidenceV1Schema.safeParse({
        version: 1,
        runtime: "browser",
        root_id: 0,
        truncated: false,
        unavailable_reason: null,
        nodes: [makeNode(0, [{ kind: "cause", target_id: 1 }, { kind: "context", target_id: 2 }]), makeNode(1), makeNode(2)]
      }).success
    ).toBe(false);

    // validateResolvedCapturePolicyPartial
    expect(validateResolvedCapturePolicyPartial(null)).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ preset: "invalid" })).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ capture_logs: "invalid" })).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ capture_request_events: "invalid" })).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ capture_breadcrumbs: "invalid" })).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ capture_probe_events: "invalid" })).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ capture_diagnostic_context: "yes" })).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ immediate_client_error_statuses: [500] })).toBe(false);
    expect(validateResolvedCapturePolicyPartial({ preset: "minimal", immediate_client_error_statuses: [404, 429] })).toBe(true);

    // EventEnvelopeSchema edge cases
    const baseEnv = {
      schema_version: "2026-03-01",
      event_id: validUuid,
      sdk_name: "@debugbundle/sdk-browser",
      sdk_version: "3.7.2",
      service: { name: "web", runtime: "browser", framework: null, environment: "production" },
      occurred_at: "2026-04-01T00:00:00.000Z"
    };
    expect(EventEnvelopeSchema.safeParse({ ...baseEnv, event_type: "diagnostic_context", payload: recoveryPayload }).success).toBe(false);
    expect(
      EventEnvelopeSchema.safeParse({
        ...baseEnv,
        event_type: "diagnostic_context",
        correlation: { session_id: "sess_1" },
        payload: recoveryPayload
      }).success
    ).toBe(true);
    expect(
      EventEnvelopeSchema.safeParse({
        ...baseEnv,
        event_type: "request_event",
        payload: { method: "GET", path: "/", query: {}, headers: {}, response_status: 200, duration_ms: 1 }
      }).success
    ).toBe(true);
    expect(
      EventEnvelopeSchema.safeParse({
        ...baseEnv,
        event_type: "probe_event",
        payload: { label: "auth", data: {}, activation_id: null, probe_label_pattern: "auth.*" }
      }).success
    ).toBe(true);
    expect(
      EventEnvelopeSchema.safeParse({
        ...baseEnv,
        event_type: "backend_exception",
        payload: {
          name: "Error",
          message: "boom",
          stack: "Error: boom",
          execution: { version: 1, kind: "request", name: "GET /", elapsed_ms: 5, limit_ms: null }
        }
      }).success
    ).toBe(true);
    expect(EventEnvelopeSchema.safeParse({ ...baseEnv, event_type: "error_suppressed", payload: { fingerprint: "x", suppressed_count: 1, window_seconds: 1, first_seen: "2026-04-01T00:00:00.000Z", last_seen: "2026-04-01T00:00:00.000Z", reason: "bad" } }).success).toBe(false);

    // EvidenceDeliveryState, stripUnsupportedEvidence, withoutOptionalExceptionEvidence, fitEventToIngestionWire
    const delivery = new EvidenceDeliveryState({ version: 1, features: ["exception_evidence_v1", "recovery_v1"] });
    expect(delivery.supports("exception_evidence_v1")).toBe(true);
    expect(delivery.descriptor.features).toEqual(["exception_evidence_v1", "recovery_v1"]);
    expect(delivery.observe({ version: 1, features: ["invalid"] })).toBe(true);
    expect(delivery.supports("exception_evidence_v1")).toBe(false);

    const diagEvt = createEventEnvelope({
      ...baseEnv,
      event_type: "diagnostic_context",
      correlation: { session_id: "sess_1" },
      payload: recoveryPayload
    });
    expect(stripUnsupportedEvidence(diagEvt, { version: 1, features: [] })).toBeNull();
    expect(stripUnsupportedEvidence(diagEvt, { version: 1, features: ["recovery_v1"] })).toBe(diagEvt);
    expect(withoutOptionalExceptionEvidence(diagEvt)).toBeNull();
    expect(fitEventToIngestionWire(diagEvt)).toBe(diagEvt);

    // DiagnosticCaptureBudget
    const budget = new DiagnosticCaptureBudget();
    expect(budget.retainMetadata("m1", 100)).toBe(true);
    expect(budget.accountedBytes).toBeGreaterThan(0);
    budget.releaseMetadata("m1");
    const ref = { version: 1 as const, failure_ref: validUuid, scope: { kind: "page" as const, page_id: validUuid2 } };
    expect(budget.registerFailure(ref, validUuid3, 1_000)).toBe(true);
    expect(budget.reserve("ev1", recoveryPayload, 100, 1_100)).toBe(true);
    expect(budget.adjust("ev1", 120)).toBe(true);
    expect(budget.replace("ev1", "ev2", recoveryPayload, 130, 1_200)).toBe(true);
    expect(budget.isEligible("ev2", recoveryPayload)).toBe(true);
    budget.release(["ev2"]);
    // Second distinct failureId marks window ambiguous
    expect(budget.registerFailure(ref, validUuid2, 1_300)).toBe(false);
    budget.clear();

    // parseNormalizedStackFrames
    const parsed = parseNormalizedStackFrames(
      [
        "at run (src/app.ts:10:2)",
        "at node_modules/pkg/index.js:5:1",
        "init@https://cdn.example.com/debugbundle-browser.js:1:2",
        "at unparseable-line"
      ].join("\n")
    );
    expect(parsed.status).toBe("partial");
    expect(parsed.frames.map((f) => f.classification)).toEqual(["application", "framework", "sdk"]);
    expect(parseNormalizedStackFrames("no frames here").status).toBe("unparsed");

    // classifyCaptureRuleClientFromUserAgent
    expect(classifyCaptureRuleClientFromUserAgent(null)).toEqual({ client_kind: "unknown" });
    expect(classifyCaptureRuleClientFromUserAgent("Mozilla/5.0 (compatible; Googlebot/2.1)")).toEqual({ client_kind: "bot", bot_family: "Googlebot" });
    expect(classifyCaptureRuleClientFromUserAgent("CustomSpider/1.0")).toEqual({ client_kind: "bot", bot_family: "OtherBot" });
    expect(classifyCaptureRuleClientFromUserAgent("Mozilla/5.0 (Linux; Android 13; Cubot P80)")).toEqual({ client_kind: "human" });
  });
});
