import { inBrowserDiagnostic } from "./internal-diagnostics.js";
import {
  captureCallerTrace,
  createBrowserTraceId,
  deriveSdkConfigEndpoint,
  detectDeviceType,
  getConsoleSource,
  getFetchSource,
  getMatchMedia,
  getNavigatorSource,
  getScreenSource,
  getWindowSource,
  getXmlHttpRequestConstructor,
  parseBrowserIdentity,
  parseOsIdentity,
  shouldInjectTraceHeader,
  stringifyConsoleArgs
} from "./runtime.js";
import type {
  ActiveConfig,
  BrowserBreadcrumb,
  BrowserDeviceInfo,
  BrowserFetch,
  BrowserFetchInput,
  BrowserFetchInit,
  BrowserFetchResponse,
  BrowserRequestMetadata,
  BrowserXmlHttpRequestConstructor
} from "./types.js";
import { MAX_BODY_CAPTURE_BYTES } from "./types.js";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const INTERESTING_RESPONSE_HEADERS = [
  "content-type",
  "x-debugbundle-trace-id",
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-request-id",
  "www-authenticate",
  "location"
] as const;

function truncateBody(body: string): string {
  if (body.length <= MAX_BODY_CAPTURE_BYTES) return body;
  return body.slice(0, MAX_BODY_CAPTURE_BYTES) + "...[truncated]";
}

function tryParseJsonBody(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function extractResponseHeaders(response: BrowserFetchResponse): Record<string, string> | undefined {
  if (!response.headers || typeof response.headers.get !== "function") return undefined;

  const extracted: Record<string, string> = {};
  for (const name of INTERESTING_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) {
      extracted[name] = value;
    }
  }

  return Object.keys(extracted).length > 0 ? extracted : undefined;
}

const TEXT_DECODER = typeof TextDecoder === "function" ? new TextDecoder() : null;

async function readBoundedClonedBody(cloned: BrowserFetchResponse): Promise<string | undefined> {
  try {
    const body = (cloned as unknown as { body?: { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<unknown> } } }).body;
    if (body && typeof body.getReader === "function" && TEXT_DECODER !== null) {
      const reader = body.getReader();
      let collected = "";
      let totalBytes = 0;
      let truncated = false;
      try {
        while (totalBytes <= MAX_BODY_CAPTURE_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const remaining = MAX_BODY_CAPTURE_BYTES + 1 - totalBytes;
            if (value.byteLength > remaining) {
              collected += TEXT_DECODER.decode(value.subarray(0, remaining), { stream: false });
              totalBytes += remaining;
              truncated = true;
              break;
            }
            collected += TEXT_DECODER.decode(value, { stream: true });
            totalBytes += value.byteLength;
          }
        }
        if (!truncated) {
          collected += TEXT_DECODER.decode();
        }
      } finally {
        try { void reader.cancel().catch(() => undefined); } catch { /* Best-effort reader cancel. */ }
      }
      if (collected.length === 0) return undefined;
      return truncateBody(collected);
    }
    if (typeof cloned.text !== "function") return undefined;
    const text = await cloned.text();
    if (text.length === 0) return undefined;
    return truncateBody(text);
  } catch {
    return undefined;
  }
}

function cloneResponseForAsyncBodyCapture(response: BrowserFetchResponse): BrowserFetchResponse | null {
  if (response.status >= 200 && response.status < 300) return null;
  if (typeof response.clone !== "function") return null;
  try {
    return response.clone();
  } catch {
    return null;
  }
}

function captureLazyCallerSentinel(): { stack?: string } | null {
  try {
    const sentinel: { stack?: string } = {};
    const captureStackTrace = (
      Error as unknown as {
        captureStackTrace?: (target: object, constructorOpt: (...args: never[]) => unknown) => void;
      }
    ).captureStackTrace;
    if (typeof captureStackTrace === "function") {
      captureStackTrace(sentinel, captureLazyCallerSentinel);
      return sentinel;
    }
    return null;
  } catch {
    return null;
  }
}

