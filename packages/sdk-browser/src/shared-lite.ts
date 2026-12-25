/**
 * Zero-dependency browser contract, validation, and evidence helpers for `@debugbundle/sdk-browser`.
 * Replaces runtime `zod` schema imports so browser bundles remain minimal and tree-shakeable.
 */
import type {
  DiagnosticContextPayload,
  EventEnvelope,
  EvidenceCapabilities,
  EvidenceFrame,
  EvidenceReference,
  ExceptionEvidenceV1,
  ExecutionContext,
  ResourceObservation,
  ResourceObservations
} from "@debugbundle/shared-types";

export const EVENT_INGESTION_MAX_BODY_BYTES = 256 * 1024;
export const EVENT_ENVELOPE_MAX_WIRE_BYTES = EVENT_INGESTION_MAX_BODY_BYTES - 13;

export const EvidenceCapabilityValues = [
  "exception_evidence_v1",
  "resource_observations_v1",
  "recovery_v1",
  "evidence_provenance_v1"
] as const;

const CAPABILITY_SET = new Set<string>(EvidenceCapabilityValues);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4_VARIANT_RE = /^[89ab]$/i;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DIRECTIVE_RE = /^[a-z-]{1,64}$/;
const EVENT_TYPES = new Set([
  "backend_exception",
  "request_event",
  "log_event",
  "frontend_breadcrumb",
  "frontend_exception",
  "deploy_metadata",
  "error_suppressed",
  "probe_event",
  "diagnostic_context"
]);
const RECOVERY_STATES = new Set([
  "attempt_started",
  "attempt_completed",
  "attempt_failed",
  "recovery_observed",
  "failure_persisted"
]);
const TRACE_ORIGINS = new Set([
  "throw",
  "native_fatal",
  "capture",
  "runtime_reported",
  "unavailable",
  "unknown"
]);
const PARSING_STATUSES = new Set(["parsed", "partial", "unparsed", "unavailable", "truncated"]);
const FRAME_CLASSES = new Set(["application", "framework", "sdk", "unknown"]);
const EDGE_KINDS = new Set(["cause", "context", "aggregate", "suppressed"]);
const EVIDENCE_RUNTIMES = new Set([
  "node",
  "browser",
  "python",
  "php",
  "jvm",
  "go",
  "ruby",
  "dotnet",
  "android",
  "swift",
  "react_native",
  "unknown"
]);
const UNAVAILABLE_REASONS = new Set(["unknown", "unsupported", "unsafe", "budget_exceeded"]);
const TIMING_AVAILABILITY = new Set([
  "observed",
  "unsupported",
  "no_match",
  "withheld",
  "ambiguous",
  "unknown"
]);
const BREADCRUMB_TYPES = new Set([
  "route_change",
  "click",
  "form_submit",
  "console_log",
  "network_request"
]);
const DEVICE_TYPES = new Set(["desktop", "mobile", "tablet", "unknown"]);
const COLOR_SCHEMES = new Set(["light", "dark", "no-preference"]);
const NOISE_SHIELD_KEYS = new Set([
  "filter_bots_and_crawlers",
  "filter_browser_extensions",
  "filter_opaque_script_errors",
  "filter_browser_quirks_and_legacy",
  "smart_resource_filtering",
  "demote_rate_limit_429",
  "threshold_transient_network_and_chunks"
]);

export type ParseResult<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: Array<{ code: string; message: string }> } };

function ok<T>(data: T): ParseResult<T> {
  return { success: true, data };
}

function fail<T>(message: string, code = "invalid_type"): ParseResult<T> {
  return { success: false, error: { issues: [{ code, message }] } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isIsoDatetime(value: unknown): value is string {
  return typeof value === "string" && ISO_DATETIME_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Bounded UTF-8 counting, including replacement of lone surrogates, without host globals. */
export function utf8ByteLength(value: string, maxBytes: number): number | null {
  if (value.length > maxBytes) return null;
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) bytes++;
    else if (code <= 0x7ff) bytes += 2;
    else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index++;
    } else bytes += 3;
    if (bytes > maxBytes) return null;
  }
  return bytes;
}

export function withinUtf8Budget(value: string, maxBytes: number): boolean {
  return utf8ByteLength(value, maxBytes) !== null;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let index = 0;
  while (index < value.length && index < maxBytes) {
    const code = value.charCodeAt(index);
    const next = value.charCodeAt(index + 1);
    const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : pair ? 4 : 3;
    if (bytes + size > maxBytes) break;
    bytes += size;
    index += pair ? 2 : 1;
  }
  return value.slice(0, index);
}

function createUuidV4(): string {
  const cryptoSource = globalThis.crypto;
  if (typeof cryptoSource?.randomUUID === "function") {
    return cryptoSource.randomUUID();
  }
  const bytes = cryptoSource.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createEventEnvelope<T extends Record<string, unknown>>(
  input: T
): EventEnvelope {
  const withId = {
    ...input,
    event_id: typeof input["event_id"] === "string" && input["event_id"].length > 0 ? input["event_id"] : createUuidV4()
  };
  const parsed = EventEnvelopeSchema.safeParse(withId);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? "Invalid event envelope");
  }
  return parsed.data;
}

export const EvidenceReferenceIdSchema = {
  safeParse(value: unknown): ParseResult<string> {
    if (!isUuid(value)) return fail("Invalid UUID");
    if (value[14] !== "4" || !UUID_V4_VARIANT_RE.test(value[19] ?? "")) {
      return fail("Fresh RFC UUID v4 required", "custom");
    }
    return ok(value);
  }
};

function parseEvidenceScope(value: unknown): ParseResult<EvidenceReference["scope"]> {
  if (!isRecord(value)) return fail("Invalid scope");
  if (value["kind"] === "page" && Object.keys(value).length === 2) {
    const id = EvidenceReferenceIdSchema.safeParse(value["page_id"]);
    return id.success ? ok({ kind: "page", page_id: id.data }) : fail("Invalid page_id");
  }
  if (value["kind"] === "operation" && Object.keys(value).length === 2) {
    const id = EvidenceReferenceIdSchema.safeParse(value["operation_id"]);
    return id.success ? ok({ kind: "operation", operation_id: id.data }) : fail("Invalid operation_id");
  }
  return fail("Invalid evidence scope");
}

const EVIDENCE_REF_KEYS = new Set(["version", "failure_ref", "scope"]);
export const EvidenceReferenceSchema = {
  safeParse(value: unknown): ParseResult<EvidenceReference> {
    if (!isRecord(value) || !hasOnlyKeys(value, EVIDENCE_REF_KEYS)) return fail("Invalid evidence_reference");
    if (value["version"] !== 1) return fail("Invalid version");
    const refId = EvidenceReferenceIdSchema.safeParse(value["failure_ref"]);
    if (!refId.success) return fail("Invalid failure_ref");
    const scope = parseEvidenceScope(value["scope"]);
    if (!scope.success) return fail("Invalid scope");
    return ok({ version: 1, failure_ref: refId.data, scope: scope.data });
  }
};

