import { it, expect, vi } from "vitest";
import { createDebugBundleSdk } from "../../../packages/sdk-node/src/index.js";

function isSecurityUrl(url: unknown) {
  return typeof url === "string" && url.endsWith("/v1/security/events");
}

function connectedConfig(fetchImpl: typeof fetch) {
  return {
    projectToken: "test",
    environment: "production",
    fetchImpl,
    captureConsole: false,
    autoDetectLoggers: false,
    security: {
      sourceSecret: "dbundle_sec_" + "1".repeat(64),
      referenceKey: "2".repeat(64),
      keyVersion: 1,
      tenant: "acme"
    }
  };
}

it("serializes the approved action once and never coerces key material", async () => {
  const sdk = createDebugBundleSdk();
  const bodies: string[] = [];
  const config = connectedConfig(async (url, init) => {
    if (isSecurityUrl(url) && typeof init?.body === "string") bodies.push(init.body);
    return new Response(null, { status: 401 });
  });
  for (const key of ["sourceSecret", "referenceKey"] as const) {
    sdk.init({ ...config, security: { ...config.security, [key]: [config.security[key]] } });
    sdk.security.signInFailed();
    await sdk.flush();
  }
  sdk.init(config);
  let reads = 0;
  sdk.security.accessDenied({
    actorRef: "actor",
    get action() {
      return (++reads === 1 ? "role_change" : "private") as "role_change";
    }
  });
  await sdk.flush();
  sdk.dispose();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("role_change");
  expect(reads).toBe(1);
});

it("prevents recursive queue admission and contains rejected asynchronous vetoes", async () => {
  const sdk = createDebugBundleSdk();
  const sizes: number[] = [];
  const config = connectedConfig(async (url, init) => {
    if (isSecurityUrl(url) && typeof init?.body === "string") {
      sizes.push((JSON.parse(init.body) as { events: unknown[] }).events.length);
    }
    return new Response(null, { status: 401 });
  });
  let calls = 0;
  const allow = () => {
    if (++calls === 1) sdk.security.signInFailed();
    return true;
  };
  sdk.init({ ...config, security: { ...config.security, allow } });
  sdk.security.signInFailed();
  await sdk.flush();
  const invalid = () => Promise.reject(new Error("unsupported hook")) as unknown as boolean;
  sdk.init({ ...config, security: { ...config.security, allow: invalid } });
  sdk.security.signInFailed();
  await sdk.flush();
  sdk.dispose();
  expect(calls).toBe(1);
  expect(sizes).toEqual([1]);
});

it.each(["timer", "manual"])("flush drains decisions queued during an earlier %s send", async (mode) => {
  vi.useFakeTimers();
  const sdk = createDebugBundleSdk();
  try {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    let requests = 0;
    sdk.init(connectedConfig(async (url) => {
      if (!isSecurityUrl(url)) return new Response(null, { status: 401 });
      if (++requests === 1) await waiting;
      return Response.json({ results: [{ index: 0, status: "accepted" }] }, { status: 202 });
    }));
    sdk.security.signInFailed();
    const first = mode === "manual" ? sdk.flush() : undefined;
    await vi.advanceTimersByTimeAsync(mode === "manual" ? 0 : 1000);
    expect(requests).toBe(1);
    sdk.security.signInFailed();
    const shutdown = sdk.flush();
    release();
    await Promise.all([shutdown, first]);
    expect(requests).toBe(2);
    expect(sdk.security.dropped).toBe(0);
  } finally {
    sdk.dispose();
    vi.useRealTimers();
  }
});

it("isolates pending delivery results across reinitialization", async () => {
  const sdk = createDebugBundleSdk();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const sending = new Promise<void>((resolve) => { started = resolve; });
  const config = connectedConfig(async (url) => {
    if (isSecurityUrl(url)) {
      started();
      await waiting;
    }
    return new Response(null, { status: 401 });
  });
  sdk.init(config);
  sdk.security.signInFailed();
  const first = sdk.flush();
  await sending;
  sdk.init(config);
  release();
  await first;
  expect(sdk.security.dropped).toBe(0);
  sdk.dispose();
});

