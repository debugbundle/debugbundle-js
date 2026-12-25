import type { EventEnvelope } from "@debugbundle/shared-types";
import { classifyCaptureRuleClientFromUserAgent, createEventEnvelope } from "./shared-lite.js";
import { SDK_NAME, SDK_SCHEMA_VERSION, SDK_VERSION, type ActiveConfig } from "./types.js";

export type ClientNoiseShieldKey =
  | "filter_bots_and_crawlers"
  | "filter_browser_extensions"
  | "filter_opaque_script_errors"
  | "filter_browser_quirks_and_legacy"
  | "smart_resource_filtering";

export interface BrowserClientNoiseShieldConfig {
  enabled: boolean;
  filter_bots_and_crawlers: boolean;
  filter_browser_extensions: boolean;
  filter_opaque_script_errors: boolean;
  filter_browser_quirks_and_legacy: boolean;
  drop_hidden_resources: boolean;
}

export function parseClientNoiseShieldConfig(payload: unknown): BrowserClientNoiseShieldConfig | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const raw = (payload as Record<string, unknown>)["client_noise_shield"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const filterBots = typeof r["filter_bots_and_crawlers"] === "boolean" ? r["filter_bots_and_crawlers"] : false;
  const filterExt = typeof r["filter_browser_extensions"] === "boolean" ? r["filter_browser_extensions"] : false;
  const filterOpaque = typeof r["filter_opaque_script_errors"] === "boolean" ? r["filter_opaque_script_errors"] : false;
  const filterQuirks = typeof r["filter_browser_quirks_and_legacy"] === "boolean" ? r["filter_browser_quirks_and_legacy"] : false;
  const dropHidden = typeof r["drop_hidden_resources"] === "boolean" ? r["drop_hidden_resources"] : false;
  const enabled = typeof r["enabled"] === "boolean"
    ? r["enabled"]
    : filterBots || filterExt || filterOpaque || filterQuirks || dropHidden;
  return {
    enabled,
    filter_bots_and_crawlers: filterBots,
    filter_browser_extensions: filterExt,
    filter_opaque_script_errors: filterOpaque,
    filter_browser_quirks_and_legacy: filterQuirks,
    drop_hidden_resources: dropHidden
  };
}

const EXTENSION_RE = /(?:chrome-extension|moz-extension|safari-extension|safari-web-extension|ms-browser-extension):\/\//i;
const QUIRK_MSG_RE = /ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)|non-error promise rejection captured|the play\(\) request was interrupted|NotAllowedError.*play\(\)|QuotaExceededError/i;
const STALE_CHUNK_RE = /ChunkLoadError|Loading chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

export function detectBrowserFailureHint(name: string, message: string): string | undefined {
  if (STALE_CHUNK_RE.test(name) || STALE_CHUNK_RE.test(message)) {
    return "stale_deploy_chunk";
  }
  return undefined;
}

export function matchClientNoiseShield(
  event: EventEnvelope,
  shield: BrowserClientNoiseShieldConfig | null,
  pageUnloading: boolean
): { shieldKey: ClientNoiseShieldKey; sampleTitle: string } | null {
  if (shield === null || !shield.enabled || event.event_type !== "frontend_exception") {
    return null;
  }
  const payload = event.payload;
  const title = `${payload.name}: ${payload.message}`.slice(0, 150);

  if (shield.filter_bots_and_crawlers) {
    const ua = payload.device?.user_agent ?? null;
    if (payload.device?.automated === true || classifyCaptureRuleClientFromUserAgent(ua).client_kind === "bot") {
      return { shieldKey: "filter_bots_and_crawlers", sampleTitle: title };
    }
  }

  const browserEvent = payload.browser_event;
  if (shield.filter_browser_extensions) {
    const haystacks = [
      payload.stack,
      browserEvent?.file_name ?? "",
      browserEvent?.target?.source_url ?? ""
    ];
    if (haystacks.some((h) => EXTENSION_RE.test(h))) {
      return { shieldKey: "filter_browser_extensions", sampleTitle: title };
    }
  }

  if (shield.filter_opaque_script_errors) {
    const msg = payload.message.trim().toLowerCase();
    if (
      browserEvent?.kind === "window_error" &&
      browserEvent.opaque === true &&
      (msg === "script error." || msg === "script error" || msg === "window error")
    ) {
      return { shieldKey: "filter_opaque_script_errors", sampleTitle: title };
    }
  }

  if (shield.filter_browser_quirks_and_legacy) {
    if (QUIRK_MSG_RE.test(payload.message) || QUIRK_MSG_RE.test(payload.name)) {
      return { shieldKey: "filter_browser_quirks_and_legacy", sampleTitle: title };
    }
    if (pageUnloading && (payload.name === "AbortError" || /aborted/i.test(payload.message))) {
      return { shieldKey: "filter_browser_quirks_and_legacy", sampleTitle: title };
    }
  }

  if (shield.drop_hidden_resources && browserEvent?.kind === "resource_error") {
    const vis = browserEvent.page?.visibility_state;
    if (vis === "hidden" || vis === "prerender" || vis === "unloaded") {
      return { shieldKey: "smart_resource_filtering", sampleTitle: title };
    }
  }

  return null;
}

