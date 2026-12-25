import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDebugBundleSdk } from "../../../packages/sdk-node/src/index.js";
import { NodeLifecycleHooks } from "../../../packages/sdk-node/src/lifecycle.js";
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

  it("handles lifecycle uncaughtException, unhandledRejection, console, signals, and dispose safely", async () => {
    const capture = vi.fn();
    const log = vi.fn();
    const flush = vi.fn().mockResolvedValue(undefined);
    const hooks = new NodeLifecycleHooks({ capture, log, flush });

    const installed = new Map<string, Array<(...args: unknown[]) => void>>();
    const onSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
      const list = installed.get(event) ?? [];
      list.push(listener);
      installed.set(event, list);
      return process;
    }) as typeof process.on);
    const offSpy = vi.spyOn(process, "off").mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
      const list = installed.get(event) ?? [];
      installed.set(event, list.filter((fn) => fn !== listener));
      return process;
    }) as typeof process.off);
    const listenersSpy = vi.spyOn(process, "listeners").mockImplementation(((event: string) => {
      return [...(installed.get(event) ?? [])];
    }) as typeof process.listeners);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const killSpy = vi.spyOn(process, "kill").mockImplementation((() => true) as never);

    // Idempotent registration
    hooks.captureExceptions();
    hooks.captureExceptions();
    hooks.captureRejections();
    hooks.captureRejections();
    hooks.registerShutdownFlush();
    hooks.registerShutdownFlush();

    // 1. uncaughtException with another listener present -> captures + flushes, does NOT exit
    const otherUncaught = vi.fn();
    installed.get("uncaughtException")?.push(otherUncaught);
    const uncaughtListener = installed.get("uncaughtException")?.[0];
    const err1 = new Error("shared crash");
    uncaughtListener?.(err1);
    expect(capture).toHaveBeenCalledWith(err1, true);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();

    // 2. uncaughtException as sole listener -> flushes with deadline and calls process.exit(1)
    installed.set("uncaughtException", uncaughtListener ? [uncaughtListener] : []);
    flush.mockRejectedValueOnce(new Error("flush fail"));
    const err2 = new Error("sole crash");
    uncaughtListener?.(err2);
    await new Promise((r) => setTimeout(r, 10));
    expect(capture).toHaveBeenCalledWith(err2, true);
    expect(exitSpy).toHaveBeenCalledWith(1);

    // 3. unhandledRejection -> captures (non-fatal) + flushes, swallows capture error
    capture.mockImplementationOnce(() => { throw new Error("capture boom"); });
    const rejectionListener = installed.get("unhandledRejection")?.[0];
    rejectionListener?.("rejected reason");
    expect(flush).toHaveBeenCalledTimes(3);

    // 4. beforeExit -> flushes
    const beforeExitListener = installed.get("beforeExit")?.[0];
    beforeExitListener?.();
    expect(flush).toHaveBeenCalledTimes(4);

    // 5. SIGINT with shared listener -> flushes only, does not re-emit signal
    const otherSigint = vi.fn();
    installed.get("SIGINT")?.push(otherSigint);
    const sigintListener = installed.get("SIGINT")?.[0];
    sigintListener?.();
    expect(killSpy).not.toHaveBeenCalled();

    // 6. SIGINT as sole listener -> removes self, flushes, re-emits via process.kill
    installed.set("SIGINT", sigintListener ? [sigintListener] : []);
    sigintListener?.();
    // Second call while exitingForSignal is ignored
    sigintListener?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGINT");

    // 7. SIGTERM as sole listener when process.kill throws -> falls back to process.exit(143)
    hooks.dispose();
    hooks.registerShutdownFlush();
    killSpy.mockImplementationOnce(() => { throw new Error("EPERM"); });
    const sigtermListener = installed.get("SIGTERM")?.[0];
    sigtermListener?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(exitSpy).toHaveBeenCalledWith(143);

    // 8. Console capture & restore on dispose
    const origError = console.error;
    const origWarn = console.warn;
    const mockError = vi.fn();
    const mockWarn = vi.fn();
    console.error = mockError;
    console.warn = mockWarn;
    try {
      hooks.captureConsole();
      hooks.captureConsole();
      console.error("err msg");
      console.warn("warn msg");
      expect(log).toHaveBeenCalledWith("err msg", "error");
      expect(log).toHaveBeenCalledWith("warn msg", "warning");
      hooks.dispose();
      expect(console.error).toBe(mockError);
      expect(console.warn).toBe(mockWarn);
    } finally {
      console.error = origError;
      console.warn = origWarn;
    }

    expect(onSpy).toHaveBeenCalled();
    expect(offSpy).toHaveBeenCalled();
    expect(listenersSpy).toHaveBeenCalled();
  });
});