export const SanitizedEvidenceUrlSchema = {
  safeParse(value: unknown): ParseResult<string> {
    if (typeof value !== "string" || value.length === 0 || !withinUtf8Budget(value, 2048)) {
      return fail("Invalid evidence URL");
    }
    if (/[\u0000-\u0020\u007f\\?#]/.test(value) || value.startsWith("//")) {
      return fail("Sanitised HTTP(S) or root-relative resource URL required", "custom");
    }
    if (!value.startsWith("/") && !/^https?:\/\//i.test(value)) {
      return fail("Sanitised HTTP(S) or root-relative resource URL required", "custom");
    }
    try {
      const url = new URL(value, "https://evidence.invalid");
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        return fail("Sanitised HTTP(S) or root-relative resource URL required", "custom");
      }
      return ok(value);
    } catch {
      return fail("Sanitised HTTP(S) or root-relative resource URL required", "custom");
    }
  }
};

const TIMING_KEYS = new Set([
  "kind",
  "observed_at",
  "source_url",
  "availability",
  "response_status",
  "duration_ms",
  "transfer_size_bytes"
]);
const CSP_KEYS = new Set([
  "kind",
  "observed_at",
  "source_url",
  "effective_directive",
  "disposition",
  "document_status_code"
]);

export const ResourceObservationSchema = {
  safeParse(value: unknown): ParseResult<ResourceObservation> {
    if (!isRecord(value)) return fail("Invalid observation");
    if (value["kind"] === "timing") {
      if (!hasOnlyKeys(value, TIMING_KEYS)) return fail("Unexpected timing keys");
      if (!isIsoDatetime(value["observed_at"])) return fail("Invalid observed_at");
      const src = value["source_url"];
      if (src !== null && !SanitizedEvidenceUrlSchema.safeParse(src).success) return fail("Invalid source_url");
      if (typeof value["availability"] !== "string" || !TIMING_AVAILABILITY.has(value["availability"])) {
        return fail("Invalid availability");
      }
      const status = value["response_status"];
      if (status !== null && !isIntInRange(status, 100, 599)) return fail("Invalid response_status");
      const duration = value["duration_ms"];
      if (duration !== null && (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0)) {
        return fail("Invalid duration_ms");
      }
      const transfer = value["transfer_size_bytes"];
      if (transfer !== null && (typeof transfer !== "number" || !Number.isInteger(transfer) || transfer < 0)) {
        return fail("Invalid transfer_size_bytes");
      }
      return ok(value as unknown as ResourceObservation);
    }
    if (value["kind"] === "csp") {
      if (!hasOnlyKeys(value, CSP_KEYS)) return fail("Unexpected csp keys");
      if (!isIsoDatetime(value["observed_at"])) return fail("Invalid observed_at");
      const src = value["source_url"];
      if (src !== null && !SanitizedEvidenceUrlSchema.safeParse(src).success) return fail("Invalid source_url");
      if (typeof value["effective_directive"] !== "string" || !DIRECTIVE_RE.test(value["effective_directive"])) {
        return fail("Invalid effective_directive");
      }
      if (value["disposition"] !== "enforce" && value["disposition"] !== "report") {
        return fail("Invalid disposition");
      }
      const docStatus = value["document_status_code"];
      if (docStatus !== null && !isIntInRange(docStatus, 100, 599)) return fail("Invalid document_status_code");
      return ok(value as unknown as ResourceObservation);
    }
    return fail("Invalid observation kind");
  }
};

const RESOURCE_OBS_WRAPPER_KEYS = new Set(["version", "items"]);
export const ResourceObservationsSchema = {
  safeParse(value: unknown): ParseResult<ResourceObservations> {
    if (!isRecord(value) || !hasOnlyKeys(value, RESOURCE_OBS_WRAPPER_KEYS)) return fail("Invalid resource_observations");
    if (value["version"] !== 1 || !Array.isArray(value["items"])) return fail("Invalid items");
    if (value["items"].length < 1 || value["items"].length > 5) return fail("Invalid items length");
    for (const item of value["items"]) {
      if (!ResourceObservationSchema.safeParse(item).success) return fail("Invalid observation item");
    }
    if (!withinUtf8Budget(JSON.stringify(value), 32 * 1024)) {
      return fail("Resource observations exceed byte budget", "custom");
    }
    return ok(value as unknown as ResourceObservations);
  }
};

const RECOVERY_PAYLOAD_KEYS = new Set([
  "version",
  "kind",
  "failure_ref",
  "scope",
  "attempt_id",
  "state",
  "operation",
  "status_code",
  "duration_ms"
]);
const RESOURCE_PAYLOAD_KEYS = new Set([
  "version",
  "kind",
  "failure_ref",
  "scope",
  "source_event_id",
  "observations"
]);

export const DiagnosticContextPayloadSchema = {
  safeParse(value: unknown): ParseResult<DiagnosticContextPayload> {
    if (!isRecord(value) || value["version"] !== 1) return fail("Invalid diagnostic payload");
    const refId = EvidenceReferenceIdSchema.safeParse(value["failure_ref"]);
    const scope = parseEvidenceScope(value["scope"]);
    if (!refId.success || !scope.success) return fail("Invalid diagnostic reference");

    if (value["kind"] === "recovery") {
      if (!hasOnlyKeys(value, RECOVERY_PAYLOAD_KEYS)) return fail("Unexpected recovery keys");
      if (!EvidenceReferenceIdSchema.safeParse(value["attempt_id"]).success) return fail("Invalid attempt_id");
      if (typeof value["state"] !== "string" || !RECOVERY_STATES.has(value["state"])) return fail("Invalid state");
      if (value["operation"] !== undefined && (typeof value["operation"] !== "string" || !withinUtf8Budget(value["operation"], 64))) {
        return fail("Invalid operation");
      }
      if (value["status_code"] !== undefined && !isIntInRange(value["status_code"], 100, 599)) {
        return fail("Invalid status_code");
      }
      if (value["duration_ms"] !== undefined && (typeof value["duration_ms"] !== "number" || !Number.isFinite(value["duration_ms"]) || value["duration_ms"] < 0)) {
        return fail("Invalid duration_ms");
      }
      return ok(value as unknown as DiagnosticContextPayload);
    }

    if (value["kind"] === "resource_observation") {
      if (!hasOnlyKeys(value, RESOURCE_PAYLOAD_KEYS)) return fail("Unexpected resource_observation keys");
      if (!isUuid(value["source_event_id"])) return fail("Invalid source_event_id");
      const obs = ResourceObservationsSchema.safeParse(value["observations"]);
      if (!obs.success) return obs as unknown as ParseResult<DiagnosticContextPayload>;
      return ok(value as unknown as DiagnosticContextPayload);
    }

    return fail("Invalid diagnostic kind");
  }
};

