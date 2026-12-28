import { sanitizeTelemetry, type JsonValue } from "@debugbundle/redaction";
import { validateResolvedCapturePolicyPartial } from "./shared-lite.js";
import {
  parseClientNoiseShieldConfig,
  type BrowserClientNoiseShieldConfig
} from "./client-noise-shield.js";

import { parseRemoteCaptureRulesPayload } from "./capture-rules.js";
import { createInitialRemoteProbeState } from "./capture-helpers.js";
import {
  deriveSdkConfigEndpoint,
  getHistorySource,
  getLocationSource,
  normalizeUnknownRecord,
  parseIngestionProbeDirectives,
  parseRemoteAnalyticsConfigPayload,
  parseRemoteProbeConfigPayload
} from "./runtime.js";
import { validateBrowserTriggerToken } from "./trigger-token.js";
import { browserEvidenceEndpoint } from "./evidence-controller.js";
import { boundedTransportTimeoutMs } from "./fetch-transport.js";
import { readBoundedBrowserJson } from "./response-json.js";
import type {
  ActiveConfig,
  BrowserProbeBufferItem,
  BrowserRemoteAnalyticsConfig,
  BrowserRemoteProbeDirective,
  BrowserRemoteProbeState
} from "./types.js";

const CONFIG_CACHE_TTL_MS = 5 * 60 * 1_000;

function readCachedConfig(cacheKey: string): { payload: unknown; etag: string | null; cachedAt: number } | null {
  try {
    const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
    if (!storage || typeof storage.getItem !== "function") return null;
    const raw = storage.getItem(cacheKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed["cachedAt"] !== "number" || !Number.isFinite(parsed["cachedAt"])) return null;
    return {
      payload: parsed["payload"],
      etag: typeof parsed["etag"] === "string" ? parsed["etag"] : null,
      cachedAt: parsed["cachedAt"]
    };
  } catch {
    return null;
  }
}

function writeCachedConfig(cacheKey: string, payload: unknown, etag: string | null): void {
  try {
    const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
    if (!storage || typeof storage.setItem !== "function") return;
    storage.setItem(cacheKey, JSON.stringify({ payload, etag, cachedAt: Date.now() }));
  } catch {
    /* Private browsing / quota restrictions must never break config refresh. */
  }
}

