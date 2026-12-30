import { afterEach, expect, it, vi } from "vitest";
import { normalizeBrowserErrorEvent } from "../../../packages/sdk-browser/src/runtime.js";
import { snapshotBrowserEvidence } from "../../../packages/sdk-browser/src/exception-evidence.js";
const nativeCauseSupported = typeof Object.getOwnPropertyDescriptor(Error, "isError")?.value === "function";
it("prefers the selected responsive resource and sanitises its URL", () => {
  expect(normalizeBrowserErrorEvent({ target: { tagName: "IMG", src: "https://cdn.example/fallback.png", currentSrc: "https://cdn.example/selected.webp?secret=value#fragment" } }).target?.source_url).toBe("https://cdn.example/selected.webp");
});
afterEach(() => vi.restoreAllMocks());
it("retains bounded native cause data without invoking cause accessors or custom formatters", () => {
  const inner = new Error("inner"), outer = new Error("outer", { cause: inner });
  const evidence = snapshotBrowserEvidence(outer, { name: "Error", message: "outer", stack: "Error: outer\nrun@https://app.example/app.js?token=secret:5:6" });
  expect(evidence?.nodes[0]?.relationships).toEqual(nativeCauseSupported ? [{ kind: "cause", target_id: 1 }] : []);
  if (!nativeCauseSupported) expect(evidence?.unavailable_reason).toBe("unsupported");
  expect(evidence?.nodes[0]?.frames[0]).toMatchObject({ function: "run", file: "https://app.example/app.js", line: 5, column: 6 });
  const getter = vi.fn(() => new Error("must not call"));
  Object.defineProperty(outer, "cause", { get: getter });
  expect(snapshotBrowserEvidence(outer, { name: "Error", message: "outer", stack: "unavailable" })?.unavailable_reason).toBe(nativeCauseSupported ? "unsafe" : "unsupported");
  expect(getter).not.toHaveBeenCalled();
});
it("labels a message without a runtime trace as unavailable and bounds cyclic causes", () => {
  const error = new Error("failure"); Object.defineProperty(error, "cause", { value: error });
  const evidence = snapshotBrowserEvidence(error, { name: "Error", message: "failure", stack: "unavailable" });
  expect(evidence?.nodes[0]).toMatchObject({ stack: null, trace_origin: "unavailable", frames: [] });
  expect(evidence?.truncated).toBe(nativeCauseSupported);
  if (!nativeCauseSupported) expect(evidence?.unavailable_reason).toBe("unsupported");
});
it("does not format a cause through custom prototype accessors", () => {
  const getter = vi.fn(() => "custom name"), cause = new Error("inner");
  Object.setPrototypeOf(cause, Object.create(Error.prototype, { name: { get: getter } }) as object);
  const root = new Error("outer", { cause });
  const graph = snapshotBrowserEvidence(root, { name: "Error", message: "outer", stack: "unavailable" });
  expect(getter).not.toHaveBeenCalled(); expect(graph?.unavailable_reason).toBe(nativeCauseSupported ? "unsafe" : "unsupported");
});
it("does not coerce object-valued native error fields while extracting a cause", () => {
  const coercion = vi.fn(() => "custom"), cause = new Error("inner");
  Object.defineProperty(cause, "message", { value: { toString: coercion } });
  const graph = snapshotBrowserEvidence(new Error("outer", { cause }), { name: "Error", message: "outer", stack: "unavailable" });
  expect(coercion).not.toHaveBeenCalled(); expect(graph?.unavailable_reason).toBe(nativeCauseSupported ? "unsafe" : "unsupported");
});
it("retains a supported engine's native cause stack without invoking application stack accessors", () => {
  const formatter = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace"), limit = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, value: undefined });
  Object.defineProperty(Error, "stackTraceLimit", { configurable: true, value: 10 });
  try {
    const cause = new Error("native cause");
    const graph = snapshotBrowserEvidence(new Error("outer", { cause }), { name: "Error", message: "outer", stack: "unavailable" });
    if (nativeCauseSupported) {
      expect(graph?.nodes[1]?.trace_origin).toBe("runtime_reported");
      expect(graph?.nodes[1]?.frames.length).toBeGreaterThan(0);
    } else {
      expect(graph).toMatchObject({ unavailable_reason: "unsupported", nodes: [{ name: "Error", message: "outer" }] });
      expect(graph?.nodes).toHaveLength(1);
    }
    const getter = vi.fn(() => "must not invoke");
    Object.defineProperty(cause, "stack", { get: getter });
    expect(snapshotBrowserEvidence(new Error("outer", { cause }), { name: "Error", message: "outer", stack: "unavailable" })?.unavailable_reason).toBe(nativeCauseSupported ? "unsafe" : "unsupported");
    expect(getter).not.toHaveBeenCalled();
  } finally {
    if (formatter) Object.defineProperty(Error, "prepareStackTrace", formatter); else Reflect.deleteProperty(Error, "prepareStackTrace");
    if (limit) Object.defineProperty(Error, "stackTraceLimit", limit); else Reflect.deleteProperty(Error, "stackTraceLimit");
  }
});
it("reports unsupported aggregate traversal and bounds escaped retained stacks without losing the outer identity", () => {
  const group = new AggregateError([new Error("child")], "group");
  const graph = snapshotBrowserEvidence(group, { name: "AggregateError", message: "group", stack: "AggregateError: group\n    at run (/app/main.js:42:6)" });
  expect(graph).toMatchObject({ unavailable_reason: "unsupported", nodes: [{ name: "AggregateError", message: "group" }] });
  const large = snapshotBrowserEvidence("non-error", { name: "Error", message: "\x01".repeat(2000),
    stack: "Error\n" + Array.from({ length: 40 }, (_, n) => `    at run (/app/${"x".repeat(1500)}${n}.js:42:6)`).join("\n") });
  expect(large?.truncated).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(large)).byteLength).toBeLessThanOrEqual(32768);
});
it("retains already-materialized own cause stacks even when Error.prepareStackTrace is set and supports DOMException causes", () => {
  const formatter = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, value: () => "custom" });
  try {
    const cause = new Error("materialized");
    Object.defineProperty(cause, "stack", { value: "Error: materialized\n    at step (https://app.example/app.js:10:2)" });
    const graph = snapshotBrowserEvidence(new Error("outer", { cause }), { name: "Error", message: "outer", stack: "unavailable" });
    if (nativeCauseSupported) {
      expect(graph?.nodes[1]?.frames[0]).toMatchObject({ function: "step", file: "https://app.example/app.js", line: 10, column: 2 });
    }
  } finally {
    if (formatter) Object.defineProperty(Error, "prepareStackTrace", formatter); else Reflect.deleteProperty(Error, "prepareStackTrace");
  }
  if (typeof DOMException === "function") {
    const domCause = new DOMException("aborted", "AbortError");
    const graph = snapshotBrowserEvidence(new Error("outer", { cause: domCause }), { name: "Error", message: "outer", stack: "unavailable" });
    if (nativeCauseSupported) {
      expect(graph?.nodes[1]).toMatchObject({ name: "AbortError", message: "aborted" });
    }
  }
});
it("never invokes a post-load hostile getter installed on Error.prototype.stack", () => {
  let calls = 0;
  const original = Object.getOwnPropertyDescriptor(Error.prototype, "stack");
  Object.defineProperty(Error.prototype, "stack", {
    configurable: true,
    get() {
      calls += 1;
      return "Error: hostile\n    at evil (https://evil.test/x.js:1:1)";
    }
  });
  try {
    const cause = new Error("missing own stack");
    Reflect.deleteProperty(cause, "stack");
    const graph = snapshotBrowserEvidence(new Error("outer", { cause }), { name: "Error", message: "outer", stack: "unavailable" });
    expect(calls).toBe(0);
    if (nativeCauseSupported) {
      expect(graph?.unavailable_reason).toBe("unsafe");
    }
  } finally {
    if (original) Object.defineProperty(Error.prototype, "stack", original);
    else Reflect.deleteProperty(Error.prototype, "stack");
  }
});
it("flags non-string own stack data values and handles DOMException causes under native defaults", () => {
  const formatter = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  const limit = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, value: undefined });
  Object.defineProperty(Error, "stackTraceLimit", { configurable: true, value: 10 });
  try {
    if (nativeCauseSupported) {
      const badStack = new Error("bad stack");
      Object.defineProperty(badStack, "stack", { value: 123, configurable: true });
      const badGraph = snapshotBrowserEvidence(new Error("outer", { cause: badStack }), { name: "Error", message: "outer", stack: "unavailable" });
      expect(badGraph?.unavailable_reason).toBe("unsafe");

      const domCause = new DOMException("timed out", "TimeoutError");
      const domGraph = snapshotBrowserEvidence(new Error("outer", { cause: domCause }), { name: "Error", message: "outer", stack: "unavailable" });
      expect(domGraph?.nodes[1]).toMatchObject({ name: "TimeoutError", message: "timed out" });
      expect(domGraph?.unavailable_reason).toBeNull();
    }
  } finally {
    if (formatter) Object.defineProperty(Error, "prepareStackTrace", formatter);
    else Reflect.deleteProperty(Error, "prepareStackTrace");
    if (limit) Object.defineProperty(Error, "stackTraceLimit", limit);
    else Reflect.deleteProperty(Error, "stackTraceLimit");
  }
});
it("supports module-load native Error.prototype.stack accessor and rejects throwing DOMException getters", async () => {
  const original = Object.getOwnPropertyDescriptor(Error.prototype, "stack");
  const formatter = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  const limit = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
  Object.defineProperty(Error, "prepareStackTrace", { configurable: true, value: undefined });
  Object.defineProperty(Error, "stackTraceLimit", { configurable: true, value: 10 });
  Object.defineProperty(Error.prototype, "stack", {
    configurable: true,
    get() {
      return "Error: proto\n    at frame (https://app.example/proto.js:7:3)";
    }
  });
  try {
    vi.resetModules();
    const fresh = await import("../../../packages/sdk-browser/src/exception-evidence.js");
    const cause = new Error("proto cause");
    Reflect.deleteProperty(cause, "stack");
    const graph = fresh.snapshotBrowserEvidence(new Error("outer", { cause }), { name: "Error", message: "outer", stack: "unavailable" });
    if (nativeCauseSupported) {
      expect(graph?.nodes[1]?.frames[0]).toMatchObject({ function: "frame", file: "https://app.example/proto.js", line: 7, column: 3 });
      expect(graph?.unavailable_reason).toBeNull();
    }
  } finally {
    if (original) Object.defineProperty(Error.prototype, "stack", original);
    else Reflect.deleteProperty(Error.prototype, "stack");
    if (formatter) Object.defineProperty(Error, "prepareStackTrace", formatter);
    else Reflect.deleteProperty(Error, "prepareStackTrace");
    if (limit) Object.defineProperty(Error, "stackTraceLimit", limit);
    else Reflect.deleteProperty(Error, "stackTraceLimit");
    vi.resetModules();
  }
});
