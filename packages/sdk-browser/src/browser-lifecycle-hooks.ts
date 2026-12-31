import {
  shouldCaptureBrowserNetworkRequest,
  shouldCaptureFailedBrowserNetworkRequest
} from "./capture-helpers.js";
import { installConsoleHook, installNetworkHook } from "./hooks.js";
import { captureNativeError, captureNativeRejection } from "./native-error-hooks.js";
import { countFormFields, readNativeField, readStructuralTarget } from "./native-fields.js";
import {
  buildSelector,
  getDocumentSource,
  getHistorySource,
  getWindowSource
} from "./runtime.js";
import type {
  ActiveConfig,
  BrowserBreadcrumb,
  BrowserFetch,
  BrowserXmlHttpRequestConstructor,
  CaptureBrowserExceptionContext
} from "./types.js";

export interface BrowserLifecycleHookCallbacks {
  getConfig(): ActiveConfig | null;
  getCurrentRoute(): string | null;
  isPageUnloading(): boolean;
  setPageUnloading(value: boolean): void;
  canCaptureFrontendException(): boolean;
  captureException(error: unknown, context: CaptureBrowserExceptionContext): void;
  addBreadcrumb(breadcrumb: BrowserBreadcrumb): void;
  captureNetworkRequestFailure(breadcrumb: BrowserBreadcrumb): void;
  captureRouteChange(url?: string | URL | null): void;
  recordRageClick(selector: string, nowMs: number): boolean;
  shouldCaptureStructuralActions(): boolean;
  shouldCaptureFrictionSignals(): boolean;
  captureStructuralAction(target: Record<string, unknown>): void;
  captureFrictionClick(target: Record<string, unknown>, targetIdentity: unknown): void;
  captureSessionSummary(): void;
  resetSessionSummaryCapture(): void;
  onPrerenderActivated(): void;
  flushViaBeacon(): void;
}

export interface InstalledBrowserHookHandles {
  registeredListeners: Array<() => void>;
  originalPushState: History["pushState"] | null;
  originalReplaceState: History["replaceState"] | null;
  originalConsoleError: ((...args: unknown[]) => void) | null;
  originalConsoleWarn: ((...args: unknown[]) => void) | null;
  originalFetch: BrowserFetch | null;
  originalXmlHttpRequest: BrowserXmlHttpRequestConstructor | null;
}