const EXECUTION_KEYS = new Set(["version", "kind", "name", "elapsed_ms", "limit_ms"]);
export const ExecutionContextSchema = {
  safeParse(value: unknown): ParseResult<ExecutionContext> {
    if (!isRecord(value) || !hasOnlyKeys(value, EXECUTION_KEYS)) return fail("Invalid execution");
    if (value["version"] !== 1) return fail("Invalid version");
    if (value["kind"] !== "request" && value["kind"] !== "command" && value["kind"] !== "job") {
      return fail("Invalid execution kind");
    }
    const name = value["name"];
    if (name !== null && (typeof name !== "string" || !withinUtf8Budget(name, 256))) return fail("Invalid name");
    if (typeof value["elapsed_ms"] !== "number" || !Number.isFinite(value["elapsed_ms"]) || value["elapsed_ms"] < 0) {
      return fail("Invalid elapsed_ms");
    }
    const limit = value["limit_ms"];
    if (limit !== null && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0)) {
      return fail("Invalid limit_ms");
    }
    return ok(value as unknown as ExecutionContext);
  }
};

const FRAME_KEYS = new Set(["function", "file", "line", "column", "classification"]);
const EDGE_KEYS = new Set(["kind", "target_id"]);
const NODE_KEYS = new Set(["id", "name", "message", "stack", "trace_origin", "parsing_status", "frames", "relationships"]);
const GRAPH_KEYS = new Set(["version", "runtime", "root_id", "nodes", "truncated", "unavailable_reason"]);

export const ExceptionEvidenceV1Schema = {
  safeParse(value: unknown): ParseResult<ExceptionEvidenceV1> {
    if (!isRecord(value) || !hasOnlyKeys(value, GRAPH_KEYS)) return fail("Invalid exception_evidence");
    if (value["version"] !== 1) return fail("Invalid version");
    if (typeof value["runtime"] !== "string" || !EVIDENCE_RUNTIMES.has(value["runtime"])) return fail("Invalid runtime");
    if (!isIntInRange(value["root_id"], 0, 7)) return fail("Invalid root_id");
    if (typeof value["truncated"] !== "boolean") return fail("Invalid truncated");
    if (value["unavailable_reason"] !== null && (typeof value["unavailable_reason"] !== "string" || !UNAVAILABLE_REASONS.has(value["unavailable_reason"]))) {
      return fail("Invalid unavailable_reason");
    }
    if (!Array.isArray(value["nodes"]) || value["nodes"].length < 1 || value["nodes"].length > 8) {
      return fail("Invalid nodes");
    }
    const nodeMap = new Map<number, Record<string, unknown>>();
    for (const rawNode of value["nodes"]) {
      if (!isRecord(rawNode) || !hasOnlyKeys(rawNode, NODE_KEYS)) return fail("Invalid node");
      if (!isIntInRange(rawNode["id"], 0, 7)) return fail("Invalid node id");
      if (nodeMap.has(rawNode["id"])) return fail("Exception graph requires unique IDs and an existing root", "custom");
      if (typeof rawNode["name"] !== "string" || !withinUtf8Budget(rawNode["name"], 256)) return fail("Invalid node name");
      if (typeof rawNode["message"] !== "string" || !withinUtf8Budget(rawNode["message"], 2048)) return fail("Invalid node message");
      if (rawNode["stack"] !== null && (typeof rawNode["stack"] !== "string" || !withinUtf8Budget(rawNode["stack"], 16 * 1024))) {
        return fail("Invalid node stack");
      }
      if (typeof rawNode["trace_origin"] !== "string" || !TRACE_ORIGINS.has(rawNode["trace_origin"])) return fail("Invalid trace_origin");
      if (typeof rawNode["parsing_status"] !== "string" || !PARSING_STATUSES.has(rawNode["parsing_status"])) return fail("Invalid parsing_status");
      if (!Array.isArray(rawNode["frames"]) || rawNode["frames"].length > 32) return fail("Invalid frames");
      for (const f of rawNode["frames"]) {
        if (!isRecord(f) || !hasOnlyKeys(f, FRAME_KEYS)) return fail("Invalid frame");
        if (f["function"] !== null && (typeof f["function"] !== "string" || !withinUtf8Budget(f["function"], 256))) return fail("Invalid frame function");
        if (f["file"] !== null && (typeof f["file"] !== "string" || !withinUtf8Budget(f["file"], 2048))) return fail("Invalid frame file");
        if (f["line"] !== null && (typeof f["line"] !== "number" || !Number.isInteger(f["line"]) || f["line"] < 1)) return fail("Invalid frame line");
        if (f["column"] !== null && (typeof f["column"] !== "number" || !Number.isInteger(f["column"]) || f["column"] < 0)) return fail("Invalid frame column");
        if (typeof f["classification"] !== "string" || !FRAME_CLASSES.has(f["classification"])) return fail("Invalid classification");
      }
      if (!Array.isArray(rawNode["relationships"]) || rawNode["relationships"].length > 5) return fail("Invalid relationships");
      nodeMap.set(rawNode["id"], rawNode);
    }
    if (!nodeMap.has(value["root_id"])) return fail("Exception graph requires unique IDs and an existing root", "custom");
    for (const node of nodeMap.values()) {
      const seenEdges = new Set<string>();
      let causal = 0;
      for (const edge of node["relationships"] as unknown[]) {
        if (!isRecord(edge) || !hasOnlyKeys(edge, EDGE_KEYS)) return fail("Invalid edge");
        if (typeof edge["kind"] !== "string" || !EDGE_KINDS.has(edge["kind"]) || !isIntInRange(edge["target_id"], 0, 7)) {
          return fail("Invalid edge");
        }
        const key = `${edge["kind"]}:${edge["target_id"]}`;
        if (!nodeMap.has(edge["target_id"]) || seenEdges.has(key)) {
          return fail("Exception graph contains a missing target or repeated relationship", "custom");
        }
        seenEdges.add(key);
        if (edge["kind"] === "cause" || edge["kind"] === "context") causal++;
      }
      if (causal > 1) return fail("Exception nodes permit only one causal relationship", "custom");
    }
    // Verify reachability and depth <= 4 without cycles
    const rootId = value["root_id"];
    const depths = new Map<number, number>([[rootId, 0]]);
    const queue: number[] = [rootId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const depth = depths.get(current)!;
      const node = nodeMap.get(current)!;
      for (const edge of node["relationships"] as Array<{ target_id: number }>) {
        if (depths.has(edge.target_id)) continue;
        if (depth + 1 > 4) return fail("Exception graph exceeds maximum depth", "custom");
        depths.set(edge.target_id, depth + 1);
        queue.push(edge.target_id);
      }
    }
    if (depths.size !== nodeMap.size) return fail("Exception graph contains unreachable nodes", "custom");
    const color = new Map<number, number>();
    const hasCycle = (id: number): boolean => {
      color.set(id, 1);
      for (const edge of nodeMap.get(id)!["relationships"] as Array<{ target_id: number }>) {
        const c = color.get(edge.target_id) ?? 0;
        if (c === 1 || (c === 0 && hasCycle(edge.target_id))) return true;
      }
      color.set(id, 2);
      return false;
    };
    if (hasCycle(rootId)) return fail("Exception graph must be acyclic", "custom");
    if (!withinUtf8Budget(JSON.stringify(value), 32 * 1024)) {
      return fail("Exception evidence exceeds its total UTF-8 JSON byte budget", "custom");
    }
    return ok(value as unknown as ExceptionEvidenceV1);
  }
};