function tokenCacheDigest(token: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function configCacheKey(config: ActiveConfig, projectToken: string): string {
  // Never store raw project token in sessionStorage; scope by endpoint + service + env + analytics flag + non-reversible token digest.
  return `debugbundle:sdk_config:${config.endpoint}:${config.service}:${config.environment}:${config.requestsAnalyticsConfig ? "a1" : "a0"}:${tokenCacheDigest(projectToken)}`;
}

/** Legacy config parsing stays permissive. Capability proof additionally
 * requires valid declared policy fields and an HTTP success response. */
function validEvidenceConfig(payload: unknown, status: number): boolean {
  if (status < 200 || status >= 300 || payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  for (const field of ["probes_enabled", "remote_probes_enabled"])
    if (record[field] !== undefined && typeof record[field] !== "boolean") return false;
  if (record["active_probes"] !== undefined && !Array.isArray(record["active_probes"])) return false;
  return record["capture_policy"] == null || validateResolvedCapturePolicyPartial(record["capture_policy"]);
}

interface BrowserProbeControllerHost {
  getConfig(): ActiveConfig | null;
  isDebugRejected(): boolean;
  isSessionSampledIn(): boolean;
  emitProbeEvent(input: {
    label: string;
    data: Record<string, unknown>;
    directive: BrowserRemoteProbeDirective;
  }): void;
  applyRemoteAnalytics(config: BrowserRemoteAnalyticsConfig): void;
  observeEvidence?(payload: unknown, valid?: boolean): void;
}

export class BrowserProbeController {
  private buffers = new Map<string, BrowserProbeBufferItem[]>();
  private remoteState: BrowserRemoteProbeState = createInitialRemoteProbeState();
  private clientNoiseShieldState: BrowserClientNoiseShieldConfig | null = null;
  private pendingTriggerToken: string | null = null;
  private activeTriggerDirective: BrowserRemoteProbeDirective | null = null;
  private configAbort: AbortController | null = null;

  public constructor(private readonly host: BrowserProbeControllerHost) {}

  public get state(): BrowserRemoteProbeState {
    return this.remoteState;
  }

  public get clientNoiseShield(): BrowserClientNoiseShieldConfig | null {
    return this.clientNoiseShieldState;
  }

  public initialize(): Promise<void> {
    this.pendingTriggerToken = consumeTriggerTokenFromLocation();
    return this.refreshRemoteConfig();
  }

  public reset(): void {
    this.configAbort?.abort(); this.configAbort = null;
    this.buffers = new Map<string, BrowserProbeBufferItem[]>();
    this.remoteState = createInitialRemoteProbeState();
    this.clientNoiseShieldState = null;
    this.pendingTriggerToken = null;
    this.activeTriggerDirective = null;
  }

  public capture(label: string, data: unknown): void {
    const config = this.host.getConfig();
    const normalizedLabel = label.trim();
    if (config === null || normalizedLabel.length === 0) {
      return;
    }

    try {
      const protectedData = sanitizeTelemetry(normalizeProbeInput(data), {
        additionalKeys: config.redactFields,
        exactKeys: config.redactExactFields
      });
      if (!protectedData.ok) return;
      const probeData = normalizeUnknownRecord(protectedData.value);
      this.buffer(normalizedLabel, probeData);

      const matchingDirectives = this.getMatchingDirectives(normalizedLabel, Date.now());
      if (!this.host.isSessionSampledIn()) {
        return;
      }
      for (const directive of matchingDirectives) {
        this.host.emitProbeEvent({ label: normalizedLabel, data: probeData, directive });
      }
    } catch {
      return;
    }
  }

  public consumeBufferedData(): { version: 1; items: BrowserProbeBufferItem[] } {
    const items = Array.from(this.buffers.values()).flatMap((buffer) => buffer);
    this.buffers.clear();
    return { version: 1, items };
  }

  public updateFromIngestionResponse(payload: unknown): void {
    const directives = parseIngestionProbeDirectives(payload, Date.now());
    if (directives !== null) {
      this.remoteState = { ...this.remoteState, directives };
    }
    const piggybackedShield = parseClientNoiseShieldConfig(payload);
    if (piggybackedShield !== null) {
      this.clientNoiseShieldState = piggybackedShield;
    }
    this.pruneExpiredDirectives(Date.now());
  }

  private buffer(label: string, data: Record<string, unknown>): void {
    const config = this.host.getConfig();
    if (config === null || this.host.isDebugRejected()) {
      return;
    }
    if (!this.buffers.has(label) && this.buffers.size >= config.maxProbeLabels) {
      return;
    }

    const buffer = this.buffers.get(label) ?? [];
    buffer.push({
      label,
      data,
      timestamp: new Date().toISOString(),
      activation_id: null
    });
    while (buffer.length > config.maxProbeEntriesPerLabel) {
      buffer.shift();
    }
    this.buffers.set(label, buffer);
  }

  private applyRemotePayload(config: ActiveConfig, payload: unknown, status: number): Promise<void> {
    const analyticsConfig = parseRemoteAnalyticsConfigPayload(payload);
    if (analyticsConfig !== null) {
      this.host.applyRemoteAnalytics(analyticsConfig);
    }
    const parsedShield = parseClientNoiseShieldConfig(payload);
    if (parsedShield !== null) {
      this.clientNoiseShieldState = parsedShield;
    }
    const parsed = parseRemoteProbeConfigPayload(payload, Date.now());
    const finish = (): void => {
      if (this.host.getConfig() !== config) return;
      this.host.observeEvidence?.(payload, validEvidenceConfig(payload, status));
      config.captureRules = parseRemoteCaptureRulesPayload(payload);
    };
    if (parsed !== null) {
      this.remoteState = parsed;
      this.pruneExpiredDirectives(Date.now());
      return this.activatePendingTriggerToken().then(finish);
    }
    finish();
    return Promise.resolve();
  }

  private async refreshRemoteConfig(): Promise<void> {
    const config = this.host.getConfig();
    if (config === null || config.fetchImpl === null || config.transportMode !== "direct" || config.projectToken === null) {
      return;
    }
    const cacheKey = configCacheKey(config, config.projectToken);
    const cached = readCachedConfig(cacheKey);
    if (cached !== null && Date.now() - cached.cachedAt < CONFIG_CACHE_TTL_MS && this.pendingTriggerToken === null) {
      await this.applyRemotePayload(config, cached.payload, 200);
      return;
    }
    if (typeof AbortController !== "function") return;
    const controller = new AbortController(); this.configAbort = controller;
    const timeout = setTimeout(() => controller.abort(), boundedTransportTimeoutMs(config.requestTimeoutMs));

    try {
      const response = await config.fetchImpl(browserEvidenceEndpoint(deriveSdkConfigEndpoint(config.endpoint)), {
        method: "GET",
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${config.projectToken}`,
          ...(config.requestsAnalyticsConfig ? { "x-debugbundle-analytics-config": "1" } : {}),
          ...(cached?.etag ? { "if-none-match": cached.etag } : {})
        }
      });
      if (response.status === 304) {
        if (cached !== null) {
          writeCachedConfig(cacheKey, cached.payload, cached.etag);
          await this.applyRemotePayload(config, cached.payload, 200);
        }
        return;
      }
      if (typeof response.json !== "function") {
        return;
      }

      // Custom fetch adapters without native streams retain their established
      // JSON/readiness timing; real HTTP bodies use the bounded reader.
      const payload = response.body === undefined ? await response.json() : await readBoundedBrowserJson(response, controller.signal);
      if (controller.signal.aborted) return;
      if (this.host.getConfig() !== config) return;
      if (payload === undefined) { this.host.observeEvidence?.(undefined); return; }
      if (response.status >= 200 && response.status < 300) {
        const etag = typeof response.headers?.get === "function" ? response.headers.get("etag") : null;
        writeCachedConfig(cacheKey, payload, etag);
      }
      await this.applyRemotePayload(config, payload, response.status);
    } catch {
      return;
    } finally { clearTimeout(timeout); if (this.configAbort === controller) this.configAbort = null; }
  }

  private pruneExpiredDirectives(nowMs: number): void {
    const directives = this.remoteState.directives.filter((directive) => Date.parse(directive.expiresAt) > nowMs);
    if (this.activeTriggerDirective !== null && Date.parse(this.activeTriggerDirective.expiresAt) <= nowMs) {
      this.activeTriggerDirective = null;
    }
    if (directives.length !== this.remoteState.directives.length) {
      this.remoteState = { ...this.remoteState, directives };
    }
  }

  private async activatePendingTriggerToken(): Promise<void> {
    if (this.pendingTriggerToken === null) {
      return;
    }
    const directive = await validateBrowserTriggerToken({
      token: this.pendingTriggerToken,
      triggerTokenKey: this.remoteState.triggerTokenKey,
      nowMs: Date.now()
    });
    this.pendingTriggerToken = null;
    this.activeTriggerDirective = directive;
  }

  private getMatchingDirectives(label: string, nowMs: number): BrowserRemoteProbeDirective[] {
    const config = this.host.getConfig();
    if (config === null || !this.remoteState.probesEnabled || !this.remoteState.remoteProbesEnabled) {
      return [];
    }

    this.pruneExpiredDirectives(nowMs);
    const activeDirectives = this.activeTriggerDirective === null
      ? this.remoteState.directives
      : [...this.remoteState.directives, this.activeTriggerDirective];
    return activeDirectives.filter((directive) => {
      if (directive.service !== "*" && directive.service !== config.service) {
        return false;
      }
      if (directive.environment !== "*" && directive.environment !== config.environment) {
        return false;
      }
      return matchesProbeLabelPattern(directive.labelPattern, label);
    });
  }
}

function consumeTriggerTokenFromLocation(): string | null {
  const locationSource = getLocationSource();
  const search = typeof locationSource?.search === "string" ? locationSource.search : "";
  if (search.length === 0) {
    return null;
  }

  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const token = params.get("_debug_probe");
  if (token === null || token.length === 0) {
    return null;
  }

  params.delete("_debug_probe");
  const cleanedPath = `${locationSource?.pathname ?? ""}${params.toString().length > 0 ? `?${params.toString()}` : ""}`;
  getHistorySource()?.replaceState({}, "", cleanedPath);
  return token;
}

export function normalizeProbeInput(data: unknown): Record<string, JsonValue> {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { value: data as JsonValue };
  }
  return data as Record<string, JsonValue>;
}

export function matchesProbeLabelPattern(pattern: string, label: string): boolean {
  if (pattern === "*") {
    return true;
  }
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -2);
    return label === prefix || label.startsWith(`${prefix}.`);
  }
  return pattern === label;
}
