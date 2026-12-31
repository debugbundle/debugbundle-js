import { webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as browserFixtures from "../../helpers/sdk-browser-fixtures.js";
import {
  mergeAnalyticsAttribution,
  normalizeExternalReferrerDomain,
  resolveStandardAnalyticsAttribution
} from "../../../packages/sdk-browser/src/analytics-attribution.js";
import { isAutomatedAnalyticsBrowser } from "../../../packages/sdk-browser/src/analytics-bot.js";
import { resolveCountryCodeFromTimeZone } from "../../../packages/sdk-browser/src/analytics-country.js";
import {
  installBrowserLifecycleHooks,
  type BrowserLifecycleHookCallbacks
} from "../../../packages/sdk-browser/src/browser-lifecycle-hooks.js";
import type { ActiveConfig, BrowserDeviceInfo } from "../../../packages/sdk-browser/src/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const DESKTOP_CHROME_DEVICE: BrowserDeviceInfo = {
  user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/159.0.0.0 Safari/537.36",
  os: { name: "macOS", version: "10.15.7" },
  browser: { name: "Chrome", version: "159.0.0.0" },
  device_type: "desktop",
  screen: { width: 1440, height: 900 },
  viewport: { width: 1280, height: 800 },
  device_pixel_ratio: 2,
  touch_capable: false,
  language: "en-US",
  connection_type: null,
  color_scheme_preference: null
};

