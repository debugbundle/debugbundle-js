import { getDocumentSource, getLocationSource, getSessionStorageSource } from "./runtime.js";

const STANDARD_ATTRIBUTION_STORAGE_PREFIX = "debugbundle.analytics.attribution.v1";
const STANDARD_ATTRIBUTION_TIMEOUT_MS = 30 * 60 * 1000;

export interface AnalyticsSessionAttribution {
  referrer_domain: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
}

export const EMPTY_ANALYTICS_ATTRIBUTION: AnalyticsSessionAttribution = {
  referrer_domain: null,
  utm_source: null,
  utm_medium: null,
  utm_campaign: null
};

function normalizeAttributionText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLength) : null;
}

function normalizeHostname(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.+$/, "");
  return host.length > 0 && host.length <= 255 ? host : null;
}

function readCurrentHostname(currentHref: string | null | undefined): string | null {
  if (typeof currentHref !== "string" || currentHref.trim().length === 0) {
    return null;
  }
  try {
    return normalizeHostname(new URL(currentHref).hostname);
  } catch {
    return null;
  }
}

/**
 * Parse external HTTP(S) referrer hostname in lowercase and ignore same-host self-referrals.
 * Cross-subdomain referrers (e.g. debugbundle.com -> app.debugbundle.com) are preserved.
 */
export function normalizeExternalReferrerDomain(
  referrer: string | null | undefined,
  currentHref: string | null | undefined = getLocationSource()?.href ?? null
): string | null {
  if (typeof referrer !== "string" || referrer.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(referrer);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const referrerHost = normalizeHostname(parsed.hostname);
    if (referrerHost === null) {
      return null;
    }
    const currentHost = readCurrentHostname(currentHref);
    if (currentHost !== null && referrerHost === currentHost) {
      return null;
    }
    return referrerHost;
  } catch {
    return null;
  }
}

export function readCurrentAnalyticsAttribution(
  trackReferrers: boolean
): AnalyticsSessionAttribution {
  const locationSource = getLocationSource();
  const params = new URLSearchParams(
    typeof locationSource?.search === "string" ? locationSource.search.replace(/^\?/, "") : ""
  );
  const referrer = trackReferrers
    ? normalizeExternalReferrerDomain(getDocumentSource()?.referrer ?? null, locationSource?.href ?? null)
    : null;
  return {
    referrer_domain: referrer,
    utm_source: normalizeAttributionText(params.get("utm_source"), 128),
    utm_medium: normalizeAttributionText(params.get("utm_medium"), 128),
    utm_campaign: normalizeAttributionText(params.get("utm_campaign"), 128)
  };
}

export function mergeAnalyticsAttribution(
  existing: AnalyticsSessionAttribution | null,
  current: AnalyticsSessionAttribution
): AnalyticsSessionAttribution {
  const base = existing ?? EMPTY_ANALYTICS_ATTRIBUTION;
  const hasCurrentUtm =
    current.utm_source !== null || current.utm_medium !== null || current.utm_campaign !== null;
  return {
    referrer_domain: current.referrer_domain ?? base.referrer_domain,
    utm_source: hasCurrentUtm ? current.utm_source : base.utm_source,
    utm_medium: hasCurrentUtm ? current.utm_medium : base.utm_medium,
    utm_campaign: hasCurrentUtm ? current.utm_campaign : base.utm_campaign
  };
}

export function buildStandardAttributionStorageKey(sessionStorageKey: string): string {
  const suffix = sessionStorageKey.split(".").pop() ?? sessionStorageKey;
  return `${STANDARD_ATTRIBUTION_STORAGE_PREFIX}.${suffix}`;
}

export function resolveStandardAnalyticsAttribution(
  storageKey: string,
  current: AnalyticsSessionAttribution,
  nowMs: number = Date.now()
): AnalyticsSessionAttribution {
  const storage = getSessionStorageSource();
  if (storage === null) {
    return current;
  }

  let stored: AnalyticsSessionAttribution | null = null;
  try {
    const raw = storage.getItem(storageKey);
    if (typeof raw === "string") {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const lastActivityAtMs = record["lastActivityAtMs"];
        if (
          typeof lastActivityAtMs === "number" &&
          Number.isFinite(lastActivityAtMs) &&
          lastActivityAtMs <= nowMs + 60_000 &&
          nowMs - lastActivityAtMs <= STANDARD_ATTRIBUTION_TIMEOUT_MS
        ) {
          stored = {
            referrer_domain: normalizeAttributionText(record["referrer_domain"], 255)?.toLowerCase() ?? null,
            utm_source: normalizeAttributionText(record["utm_source"], 128),
            utm_medium: normalizeAttributionText(record["utm_medium"], 128),
            utm_campaign: normalizeAttributionText(record["utm_campaign"], 128)
          };
        }
      }
    }
  } catch {
    stored = null;
  }

  const merged = mergeAnalyticsAttribution(stored, current);
  try {
    if (
      merged.referrer_domain !== null ||
      merged.utm_source !== null ||
      merged.utm_medium !== null ||
      merged.utm_campaign !== null
    ) {
      storage.setItem(storageKey, JSON.stringify({ ...merged, lastActivityAtMs: nowMs }));
    }
  } catch {
    // Storage access must never affect host application behavior.
  }

  return merged;
}

export function removeStoredAnalyticsAttribution(storageKey: string): void {
  try {
    getSessionStorageSource()?.removeItem(storageKey);
  } catch {
    // Storage access must never affect host application behavior.
  }
}