function formatCallerSentinel(sentinel: { stack?: unknown } | null, skipFrames: number, maxFrames: number): string[] {
  if (sentinel === null) return captureCallerTrace(skipFrames, maxFrames);
  let stack: unknown;
  try {
    stack = sentinel.stack;
  } catch {
    return [];
  }
  if (typeof stack !== "string" || stack.length === 0) return [];
  const lines = stack.split("\n");
  const frames: string[] = [];
  let frameIndex = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^Error:?\s*$/.test(trimmed)) continue;
    if (frameIndex < skipFrames) {
      frameIndex++;
      continue;
    }
    frames.push(trimmed.startsWith("at ") ? trimmed.slice(3) : trimmed);
    if (frames.length >= maxFrames) break;
    frameIndex++;
  }
  return frames;
}

function captureRequestBody(init: BrowserFetchInit & Record<string, unknown>): unknown {
  const method = (typeof init.method === "string" ? init.method : "GET").toUpperCase();
  if (!MUTATING_METHODS.has(method)) return undefined;
  if (typeof init.body !== "string" || init.body.length === 0) return undefined;
  return tryParseJsonBody(truncateBody(init.body));
}

function isRequestInput(input: BrowserFetchInput): input is Request {
  return (
    typeof input === "object" &&
    input !== null &&
    typeof (input as Request).url === "string" &&
    typeof (input as Request).method === "string" &&
    typeof (input as Request).headers === "object"
  );
}

function getFetchInputUrl(input: BrowserFetchInput): string {
  if (typeof input === "string") return input;
  if (typeof URL !== "undefined" && input instanceof URL) return input.href;
  if (isRequestInput(input)) return input.url;

  const href = (input as { href?: unknown }).href;
  return typeof href === "string" ? href : String(input);
}

function getFetchMethod(input: BrowserFetchInput, init: BrowserFetchInit & Record<string, unknown>): string {
  if (typeof init.method === "string") return init.method.toUpperCase();
  if (isRequestInput(input)) return input.method.toUpperCase();
  return "GET";
}

function getRequestInputHeaders(input: BrowserFetchInput): HeadersInit | undefined {
  return isRequestInput(input) ? input.headers : undefined;
}

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> | null {
  if (headers === undefined) return {};

  if (typeof Headers === "function") {
    try {
      const normalized = new Headers(headers);
      const output: Record<string, string> = {};
      normalized.forEach((value, key) => {
        output[key] = value;
      });
      return output;
    } catch {
      return null;
    }
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }

  if (typeof headers === "object" && headers !== null) {
    return { ...(headers as Record<string, string>) };
  }

  return null;
}

function buildForwardedHeaders(
  input: BrowserFetchInput,
  requestHeaders: HeadersInit | undefined,
  traceId: string | null
): HeadersInit | undefined {
  const effectiveHeaders = requestHeaders ?? getRequestInputHeaders(input);
  if (effectiveHeaders === undefined && traceId === null) return undefined;

  const normalizedHeaders = normalizeHeaders(effectiveHeaders);
  if (normalizedHeaders === null) {
    return effectiveHeaders;
  }

  if (traceId !== null) {
    normalizedHeaders["X-DebugBundle-Trace-Id"] = traceId;
  }

  return normalizedHeaders;
}

function buildNetworkBreadcrumbData(
  url: string,
  method: string,
  statusCode: number,
  durationMs: number,
  callerTrace: string[],
  extras: {
    requestMetadata: BrowserRequestMetadata | undefined;
    responseBody: string | undefined;
    requestBody: unknown;
    responseHeaders: Record<string, string> | undefined;
    responseContentLength: number | undefined;
    failureKind?: string;
    failureReason?: string;
    online?: boolean;
  }
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    url,
    method,
    status_code: statusCode,
    duration_ms: durationMs
  };

  if (callerTrace.length > 0) data["caller_trace"] = callerTrace;

  if (extras.responseBody !== undefined) {
    data["response_body"] = tryParseJsonBody(extras.responseBody);
  }
  if (extras.requestBody !== undefined) {
    data["request_body"] = extras.requestBody;
  }
  if (extras.responseHeaders !== undefined) {
    data["response_headers"] = extras.responseHeaders;
  }
  if (extras.responseContentLength !== undefined) {
    data["response_content_length"] = extras.responseContentLength;
  }
  if (extras.failureKind !== undefined) {
    data["failure_kind"] = extras.failureKind;
  }
  if (extras.failureReason !== undefined) {
    data["failure_reason"] = extras.failureReason;
  }
  if (typeof extras.online === "boolean") {
    data["online"] = extras.online;
  }

  const meta = extras.requestMetadata;
  if (meta?.operation !== undefined) data["operation"] = meta.operation;
  if (meta?.initiator !== undefined) data["initiator"] = meta.initiator;
  if (meta?.feature !== undefined) data["feature"] = meta.feature;

  return data;
}