describe("sdk-browser analytics attribution, geo fallback, bot checks, and lifecycle", () => {
  it("maps canonical and legacy IANA timezones to coarse ISO-2 countries and ignores UTC/Etc", () => {
    expect(resolveCountryCodeFromTimeZone("Europe/London")).toBe("GB");
    expect(resolveCountryCodeFromTimeZone("Asia/Shanghai")).toBe("CN");
    expect(resolveCountryCodeFromTimeZone("America/New_York")).toBe("US");
    expect(resolveCountryCodeFromTimeZone("Europe/Malta")).toBe("MT");
    expect(resolveCountryCodeFromTimeZone("Asia/Calcutta")).toBe("IN");
    expect(resolveCountryCodeFromTimeZone("Europe/Kiev")).toBe("UA");
    expect(resolveCountryCodeFromTimeZone("Asia/Saigon")).toBe("VN");
    expect(resolveCountryCodeFromTimeZone("UTC")).toBeNull();
    expect(resolveCountryCodeFromTimeZone("Etc/UTC")).toBeNull();
    expect(resolveCountryCodeFromTimeZone("Etc/GMT+2")).toBeNull();
    expect(resolveCountryCodeFromTimeZone("GMT")).toBeNull();
    expect(resolveCountryCodeFromTimeZone("Not/A_Zone")).toBeNull();
    expect(resolveCountryCodeFromTimeZone(null)).toBeNull();
  });

  it("normalizes external HTTP(S) referrers, strips self-referrals, and preserves cross-subdomain sources", () => {
    expect(
      normalizeExternalReferrerDomain("https://GitHub.com/debugbundle/debugbundle", "https://debugbundle.com/docs/")
    ).toBe("github.com");
    expect(
      normalizeExternalReferrerDomain("https://debugbundle.com/pricing/", "https://debugbundle.com/docs/")
    ).toBeNull();
    expect(
      normalizeExternalReferrerDomain("https://debugbundle.com/", "https://app.debugbundle.com/login")
    ).toBe("debugbundle.com");
    expect(
      normalizeExternalReferrerDomain("chrome-extension://abcdef/popup.html", "https://debugbundle.com/")
    ).toBeNull();
    expect(normalizeExternalReferrerDomain("about:blank", "https://debugbundle.com/")).toBeNull();
  });

  it("persists first-touch external referrer and UTMs across reloads in standard mode and clears on consent withdrawal", async () => {
    const globals = browserFixtures.installBrowserGlobals();
    const sessionValues = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => sessionValues.get(key) ?? null,
      setItem: (key: string, value: string) => {
        sessionValues.set(key, value);
      },
      removeItem: (key: string) => {
        sessionValues.delete(key);
      }
    });
    vi.stubGlobal("crypto", {
      randomUUID: () => "00000000-0000-4000-8000-000000000444",
      subtle: { digest: webcrypto.subtle.digest.bind(webcrypto.subtle) }
    });
    vi.stubGlobal("location", {
      href: "https://debugbundle.com/?utm_source=hn&utm_medium=social&utm_campaign=launch",
      pathname: "/",
      search: "?utm_source=hn&utm_medium=social&utm_campaign=launch"
    });
    globals.documentTarget.referrer = "https://news.ycombinator.com/item?id=1";

    globals.fetchMock.mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({ accepted: 1, rejected: 0, errors: [] })
    });
    const transport1 = vi.fn().mockResolvedValue({ status: 202 });
    const sdk1 = browserFixtures.createDebugBundleBrowserSdk();
    browserFixtures.activeSdks.push(sdk1);
    sdk1.init({
      projectToken: "dbundle_proj_browser",
      service: "debugbundle-site",
      environment: "production",
      flushInterval: 60_000,
      transport: transport1,
      analytics: { enabled: true, privacyMode: "standard" }
    });
    await vi.waitFor(() => expect(sessionValues.size).toBeGreaterThan(0));
    await sdk1.flush();

    const firstEvents = browserFixtures.getAnalyticsEvents(transport1);
    expect(firstEvents[0]?.payload.dimensions).toMatchObject({
      referrer_domain: "news.ycombinator.com",
      utm_source: "hn",
      utm_medium: "social",
      utm_campaign: "launch"
    });

    // Simulate second full-page navigation on same host with no UTMs and self-referrer.
    sdk1.dispose();
    vi.stubGlobal("location", {
      href: "https://debugbundle.com/pricing/",
      pathname: "/pricing/",
      search: ""
    });
    globals.documentTarget.referrer = "https://debugbundle.com/";

    const transport2 = vi.fn().mockResolvedValue({ status: 202 });
    const sdk2 = browserFixtures.createDebugBundleBrowserSdk();
    browserFixtures.activeSdks.push(sdk2);
    sdk2.init({
      projectToken: "dbundle_proj_browser",
      service: "debugbundle-site",
      environment: "production",
      flushInterval: 60_000,
      transport: transport2,
      analytics: { enabled: true, privacyMode: "standard" }
    });
    sdk2.analytics.convert("signup");
    await vi.waitFor(async () => {
      await sdk2.flush();
      const captured = transport2.mock.calls.flatMap((call) =>
        ((call[0] as { events?: browserFixtures.AnalyticsEvent[] }).events ?? []).filter(
          (event) => event.event_type === "analytics_event"
        )
      );
      expect(captured.length).toBeGreaterThanOrEqual(2);
    });

    const secondEvents = transport2.mock.calls.flatMap((call) =>
      ((call[0] as { events?: browserFixtures.AnalyticsEvent[] }).events ?? []).filter(
        (event) => event.event_type === "analytics_event"
      )
    );
    expect(secondEvents.every((event) => event.payload.dimensions.referrer_domain === "news.ycombinator.com")).toBe(true);
    expect(secondEvents.every((event) => event.payload.dimensions.utm_source === "hn")).toBe(true);

    sdk2.analytics.setConsent(false);
    expect(
      Array.from(sessionValues.keys()).filter((key) => key.startsWith("debugbundle.analytics."))
    ).toEqual([]);
  });

  it("merges updated external attribution without wiping previous UTMs unless new UTMs arrive", () => {
    const initial = {
      referrer_domain: "github.com",
      utm_source: "readme",
      utm_medium: "docs",
      utm_campaign: "q4"
    };
    expect(
      mergeAnalyticsAttribution(initial, {
        referrer_domain: null,
        utm_source: null,
        utm_medium: null,
        utm_campaign: null
      })
    ).toEqual(initial);
    expect(
      mergeAnalyticsAttribution(initial, {
        referrer_domain: "www.google.com",
        utm_source: null,
        utm_medium: null,
        utm_campaign: null
      })
    ).toEqual({
      referrer_domain: "www.google.com",
      utm_source: "readme",
      utm_medium: "docs",
      utm_campaign: "q4"
    });
    expect(resolveStandardAnalyticsAttribution("missing-key", initial, Date.now())).toEqual(initial);
  });

  it("emits session_summary once on visibilitychange hidden and re-arms after bfcache pageshow", async () => {
    const { sdk, globals } = browserFixtures.createSdk({
      analytics: { enabled: true }
    });
    await sdk.flush();
    globals.fetchMock.mockClear();
    globals.fetchMock.mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({ accepted: 1, rejected: 0, errors: [] })
    });
    globals.sendBeacon.mockReturnValue(false);

    globals.documentTarget.visibilityState = "hidden";
    globals.documentTarget.dispatch("visibilitychange", {});
    expect(globals.fetchMock).toHaveBeenCalledTimes(1);

    // Subsequent pagehide does not duplicate the already-emitted summary.
    globals.windowTarget.dispatch("pagehide", { persisted: true });
    expect(globals.fetchMock).toHaveBeenCalledTimes(1);

    await browserFixtures.settleAsyncInit();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Restoring from bfcache re-arms session_summary for the next exit.
    globals.windowTarget.dispatch("pageshow", { persisted: true });
    globals.windowTarget.dispatch("pagehide", { persisted: true });
    expect(globals.fetchMock).toHaveBeenCalledTimes(2);
  });

  it("defers initial analytics capture while document.prerendering is true until activation", async () => {
    const globals = browserFixtures.installBrowserGlobals();
    (globals.documentTarget as unknown as { prerendering?: boolean }).prerendering = true;
    const transport = vi.fn().mockResolvedValue({ status: 202 });
    const sdk = browserFixtures.createDebugBundleBrowserSdk();
    browserFixtures.activeSdks.push(sdk);

    sdk.init({
      projectToken: "dbundle_proj_browser",
      service: "debugbundle-site",
      environment: "production",
      flushInterval: 60_000,
      transport,
      analytics: { enabled: true }
    });
    await sdk.flush();
    expect(browserFixtures.getAnalyticsEvents(transport)).toEqual([]);

    // Unloading an unactivated prerender does not emit a session_summary either.
    globals.fetchMock.mockClear();
    globals.windowTarget.dispatch("pagehide", { persisted: false });
    expect(globals.fetchMock).not.toHaveBeenCalled();

    // Activating the prerendered document emits session_start and page_view.
    (globals.documentTarget as unknown as { prerendering?: boolean }).prerendering = false;
    globals.documentTarget.dispatch("prerenderingchange", {});
    await sdk.flush();
    expect(browserFixtures.getAnalyticsEvents(transport).map((e) => e.payload.kind)).toEqual([
      "session_start",
      "page_view"
    ]);
  });

  it("detects deterministic automation globals, headless zero-outer viewport, empty Chrome languages, and modern crawlers without false positives", () => {
    const windowObj: Record<string, unknown> = { innerWidth: 1280, outerWidth: 1280, outerHeight: 800 };
    windowObj["self"] = windowObj;
    windowObj["top"] = windowObj;
    vi.stubGlobal("window", windowObj);
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("navigator", { userAgent: DESKTOP_CHROME_DEVICE.user_agent, languages: ["en-US"] });
    expect(isAutomatedAnalyticsBrowser(DESKTOP_CHROME_DEVICE)).toBe(false);

    // Playwright global
    windowObj["__playwright"] = true;
    expect(isAutomatedAnalyticsBrowser(DESKTOP_CHROME_DEVICE)).toBe(true);
    delete windowObj["__playwright"];

    // ChromeDriver $cdc_ key on document
    vi.stubGlobal("document", { visibilityState: "visible", $cdc_asdjflasutopfhvcZLmcfl_: {} });
    expect(isAutomatedAnalyticsBrowser(DESKTOP_CHROME_DEVICE)).toBe(true);
    vi.stubGlobal("document", { visibilityState: "visible" });

    // Top-level headless zero outer dimensions
    windowObj["outerWidth"] = 0;
    windowObj["outerHeight"] = 0;
    expect(isAutomatedAnalyticsBrowser(DESKTOP_CHROME_DEVICE)).toBe(true);
    // Does not falsely flag iframes where top !== self
    windowObj["top"] = {};
    expect(isAutomatedAnalyticsBrowser(DESKTOP_CHROME_DEVICE)).toBe(false);
    windowObj["top"] = windowObj;
    windowObj["outerWidth"] = 1280;
    windowObj["outerHeight"] = 800;

    // Empty navigator.languages on Chrome UA
    vi.stubGlobal("navigator", { userAgent: DESKTOP_CHROME_DEVICE.user_agent, languages: [] });
    expect(isAutomatedAnalyticsBrowser(DESKTOP_CHROME_DEVICE)).toBe(true);
    vi.stubGlobal("navigator", { userAgent: DESKTOP_CHROME_DEVICE.user_agent, languages: ["zh-CN"] });
    expect(isAutomatedAnalyticsBrowser(DESKTOP_CHROME_DEVICE)).toBe(false);

    // Modern crawler UAs
    for (const ua of [
      "Mozilla/5.0 (compatible; YisouSpider/1.0)",
      "Mozilla/5.0 (compatible; 360Spider)",
      "Mozilla/5.0 (compatible; Firecrawl/1.0)",
      "Mozilla/5.0 (compatible; Diffbot/1.0)",
      "Mozilla/5.0 (compatible; MistralAI-User/1.0)",
      "Mozilla/5.0 (compatible; Google-CloudVertexBot)"
    ]) {
      expect(isAutomatedAnalyticsBrowser({ ...DESKTOP_CHROME_DEVICE, user_agent: ua })).toBe(true);
    }
    // Cubot Android phone must remain human
    expect(
      isAutomatedAnalyticsBrowser({
        ...DESKTOP_CHROME_DEVICE,
        user_agent: "Mozilla/5.0 (Linux; Android 13; CUBOT P80) Chrome/120.0.0.0 Mobile Safari/537.36"
      })
    ).toBe(false);
  });

  it("handles browser lifecycle hook edge branches and swallows callback errors safely", () => {
    const baseConfig = {
      endpoint: "https://api.debugbundle.com/v1/events",
      captureConsoleErrors: false,
      captureConsoleWarnings: false,
      captureNetworkRequests: false,
      captureClicks: true,
      captureResourceErrors: "all"
    } as unknown as ActiveConfig;

    const createCallbacks = (overrides: Partial<BrowserLifecycleHookCallbacks> = {}): BrowserLifecycleHookCallbacks => ({
      getConfig: () => baseConfig,
      getCurrentRoute: () => "/app",
      isPageUnloading: () => false,
      setPageUnloading: vi.fn(),
      canCaptureFrontendException: () => true,
      captureException: vi.fn(),
      addBreadcrumb: vi.fn(),
      captureNetworkRequestFailure: vi.fn(),
      captureRouteChange: vi.fn(),
      recordRageClick: () => false,
      shouldCaptureStructuralActions: () => false,
      shouldCaptureFrictionSignals: () => false,
      captureStructuralAction: vi.fn(),
      captureFrictionClick: vi.fn(),
      captureSessionSummary: vi.fn(),
      resetSessionSummaryCapture: vi.fn(),
      onPrerenderActivated: vi.fn(),
      flushViaBeacon: vi.fn(),
      ...overrides
    });

    // Missing window/document/history sources should safely return empty handles.
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("history", undefined);
    const emptyHandles = installBrowserLifecycleHooks(baseConfig, createCallbacks());
    expect(emptyHandles.registeredListeners).toEqual([]);
    expect(emptyHandles.originalPushState).toBeNull();
    expect(emptyHandles.originalReplaceState).toBeNull();

    // Install full globals to exercise all branch paths and error isolation.
    const windowListeners = new Map<string, (event?: unknown) => void>();
    const documentListeners = new Map<string, (event?: unknown) => void>();
    const docObj: Record<string, unknown> = {
      visibilityState: "visible",
      prerendering: true,
      addEventListener: (type: string, fn: (event?: unknown) => void) => {
        documentListeners.set(type, fn);
      },
      removeEventListener: vi.fn()
    };
    const pushStateSpy = vi.fn();
    const replaceStateSpy = vi.fn();
    const historyObj = { pushState: pushStateSpy, replaceState: replaceStateSpy };
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event?: unknown) => void) => {
        windowListeners.set(type, fn);
      },
      removeEventListener: vi.fn()
    });
    vi.stubGlobal("document", docObj);
    vi.stubGlobal("history", historyObj);

    const addBreadcrumb = vi.fn();
    const recordRageClick = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const captureStructuralAction = vi.fn();
    const captureFrictionClick = vi.fn();
    const resetSessionSummaryCapture = vi.fn();
    const onPrerenderActivated = vi.fn();
    const captureSessionSummary = vi.fn();
    const flushViaBeacon = vi.fn();
    const callbacks = createCallbacks({
      addBreadcrumb,
      recordRageClick,
      shouldCaptureStructuralActions: () => true,
      shouldCaptureFrictionSignals: () => true,
      captureStructuralAction,
      captureFrictionClick,
      resetSessionSummaryCapture,
      onPrerenderActivated,
      captureSessionSummary,
      flushViaBeacon,
      captureRouteChange: () => {
        throw new Error("route boom");
      }
    });

    const handles = installBrowserLifecycleHooks(baseConfig, callbacks);

    // pageshow non-persisted vs persisted
    windowListeners.get("pageshow")?.({ persisted: false });
    expect(resetSessionSummaryCapture).not.toHaveBeenCalled();
    windowListeners.get("pageshow")?.({ persisted: true });
    expect(resetSessionSummaryCapture).toHaveBeenCalledTimes(1);

    // visibilitychange visible (no-op) vs hidden (flushes)
    documentListeners.get("visibilitychange")?.();
    expect(captureSessionSummary).not.toHaveBeenCalled();
    docObj["visibilityState"] = "hidden";
    documentListeners.get("visibilitychange")?.();
    expect(captureSessionSummary).toHaveBeenCalledTimes(1);
    expect(flushViaBeacon).toHaveBeenCalledTimes(1);

    // prerenderingchange still prerendering (no-op) vs activated
    documentListeners.get("prerenderingchange")?.();
    expect(onPrerenderActivated).not.toHaveBeenCalled();
    docObj["prerendering"] = false;
    documentListeners.get("prerenderingchange")?.();
    expect(onPrerenderActivated).toHaveBeenCalledTimes(1);

    // click with rage click, structural action, friction click
    documentListeners.get("click")?.({
      target: { tagName: "BUTTON", id: "submit-btn" }
    });
    expect(addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        breadcrumb_type: "click",
        data: { selector: "button#submit-btn", source: "rage_click" }
      })
    );
    expect(captureStructuralAction).toHaveBeenCalledTimes(1);
    expect(captureFrictionClick).toHaveBeenCalledTimes(1);

    // submit fallback selector ("form")
    documentListeners.get("submit")?.({ target: {} });
    expect(addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        breadcrumb_type: "form_submit",
        data: { form: "form", field_count: 0 }
      })
    );

    // history pushState/replaceState isolate callback errors
    expect(() => {
      historyObj.pushState({}, "", "/next");
    }).not.toThrow();
    expect(() => {
      historyObj.replaceState({}, "", "/replaced");
    }).not.toThrow();
    expect(pushStateSpy).toHaveBeenCalledTimes(1);
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);

    // Verify all listener try/catch error isolation paths and disabled-capture early returns.
    const throwingCallbacks = createCallbacks({
      getConfig: () => null,
      setPageUnloading: () => {
        throw new Error("unload boom");
      },
      canCaptureFrontendException: () => {
        throw new Error("err boom");
      },
      addBreadcrumb: () => {
        throw new Error("crumb boom");
      },
      captureSessionSummary: () => {
        throw new Error("summary boom");
      },
      onPrerenderActivated: () => {
        throw new Error("prerender boom");
      }
    });
    installBrowserLifecycleHooks(baseConfig, throwingCallbacks);
    expect(() => windowListeners.get("pagehide")?.()).not.toThrow();
    expect(() => windowListeners.get("pageshow")?.({ persisted: true })).not.toThrow();
    expect(() => windowListeners.get("error")?.({})).not.toThrow();
    expect(() => windowListeners.get("unhandledrejection")?.({})).not.toThrow();
    expect(() => documentListeners.get("click")?.({ target: { tagName: "DIV" } })).not.toThrow();
    expect(() => documentListeners.get("submit")?.({ target: {} })).not.toThrow();
    expect(() => documentListeners.get("visibilitychange")?.()).not.toThrow();
    expect(() => documentListeners.get("prerenderingchange")?.()).not.toThrow();

    // Also cover disabled exception capture early returns and click throw catch.
    const disabledCallbacks = createCallbacks({
      canCaptureFrontendException: () => false,
      getConfig: () => {
        throw new Error("config boom");
      }
    });
    installBrowserLifecycleHooks(baseConfig, disabledCallbacks);
    expect(() => windowListeners.get("error")?.({})).not.toThrow();
    expect(() => windowListeners.get("unhandledrejection")?.({})).not.toThrow();
    expect(() => documentListeners.get("click")?.({})).not.toThrow();

    // Invoke all cleanup functions cleanly.
    for (const cleanup of handles.registeredListeners) {
      cleanup();
    }
  });
});