export function validateResolvedCapturePolicyPartial(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value["preset"] !== undefined && (typeof value["preset"] !== "string" || !["minimal", "balanced", "investigative"].includes(value["preset"]))) return false;
  if (value["capture_logs"] !== undefined && (typeof value["capture_logs"] !== "string" || !["off", "error", "warning", "info"].includes(value["capture_logs"]))) return false;
  if (value["capture_request_events"] !== undefined && (typeof value["capture_request_events"] !== "string" || !["off", "failures_only", "filtered", "all"].includes(value["capture_request_events"]))) return false;
  if (value["capture_breadcrumbs"] !== undefined && (typeof value["capture_breadcrumbs"] !== "string" || !["local_only", "exception_only", "standalone"].includes(value["capture_breadcrumbs"]))) return false;
  if (value["capture_probe_events"] !== undefined && (typeof value["capture_probe_events"] !== "string" || !["buffer_only", "standalone_when_activated"].includes(value["capture_probe_events"]))) return false;
  if (value["capture_diagnostic_context"] !== undefined && typeof value["capture_diagnostic_context"] !== "boolean") return false;
  if (value["immediate_client_error_statuses"] !== undefined) {
    if (!Array.isArray(value["immediate_client_error_statuses"]) ||
        !value["immediate_client_error_statuses"].every((s) => isIntInRange(s, 400, 499))) return false;
  }
  return true;
}

const ENVELOPE_BASE_KEYS = new Set([
  "schema_version",
  "event_id",
  "event_type",
  "project_token",
  "project_id",
  "sdk_name",
  "sdk_version",
  "service",
  "occurred_at",
  "correlation",
  "context",
  "payload"
]);
const SERVICE_KEYS = new Set(["name", "runtime", "framework", "environment"]);
const CORRELATION_KEYS = new Set(["request_id", "trace_id", "session_id", "user_id_hash"]);

function validateEnvelopeBase(value: Record<string, unknown>): string | null {
  if (!hasOnlyKeys(value, ENVELOPE_BASE_KEYS)) return "Unexpected envelope keys";
  if (!isNonEmptyString(value["schema_version"])) return "Invalid schema_version";
  if (!isUuid(value["event_id"])) return "Invalid event_id";
  if (typeof value["event_type"] !== "string" || !EVENT_TYPES.has(value["event_type"])) return "Invalid event_type";
  if (value["project_token"] !== undefined && !isNonEmptyString(value["project_token"])) return "Invalid project_token";
  if (value["project_id"] !== undefined && value["project_id"] !== null && !isUuid(value["project_id"])) return "Invalid project_id";
  if (!isNonEmptyString(value["sdk_name"]) || !isNonEmptyString(value["sdk_version"])) return "Invalid sdk metadata";
  if (!isIsoDatetime(value["occurred_at"])) return "Invalid occurred_at";
  const service = value["service"];
  if (!isRecord(service) || !hasOnlyKeys(service, SERVICE_KEYS)) return "Invalid service";
  if (!isNonEmptyString(service["name"]) || !isNonEmptyString(service["environment"])) return "Invalid service fields";
  if (service["runtime"] !== undefined && service["runtime"] !== null && !isNonEmptyString(service["runtime"])) return "Invalid service runtime";
  if (service["framework"] !== undefined && service["framework"] !== null && !isNonEmptyString(service["framework"])) return "Invalid service framework";
  if (value["correlation"] !== undefined) {
    const corr = value["correlation"];
    if (!isRecord(corr) || !hasOnlyKeys(corr, CORRELATION_KEYS)) return "Invalid correlation";
    for (const k of CORRELATION_KEYS) {
      if (corr[k] !== undefined && corr[k] !== null && typeof corr[k] !== "string") return "Invalid correlation field";
    }
  }
  if (value["context"] !== undefined && !isRecord(value["context"])) return "Invalid context";
  return null;
}

const FRONTEND_EXC_KEYS = new Set([
  "name",
  "message",
  "stack",
  "route",
  "browser",
  "breadcrumbs",
  "probe_data",
  "device",
  "dom_context",
  "browser_event",
  "rejection_reason",
  "exception_evidence",
  "resource_observations"
]);

function checkAddedExceptionEvidenceBudget(
  type: "backend_exception" | "frontend_exception",
  payload: Record<string, unknown>,
  context: unknown
): ParseResult<never> | null {
  const additions: Record<string, unknown> = {};
  if (payload["exception_evidence"] !== undefined) additions["exception_evidence"] = payload["exception_evidence"];
  if (type === "backend_exception" && payload["execution"] !== undefined) additions["execution"] = payload["execution"];
  if (type === "frontend_exception" && payload["resource_observations"] !== undefined) additions["resource_observations"] = payload["resource_observations"];
  if (Object.keys(additions).length === 0) return null;
  const ref = EvidenceReferenceSchema.safeParse(isRecord(context) ? context["evidence_reference"] : undefined);
  if (ref.success) additions["evidence_reference"] = ref.data;
  if (!withinUtf8Budget(JSON.stringify(additions), 32 * 1024)) {
    return fail("Added exception evidence exceeds its UTF-8 byte budget", "custom");
  }
  return null;
}
const LOG_PAYLOAD_KEYS = new Set(["level", "message", "attributes", "device"]);
const BREADCRUMB_PAYLOAD_KEYS = new Set(["breadcrumb_type", "route", "data", "device"]);
const REQUEST_PAYLOAD_KEYS = new Set([
  "method",
  "path",
  "route_template",
  "query",
  "headers",
  "body",
  "response_headers",
  "response_body",
  "response_status",
  "duration_ms",
  "device"
]);
const SUPPRESSED_PAYLOAD_KEYS = new Set([
  "fingerprint",
  "suppressed_count",
  "window_seconds",
  "first_seen",
  "last_seen",
  "reason",
  "level",
  "shield_key",
  "sample_title",
  "device"
]);
const PROBE_PAYLOAD_KEYS = new Set(["label", "data", "activation_id", "probe_label_pattern", "device"]);