function normalizeNetworkFailureReason(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return truncateBody(error.message.trim());
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return truncateBody(error.trim());
  }

  if (typeof error === "object" && error !== null) {
    const message = (error as Record<string, unknown>)["message"];
    if (typeof message === "string" && message.trim().length > 0) {
      return truncateBody(message.trim());
    }
  }

  return "network failure";
}

interface ConsoleHookInstallResult {
  originalConsoleError: ((...args: unknown[]) => void) | null;
  originalConsoleWarn: ((...args: unknown[]) => void) | null;
}

interface NetworkHookInstallResult {
  originalFetch: BrowserFetch | null;
  originalXmlHttpRequest: BrowserXmlHttpRequestConstructor | null;
}

const xhrRestorers = new WeakMap<BrowserXmlHttpRequestConstructor, () => void>();

export function restoreXmlHttpRequestPrototype(ctor: BrowserXmlHttpRequestConstructor | null): void {
  if (ctor === null) return;
  const restore = xhrRestorers.get(ctor);
  if (restore !== undefined) {
    xhrRestorers.delete(ctor);
    restore();
  }
}

export function installConsoleHook(
  config: ActiveConfig | null,
  addBreadcrumb: (breadcrumb: BrowserBreadcrumb) => void
): ConsoleHookInstallResult {
  const consoleSource = getConsoleSource();
  if (config === null || consoleSource === null || config.captureConsole !== true) {
    return {
      originalConsoleError: null,
      originalConsoleWarn: null
    };
  }

  let originalConsoleError: ((...args: unknown[]) => void) | null = null;
  let originalConsoleWarn: ((...args: unknown[]) => void) | null = null;

  if (typeof consoleSource.error === "function") {
    // Preserve returned Promises so the diagnostic owner can contain rejection.
    originalConsoleError = consoleSource.error.bind(consoleSource);
    consoleSource.error = (...args: unknown[]): void => {
      const result = originalConsoleError?.(...args);
      try {
        if (inBrowserDiagnostic()) return result;
        addBreadcrumb({
          ts: new Date().toISOString(),
          breadcrumb_type: "console_log",
          data: {
            level: "error",
            message: stringifyConsoleArgs(args)
          }
        });
      } catch {
        /* Never disrupt host console.error. */
      }
      return result;
    };
  }

  if (typeof consoleSource.warn === "function") {
    originalConsoleWarn = consoleSource.warn.bind(consoleSource);
    consoleSource.warn = (...args: unknown[]): void => {
      const result = originalConsoleWarn?.(...args);
      try {
        if (inBrowserDiagnostic()) return result;
        addBreadcrumb({
          ts: new Date().toISOString(),
          breadcrumb_type: "console_log",
          data: {
            level: "warning",
            message: stringifyConsoleArgs(args)
          }
        });
      } catch {
        /* Never disrupt host console.warn. */
      }
      return result;
    };
  }

  return {
    originalConsoleError,
    originalConsoleWarn
  };
}

