import { classifyCaptureRuleClientFromUserAgent } from "./bot-classification.js";
import { getDocumentSource, getNavigatorSource, getWindowSource } from "./runtime.js";
import type { BrowserDeviceInfo } from "./types.js";

const WINDOW_AUTOMATION_MARKERS = [
  "__playwright",
  "__pw_manual",
  "__PLAYWRIGHT_ALT_SCREEN__",
  "__puppeteer_evaluation_script__",
  "_phantom",
  "callPhantom",
  "__nightmare",
  "domAutomation",
  "domAutomationController",
  "__webdriver_script_fn",
  "_Selenium_IDE_Recorder",
  "_selenium"
] as const;

const DOCUMENT_AUTOMATION_MARKERS = [
  "__selenium_unwrapped",
  "__webdriver_evaluate",
  "__driver_evaluate",
  "__webdriver_unwrapped",
  "__fxdriver_evaluate",
  "__fxdriver_unwrapped"
] as const;

function hasTruthyOwnProperty(target: unknown, keys: readonly string[]): boolean {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const record = target as Record<string, unknown>;
  for (const key of keys) {
    try {
      if (key in record && Boolean(record[key])) {
        return true;
      }
    } catch {
      // Ignore host proxies that reject property reads.
    }
  }
  return false;
}

function hasChromeDriverDocumentKey(documentSource: unknown): boolean {
  if (documentSource === null || typeof documentSource !== "object") {
    return false;
  }
  try {
    for (const key of Object.keys(documentSource)) {
      if (key.startsWith("$cdc_") || key.startsWith("$wdc_")) {
        return true;
      }
    }
  } catch {
    // Ignore restricted document proxies.
  }
  return false;
}

function hasHeadlessZeroOuterDimensions(
  windowSource: unknown,
  documentSource: unknown
): boolean {
  if (windowSource === null || typeof windowSource !== "object") {
    return false;
  }
  try {
    const win = windowSource as Record<string, unknown>;
    const doc =
      documentSource !== null && typeof documentSource === "object"
        ? (documentSource as Record<string, unknown>)
        : null;
    if (doc?.["prerendering"] === true || doc?.["visibilityState"] === "prerender") {
      return false;
    }
    if ("top" in win && "self" in win && win["top"] !== win["self"]) {
      return false;
    }
    const outerWidth = win["outerWidth"];
    const outerHeight = win["outerHeight"];
    const innerWidth = win["innerWidth"];
    return (
      typeof outerWidth === "number" &&
      typeof outerHeight === "number" &&
      typeof innerWidth === "number" &&
      outerWidth === 0 &&
      outerHeight === 0 &&
      innerWidth > 0
    );
  } catch {
    return false;
  }
}

function hasEmptyChromeLanguages(
  navigatorSource: unknown,
  userAgent: string | null | undefined
): boolean {
  if (
    navigatorSource === null ||
    typeof navigatorSource !== "object" ||
    typeof userAgent !== "string" ||
    !/chrome\//i.test(userAgent)
  ) {
    return false;
  }
  try {
    const languages = (navigatorSource as Record<string, unknown>)["languages"];
    return Array.isArray(languages) && languages.length === 0;
  } catch {
    return false;
  }
}

export function isDocumentPrerendering(): boolean {
  try {
    const doc = getDocumentSource() as Record<string, unknown> | null;
    return doc?.["prerendering"] === true || doc?.["visibilityState"] === "prerender";
  } catch {
    return false;
  }
}

export function isAutomatedAnalyticsBrowser(device: BrowserDeviceInfo | null): boolean {
  if (device !== null) {
    if (device.automated === true) {
      return true;
    }
    if (classifyCaptureRuleClientFromUserAgent(device.user_agent).client_kind === "bot") {
      return true;
    }
  }

  const windowSource = getWindowSource();
  const documentSource = getDocumentSource();
  const navigatorSource = getNavigatorSource();

  if (
    hasTruthyOwnProperty(windowSource, WINDOW_AUTOMATION_MARKERS) ||
    hasTruthyOwnProperty(documentSource, DOCUMENT_AUTOMATION_MARKERS) ||
    hasChromeDriverDocumentKey(documentSource) ||
    hasHeadlessZeroOuterDimensions(windowSource, documentSource) ||
    hasEmptyChromeLanguages(navigatorSource, device?.user_agent ?? navigatorSource?.userAgent ?? null)
  ) {
    return true;
  }

  return false;
}