export const EventEnvelopeSchema = {
  safeParse(value: unknown): ParseResult<EventEnvelope> {
    if (!isRecord(value)) return fail("Invalid envelope");
    const baseErr = validateEnvelopeBase(value);
    if (baseErr !== null) return fail(baseErr);
    const payload = value["payload"];
    if (!isRecord(payload)) return fail("Invalid payload");
    const type = value["event_type"] as string;

    if (type === "diagnostic_context") {
      const parsed = DiagnosticContextPayloadSchema.safeParse(payload);
      if (!parsed.success) return parsed as unknown as ParseResult<EventEnvelope>;
      if (parsed.data.scope.kind === "page") {
        const sessionId = isRecord(value["correlation"]) ? value["correlation"]["session_id"] : null;
        if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
          return fail("Page evidence requires a session", "custom");
        }
      }
      return ok(value as unknown as EventEnvelope);
    }
    if (type === "frontend_exception") {
      if (!hasOnlyKeys(payload, FRONTEND_EXC_KEYS)) return fail("Unexpected frontend_exception keys");
      if (!isNonEmptyString(payload["name"]) || !isNonEmptyString(payload["message"]) || !isNonEmptyString(payload["stack"])) {
        return fail("Invalid frontend_exception fields");
      }
      if (payload["route"] !== undefined && payload["route"] !== null && typeof payload["route"] !== "string") return fail("Invalid route");
      if (payload["browser"] !== undefined) {
        if (!isRecord(payload["browser"]) || !isNonEmptyString(payload["browser"]["name"]) || !isNonEmptyString(payload["browser"]["version"])) {
          return fail("Invalid browser");
        }
      }
      if (payload["breadcrumbs"] !== undefined && !Array.isArray(payload["breadcrumbs"])) return fail("Invalid breadcrumbs");
      if (payload["device"] !== undefined && payload["device"] !== null) {
        const d = payload["device"];
        if (!isRecord(d) || (typeof d["device_type"] !== "string" || !DEVICE_TYPES.has(d["device_type"]))) return fail("Invalid device");
        if (d["color_scheme_preference"] !== null && (typeof d["color_scheme_preference"] !== "string" || !COLOR_SCHEMES.has(d["color_scheme_preference"]))) return fail("Invalid color_scheme_preference");
      }
      if (payload["exception_evidence"] !== undefined) {
        const parsed = ExceptionEvidenceV1Schema.safeParse(payload["exception_evidence"]);
        if (!parsed.success) return parsed as unknown as ParseResult<EventEnvelope>;
      }
      if (payload["resource_observations"] !== undefined) {
        const parsed = ResourceObservationsSchema.safeParse(payload["resource_observations"]);
        if (!parsed.success) return parsed as unknown as ParseResult<EventEnvelope>;
      }
      const budgetErr = checkAddedExceptionEvidenceBudget("frontend_exception", payload, value["context"]);
      if (budgetErr !== null) return budgetErr as unknown as ParseResult<EventEnvelope>;
      return ok(value as unknown as EventEnvelope);
    }
    if (type === "log_event") {
      if (!hasOnlyKeys(payload, LOG_PAYLOAD_KEYS)) return fail("Unexpected log_event keys");
      if (!isNonEmptyString(payload["level"]) || !isNonEmptyString(payload["message"]) || !isRecord(payload["attributes"])) {
        return fail("Invalid log_event");
      }
      return ok(value as unknown as EventEnvelope);
    }
    if (type === "frontend_breadcrumb") {
      if (!hasOnlyKeys(payload, BREADCRUMB_PAYLOAD_KEYS)) return fail("Unexpected frontend_breadcrumb keys");
      if (typeof payload["breadcrumb_type"] !== "string" || !BREADCRUMB_TYPES.has(payload["breadcrumb_type"]) || !isRecord(payload["data"])) {
        return fail("Invalid frontend_breadcrumb");
      }
      return ok(value as unknown as EventEnvelope);
    }
    if (type === "request_event") {
      if (!hasOnlyKeys(payload, REQUEST_PAYLOAD_KEYS)) return fail("Unexpected request_event keys");
      if (!isNonEmptyString(payload["method"]) || !isNonEmptyString(payload["path"])) return fail("Invalid request_event");
      if (!isRecord(payload["query"]) || !isRecord(payload["headers"])) return fail("Invalid request_event maps");
      if (!isIntInRange(payload["response_status"], 0, 599)) return fail("Invalid response_status");
      if (typeof payload["duration_ms"] !== "number" || !Number.isFinite(payload["duration_ms"]) || payload["duration_ms"] < 0) {
        return fail("Invalid duration_ms");
      }
      return ok(value as unknown as EventEnvelope);
    }
    if (type === "error_suppressed") {
      if (!hasOnlyKeys(payload, SUPPRESSED_PAYLOAD_KEYS)) return fail("Unexpected error_suppressed keys");
      if (!isNonEmptyString(payload["fingerprint"])) return fail("Invalid fingerprint");
      if (!isIntInRange(payload["suppressed_count"], 1, Number.MAX_SAFE_INTEGER)) return fail("Invalid suppressed_count");
      if (!isIntInRange(payload["window_seconds"], 1, Number.MAX_SAFE_INTEGER)) return fail("Invalid window_seconds");
      if (!isIsoDatetime(payload["first_seen"]) || !isIsoDatetime(payload["last_seen"])) return fail("Invalid suppressed timestamps");
      if (payload["reason"] !== undefined && payload["reason"] !== "queue_pressure" && payload["reason"] !== "client_noise_shield") {
        return fail("Invalid reason");
      }
      if (payload["shield_key"] !== undefined && (typeof payload["shield_key"] !== "string" || !NOISE_SHIELD_KEYS.has(payload["shield_key"]))) {
        return fail("Invalid shield_key");
      }
      return ok(value as unknown as EventEnvelope);
    }
    if (type === "probe_event") {
      if (!hasOnlyKeys(payload, PROBE_PAYLOAD_KEYS)) return fail("Unexpected probe_event keys");
      if (!isNonEmptyString(payload["label"]) || !isRecord(payload["data"]) || !isNonEmptyString(payload["probe_label_pattern"])) {
        return fail("Invalid probe_event");
      }
      if (payload["activation_id"] !== null && !isUuid(payload["activation_id"])) return fail("Invalid activation_id");
      return ok(value as unknown as EventEnvelope);
    }
    if (type === "backend_exception") {
      if (!isNonEmptyString(payload["name"]) || !isNonEmptyString(payload["message"]) || !isNonEmptyString(payload["stack"])) {
        return fail("Invalid backend_exception");
      }
      if (payload["exception_evidence"] !== undefined) {
        const parsed = ExceptionEvidenceV1Schema.safeParse(payload["exception_evidence"]);
        if (!parsed.success) return parsed as unknown as ParseResult<EventEnvelope>;
      }
      if (payload["execution"] !== undefined) {
        const parsed = ExecutionContextSchema.safeParse(payload["execution"]);
        if (!parsed.success) return parsed as unknown as ParseResult<EventEnvelope>;
      }
      const budgetErr = checkAddedExceptionEvidenceBudget("backend_exception", payload, value["context"]);
      if (budgetErr !== null) return budgetErr as unknown as ParseResult<EventEnvelope>;
      return ok(value as unknown as EventEnvelope);
    }
    return ok(value as unknown as EventEnvelope);
  }
};

