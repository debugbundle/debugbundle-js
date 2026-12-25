import { formatNodeConsoleMessage } from "./event-support.js";
import type { LogLevel } from "./types.js";
import { inInternalDiagnostic } from "./internal-diagnostics.js";

const SHUTDOWN_FLUSH_DEADLINE_MS = 1_500;

function flushWithDeadline(flush: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, SHUTDOWN_FLUSH_DEADLINE_MS);
    timer.unref?.();
    void flush()
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

/** Own only the listeners installed by this instance; dispose is idempotent. */
export class NodeLifecycleHooks {
  private uncaught: ((error: Error) => void) | null = null;
  private rejection: ((reason: unknown) => void) | null = null;
  private sigint: (() => void) | null = null;
  private sigterm: (() => void) | null = null;
  private beforeExit: (() => void) | null = null;
  private error: typeof console.error | null = null;
  private warn: typeof console.warn | null = null;
  private exitingForSignal = false;
  constructor(private readonly api: { capture(error: unknown, fatal: boolean): void; log(message: string, level: LogLevel): void; flush(): Promise<void> }) {}
  captureExceptions(): void {
    if (this.uncaught !== null) return;
    this.uncaught = (error) => {
      try { this.api.capture(error, true); } catch { /* Never mask host crash. */ }
      const hasOtherHandlers = process.listeners("uncaughtException").some((listener) => listener !== this.uncaught);
      if (hasOtherHandlers) {
        void this.api.flush();
        return;
      }
      // No host uncaughtException handler exists: flush with a short bound, then exit fatally
      // instead of keeping a corrupted Node process alive.
      void flushWithDeadline(() => this.api.flush()).finally(() => {
        process.exit(1);
      });
    };
    process.on("uncaughtException", this.uncaught);
  }
  captureRejections(): void {
    if (this.rejection !== null) return;
    this.rejection = (reason) => {
      try { this.api.capture(reason, false); } catch { /* Never mask rejection. */ }
      void this.api.flush();
    };
    process.on("unhandledRejection", this.rejection);
  }
  captureConsole(): void {
    if (this.error !== null || this.warn !== null) return;
    this.error = console.error; this.warn = console.warn;
    // Custom console sinks can return a Promise to the diagnostic callback.
    console.error = (...args: unknown[]) => { const result = this.error?.(...args); try { if (!inInternalDiagnostic()) this.api.log(formatNodeConsoleMessage(args), "error"); } catch { /* Preserve native console output. */ } return result; };
    console.warn = (...args: unknown[]) => { const result = this.warn?.(...args); try { if (!inInternalDiagnostic()) this.api.log(formatNodeConsoleMessage(args), "warning"); } catch { /* Preserve native console output. */ } return result; };
  }
  registerShutdownFlush(): void {
    if (this.sigint !== null || this.sigterm !== null) return;
    const makeSignalHandler = (signalName: "SIGINT" | "SIGTERM"): (() => void) => {
      const handler = (): void => {
        const hasOtherHandlers = process.listeners(signalName).some((listener) => listener !== handler);
        if (hasOtherHandlers) {
          void this.api.flush();
          return;
        }
        if (this.exitingForSignal) return;
        this.exitingForSignal = true;
        process.off(signalName, handler);
        void flushWithDeadline(() => this.api.flush()).finally(() => {
          try { process.kill(process.pid, signalName); } catch { process.exit(signalName === "SIGINT" ? 130 : 143); }
        });
      };
      return handler;
    };
    this.sigint = makeSignalHandler("SIGINT");
    this.sigterm = makeSignalHandler("SIGTERM");
    this.beforeExit = () => { void this.api.flush(); };
    process.on("SIGINT", this.sigint);
    process.on("SIGTERM", this.sigterm);
    process.on("beforeExit", this.beforeExit);
  }
  dispose(): void {
    if (this.uncaught !== null) process.off("uncaughtException", this.uncaught);
    if (this.rejection !== null) process.off("unhandledRejection", this.rejection);
    if (this.sigint !== null) process.off("SIGINT", this.sigint);
    if (this.sigterm !== null) process.off("SIGTERM", this.sigterm);
    if (this.beforeExit !== null) process.off("beforeExit", this.beforeExit);
    if (this.error !== null) console.error = this.error;
    if (this.warn !== null) console.warn = this.warn;
    this.uncaught = null; this.rejection = null; this.sigint = null; this.sigterm = null; this.beforeExit = null; this.error = null; this.warn = null; this.exitingForSignal = false;
  }
}