interface RollupBucket {
  count: number;
  firstSeenMs: number;
  lastSeenMs: number;
  sampleTitle: string;
}

/** Tracks client-side Noise Shield drops and emits at most one compact rollup per shield key per flush. */
export class ClientNoiseShieldTracker {
  private readonly buckets = new Map<ClientNoiseShieldKey, RollupBucket>();
  private emittedKeys = new Set<ClientNoiseShieldKey>();

  public record(shieldKey: ClientNoiseShieldKey, sampleTitle: string, nowMs: number): void {
    const existing = this.buckets.get(shieldKey);
    if (existing !== undefined) {
      existing.count += 1;
      existing.lastSeenMs = nowMs;
      return;
    }
    this.buckets.set(shieldKey, {
      count: 1,
      firstSeenMs: nowMs,
      lastSeenMs: nowMs,
      sampleTitle
    });
  }

  public drainEvents(config: ActiveConfig): EventEnvelope[] {
    const events: EventEnvelope[] = [];
    for (const [shieldKey, bucket] of this.buckets.entries()) {
      if (bucket.count <= 0 || this.emittedKeys.has(shieldKey)) continue;
      this.emittedKeys.add(shieldKey);
      const event = createEventEnvelope({
        schema_version: SDK_SCHEMA_VERSION,
        event_type: "error_suppressed",
        ...(config.projectToken === null ? {} : { project_token: config.projectToken }),
        sdk_name: SDK_NAME,
        sdk_version: SDK_VERSION,
        service: {
          name: config.service,
          runtime: "browser",
          framework: null,
          environment: config.environment
        },
        occurred_at: new Date(bucket.lastSeenMs).toISOString(),
        payload: {
          fingerprint: `cns_${shieldKey}`,
          suppressed_count: bucket.count,
          window_seconds: Math.max(1, Math.round((bucket.lastSeenMs - bucket.firstSeenMs) / 1_000) || 60),
          first_seen: new Date(bucket.firstSeenMs).toISOString(),
          last_seen: new Date(bucket.lastSeenMs).toISOString(),
          reason: "client_noise_shield",
          shield_key: shieldKey,
          sample_title: bucket.sampleTitle.slice(0, 160)
        }
      });
      if (config.projectToken === null) {
        delete (event as Record<string, unknown>)["project_token"];
      }
      events.push(event);
    }
    this.buckets.clear();
    return events;
  }

  public reset(): void {
    this.buckets.clear();
    this.emittedKeys.clear();
  }
}

/** Lightweight local rage-click detector (zero analytics dependency) for breadcrumb enrichment. */
export class LocalRageClickTracker {
  private lastSelector: string | null = null;
  private timestamps: number[] = [];
  private lastEmittedAt = 0;

  public recordClick(selector: string, nowMs: number): boolean {
    if (selector !== this.lastSelector) {
      this.lastSelector = selector;
      this.timestamps = [nowMs];
      return false;
    }
    this.timestamps = this.timestamps.filter((t) => nowMs - t <= 1_000);
    this.timestamps.push(nowMs);
    if (this.timestamps.length >= 3 && nowMs - this.lastEmittedAt > 2_000) {
      this.lastEmittedAt = nowMs;
      this.timestamps = [];
      return true;
    }
    return false;
  }

  public reset(): void {
    this.lastSelector = null;
    this.timestamps = [];
    this.lastEmittedAt = 0;
  }
}
