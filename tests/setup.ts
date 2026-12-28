import { afterEach, beforeEach } from "vitest";

// Node 26 exposes a real in-memory globalThis.sessionStorage shared across
// tests in the same worker file. Clear it between tests so cached sdk/config
// responses from one test never leak into the next.
function clearSessionStorage(): void {
  try {
    (globalThis as { sessionStorage?: { clear?: () => void } }).sessionStorage?.clear?.();
  } catch {
    // Ignore environments where sessionStorage getter is restricted.
  }
}

beforeEach(clearSessionStorage);
afterEach(clearSessionStorage);