export function installNetworkHook(
  config: ActiveConfig | null,
  addBreadcrumb: (breadcrumb: BrowserBreadcrumb) => void,
  captureRequestFailure: (breadcrumb: BrowserBreadcrumb) => void,
  shouldCaptureNetworkRequest: (url: string, statusCode: number, durationMs: number) => boolean,
  shouldCaptureNetworkFailure: (url: string, durationMs: number) => boolean,
  getCurrentRoute: () => string | null
): NetworkHookInstallResult {
  const fetchSource = getFetchSource();
  const xmlHttpRequestConstructor = getXmlHttpRequestConstructor();
  if (config === null || (fetchSource === null && xmlHttpRequestConstructor === null)) {
    return {
      originalFetch: null,
      originalXmlHttpRequest: null
    };
  }

  const configEndpoint = deriveSdkConfigEndpoint(config.endpoint);

  if (fetchSource !== null) {
    (globalThis as Record<string, unknown>)["fetch"] = async (
      input: BrowserFetchInput,
      init?: BrowserFetchInit
    ): Promise<BrowserFetchResponse> => {
      const requestUrl = getFetchInputUrl(input);
      const isInternalSdkUrl = requestUrl === config.endpoint || requestUrl === configEndpoint;
      const inputInit = (init ?? {}) as BrowserFetchInit & Record<string, unknown>;
      const { debugbundle: requestMetadata, headers: requestHeaders, ...forwardedInit } = inputInit;
      const requestMethod = getFetchMethod(input, inputInit);
      const injectTraceHeader = !isInternalSdkUrl && shouldInjectTraceHeader(requestUrl, config.tracePropagationTargets);
      const traceId = injectTraceHeader ? createBrowserTraceId() : null;
      const callerSentinel = !isInternalSdkUrl && (config.captureNetwork || injectTraceHeader)
        ? captureLazyCallerSentinel()
        : null;
      const startedAt = Date.now();

      // Leave fetch(new Request(...)) untouched when neither trace injection nor custom metadata is needed.
      const invokeFetch = (): Promise<BrowserFetchResponse> => {
        if (init === undefined && traceId === null) {
          return fetchSource(input);
        }
        const forwardedHeaders = buildForwardedHeaders(input, requestHeaders, traceId);
        return fetchSource(input, {
          ...forwardedInit,
          ...(forwardedHeaders === undefined ? {} : { headers: forwardedHeaders })
        });
      };

      let response: BrowserFetchResponse;
      try {
        response = await invokeFetch();
      } catch (error) {
        try {
          const durationMs = Date.now() - startedAt;
          const shouldCaptureFailedNetworkBreadcrumb =
            config.captureNetwork === true &&
            !isInternalSdkUrl &&
            shouldCaptureNetworkFailure(requestUrl, durationMs);

          if (shouldCaptureFailedNetworkBreadcrumb) {
            const nav = getNavigatorSource() as { onLine?: unknown } | null;
            const online = typeof nav?.onLine === "boolean" ? nav.onLine : undefined;
            addBreadcrumb({
              ts: new Date().toISOString(),
              breadcrumb_type: "network_request",
              route: getCurrentRoute(),
              data: buildNetworkBreadcrumbData(
                requestUrl,
                requestMethod,
                0,
                durationMs,
                formatCallerSentinel(callerSentinel, 0, 5),
                {
                  requestMetadata,
                  responseBody: undefined,
                  requestBody: captureRequestBody(inputInit),
                  responseHeaders: undefined,
                  responseContentLength: undefined,
                  failureKind: "network_error",
                  failureReason: normalizeNetworkFailureReason(error),
                  ...(online === undefined ? {} : { online })
                }
              )
            });
          }
        } catch {
          /* Never mask original network error. */
        }

        throw error;
      }

      try {
        const durationMs = Date.now() - startedAt;

        const shouldCaptureNetworkBreadcrumb =
          config.captureNetwork === true &&
          !isInternalSdkUrl &&
          shouldCaptureNetworkRequest(requestUrl, response.status, durationMs);

        if (shouldCaptureNetworkBreadcrumb || (injectTraceHeader && response.status >= 400)) {
          const callerTrace = formatCallerSentinel(callerSentinel, 0, 5);
          const requestBody = captureRequestBody(inputInit);
          const responseHeaders = extractResponseHeaders(response);
          const contentLengthHeader = response.headers?.get("content-length");
          const responseContentLength = contentLengthHeader !== null && contentLengthHeader !== undefined
            ? parseInt(contentLengthHeader, 10)
            : undefined;
          const capturedRoute = getCurrentRoute();
          const capturedTs = new Date().toISOString();
          const clonedForBody = cloneResponseForAsyncBodyCapture(response);

          const emitCaptured = (responseBody: string | undefined): void => {
            try {
              const breadcrumb = {
                ts: capturedTs,
                breadcrumb_type: "network_request",
                route: capturedRoute,
                data: buildNetworkBreadcrumbData(
                  requestUrl,
                  requestMethod,
                  response.status,
                  durationMs,
                  callerTrace,
                  {
                    requestMetadata,
                    responseBody,
                    requestBody,
                    responseHeaders,
                    responseContentLength: Number.isFinite(responseContentLength) ? responseContentLength : undefined
                  }
                )
              } satisfies BrowserBreadcrumb;

              if (shouldCaptureNetworkBreadcrumb) {
                addBreadcrumb(breadcrumb);
              }
              if (injectTraceHeader && response.status >= 400) {
                captureRequestFailure(breadcrumb);
              }
            } catch {
              /* Telemetry recording must never throw. */
            }
          };

          if (clonedForBody !== null) {
            // Stream-read at most MAX_BODY_CAPTURE_BYTES; race against a tiny 5ms cap so
            // buffered small error bodies settle immediately while slow streams never block fetch().
            const bodyPromise = readBoundedClonedBody(clonedForBody);
            const settledEarly = await Promise.race([
              bodyPromise.then((text) => ({ ready: true as const, text }), () => ({ ready: true as const, text: undefined })),
              new Promise<{ ready: false }>((resolve) => {
                setTimeout(() => resolve({ ready: false }), 5);
              })
            ]);
            if (settledEarly.ready) {
              emitCaptured(settledEarly.text);
            } else {
              void bodyPromise.then(emitCaptured, () => emitCaptured(undefined));
            }
          } else {
            emitCaptured(undefined);
          }
        }
      } catch {
        /* Telemetry recording must never disrupt a successful host fetch() call. */
      }

      return response;
    };
  }

  if (xmlHttpRequestConstructor !== null) {
    const activeConfig = config;
    const proto = (xmlHttpRequestConstructor as unknown as { prototype?: Record<string, unknown> }).prototype;
    const captureXmlHttpRequest = (url: string, method: string, statusCode: number, durationMs: number): void => {
      try {
        const isFirstParty = shouldInjectTraceHeader(url, activeConfig.tracePropagationTargets);
        const shouldCaptureNetworkBreadcrumb =
          activeConfig.captureNetwork === true &&
          url !== activeConfig.endpoint &&
          url !== configEndpoint &&
          shouldCaptureNetworkRequest(url, statusCode, durationMs);

        if (shouldCaptureNetworkBreadcrumb || (isFirstParty && statusCode >= 400)) {
          const nav = statusCode === 0 ? (getNavigatorSource() as { onLine?: unknown } | null) : null;
          const online = typeof nav?.onLine === "boolean" ? nav.onLine : undefined;
          const breadcrumb = {
            ts: new Date().toISOString(),
            breadcrumb_type: "network_request",
            route: getCurrentRoute(),
            data: {
              url,
              method,
              status_code: statusCode,
              duration_ms: durationMs,
              ...(online === undefined ? {} : { online })
            }
          } satisfies BrowserBreadcrumb;

          if (shouldCaptureNetworkBreadcrumb) {
            addBreadcrumb(breadcrumb);
          }
          if (isFirstParty && statusCode >= 400) {
            captureRequestFailure(breadcrumb);
          }
        }
      } catch {
        /* Never throw inside XHR loadend callback. */
      }
    };

    // Patch XMLHttpRequest.prototype in place to preserve instanceof, static constants (DONE/OPENED/UNSENT),
    // and all 5 open() arguments without ever passing undefined for async.
    if (proto && typeof proto["open"] === "function" && typeof proto["send"] === "function") {
      const originalOpen = proto["open"] as (...args: unknown[]) => unknown;
      const originalSend = proto["send"] as (...args: unknown[]) => unknown;
      const xhrMeta = new WeakMap<object, { method: string; url: string; startedAt: number; traceInjected: boolean }>();

      const wrappedOpen = function (this: Record<string, unknown>, ...args: unknown[]): unknown {
        const method = typeof args[0] === "string" ? args[0] : "GET";
        const rawUrl = args[1];
        const url = typeof rawUrl === "string" ? rawUrl : rawUrl instanceof URL ? rawUrl.href : "";
        const result = Reflect.apply(originalOpen, this, args);
        try {
          let traceInjected = false;
          if (
            url !== activeConfig.endpoint &&
            url !== configEndpoint &&
            shouldInjectTraceHeader(url, activeConfig.tracePropagationTargets) &&
            typeof this["setRequestHeader"] === "function"
          ) {
            try {
              (this["setRequestHeader"] as (k: string, v: string) => void)("X-DebugBundle-Trace-Id", createBrowserTraceId());
              traceInjected = true;
            } catch {
              /* State/CORS restrictions on setRequestHeader must never throw. */
            }
          }
          xhrMeta.set(this, { method, url, startedAt: 0, traceInjected });
        } catch {
          /* Never disrupt XHR.open(). */
        }
        return result;
      };

      const attachLoadEndListener = (
        xhr: Record<string, unknown>,
        meta: { method: string; url: string; startedAt: number; traceInjected: boolean }
      ): void => {
        const onLoadEnd = (): void => {
          try {
            if (typeof xhr["removeEventListener"] === "function") {
              (xhr["removeEventListener"] as (e: string, fn: () => void) => void)("loadend", onLoadEnd);
            }
            const statusCode = typeof xhr["status"] === "number" ? xhr["status"] : 0;
            const durationMs = Date.now() - meta.startedAt;
            captureXmlHttpRequest(meta.url, meta.method, statusCode, durationMs);
          } catch {
            /* Never throw inside loadend handler. */
          }
        };
        (xhr["addEventListener"] as (e: string, fn: () => void) => void)("loadend", onLoadEnd);
      };

      const wrappedSend = function (this: Record<string, unknown>, ...args: unknown[]): unknown {
        try {
          const meta = xhrMeta.get(this);
          if (meta !== undefined) {
            meta.startedAt = Date.now();
            if (typeof this["addEventListener"] === "function") {
              attachLoadEndListener(this, meta);
            }
          }
        } catch {
          /* Never disrupt XHR.send(). */
        }
        return Reflect.apply(originalSend, this, args);
      };

      proto["open"] = wrappedOpen;
      proto["send"] = wrappedSend;
      xhrRestorers.set(xmlHttpRequestConstructor, (): void => {
        if (proto["open"] === wrappedOpen) proto["open"] = originalOpen;
        if (proto["send"] === wrappedSend) proto["send"] = originalSend;
      });
    }
  }

  return {
    originalFetch: fetchSource,
    originalXmlHttpRequest: xmlHttpRequestConstructor
  };
}