function parseCapabilitiesDescriptor(value: unknown): EvidenceCapabilities {
  if (!isRecord(value) || Object.keys(value).length !== 2 || value["version"] !== 1 || !Array.isArray(value["features"])) {
    return { version: 1, features: [] };
  }
  const seen = new Set<string>();
  const valid: EvidenceCapabilities["features"] = [];
  for (const item of value["features"]) {
    if (typeof item !== "string" || !CAPABILITY_SET.has(item) || seen.has(item)) {
      return { version: 1, features: [] };
    }
    seen.add(item);
  }
  for (const feature of EvidenceCapabilityValues) {
    if (seen.has(feature)) valid.push(feature);
  }
  return { version: 1, features: valid };
}

export class EvidenceDeliveryState {
  private proof: EvidenceCapabilities;
  public constructor(pin?: unknown) {
    this.proof = parseCapabilitiesDescriptor(pin);
  }
  public get descriptor(): EvidenceCapabilities {
    return { version: 1, features: [...this.proof.features] };
  }
  public supports(feature: EvidenceCapabilities["features"][number]): boolean {
    return this.proof.features.includes(feature);
  }
  public observe(value: unknown): boolean {
    const next = parseCapabilitiesDescriptor(value);
    const downgraded = this.proof.features.some((feature) => !next.features.includes(feature));
    this.proof = next;
    return downgraded;
  }
}

function omitPayloadFields(event: EventEnvelope, fields: readonly string[]): EventEnvelope {
  const payload: Record<string, unknown> = { ...event.payload };
  for (const field of fields) delete payload[field];
  return { ...event, payload } as EventEnvelope;
}

export function withoutOptionalExceptionEvidence(
  event: EventEnvelope,
  mark = false
): EventEnvelope | null {
  if (event.event_type !== "backend_exception" && event.event_type !== "frontend_exception") {
    return null;
  }
  const fields = ["exception_evidence", "resource_observations", "execution"].filter((field) =>
    Object.prototype.hasOwnProperty.call(event.payload, field)
  );
  if (fields.length === 0) return null;
  const reduced = omitPayloadFields(event, fields);
  return mark
    ? {
        ...reduced,
        context: {
          ...event.context,
          evidence_limits: {
            version: 1,
            ...Object.fromEntries(fields.map((field) => [field, "budget_exceeded"]))
          }
        }
      }
    : reduced;
}

export function stripUnsupportedEvidence(
  event: EventEnvelope,
  capabilityProof: unknown
): EventEnvelope | null {
  const features = parseCapabilitiesDescriptor(capabilityProof).features;
  if (event.event_type === "diagnostic_context") {
    return features.includes(
      event.payload.kind === "recovery" ? "recovery_v1" : "resource_observations_v1"
    )
      ? event
      : null;
  }
  const fields: string[] = [];
  if (!features.includes("exception_evidence_v1")) fields.push("exception_evidence", "execution");
  if (!features.includes("resource_observations_v1")) fields.push("resource_observations");
  const changed = fields.some((field) => Object.prototype.hasOwnProperty.call(event.payload, field));
  let result = changed ? omitPayloadFields(event, fields) : event;
  if (
    !features.includes("recovery_v1") &&
    !features.includes("resource_observations_v1") &&
    EvidenceReferenceSchema.safeParse(event.context?.["evidence_reference"]).success
  ) {
    const context = { ...event.context };
    delete context["evidence_reference"];
    result = { ...result, context };
  }
  return result;
}

export function fitEventToIngestionWire(event: EventEnvelope): EventEnvelope | null {
  const fits = (candidate: EventEnvelope): boolean =>
    withinUtf8Budget(JSON.stringify(candidate), EVENT_ENVELOPE_MAX_WIRE_BYTES);
  try {
    if (fits(event)) return event;
    const marked = withoutOptionalExceptionEvidence(event, true);
    if (marked !== null && fits(marked)) return marked;
    let reduced = withoutOptionalExceptionEvidence(event, false) ?? event;
    if (reduced !== event && fits(reduced)) return reduced;
    if (EvidenceReferenceSchema.safeParse(reduced.context?.["evidence_reference"]).success) {
      const context = { ...reduced.context };
      delete context["evidence_reference"];
      reduced = { ...reduced, context };
      if (fits(reduced)) return reduced;
    }
    return null;
  } catch {
    return null;
  }
}

const BUDGET_MAX_BYTES = 64 * 1024;
const BUDGET_MAX_FAILURES = 50;
const BUDGET_WINDOW_MS = 5 * 60 * 1000;

interface BudgetWindow {
  startsAt: number;
  failureAt?: number;
  failureId?: string;
  attempts: Set<string>;
  observations: number;
  resource: boolean;
  ambiguous: boolean;
  pending: number;
  cost: number;
}
interface BudgetPending {
  key: string;
  kind: DiagnosticContextPayload["kind"];
  attempt: string | null;
  bytes: number;
  cost: number;
}

function budgetKey(reference: Pick<EvidenceReference, "failure_ref" | "scope">): string {
  return JSON.stringify([reference.failure_ref, reference.scope]);
}
function budgetWindowCost(scope: string, value: BudgetWindow): number {
  return JSON.stringify({
    scope,
    startsAt: value.startsAt,
    failureAt: value.failureAt,
    failureId: value.failureId,
    attempts: [...value.attempts],
    observations: value.observations,
    resource: value.resource,
    ambiguous: value.ambiguous,
    pending: value.pending
  }).length;
}
function freshBudgetWindow(now: number): BudgetWindow {
  return { startsAt: now, attempts: new Set(), observations: 0, resource: false, ambiguous: false, pending: 0, cost: 0 };
}
function validBudgetBytes(bytes: number): boolean {
  return Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= BUDGET_MAX_BYTES;
}