it("keeps decisions private in custom local-only environments and custom transports", async () => {
  const sdk = createDebugBundleSdk();
  const attempts = vi.fn();
  const config = connectedConfig(async (url) => {
    if (isSecurityUrl(url)) attempts();
    return new Response(null, { status: 401 });
  });
  const transport = vi.fn(async () => ({ status: 202 }));
  for (const options of [
    { environment: "preview", projectMode: "local-only" as const },
    { environment: "development" },
    { transport }
  ]) {
    sdk.init({ ...config, ...options });
    sdk.security.signInFailed();
    await sdk.flush();
  }
  sdk.dispose();
  expect(attempts).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it("allows ordinary automatic delivery while private delivery waits for a receipt", async () => {
  const sdk = createDebugBundleSdk();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const sending = new Promise<void>((resolve) => { started = resolve; });
  const ordinary: string[] = [];
  const config = connectedConfig(async (url, init) => {
    if (isSecurityUrl(url)) {
      started();
      await waiting;
      return Response.json({ results: [{ index: 0, status: "accepted" }] }, { status: 202 });
    }
    if (init?.method === "POST" && typeof init.body === "string") {
      ordinary.push(init.body);
      return Response.json({ accepted: 1, rejected: 0, errors: [] }, { status: 202 });
    }
    return new Response(null, { status: 401 });
  });
  sdk.init({ ...config, batchSize: 1 });
  sdk.security.signInFailed();
  const flight = sdk.flush();
  try {
    await sending;
    await new Promise<void>((resolve) => setImmediate(resolve));
    sdk.captureLog("ordinary", "error");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ordinary).toHaveLength(1);
    expect(ordinary[0]).toContain("ordinary");
    expect(ordinary[0]).not.toMatch(/auth\.sign_in_failed|dbundle_sec_/);
  } finally {
    release();
    await flight;
    sdk.dispose();
  }
});

it("ships only keyed references over the isolated server path, with stable retry ids", async () => {
  const sdk = createDebugBundleSdk();
  const requests: RequestInit[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/v1/security/events") && init) {
      requests.push(init);
      if (requests.length === 1) throw Error("transient");
      return Response.json(
        { results: [0, 1, 2, 3].map((index) => ({ index, status: "accepted" })) },
        { status: 202 }
      );
    }
    return new Response(null, { status: 404 });
  });
  const security = {
    sourceSecret: "dbundle_sec_" + "1".repeat(64),
    referenceKey: "2".repeat(64),
    keyVersion: 1,
    tenant: "acme"
  };
  sdk.init({
    projectToken: "test",
    environment: "production",
    fetchImpl,
    captureConsole: false,
    autoDetectLoggers: false,
    security
  });
  sdk.security.signInFailed({ accountRef: "opaque-7" });
  sdk.security.frameworkDecision("access_denied");
  sdk.security.frameworkDecision("not_a_decision" as "access_denied");
  sdk.security.accessDenied({ actorRef: "opaque-7", action: "data_export" });
  sdk.security.credentialRevokedUse({ credentialRef: "opaque-7" });
  await sdk.flush();
  sdk.dispose();
  expect(requests).toHaveLength(2);
  const body = requests[0]?.body;
  if (typeof body !== "string") throw Error("missing security request body");
  expect(requests[1]?.body).toBe(body);
  expect(body).not.toMatch(/opaque-7|acme|dbundle_sec_/);
  const events = JSON.parse(body).events;
  expect(events[0].account_ref.digest).toBe(
    "384daec88bf9ab16f35e05ca7b50954529d67e194db4d0cf6458c12c045a0da5"
  );
  expect(events).toHaveLength(4);
  expect(events[1]).toMatchObject({name:"framework.decision",action:"access_denied"});
  expect(JSON.stringify(events[1])).not.toContain("_ref");
  expect(events[2].actor_ref.digest).not.toBe(events[0].account_ref.digest);
  expect(requests[0]?.redirect).toBe("error");
  expect(() => sdk.security.signInFailed({ accountRef: "x" })).not.toThrow();
});
it("rejects weak keys, malformed ids and insecure destinations before scheduling", async () => {
  const sdk = createDebugBundleSdk();
  const requests: RequestInit[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/security/") && init) requests.push(init);
    return new Response(null, { status: 401 });
  });
  const security = {
    sourceSecret: "dbundle_sec_" + "1".repeat(64),
    referenceKey: "2".repeat(64),
    keyVersion: 1,
    tenant: "acme"
  };
  const init = {
    projectToken: "test",
    environment: "production",
    fetchImpl,
    captureConsole: false,
    autoDetectLoggers: false
  };
  for (const options of [
    { security, endpoint: "http://example.test/v1/events" },
    { security: { ...security, referenceKey: "short" } },
    { security: { ...security, keyVersion: 0 } },
    { security: { ...security, tenant: "" } }
  ]) {
    sdk.init({ ...init, ...options });
    sdk.security.signInFailed();
    await sdk.flush();
  }
  sdk.init({ ...init, security });
  sdk.security.signInFailed({ accountRef: "person@example.com" });
  sdk.security.accessDenied({ actorRef: "", action: "data_export" });
  sdk.security.credentialRevokedUse({ credentialRef: "" });
  sdk.security.signInFailed();
  await sdk.flush();
  sdk.dispose();
  expect(requests).toHaveLength(1);
  const body = requests[0]?.body;
  if (typeof body !== "string") throw Error("missing security request body");
  expect(JSON.parse(body).events).toHaveLength(1);
  expect(body).not.toContain("_ref");
});
it("bounds the queue and batches, vetoes decisions locally and counts failed delivery", async () => {
  const sdk = createDebugBundleSdk();
  const batches: number[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (String(url).includes("/security/") && typeof init?.body === "string")
      batches.push((JSON.parse(init.body) as { events: unknown[] }).events.length);
    return new Response(null, { status: 401 });
  });
  sdk.init({
    projectToken: "test",
    environment: "production",
    fetchImpl,
    captureConsole: false,
    autoDetectLoggers: false,
    security: {
      sourceSecret: "dbundle_sec_" + "3".repeat(64),
      referenceKey: "4".repeat(64),
      keyVersion: 1,
      tenant: "acme",
      allow: (name) => name === "auth.sign_in_failed"
    }
  });
  sdk.security.credentialRevokedUse({ credentialRef: "vetoed" });
  for (let i = 0; i < 101; i++) sdk.security.signInFailed();
  expect(sdk.security.dropped).toBe(1);
  await sdk.flush();
  expect(batches).toEqual([25, 25, 25, 25]);
  expect(sdk.security.dropped).toBe(101);
  sdk.dispose();
});
it("stays silent without explicit secure connected configuration", async () => {
  const sdk = createDebugBundleSdk();
  const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
  sdk.init({ projectToken: "test", fetchImpl, captureConsole: false, autoDetectLoggers: false });
  sdk.security.signInFailed({});
  await sdk.flush();
  sdk.dispose();
  expect(fetchImpl.mock.calls.some((c) => String(c[0]).includes("/security/"))).toBe(false);
});

