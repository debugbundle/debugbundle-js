import { afterEach, describe, expect, it, vi } from "vitest";
import { createDebugBundleBrowserSdk } from "../../../packages/sdk-browser/src/index.js";
import { buildBrowserSuppressionKey } from "../../../packages/sdk-browser/src/event-pipeline.js";
import type { EventEnvelope } from "@debugbundle/shared-types";

describe("sdk-browser host safety, slim runtime, and client noise shield", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("preserves instanceof, static constants, and exact open() arity on XMLHttpRequest", async () => {
    const openCalls: unknown[][] = [];
    class NativeXhr {
      public static readonly UNSENT = 0;
      public static readonly OPENED = 1;
      public static readonly DONE = 4;
      public status = 200;
      private listeners = new Map<string, Set<() => void>>();

      public open(...args: unknown[]): void {
        openCalls.push(args);
      }
      public setRequestHeader(): void {
        throw new Error("InvalidStateError");
      }
      public addEventListener(event: string, fn: () => void): void {
        const set = this.listeners.get(event) ?? new Set();
        set.add(fn);
        this.listeners.set(event, set);
      }
      public removeEventListener(event: string, fn: () => void): void {
        this.listeners.get(event)?.delete(fn);
      }
      public send(): void {
        for (const fn of this.listeners.get("loadend") ?? []) fn();
      }
    }

    vi.stubGlobal("XMLHttpRequest", NativeXhr);
    vi.stubGlobal("location", { href: "https://app.example.com/shop", pathname: "/shop", search: "" });
    vi.stubGlobal("fetch", null);

    const sdk = createDebugBundleBrowserSdk();
    sdk.init({
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      transport: vi.fn().mockResolvedValue({ status: 202 })
    });

    const xhr = new (globalThis.XMLHttpRequest as unknown as typeof NativeXhr)();
    expect(xhr instanceof NativeXhr).toBe(true);
    expect((globalThis.XMLHttpRequest as unknown as typeof NativeXhr).DONE).toBe(4);
    expect((globalThis.XMLHttpRequest as unknown as typeof NativeXhr).UNSENT).toBe(0);

    // 2-arg open must NOT pass explicit undefined for async; throwing setRequestHeader must not break host.
    expect(() => xhr.open("GET", "https://app.example.com/api/items")).not.toThrow();
    expect(openCalls[0]).toEqual(["GET", "https://app.example.com/api/items"]);

    // 5-arg open must pass all 5 arguments untouched.
    xhr.open("POST", "https://app.example.com/api/items", true, "user", "pass");
    expect(openCalls[1]).toEqual(["POST", "https://app.example.com/api/items", true, "user", "pass"]);
    xhr.send();

    sdk.dispose();
    // Prototype restored cleanly after dispose.
    expect(NativeXhr.prototype.open.name).toBe("open");
  });

  it("returns fetch immediately without blocking on slow ReadableStream error bodies and cancels at cap", async () => {
    let readerCancelled = false;
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    let readCount = 0;
    const streamBody = {
      getReader: () => ({
        read: async () => {
          readCount += 1;
          if (readCount === 1) {
            return { done: false, value: new TextEncoder().encode("x".repeat(5_000)) };
          }
          await secondChunkGate;
          return { done: true, value: undefined };
        },
        cancel: async () => {
          readerCancelled = true;
        }
      })
    };

    const rawResponse = {
      status: 500,
      headers: { get: () => "text/plain" },
      clone: () => ({ status: 500, body: streamBody })
    };
    const fetchMock = vi.fn().mockResolvedValue(rawResponse);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("XMLHttpRequest", null);
    vi.stubGlobal("location", { href: "https://app.example.com/", pathname: "/", search: "" });

    const sdk = createDebugBundleBrowserSdk();
    sdk.init({
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      transport: vi.fn().mockResolvedValue({ status: 202 })
    });

    // fetch must resolve immediately without waiting for releaseSecondChunk!
    const res = await globalThis.fetch("https://app.example.com/api/fail");
    expect(res).toBe(rawResponse);

    await new Promise((r) => setTimeout(r, 10));
    expect(readerCancelled).toBe(true);
    releaseSecondChunk();
    sdk.dispose();
  });

  it("applies server-negotiated client_noise_shield with one compact error_suppressed rollup and tags ChunkLoadError", async () => {
    const sent: EventEnvelope[] = [];
    const transport = vi.fn(async (req: { events: unknown[] }) => {
      for (const e of req.events) sent.push(e as EventEnvelope);
      return {
        status: 202,
        body: {
          accepted: req.events.length,
          rejected: 0,
          errors: [],
          client_noise_shield: {
            enabled: true,
            filter_browser_extensions: true,
            filter_opaque_script_errors: true,
            filter_browser_quirks_and_legacy: true,
            filter_bots_and_crawlers: true,
            drop_hidden_resources: true
          }
        }
      };
    });

    const sdk = createDebugBundleBrowserSdk();
    sdk.init({
      endpoint: "https://api.debugbundle.com/v1/events",
      projectToken: "dbundle_proj_test",
      transport
    });

    // First real chunk error triggers ingestion response that activates client_noise_shield.
    const chunkErr = new Error("Loading chunk 42 failed.");
    chunkErr.name = "ChunkLoadError";
    sdk.captureException(chunkErr);
    await sdk.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.context?.["failure_hint"]).toBe("stale_deploy_chunk");

    // Subsequent extension & quirk errors are filtered client-side and rolled up into compact error_suppressed events.
    const extErr = new Error("Extension injected failure");
    extErr.stack = "Error: Extension injected failure\n    at chrome-extension://abcdef/content.js:10:2";
    sdk.captureException(extErr);
    sdk.captureException(extErr);
    sdk.captureException(new Error("ResizeObserver loop completed with undelivered notifications."));
    await sdk.flush();

    const suppressed = sent.filter((e) => e.event_type === "error_suppressed");
    expect(suppressed).toHaveLength(2);
    expect(
      suppressed.map((e) => {
        const p = e.payload as Record<string, unknown>;
        return {
          reason: p["reason"],
          shield_key: p["shield_key"],
          count: p["suppressed_count"]
        };
      })
    ).toEqual(
      expect.arrayContaining([
        { reason: "client_noise_shield", shield_key: "filter_browser_extensions", count: 2 },
        { reason: "client_noise_shield", shield_key: "filter_browser_quirks_and_legacy", count: 1 }
      ])
    );

    sdk.dispose();
  });

  it("separates distinct resource error URLs in buildBrowserSuppressionKey", () => {
    const base = {
      schema_version: "2026-03-01",
      event_id: "00000000-0000-4000-8000-000000000001",
      event_type: "frontend_exception" as const,
      sdk_name: "@debugbundle/sdk-browser",
      sdk_version: "3.6.0",
      service: { name: "web", runtime: "browser", framework: null, environment: "production" },
      occurred_at: "2026-04-01T00:00:00.000Z",
      payload: {
        name: "Error",
        message: "Browser resource load error",
        stack: "Error: Browser resource load error",
        route: "/",
        browser: { name: "Chrome", version: "120" },
        breadcrumbs: [],
        probe_data: { version: 1 as const, items: [] },
        device: null,
        dom_context: null
      }
    };
    const a: EventEnvelope = {
      ...base,
      payload: {
        ...base.payload,
        browser_event: {
          kind: "resource_error",
          message: null,
          file_name: null,
          line_number: null,
          column_number: null,
          target: { tag_name: "script", source_url: "https://cdn.example.com/a.js" },
          opaque: true
        }
      }
    };
    const b: EventEnvelope = {
      ...base,
      payload: {
        ...base.payload,
        browser_event: {
          kind: "resource_error",
          message: null,
          file_name: null,
          line_number: null,
          column_number: null,
          target: { tag_name: "script", source_url: "https://cdn.example.com/b.js" },
          opaque: true
        }
      }
    };
    expect(buildBrowserSuppressionKey(a)).not.toBe(buildBrowserSuppressionKey(b));
  });
});
