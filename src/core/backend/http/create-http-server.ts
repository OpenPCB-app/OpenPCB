import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DiagnosticsController } from "../controllers/diagnostics-controller";
import { HealthController } from "../controllers/health-controller";
import { ModuleRuntimeDiagnosticsController } from "../controllers/module-runtime-diagnostics-controller";
import { MentionController } from "../mentions/mention-controller";
import type { RequestContext, Middleware } from "./request-context";
import { HttpRouter } from "../router/http-router";
import { RouteParams } from "../router/route-params";
import type { HttpServerConfig } from "./server-config";
import { resolveAllowedOrigins } from "./cors";
import { createCorsMiddleware } from "../middleware/cors-middleware";
import { createErrorMiddleware } from "../middleware/error-middleware";
import { requestLoggingMiddleware } from "../middleware/request-logging-middleware";
import { requestIdMiddleware } from "../middleware/request-id-middleware";
import { boundedJsonBodyMiddleware, createLocalApiSecurityMiddleware } from "./local-api-security";

function resolveStaticDir(): string | null {
  const fromEnv = process.env.OPENPCB_STATIC_DIR;
  if (fromEnv) {
    const resolved = join(fromEnv);
    if (existsSync(resolved)) return resolved;
    return null;
  }
  if (process.env.NODE_ENV === "production") {
    const resourcesPath = (process as unknown as Record<string, unknown>).resourcesPath as string | undefined;
    if (resourcesPath) {
      const candidate = join(resourcesPath, "frontend-dist");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function contentTypeFor(pathname: string): string {
  if (pathname.endsWith(".html")) return "text/html; charset=utf-8";
  if (pathname.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (pathname.endsWith(".css")) return "text/css; charset=utf-8";
  if (pathname.endsWith(".json")) return "application/json; charset=utf-8";
  if (pathname.endsWith(".svg")) return "image/svg+xml";
  if (pathname.endsWith(".wasm")) return "application/wasm";
  return "application/octet-stream";
}

async function serveStaticFile(
  staticDir: string,
  pathname: string,
): Promise<Response | null> {
  const filePath = join(staticDir, pathname);
  if (!filePath.startsWith(staticDir)) {
    return null;
  }
  try {
    const file = await readFile(filePath);
    return new Response(file, {
      headers: { "content-type": contentTypeFor(filePath) },
    });
  } catch {
    return null;
  }
}

async function serveSpaFallback(staticDir: string): Promise<Response> {
  const indexPath = join(staticDir, "index.html");
  const file = await readFile(indexPath);
  return new Response(file, {
    headers: { "content-type": "text/html" },
  });
}

export interface StartedRuntimeServer {
  hostname: string;
  port: number;
  close(): Promise<void>;
}

export interface RuntimeServer {
  fetch(req: Request): Promise<Response>;
  start(): Promise<StartedRuntimeServer>;
}

function buildRequest(
  req: IncomingMessage,
  backendOrigin: string,
  controller: AbortController,
): Request {
  const url = new URL(req.url ?? "/", backendOrigin);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }

  const init: RequestInit & { duplex?: "half" } = {
    method: req.method,
    headers,
    signal: controller.signal,
  };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }
  return new Request(url, init);
}

/** A closed response never drains, so either event ends the wait. */
function drained(res: ServerResponse): Promise<void> {
  if (res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}

async function writeResponse(
  response: Response,
  res: ServerResponse,
): Promise<void> {
  res.statusCode = response.status;
  res.statusMessage = response.statusText;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Without backpressure an endless stream to a stalled client buffers here without bound.
      if (value && !res.write(value)) await drained(res);
      if (res.destroyed) {
        await reader.cancel();
        return;
      }
    }
    res.end();
  } finally {
    reader.releaseLock();
  }
}

function applyMiddlewares(
  ctx: RequestContext,
  middlewares: Middleware[],
  handler: () => Promise<Response>,
): Promise<Response> {
  let index = -1;
  const dispatch = async (current: number): Promise<Response> => {
    if (current <= index) {
      throw new Error("next() called multiple times");
    }
    index = current;
    const middleware = middlewares[current];
    if (!middleware) {
      return handler();
    }
    return middleware(ctx, () => dispatch(current + 1));
  };
  return dispatch(0);
}

export function createHttpServer(config: HttpServerConfig): RuntimeServer {
  let backendOrigin = `http://${config.host ?? "127.0.0.1"}:${config.port ?? 3000}`;
  const router = new HttpRouter();
  const diagnosticsController = new DiagnosticsController(config.diagnosticsStore);
  const moduleRuntimeDiagnosticsController = config.moduleRuntime
    ? new ModuleRuntimeDiagnosticsController(config.moduleRuntime)
    : null;

  const mentionController = new MentionController();

  router.get("/api/health", async () => HealthController.check());
  router.get("/api/diagnostics", async () => diagnosticsController.snapshot());
  router.post("/api/mentions/search", (ctx) => mentionController.search(ctx), MentionController.schemas.search);
  router.get("/api/mentions/resolve/:entityType/:entityId", (ctx) => mentionController.resolve(ctx), MentionController.schemas.resolve);
  router.post("/api/mentions/staleness", (ctx) => mentionController.checkStaleness(ctx), MentionController.schemas.checkStaleness);
  router.get("/api/mentions/types", (ctx) => mentionController.getTypes(ctx));
  router.get("/api/mentions/navigate/:entityType/:entityId", (ctx) => mentionController.getNavigationPath(ctx), MentionController.schemas.getNavigationPath);
  router.get("/api/modules/registry", async () => {
    if (!config.moduleRuntime) {
      return Response.json({
        modules: [],
        loadedModules: [],
      });
    }
    return Response.json(config.moduleRuntime.snapshot());
  });
  if (moduleRuntimeDiagnosticsController && process.env.OPENPCB_DEBUG_DIAGNOSTICS === "true") {
    router.get("/api/diagnostics/debug/modules", async () =>
      moduleRuntimeDiagnosticsController.snapshot(),
    );
  }
  const allowedOrigins = resolveAllowedOrigins({ allowedOrigins: config.allowedOrigins });
  for (const origin of config.localApi?.rendererOrigins ?? []) allowedOrigins.add(origin);
  if (config.localApi?.allowOpaqueOrigin) allowedOrigins.add("null");
  allowedOrigins.add(backendOrigin);
  const middlewares: Middleware[] = [
    requestIdMiddleware,
    requestLoggingMiddleware,
    createLocalApiSecurityMiddleware(config.localApi, () => backendOrigin),
    createCorsMiddleware(allowedOrigins),
    createErrorMiddleware(config.diagnosticsStore),
    boundedJsonBodyMiddleware,
  ];

  const staticDir = resolveStaticDir();

  const fetch = async (req: Request): Promise<Response> => {
    const requestId = req.headers.get("x-request-id") ?? crypto.randomUUID();
    const url = new URL(req.url);
    const ctx: RequestContext = {
      req,
      url,
      query: url.searchParams,
      params: new RouteParams({}),
      requestId,
      signal: req.signal,
      validated: {},
    };

    const baseHandler = async (): Promise<Response> => {
      // Serve static files first for non-API routes when in packaged mode
      if (
        staticDir &&
        req.method === "GET" &&
        !url.pathname.startsWith("/api/") &&
        !url.pathname.startsWith("/ws/")
      ) {
        const staticResponse = await serveStaticFile(staticDir, url.pathname);
        if (staticResponse) return staticResponse;
        return serveSpaFallback(staticDir);
      }

      if (
        url.pathname.startsWith("/api/modules/") &&
        url.pathname !== "/api/modules/registry" &&
        config.moduleRegistry
      ) {
        return config.moduleRegistry.dispatch(ctx);
      }
      return router.dispatch(ctx);
    };

    return applyMiddlewares(ctx, middlewares, baseHandler);
  };

  const start = (): Promise<StartedRuntimeServer> => {
    const hostname = config.host ?? "127.0.0.1";
    const port = config.port ?? 3000;
    const server = createServer((incoming, outgoing) => {
      const controller = new AbortController();
      // `aborted` is deprecated and does not fire on every runtime. The
      // request's own `close` is NOT a disconnect signal: it fires as soon as
      // a body-carrying request has been read, before the handler answers. A
      // disconnect is the RESPONSE closing before it finished — that is what
      // an SSE handler must learn about to unsubscribe. `abort()` is
      // idempotent. (S10 R2 #2, verified on Bun 1.4 and Node 22.)
      incoming.on("aborted", () => controller.abort());
      outgoing.on("close", () => {
        if (!outgoing.writableFinished) controller.abort();
      });
      void Promise.resolve().then(() => fetch(buildRequest(incoming, backendOrigin, controller)))
        .then((response) => writeResponse(response, outgoing))
        .catch(() => {
          if (!outgoing.headersSent) {
            outgoing.statusCode = 500;
            outgoing.setHeader("content-type", "application/problem+json");
          }
          outgoing.end(
            JSON.stringify({
              type: "about:blank",
              title: "Internal Server Error",
              status: 500,
              detail: "Request could not be processed",
            }),
          );
        });
    });

    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, hostname, () => {
        server.off("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Backend server did not expose a TCP address"));
          return;
        }
        backendOrigin = `http://${hostname}:${address.port}`;
        allowedOrigins.add(backendOrigin);
        resolve({
          hostname,
          port: address.port,
          close: () =>
            new Promise<void>((closeResolve, closeReject) => {
              server.close((error) => {
                if (error) closeReject(error);
                else closeResolve();
              });
            }),
        });
      });
    });
  };

  return { fetch, start };
}