export function installBrowserLifecycleHooks(
  config: ActiveConfig,
  callbacks: BrowserLifecycleHookCallbacks
): InstalledBrowserHookHandles {
  const registeredListeners: Array<() => void> = [];
  let originalPushState: History["pushState"] | null = null;
  let originalReplaceState: History["replaceState"] | null = null;

  const windowSource = getWindowSource();
  if (windowSource !== null) {
    const onPageHide = (): void => {
      try {
        callbacks.setPageUnloading(true);
        callbacks.captureSessionSummary();
        callbacks.flushViaBeacon();
      } catch {
        /* Never disrupt host pagehide lifecycle. */
      }
    };
    const onPageShow = (event: unknown): void => {
      try {
        callbacks.setPageUnloading(false);
        if (readNativeField(event, "persisted") === true) {
          callbacks.resetSessionSummaryCapture();
        }
      } catch {
        /* Never disrupt host pageshow lifecycle. */
      }
    };
    const onError = (event: unknown): void => {
      try {
        if (!callbacks.canCaptureFrontendException()) return;
        captureNativeError(event, (error, context) => callbacks.captureException(error, context), {
          pageUnloading: callbacks.isPageUnloading(),
          captureResourceErrors: callbacks.getConfig()?.captureResourceErrors ?? "all",
          onResourceBreadcrumb: (data) => {
            callbacks.addBreadcrumb({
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
        if (!callbacks.canCaptureFrontendException()) return;
        captureNativeRejection(event, (error, context) => callbacks.captureException(error, context));
      } catch {
        /* Never throw inside unhandledrejection listener. */
      }
    };

    windowSource.addEventListener("pagehide", onPageHide);
    windowSource.addEventListener("pageshow", onPageShow);
    windowSource.addEventListener("error", onError, true);
    windowSource.addEventListener("unhandledrejection", onUnhandledRejection);

    registeredListeners.push(() => windowSource.removeEventListener("pagehide", onPageHide));
    registeredListeners.push(() => windowSource.removeEventListener("pageshow", onPageShow));
    registeredListeners.push(() => windowSource.removeEventListener("error", onError, true));
    registeredListeners.push(() => windowSource.removeEventListener("unhandledrejection", onUnhandledRejection));
  }

  const documentSource = getDocumentSource();
  if (documentSource !== null) {
    const onClick = (event: unknown): void => {
      try {
        const captureDebugClick = callbacks.getConfig()?.captureClicks === true;
        const captureAnalyticsAction = callbacks.shouldCaptureStructuralActions();
        const captureAnalyticsFriction = callbacks.shouldCaptureFrictionSignals();
        if (!captureDebugClick && !captureAnalyticsAction && !captureAnalyticsFriction) {
          return;
        }

        const targetIdentity = readNativeField(event, "target");
        const target = readStructuralTarget(targetIdentity);
        if (captureDebugClick) {
          const selector = buildSelector(target);
          if (selector !== null) {
            const nowMs = Date.now();
            callbacks.addBreadcrumb({
              ts: new Date(nowMs).toISOString(),
              breadcrumb_type: "click",
              data: { selector }
            });
            if (callbacks.recordRageClick(selector, nowMs)) {
              callbacks.addBreadcrumb({
                ts: new Date(nowMs).toISOString(),
                breadcrumb_type: "click",
                data: { selector, source: "rage_click" }
              });
            }
          }
        }

        if (captureAnalyticsAction) {
          callbacks.captureStructuralAction(target);
        }
        if (captureAnalyticsFriction) {
          callbacks.captureFrictionClick(target, targetIdentity);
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

        callbacks.addBreadcrumb({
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
          callbacks.captureSessionSummary();
          callbacks.flushViaBeacon();
        }
      } catch {
        /* Never disrupt host visibilitychange handling. */
      }
    };

    const onPrerenderingChange = (): void => {
      try {
        if (documentSource.prerendering !== true) {
          callbacks.onPrerenderActivated();
        }
      } catch {
        /* Never disrupt host prerenderingchange handling. */
      }
    };

    const docEvents = documentSource as unknown as {
      addEventListener(type: string, listener: (e: unknown) => void, options?: boolean | AddEventListenerOptions): void;
      removeEventListener(type: string, listener: (e: unknown) => void, options?: boolean | EventListenerOptions): void;
    };
    docEvents.addEventListener("click", onClick, { passive: true });
    docEvents.addEventListener("submit", onSubmit, { passive: true });
    documentSource.addEventListener("visibilitychange", onVisibilityChange);
    documentSource.addEventListener("prerenderingchange", onPrerenderingChange);

    registeredListeners.push(() => docEvents.removeEventListener("click", onClick));
    registeredListeners.push(() => docEvents.removeEventListener("submit", onSubmit));
    registeredListeners.push(() => documentSource.removeEventListener("visibilitychange", onVisibilityChange));
    registeredListeners.push(() => documentSource.removeEventListener("prerenderingchange", onPrerenderingChange));
  }

  const historySource = getHistorySource();
  if (historySource !== null) {
    originalPushState = historySource.pushState.bind(historySource);
    originalReplaceState = historySource.replaceState.bind(historySource);

    historySource.pushState = (state: unknown, title: string, url?: string | URL | null): void => {
      originalPushState?.(state, title, url);
      try {
        callbacks.captureRouteChange(url);
      } catch {
        /* Never disrupt history.pushState. */
      }
    };

    historySource.replaceState = (state: unknown, title: string, url?: string | URL | null): void => {
      originalReplaceState?.(state, title, url);
      try {
        callbacks.captureRouteChange(url);
      } catch {
        /* Never disrupt history.replaceState. */
      }
    };
  }

  const consoleHooks = installConsoleHook(config, (breadcrumb) => {
    callbacks.addBreadcrumb(breadcrumb);
  });

  const networkHooks = installNetworkHook(
    config,
    (breadcrumb) => {
      callbacks.addBreadcrumb(breadcrumb);
    },
    (breadcrumb) => {
      callbacks.captureNetworkRequestFailure(breadcrumb);
    },
    (url, statusCode, durationMs) =>
      shouldCaptureBrowserNetworkRequest(callbacks.getConfig(), url, statusCode, durationMs),
    (url, durationMs) =>
      shouldCaptureFailedBrowserNetworkRequest(callbacks.getConfig(), url, durationMs),
    () => callbacks.getCurrentRoute()
  );

  return {
    registeredListeners,
    originalPushState,
    originalReplaceState,
    originalConsoleError: consoleHooks.originalConsoleError,
    originalConsoleWarn: consoleHooks.originalConsoleWarn,
    originalFetch: networkHooks.originalFetch,
    originalXmlHttpRequest: networkHooks.originalXmlHttpRequest
  };
}
