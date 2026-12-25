import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createEventEnvelope, EventEnvelopeSchema, type EventEnvelope } from "@debugbundle/shared-types";
import budgetFixture from "../../fixtures/before-send-budget.json" with { type: "json" };

import {
  applyBrowserBeforeSend,
  type BrowserBeforeSendHook
} from "../../../packages/sdk-browser/src/before-send.js";
import { protectBrowserEvent } from "../../../packages/sdk-browser/src/privacy.js";
import {
  applyNodeBeforeSend,
  type NodeBeforeSendHook
} from "../../../packages/sdk-node/src/before-send.js";
import { protectNodeEvent } from "../../../packages/sdk-node/src/privacy.js";

function createLogEvent(): EventEnvelope {
  return createEventEnvelope({
    schema_version: "2026-03-01",
    event_type: "log_event",
    project_token: "dbundle_proj_test",
    sdk_name: "@debugbundle/sdk-browser",
    sdk_version: "0.1.0",
    service: {
      name: "checkout-web",
      runtime: "browser",
      environment: "production"
    },
    occurred_at: "2026-05-26T10:00:00.000Z",
    correlation: {
      request_id: null,
      trace_id: null,
      session_id: null,
      user_id_hash: null
    },
    payload: {
      level: "error",
      message: "Checkout failed",
      attributes: {}
    }
  });
}

