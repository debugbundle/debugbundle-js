import { readBoundedNodeJson } from "./response-json.js";
import { createHmac, randomUUID } from "node:crypto";

export interface SecurityOptions {
  sourceSecret: string;
  /** Independent random 32-byte key encoded as lowercase hex. Required only for referenced account/actor/credential calls. */
  referenceKey?: string;
  keyVersion?: number;
  /** Stable tenant namespace for tenant-local IDs. Required only with referenceKey. */
  tenant?: string;
  /** Allow explicit http:// endpoints for local or private self-hosted deployments. */
  allowInsecureHttp?: boolean;
  /** Optional veto on the event type before hashing or queuing. */
  allow?: (name: string) => boolean;
}
export interface SecurityEvents {
  readonly dropped: number;
  signInFailed(input?: { accountRef?: string }): void;
  accessDenied(input: {
    actorRef: string;
    action: "data_export" | "role_change" | "api_key_create";
  }): void;
  credentialRevokedUse(input: { credentialRef: string }): void;
  frameworkDecision(action: "sign_in_failed" | "access_denied" | "account_locked" | "csrf_rejected"): void;
}

type Write = (name: string, purpose: string, id: string | undefined, action?: string) => void;
export function createSecurityEmitter(): {
  events: SecurityEvents;
  dispose(): void;
  flush(): Promise<void>;
  configure(
    options: SecurityOptions,
    endpoint: string,
    fetchImpl: typeof fetch,
    onDiagnostic?: (code: string, message: string) => void
  ): void;
} {
  let write: Write | undefined;
  let flush = async (): Promise<void> => {};
  let close = (): void => {};
  let dropped = 0;
  const events: SecurityEvents = {
    get dropped() {
      return dropped;
    },
    signInFailed(input) {
      try {
        write?.("auth.sign_in_failed", "account", input?.accountRef);
      } catch {
        /* Host safety. */
      }
    },
    accessDenied(input) {
      try {
        const submit = write;
        if (!submit) return;
        const action = input.action;
        if (!["data_export", "role_change", "api_key_create"].includes(action)) {
          dropped++;
          return;
        }
        submit("admin.action_denied", "actor", input.actorRef, action);
      } catch {
        /* Host safety. */
      }
    },
    frameworkDecision(action) {
      try {
        const submit = write;
        if (!submit) return;
        if (!["sign_in_failed", "access_denied", "account_locked", "csrf_rejected"].includes(action)) {
          dropped++;
          return;
        }
        submit("framework.decision", "framework", undefined, action);
      } catch {
        /* Host safety. */
      }
    },
    credentialRevokedUse(input) {
      try {
        write?.("auth.revoked_credential_presented", "credential", input.credentialRef);
      } catch {
        /* Host safety. */
      }
    }
  };
  function dispose(): void {
    close();
    dropped = 0;
    write = undefined;
    flush = async () => {};
    close = () => {};
  }
  return {
    events,
    dispose,
    flush: () => flush(),
    configure(
      options: SecurityOptions,
      endpoint: string,
      fetchImpl: typeof fetch,
      onDiagnostic?: (code: string, message: string) => void
    ) {
      dispose();
      try {
        const { sourceSecret, referenceKey, keyVersion, tenant, allowInsecureHttp, allow } = options;
        const url = new URL(endpoint);
        const protocolOk = url.protocol === "https:" || (allowInsecureHttp === true && url.protocol === "http:");
        const pathOk = url.pathname === "/v1/events" || url.pathname.endsWith("/v1/events");
        const hasAnyRefConfig =
          referenceKey !== undefined || keyVersion !== undefined || tenant !== undefined;
        const refConfigOk =
          !hasAnyRefConfig ||
          (typeof referenceKey === "string" &&
            /^[a-f0-9]{64}$/.test(referenceKey) &&
            typeof keyVersion === "number" &&
            Number.isInteger(keyVersion) &&
            keyVersion >= 1 &&
            keyVersion <= 65535 &&
            typeof tenant === "string" &&
            validId(tenant));
        if (
          !protocolOk ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !pathOk ||
          typeof sourceSecret !== "string" ||
          !/^dbundle_sec_[a-f0-9]{64}$/.test(sourceSecret) ||
          !refConfigOk
        ) {
          onDiagnostic?.(
            "security_config_invalid",
            "Security emitter disabled because endpoint, sourceSecret, or reference configuration is invalid."
          );
          return;
        }
        url.pathname = url.pathname.slice(0, -"/v1/events".length) + "/v1/security/events";
        const key = hasAnyRefConfig && typeof referenceKey === "string" ? Buffer.from(referenceKey, "hex") : null;
        let timer: ReturnType<typeof setTimeout> | undefined,
          active = true,
          checkingPolicy = false,
          inflight: Promise<void> | undefined;
        const queue: Record<string, unknown>[] = [];
        const schedule = (delayMs = 1000): void => {
          if (!inflight && active) {
            if (delayMs === 0 && timer) {
              clearTimeout(timer);
              timer = undefined;
            }
            if (!timer) {
              timer = setTimeout(() => {
                timer = undefined;
                void flush();
              }, delayMs);
              timer.unref();
            }
          }
        };
        close = () => {
          active = false;
          clearTimeout(timer);
          key?.fill(0);
          queue.length = 0;
        };
        write = (name, purpose, id, action) => {
          if (!active) return;
          if (
            checkingPolicy ||
            queue.length >= 100 ||
            (id === undefined
              ? purpose !== "account" && purpose !== "framework"
              : key === null || !validId(id))
          ) {
            dropped++;
            return;
          }
          if (allow) {
            checkingPolicy = true;
            try {
              const allowed = allow(name);
              if (allowed !== true) {
                // Only a synchronous true grants permission. Absorb accidental async rejections.
                if (typeof allowed !== "boolean") void Promise.resolve(allowed).catch(() => {});
                return;
              }
            } catch {
              dropped++;
              return;
            } finally {
              checkingPolicy = false;
            }
            if (!active) return;
          }
          const event: Record<string, unknown> = {
            schema_version: 1,
            name,
            event_id: randomUUID(),
            occurred_at: new Date().toISOString()
          };
          if (id !== undefined && key !== null && keyVersion !== undefined && tenant !== undefined) {
            const digest = createHmac("sha256", key)
              .update(
                ["debugbundle.security.v1", String(keyVersion), purpose, tenant, id].join("\0")
              )
              .digest("hex");
            event[purpose + "_ref"] = { key_version: keyVersion, digest };
          }
          if (action) event["action"] = action;
          queue.push(event);
          schedule(queue.length >= 25 ? 0 : 1000);
        };
        async function send(pending: Record<string, unknown>[]): Promise<void> {
          for (let attempt = 0; attempt < 2 && active; attempt++) {
            try {
              const signal = AbortSignal.timeout(3000);
              const response = await fetchImpl(url.href, {
                method: "POST",
                body: JSON.stringify({ events: pending }),
                redirect: "error",
                credentials: "omit",
                headers: {
                  "content-type": "application/json",
                  authorization: "Bearer " + sourceSecret
                },
                signal
              });
              if (response.status === 202 && active) {
                const body = (await readBoundedNodeJson(response, 8192, signal)) as
                  | { results?: Array<{ index: number; status: string }> }
                  | undefined;
                if (!Array.isArray(body?.results) || body.results.length !== pending.length)
                  continue;
                const ack = body.results;
                if (
                  !ack.every(
                    (item, i) =>
                      item?.index === i &&
                      ["accepted", "duplicate", "stale", "invalid", "conflict", "limited"].includes(
                        item.status
                      )
                  )
                )
                  continue;
                if (!active) return;
                dropped += ack.filter(
                  (item) => !["accepted", "duplicate", "stale"].includes(item.status)
                ).length;
                return;
              }
              void response.body?.cancel().catch(() => {});
              if (response.status < 500) break;
            } catch {
              /* A lost acknowledgement is safe to retry once with the same IDs. */
            }
          }
          if (active) dropped += pending.length;
        }
        let requested = 0;
        flush = () => {
          // Extend the current drain only to the admissions visible to this flush.
          requested = queue.length;
          if (!inflight) {
            clearTimeout(timer);
            timer = undefined;
            inflight = Promise.resolve().then(async () => {
              try {
                while (requested > 0 && active) {
                  const batch = queue.splice(0, Math.min(25, requested));
                  requested -= batch.length;
                  await send(batch);
                }
              } finally {
                inflight = undefined;
                if (queue.length) schedule(queue.length >= 25 ? 0 : 1000);
              }
            });
          }
          return inflight;
        };
      } catch {
        onDiagnostic?.(
          "security_config_invalid",
          "Security emitter disabled because configuration threw during initialization."
        );
        dispose();
      }
    }
  };
}
function validId(value: string): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}
