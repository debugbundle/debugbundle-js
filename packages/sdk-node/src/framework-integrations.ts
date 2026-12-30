import { types } from "node:util";
import { watchNodeRequestEnd } from "./request-lifecycle.js";
import type {
  CaptureRequestInput,
  CaptureResponseInput,
  FrameworkSdkBridge,
  NextApiHandler,
  NextWrappedHandler
} from "./types.js";

function buildRequestSnapshot(input: {
  method: string | undefined;
  path: string | undefined;
  headers: Record<string, unknown> | undefined;
  query: Record<string, unknown> | undefined;
  body: unknown;
  routeTemplate: string | null | undefined;
}): CaptureRequestInput {
  return {
    ...(input.method === undefined ? {} : { method: input.method }),
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.headers === undefined ? {} : { headers: input.headers }),
    ...(input.query === undefined ? {} : { query: input.query }),
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.routeTemplate === undefined ? {} : { routeTemplate: input.routeTemplate })
  };
}

function buildResponseSnapshot(input: {
  statusCode?: number;
  durationMs?: number;
}): CaptureResponseInput {
  return {
    ...(input.statusCode === undefined ? {} : { statusCode: input.statusCode }),
    ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs })
  };
}

function captureWithConsoleFallback(sdk: FrameworkSdkBridge, logger: unknown): void {
  const attached = sdk.attachLogger(logger);
  if (!attached) {
    sdk.captureConsole();
  }
}

function expressRequestSnapshot(request: {
  method?: string;
  path?: string;
  originalUrl?: string;
  url?: string;
  headers?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  route?: { path?: string };
}): CaptureRequestInput {
  return buildRequestSnapshot({
    method: request.method,
    path: request.path ?? request.originalUrl ?? request.url,
    headers: request.headers,
    query: request.query,
    body: request.body,
    routeTemplate: request.route?.path ?? null
  });
}

export function createExpressMiddleware(sdk: FrameworkSdkBridge): (
  req: {
    method?: string;
    path?: string;
    originalUrl?: string;
    url?: string;
    headers?: Record<string, unknown>;
    query?: Record<string, unknown>;
    body?: unknown;
    route?: { path?: string };
    app?: { locals?: { logger?: unknown }; logger?: unknown };
    logger?: unknown;
    log?: unknown;
  },
  res: { statusCode?: number; end?: (...args: unknown[]) => unknown; once?: (event: string, listener: () => void) => unknown; off?: (event: string, listener: () => void) => unknown },
  next: (error?: unknown) => void
) => void {
  return (req, res, next): void => {
    const requestSnapshot = expressRequestSnapshot(req);
    const shouldInstrumentRequest = sdk.shouldInstrumentRequest?.bind(sdk) ?? (() => true);
    if (!shouldInstrumentRequest(requestSnapshot)) {
      next();
      return;
    }

    const run = sdk.runWithRequestContext?.bind(sdk) ?? ((_: CaptureRequestInput, callback: () => void) => callback());

    run(requestSnapshot, () => {
      const lifecycle = watchNodeRequestEnd(sdk, req, res);
      captureWithConsoleFallback(sdk, req.app?.locals?.logger ?? req.app?.logger ?? req.logger ?? req.log);

      const startedAt = Date.now();
      let requestCaptured = false;

      const finalize = (): void => {
        if (requestCaptured) {
          return;
        }

        requestCaptured = true;
        try {
          sdk.captureRequest(
            requestSnapshot,
            buildResponseSnapshot({
              ...(res.statusCode === undefined ? {} : { statusCode: res.statusCode }),
              durationMs: Date.now() - startedAt
            })
          );
        } catch {
          // Never disrupt host Express response completion.
        }
      };

      if (typeof res.once === "function") {
        // Avoid mutating res.end per request; observe standard Node finish/close events instead.
        res.once("finish", finalize);
        res.once("close", finalize);
      } else if (typeof res.end === "function") {
        const originalEnd = res.end;
        res.end = (...args: unknown[]): unknown => {
          finalize();
          try { return Reflect.apply(originalEnd, res, args); } finally { if (!lifecycle.usesEvents) lifecycle.finish(); }
        };
      }

      next();
    }, req);
  };
}