describe("beforeSend direct safety", () => {
  it.each(budgetFixture.cases.flatMap(fixture => ["node", "browser"].map(runtime => ({ runtime, ...fixture }))))("$runtime $id preserves hook policy at the byte boundary", ({ runtime, event, outcome, id }) => {
    const replacement = structuredClone(event) as EventEnvelope;
    const original = budgetFixture.original as EventEnvelope;
    const result = runtime === "node"
      ? applyNodeBeforeSend(original, () => replacement, vi.fn())
      : applyBrowserBeforeSend(original, () => replacement);
    expect((result?.payload as Record<string, unknown>)["message"]).toBe(outcome === "fallback" ? "owner removed" : "owner replacement");
    expect(EventEnvelopeSchema.safeParse(result).success).toBe(true);
    if (outcome !== "fallback") {
      expect(Object.hasOwn(result!.payload, "exception_evidence")).toBe(outcome === "keep");
      expect(result?.context?.["owner_field"]).toBe("preserved");
      if (id.endsWith("-legacy")) expect(result?.context).toHaveProperty("evidence_reference");
      if (id.endsWith("-typed") && outcome === "reduce") expect(result?.context).not.toHaveProperty("evidence_reference");
    }
    expect(replacement.payload).toHaveProperty("exception_evidence");
  });

  it("keeps browser events for absent, undefined, invalid, and throwing hooks", () => {
    const event = createLogEvent();
    const undefinedHook = (() => undefined) as unknown as BrowserBeforeSendHook;
    const invalidHook = (() => ({ ...event, event_id: "invalid" })) as BrowserBeforeSendHook;

    expect(applyBrowserBeforeSend(event, undefined)).toBe(event);
    expect(applyBrowserBeforeSend(event, undefinedHook)).toBe(event);
    expect(applyBrowserBeforeSend(event, invalidHook)).toBe(event);
    expect(
      applyBrowserBeforeSend(event, () => {
        throw new Error("failed");
      })
    ).toBe(event);
    expect(applyBrowserBeforeSend(event, () => null)).toBeNull();
  });

  it("diagnoses invalid and throwing node hooks while preserving the original", () => {
    const event = createLogEvent();
    const emitDiagnostic = vi.fn();
    const undefinedHook = (() => undefined) as unknown as NodeBeforeSendHook;
    const invalidHook = (() => ({ ...event, event_id: "invalid" })) as NodeBeforeSendHook;

    expect(applyNodeBeforeSend(event, undefined, emitDiagnostic)).toBe(event);
    expect(applyNodeBeforeSend(event, undefinedHook, emitDiagnostic)).toBe(event);
    expect(applyNodeBeforeSend(event, invalidHook, emitDiagnostic)).toBe(event);
    expect(
      applyNodeBeforeSend(
        event,
        () => {
          // A JavaScript consumer can throw any value; the SDK must stringify it safely.
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw "failed";
        },
        emitDiagnostic
      )
    ).toBe(event);
    expect(applyNodeBeforeSend(event, () => null, emitDiagnostic)).toBeNull();
    expect(emitDiagnostic).toHaveBeenCalledWith(
      "before_send_invalid_event",
      "sdk-node beforeSend returned an invalid event"
    );
    expect(emitDiagnostic).toHaveBeenCalledWith(
      "before_send_failed",
      "sdk-node beforeSend hook failed",
      { error: "failed" }
    );
  });

  it("accepts cross-realm plain objects from beforeSend while rejecting non-plain instances", () => {
    class CustomContext {
      marker = "custom";
    }

    const base = createLogEvent();
    const crossRealmContext = vm.runInNewContext("({ marker: 'ok', password: 'secret' })") as Record<string, unknown>;
    expect(Object.getPrototypeOf(crossRealmContext)).not.toBe(Object.prototype);

    const browserModified = applyBrowserBeforeSend(base, (event) => ({
      ...event,
      context: crossRealmContext
    }));
    expect(browserModified).not.toBeNull();
    const browserProtected = protectBrowserEvent(browserModified!, []);
    expect(browserProtected).not.toBeNull();
    expect(browserProtected?.context?.["marker"]).toBe("ok");
    expect(browserProtected?.context?.["password"]).toBe("[REDACTED]");

    const nodeModified = applyNodeBeforeSend(
      base,
      (event) => ({ ...event, context: crossRealmContext }),
      vi.fn()
    );
    expect(nodeModified).not.toBeNull();
    const nodeProtected = protectNodeEvent(nodeModified!, []);
    expect(nodeProtected).not.toBeNull();
    expect(nodeProtected?.context?.["marker"]).toBe("ok");
    expect(nodeProtected?.context?.["password"]).toBe("[REDACTED]");

    for (const nonPlain of [new CustomContext(), new Date("2026-12-25T00:00:00.000Z"), new Map([["a", "b"]])]) {
      const badEvent = {
        ...base,
        context: nonPlain as unknown as Record<string, unknown>
      };
      expect(protectBrowserEvent(badEvent, [])).toBeNull();
      expect(protectNodeEvent(badEvent, [])).toBeNull();
    }
  });

  it("deep-clones cross-realm nested payload objects from browser beforeSend with oversized exception_evidence", () => {
    const oversizedCase = budgetFixture.cases.find(
      (fixture) => fixture.id.startsWith("frontend_exception-") && fixture.outcome === "reduce"
    );
    expect(oversizedCase).toBeDefined();

    const original = budgetFixture.original as EventEnvelope;
    const crossRealmBrowser = vm.runInNewContext("({ name: 'fixture', version: '1' })") as Record<string, unknown>;
    expect(Object.getPrototypeOf(crossRealmBrowser)).not.toBe(Object.prototype);

    const modified = applyBrowserBeforeSend(original, () => {
      const replacement = structuredClone(oversizedCase!.event) as EventEnvelope;
      return {
        ...replacement,
        payload: {
          ...replacement.payload,
          browser: crossRealmBrowser
        }
      } as EventEnvelope;
    });
    expect(modified).not.toBeNull();
    expect(Object.getPrototypeOf((modified!.payload as Record<string, unknown>)["browser"])).toBe(Object.prototype);
    expect(Object.hasOwn(modified!.payload, "exception_evidence")).toBe(false);

    const protectedEvent = protectBrowserEvent(modified!, []);
    expect(protectedEvent).not.toBeNull();
    expect((protectedEvent?.payload as Record<string, unknown>)["browser"]).toEqual({
      name: "fixture",
      version: "1"
    });
  });
});