export class DiagnosticCaptureBudget {
  private readonly windows = new Map<string, BudgetWindow>();
  private readonly pending = new Map<string, BudgetPending>();
  private readonly metadata = new Map<string, number>();
  private heldBytes = 0;

  public get accountedBytes(): number {
    let bytes = this.heldBytes;
    for (const window of this.windows.values()) bytes += window.cost;
    return bytes;
  }
  public retainMetadata(id: string, bytes: number): boolean {
    const previous = this.metadata.get(id) ?? 0;
    const cost = bytes + id.length;
    if (!validBudgetBytes(bytes) || (!this.metadata.has(id) && this.metadata.size >= BUDGET_MAX_FAILURES) || this.accountedBytes - previous + cost > BUDGET_MAX_BYTES) {
      return false;
    }
    this.metadata.set(id, cost);
    this.heldBytes += cost - previous;
    return true;
  }
  public releaseMetadata(id: string): void {
    const cost = this.metadata.get(id);
    if (cost === undefined) return;
    this.heldBytes -= cost;
    this.metadata.delete(id);
  }
  private prune(now: number): void {
    for (const [scope, window] of this.windows) {
      if (window.pending === 0 && now >= window.startsAt + BUDGET_WINDOW_MS) this.windows.delete(scope);
    }
  }
  public registerFailure(reference: EvidenceReference, eventId: string, now: number): boolean {
    if (!Number.isFinite(now)) return false;
    this.prune(now);
    const scope = budgetKey(reference);
    const previous = this.windows.get(scope);
    if (previous?.failureId !== undefined && previous.failureId !== eventId) {
      previous.ambiguous = true;
      previous.cost = budgetWindowCost(scope, previous);
      return false;
    }
    if (previous === undefined && this.windows.size >= BUDGET_MAX_FAILURES) return false;
    const next = { ...(previous ?? freshBudgetWindow(now)), failureId: eventId, failureAt: previous?.failureAt ?? now };
    next.cost = budgetWindowCost(scope, next);
    if (this.accountedBytes - (previous?.cost ?? 0) + next.cost > BUDGET_MAX_BYTES) return false;
    this.windows.set(scope, next);
    return !next.ambiguous;
  }
  public reserve(eventId: string, payload: DiagnosticContextPayload, bytes: number, now: number): boolean {
    if (!validBudgetBytes(bytes) || !Number.isFinite(now) || this.pending.has(eventId)) return false;
    this.prune(now);
    const scope = budgetKey(payload);
    const previous = this.windows.get(scope);
    if ((previous === undefined && this.windows.size >= BUDGET_MAX_FAILURES) || previous?.ambiguous) return false;
    const next = { ...(previous ?? freshBudgetWindow(now)), attempts: new Set(previous?.attempts), pending: (previous?.pending ?? 0) + 1 };
    if (now < next.startsAt || now > (next.failureAt ?? next.startsAt) + BUDGET_WINDOW_MS || next.observations >= 20) return false;
    const attempt = payload.kind === "recovery" ? payload.attempt_id : null;
    if (attempt !== null) {
      if (!next.attempts.has(attempt) && next.attempts.size >= 5) return false;
      next.attempts.add(attempt);
    } else {
      if (next.resource || next.failureId !== (payload.kind === "resource_observation" ? payload.source_event_id : null) || next.failureAt === undefined || now > next.failureAt + 30_000) {
        return false;
      }
      next.resource = true;
    }
    next.observations++;
    next.cost = budgetWindowCost(scope, next);
    const cost = bytes + eventId.length + scope.length + 64;
    if (this.accountedBytes - (previous?.cost ?? 0) + next.cost + cost > BUDGET_MAX_BYTES) return false;
    this.windows.set(scope, next);
    this.pending.set(eventId, { key: scope, kind: payload.kind, attempt, bytes, cost });
    this.heldBytes += cost;
    return true;
  }
  public adjust(eventId: string, bytes: number): boolean {
    const entry = this.pending.get(eventId);
    if (!entry || !validBudgetBytes(bytes) || this.accountedBytes + bytes - entry.bytes > BUDGET_MAX_BYTES) return false;
    this.heldBytes += bytes - entry.bytes;
    entry.cost += bytes - entry.bytes;
    entry.bytes = bytes;
    return true;
  }
  public replace(originalId: string, eventId: string, payload: DiagnosticContextPayload, bytes: number, now: number): boolean {
    const entry = this.pending.get(originalId);
    const scope = budgetKey(payload);
    const attempt = payload.kind === "recovery" ? payload.attempt_id : null;
    if (entry && entry.key === scope && entry.kind === payload.kind && entry.attempt === attempt) {
      if (eventId !== originalId) {
        if (this.pending.has(eventId)) { this.release([originalId]); return false; }
        this.pending.delete(originalId);
        this.pending.set(eventId, entry);
        const delta = eventId.length - originalId.length;
        entry.cost += delta;
        this.heldBytes += delta;
      }
      if (!this.adjust(eventId, bytes) || !this.isEligible(eventId, payload)) { this.release([eventId]); return false; }
      return true;
    }
    this.release([originalId]);
    return this.reserve(eventId, payload, bytes, now);
  }
  public isEligible(eventId: string, payload: DiagnosticContextPayload): boolean {
    const entry = this.pending.get(eventId);
    const window = this.windows.get(budgetKey(payload));
    return !!entry && entry.key === budgetKey(payload) && window !== undefined && !window.ambiguous && (payload.kind === "recovery" || window.failureId === payload.source_event_id);
  }
  public release(eventIds: readonly string[]): void {
    for (const id of eventIds) {
      const entry = this.pending.get(id);
      if (!entry) continue;
      this.heldBytes -= entry.cost;
      this.pending.delete(id);
      const window = this.windows.get(entry.key);
      if (window) {
        window.pending = Math.max(0, window.pending - 1);
        window.cost = budgetWindowCost(entry.key, window);
      }
    }
  }
  public clear(): void {
    this.windows.clear();
    this.pending.clear();
    this.metadata.clear();
    this.heldBytes = 0;
  }
}