it("supports identity-free framework decisions without a referenceKey, path-prefixed endpoints, stale receipts, and diagnostics", async () => {
  const sdk = createDebugBundleSdk();
  const diagnostics: string[] = [];
  const urls: string[] = [];
  const bodies: string[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (isSecurityUrl(url) && typeof init?.body === "string") {
      urls.push(String(url));
      bodies.push(init.body);
      return Response.json(
        {
          results: [
            { index: 0, status: "accepted" },
            { index: 1, status: "stale" }
          ]
        },
        { status: 202 }
      );
    }
    return new Response(null, { status: 404 });
  });
  sdk.init({
    projectToken: "test",
    environment: "production",
    endpoint: "https://ops.example.test/debugbundle/v1/events",
    fetchImpl,
    captureConsole: false,
    autoDetectLoggers: false,
    onDiagnostic: (event) => diagnostics.push(event.code),
    security: {
      sourceSecret: "dbundle_sec_" + "5".repeat(64)
    }
  });
  sdk.security.frameworkDecision("account_locked");
  sdk.security.signInFailed();
  // Referenced calls without a referenceKey drop safely without throwing.
  sdk.security.signInFailed({ accountRef: "opaque-7" });
  expect(sdk.security.dropped).toBe(1);
  await sdk.flush();
  expect(urls).toEqual(["https://ops.example.test/debugbundle/v1/security/events"]);
  expect(bodies).toHaveLength(1);
  // Stale receipts are durably stored and must not increment dropped.
  expect(sdk.security.dropped).toBe(1);
  expect(diagnostics).toEqual([]);

  // Invalid configuration emits a diagnostic code instead of failing silently.
  sdk.init({
    projectToken: "test",
    environment: "production",
    endpoint: "http://example.test/v1/events",
    fetchImpl,
    captureConsole: false,
    autoDetectLoggers: false,
    onDiagnostic: (event) => diagnostics.push(event.code),
    security: { sourceSecret: "dbundle_sec_" + "5".repeat(64) }
  });
  expect(diagnostics).toContain("security_config_invalid");
  sdk.dispose();
});