export function collectDeviceInfo(): BrowserDeviceInfo {
  const navigatorObject = getNavigatorSource();
  const screenObject = getScreenSource();
  const windowSource = getWindowSource();
  const userAgent = navigatorObject?.userAgent ?? null;
  const browser = parseBrowserIdentity(userAgent);
  const matchMedia = getMatchMedia();
  const colorSchemePreference =
    matchMedia !== null
      ? matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : null;

  return {
    user_agent: userAgent,
    os: parseOsIdentity(userAgent),
    browser,
    device_type: detectDeviceType(userAgent),
    screen: {
      width: typeof screenObject?.width === "number" ? screenObject.width : 0,
      height: typeof screenObject?.height === "number" ? screenObject.height : 0
    },
    viewport: {
      width: typeof windowSource?.innerWidth === "number"
        ? (windowSource.innerWidth ?? 0)
        : typeof screenObject?.width === "number"
          ? screenObject.width
          : 0,
      height: typeof windowSource?.innerHeight === "number"
        ? (windowSource.innerHeight ?? 0)
        : typeof screenObject?.height === "number"
          ? screenObject.height
          : 0
    },
    device_pixel_ratio:
      typeof windowSource?.devicePixelRatio === "number"
        ? (windowSource.devicePixelRatio ?? null)
        : null,
    touch_capable: typeof navigatorObject?.maxTouchPoints === "number" ? navigatorObject.maxTouchPoints > 0 : null,
    language: navigatorObject?.language ?? null,
    connection_type:
      typeof navigatorObject?.connection === "object" && navigatorObject.connection !== null
        ? typeof navigatorObject.connection.effectiveType === "string"
          ? navigatorObject.connection.effectiveType
          : null
        : null,
    color_scheme_preference: colorSchemePreference,
    ...(navigatorObject?.webdriver === true ? { automated: true } : {})
  };
}