export function createFastifyPlugin(sdk: FrameworkSdkBridge): (
  fastify: {
    log?: unknown;
    addHook: (name: string, handler: (...args: unknown[]) => unknown) => void;
  },
  options: Record<string, unknown>,
  done: () => void
) => void {
  return (fastify, _options, done): void => {
    captureWithConsoleFallback(sdk, fastify.log);

    const onRequest = (...args: unknown[]): void => {
      const [request, reply, next] = args as [
        {
          method?: string;
          url?: string;
          headers?: Record<string, unknown>;
          query?: Record<string, unknown>;
          body?: unknown;
          routeOptions?: { url?: string };
        },
        { raw?: { once?: (event: string, listener: () => void) => unknown; off?: (event: string, listener: () => void) => unknown } },
        () => void
      ];

      const requestSnapshot = buildRequestSnapshot({
        method: request.method,
        path: request.url,
        headers: request.headers,
        query: request.query,
        body: request.body,
        routeTemplate: request.routeOptions?.url ?? null
      });
      const shouldInstrumentRequest = sdk.shouldInstrumentRequest?.bind(sdk) ?? (() => true);
      if (!shouldInstrumentRequest(requestSnapshot)) {
        next();
        return;
      }

      const run = sdk.runWithRequestContext?.bind(sdk) ?? ((_: CaptureRequestInput, callback: () => void) => callback());
      run(requestSnapshot, () => { watchNodeRequestEnd(sdk, request, reply?.raw); next(); }, request);
    };

    fastify.addHook("onRequest", onRequest);

    const onResponse = (...args: unknown[]): void => {
      const [request, reply, done] = args as [
        {
          method?: string;
          url?: string;
          headers?: Record<string, unknown>;
          query?: Record<string, unknown>;
          body?: unknown;
          routeOptions?: { url?: string };
        },
        { statusCode?: number; elapsedTime?: number },
        (() => void) | undefined
      ];

      try {
        const requestSnapshot = buildRequestSnapshot({
          method: request.method,
          path: request.url,
          headers: request.headers,
          query: request.query,
          body: request.body,
          routeTemplate: request.routeOptions?.url ?? null
        });
        const shouldInstrumentRequest = sdk.shouldInstrumentRequest?.bind(sdk) ?? (() => true);
        if (!shouldInstrumentRequest(requestSnapshot)) {
          return;
        }

        try {
          sdk.captureRequest(
            requestSnapshot,
            buildResponseSnapshot({
              ...(reply.statusCode === undefined ? {} : { statusCode: reply.statusCode }),
              ...(reply.elapsedTime === undefined ? {} : { durationMs: reply.elapsedTime })
            })
          );
        } finally {
          sdk.finishRequestContext?.(request);
        }
      } catch {
        // Never block Fastify response completion.
      } finally {
        done?.();
      }
    };

    fastify.addHook("onResponse", onResponse);

    const resolveFastifyErrorStatusCode = (replyStatusCode: unknown, error: unknown): number => {
      if (typeof error === "object" && error !== null && !types.isProxy(error)) {
        try {
          const descriptor = Object.getOwnPropertyDescriptor(error, "statusCode");
          const statusCode: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
          if (typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599) {
            return statusCode;
          }
        } catch {
          // Never execute hostile statusCode accessors.
        }
      }

      if (typeof replyStatusCode === "number" && Number.isInteger(replyStatusCode) && replyStatusCode >= 400 && replyStatusCode <= 599) {
        return replyStatusCode;
      }

      return 500;
    };

    const onError = (...args: unknown[]): void => {
      const [request, reply, error, done] = args as [
        {
          method?: string;
          url?: string;
          headers?: Record<string, unknown>;
          query?: Record<string, unknown>;
          body?: unknown;
          routeOptions?: { url?: string };
        } | undefined,
        { statusCode?: number } | undefined,
        unknown,
        (() => void) | undefined
      ];

      try {
        const requestSnapshot = buildRequestSnapshot({
          method: request?.method,
          path: request?.url,
          headers: request?.headers,
          query: request?.query,
          body: request?.body,
          routeTemplate: request?.routeOptions?.url ?? null
        });
        const shouldInstrumentRequest = sdk.shouldInstrumentRequest?.bind(sdk) ?? (() => true);
        if (!shouldInstrumentRequest(requestSnapshot)) {
          return;
        }

        const statusCode = resolveFastifyErrorStatusCode(reply?.statusCode, error);
        // 4xx Fastify errors (invalid JSON, payload too large, schema validation)
        // are client errors handled via onResponse request_event capture, not backend exceptions.
        if (statusCode >= 400 && statusCode < 500) {
          return;
        }

        sdk.captureException(error, {
          handled: false,
          request: requestSnapshot,
          response: buildResponseSnapshot({
            statusCode
          })
        });
      } catch {
        // Never disrupt Fastify error handling.
      } finally {
        done?.();
      }
    };

    fastify.addHook("onError", onError);

    done();
  };
}

export function createNextHandlerWrapper<Request extends {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  logger?: unknown;
  log?: unknown;
}, Response extends { statusCode?: number; end?: (...args: unknown[]) => unknown }, Result>(
  sdk: FrameworkSdkBridge,
  handler: NextApiHandler<Request, Response, Result>
): NextWrappedHandler<Request, Response, Result> {
  return async (request, response): Promise<Result> => {
    const requestSnapshot = buildRequestSnapshot({
      method: request.method,
      path: request.url,
      headers: request.headers,
      query: request.query,
      body: request.body,
      routeTemplate: request.url ?? null
    });
    const shouldInstrumentRequest = sdk.shouldInstrumentRequest?.bind(sdk) ?? (() => true);
    if (!shouldInstrumentRequest(requestSnapshot)) {
      return handler(request, response);
    }

    const run = sdk.runWithRequestContext?.bind(sdk) ?? ((_: CaptureRequestInput, callback: () => Promise<Result>) => callback());

    return run(requestSnapshot, async () => {
      const lifecycle = watchNodeRequestEnd(sdk, request, response);
      captureWithConsoleFallback(sdk, request.logger ?? request.log);
      const startedAt = Date.now();
      let requestCaptured = false;
      const finalizeRequest = (fallbackStatusCode?: number): void => {
        if (requestCaptured) {
          return;
        }
        requestCaptured = true;
        const statusCode = response.statusCode ?? fallbackStatusCode;
        sdk.captureRequest(
          requestSnapshot,
          buildResponseSnapshot({
            ...(statusCode === undefined ? {} : { statusCode }),
            durationMs: Date.now() - startedAt
          })
        );
      };
      const originalEnd = typeof response.end === "function" ? response.end : undefined;
      if (originalEnd !== undefined) {
        response.end = (...args: unknown[]): unknown => {
          finalizeRequest();
          return Reflect.apply(originalEnd, response, args);
        };
      }

      try {
        const result = await handler(request, response);
        finalizeRequest();
        return result;
      } catch (error) {
        finalizeRequest(500);
        sdk.captureException(error, {
          handled: false,
          request: requestSnapshot,
          response: buildResponseSnapshot({
            statusCode: response.statusCode ?? 500
          })
        });
        throw error;
      } finally { if (!lifecycle.usesEvents) lifecycle.finish(); }
    }, request);
  };
}