export function parseNormalizedStackFrames(
  stack: string,
  runtime = "browser",
  sanitizeLine: (line: string) => string = (line) => line
): { frames: EvidenceFrame[]; lines: string[]; status: "parsed" | "partial" | "unparsed" | "truncated"; truncated: boolean } {
  const input = stack.slice(0, 16 * 1024);
  const sourceLines = input.split(/\r?\n/, 129);
  const frames: EvidenceFrame[] = [];
  const lines: string[] = [];
  let truncated = input.length !== stack.length || sourceLines.length > 128;
  let partial = false;

  const coord = (v: string | undefined): number | null => {
    if (v === undefined) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const makeFrame = (file: string | null, lineStr: string | undefined, colStr: string | undefined, name: string | null): EvidenceFrame | null => {
    const line = coord(lineStr);
    if (lineStr !== undefined && (line === null || line === 0)) return null;
    const column = coord(colStr);
    if (colStr !== undefined && column === null) return null;
    const safeFile = file === null ? null : file.slice(0, 2048);
    const fn = name?.trim().slice(0, 256) || null;
    if ((safeFile !== null && !withinUtf8Budget(safeFile, 2048)) || (fn !== null && !withinUtf8Budget(fn, 256))) return null;
    const text = `${safeFile ?? ""} ${fn ?? ""}`;
    const classification: EvidenceFrame["classification"] =
      /node_modules[/\\]@debugbundle[/\\]|wp-content\/plugins\/debugbundle\/|debugbundle-browser(?:-sdk)?(?:\.js|\/)/i.test(text)
        ? "sdk"
        : /(?:^|[/\\])node_modules[/\\]|webpack-internal:|next[/\\]dist[/\\]/.test(text)
          ? "framework"
          : safeFile !== null &&
              /(?:^|[/\\])(?:src|app|packages|lib|pages|routes|components|features|modules|utils)[/\\]/.test(safeFile) &&
              !/^https?:\/\//.test(safeFile)
            ? "application"
            : "unknown";
    return { function: fn, file: safeFile, line, column, classification };
  };

  for (const source of sourceLines.slice(0, 128)) {
    if (frames.length >= 32) { truncated = true; break; }
    const text = sanitizeLine(source.slice(0, 2048).trim());
    if (source.length > 2048) truncated = true;
    let parsed: EvidenceFrame | null = null;
    let m: RegExpExecArray | null;
    if ((m = /^at\s+(.+?)\s*\((.+?):(\d+)(?::(\d+))?\)$/.exec(text))) parsed = makeFrame(m[2]!, m[3], m[4], m[1]!);
    else if ((m = /^at\s+(.+?):(\d+)(?::(\d+))?$/.exec(text))) parsed = makeFrame(m[1]!, m[2], m[3], null);
    else if ((m = /^(.*?)@(.+?):(\d+)(?::(\d+))?$/.exec(text))) parsed = makeFrame(m[2]!, m[3], m[4], m[1] || null);
    if (parsed !== null) {
      frames.push(parsed);
      lines.push(text);
    } else if (/^(?:at\s)|@\S+:\d/.test(text)) {
      partial = true;
    }
  }
  void runtime;
  return {
    frames,
    lines,
    status: truncated ? "truncated" : frames.length === 0 ? "unparsed" : partial ? "partial" : "parsed",
    truncated
  };
}

const KNOWN_BOTS: Array<{ family: string; markers: readonly string[] }> = [
  { family: "Googlebot", markers: ["googlebot", "adsbot-google", "google-inspectiontool", "googleother", "google-extended", "mediapartners-google", "apis-google", "storebot-google", "google-read-aloud"] },
  { family: "Bingbot", markers: ["bingbot", "msnbot", "bingpreview", "adidxbot"] },
  { family: "DuckDuckBot", markers: ["duckduckbot", "duckassistbot"] },
  { family: "Applebot", markers: ["applebot"] },
  { family: "YandexBot", markers: ["yandexbot", "yandexaccessibilitybot", "yandexmobilebot", "yandeximages", "yandexmetrika"] },
  { family: "Baiduspider", markers: ["baiduspider"] },
  { family: "FacebookBot", markers: ["facebookexternalhit", "facebot"] },
  { family: "MetaBot", markers: ["meta-externalagent", "meta-externalfetcher", "meta-webindexer"] },
  { family: "LinkedInBot", markers: ["linkedinbot"] },
  { family: "TwitterBot", markers: ["twitterbot"] },
  { family: "Slackbot", markers: ["slackbot"] },
  { family: "OpenAIBot", markers: ["gptbot", "oai-searchbot", "chatgpt-user"] },
  { family: "AnthropicBot", markers: ["claudebot", "claude-web", "anthropic-ai"] },
  { family: "PerplexityBot", markers: ["perplexitybot", "perplexity-user"] },
  { family: "CommonCrawlBot", markers: ["ccbot"] },
  { family: "CohereBot", markers: ["cohere-ai", "cohere-training-data-crawler"] },
  { family: "DeepSeekBot", markers: ["deepseek"] },
  { family: "ByteDanceBot", markers: ["bytespider"] },
  { family: "AmazonBot", markers: ["amazonbot"] },
  { family: "AhrefsBot", markers: ["ahrefsbot"] },
  { family: "SemrushBot", markers: ["semrushbot"] },
  { family: "MJ12Bot", markers: ["mj12bot"] },
  { family: "PetalBot", markers: ["petalbot"] },
  { family: "SogouBot", markers: ["sogou"] },
  { family: "MessagingPreviewBot", markers: ["whatsapp/", "telegrambot", "discordbot"] },
  { family: "HeadlessBrowser", markers: ["headlesschrome", "playwright", "puppeteer", "phantomjs", "chrome-lighthouse", "lighthouse", "selenium", "webdriver"] },
  { family: "SecurityScanner", markers: ["nuclei", "zgrab", "nikto", "sqlmap", "censys", "shodan", "masscan", "acunetix"] },
  { family: "HttpClientBot", markers: ["curl/", "wget/", "python-requests", "go-http-client", "scrapy/"] },
  { family: "UptimeMonitor", markers: ["uptimerobot", "pingdom", "statuscake", "datadog/synthetics", "checkly", "newrelicpinger"] }
];

export function classifyCaptureRuleClientFromUserAgent(userAgent: string | null | undefined): {
  client_kind: "human" | "bot" | "unknown";
  bot_family?: string;
} {
  if (userAgent === null || userAgent === undefined) return { client_kind: "unknown" };
  const lower = userAgent.toLowerCase();
  const known = KNOWN_BOTS.find((entry) => entry.markers.some((marker) => lower.includes(marker)));
  if (known !== undefined) return { client_kind: "bot", bot_family: known.family };
  const sanitized = lower.replace(/\bcubot\b/g, "");
  if (["bot", "crawler", "spider", "slurp", "webindexer"].some((marker) => sanitized.includes(marker))) {
    return { client_kind: "bot", bot_family: "OtherBot" };
  }
  return { client_kind: "human" };
}
