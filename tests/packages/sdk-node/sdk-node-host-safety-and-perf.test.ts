import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDebugBundleSdk } from "../../../packages/sdk-node/src/index.js";
import { createFetchTransport } from "../../../packages/sdk-node/src/utils.js";

describe("sdk-node host safety, memory hygiene, and transport efficiency", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("invokes done() in Fastify onResponse and avoids mutating Express res.end when res.once exists", () => {
    const sdk = createDebugBundleSdk();
    sdk.init({
      projectToken: "dbundle_proj_test",
      environment: "production",
      transport: vi.fn().mockResolvedValue({ status: 202 })
    });

    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const fastifyDone = vi.fn();
    sdk.fastify()(
      { addHook: (name, handler) => hooks.set(name, handler) },
      {},
      fastifyDone
    );
    expect(fastifyDone).toHaveBeenCalledOnce();

    const onResponseDone = vi.fn();
    hooks.get("onResponse")?.(
      { method: "GET", url: "/health", headers: {}, query: {} },
      { statusCode: 200, elapsedTime: 2 },
      onResponseDone
    );
    expect(onResponseDone).toHaveBeenCalledOnce();

    // Express middleware should register res.once('finish') and leave res.end untouched.
    const originalEnd = vi.fn();
    const listeners = new Map<string, () => void>();
    const res = {
      statusCode: 200,
      end: originalEnd,
      once: (event: string, fn: () => void) => listeners.set(event, fn),
      off: vi.fn()
    };
    const next = vi.fn();
    sdk.express()(
      { method: "GET", path: "/orders", headers: {}, query: {} },
      res,
      next
    );
    expect(next).toHaveBeenCalledOnce();
    expect(res.end).toBe(originalEnd);
    expect(listeners.has("finish")).toBe(true);
    listeners.get("finish")?.();

    sdk.dispose();
  });

  it("attaches V8 heap ratio on exception capture and compresses large batches when compressBatches is enabled", async () => {
    const captured: unknown[] = [];
    const sdk = createDebugBundleSdk();
    sdk.init({
      projectToken: "dbundle_proj_test",
      environment: "production",
      transport: async (req) => {
        captured.push(...req.events);
        return { status: 202 };
      }
    });

    sdk.captureException(new Error("heap telemetry check"));
    await sdk.flush();

    const exc = captured[0] as { payload: { runtime: { framework_extras?: { heap_used_limit_ratio?: number } } } };
    expect(typeof exc.payload.runtime.framework_extras?.heap_used_limit_ratio).toBe("number");
    sdk.dispose();

    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => ({
      status: 202,
      headers: new Headers(),
      text: async () => JSON.stringify({ accepted: 1, rejected: 0 }),
      body: undefined,
      init
    })) as unknown as typeof fetch;

    const transport = createFetchTransport(fetchMock, "dbundle_proj_test", { compressBatches: true });
    const bigPayloadEvent = {
      event_type: "log_event",
      payload: { level: "error", message: "x".repeat(2_048), attributes: {} }
    };
    await transport({
      endpoint: "https://api.debugbundle.com/v1/events",
      events: [bigPayloadEvent as never],
      headers: {},
      timeout_ms: 5_000
    });

    const callInit = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as {
      headers: Record<string, string>;
      body: Uint8Array;
    };
    expect(callInit.headers["Content-Encoding"]).toBe("gzip");
    const decoded = JSON.parse(gunzipSync(Buffer.from(callInit.body)).toString("utf8"));
    expect(decoded.events).toHaveLength(1);
  });

  it("does not leak loggerRestorers across many per-request child loggers", () => {
    const sdk = createDebugBundleSdk();
    sdk.init({
      projectToken: "dbundle_proj_test",
      environment: "production",
      transport: vi.fn().mockResolvedValue({ status: 202 })
    });

    const writeSym = Symbol("pino.write");
    for (let i = 0; i < 120; i += 1) {
      const childLogger = {
        [writeSym]: () => undefined,
        info: () => undefined,
        error: () => undefined
      };
      sdk.attachLogger(childLogger);
    }

    const restorers = (sdk as unknown as { loggerRestorers: unknown[] }).loggerRestorers;
    expect(restorers.length).toBeLessThanOrEqual(64);
    sdk.dispose();
  });
});
