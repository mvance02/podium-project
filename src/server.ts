import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { GatewayConfig, RouteConfig } from "./config/types.ts";
import { gatewayError, type GatewayResponse, type HeaderMap, type RequestContext } from "./context.ts";
import { buildRoutePipeline, type RoutePipeline } from "./pipeline.ts";
import { canonicalizePath, hasAmbiguousEncoding, matchRoute, stripPrefix } from "./router.ts";

/** Client request bodies are buffered (needed for retries and body transforms), so they are capped. */
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

export type Logger = (entry: Record<string, unknown>) => void;

export interface GatewayOptions {
  readonly log?: Logger;
}

export interface Gateway {
  readonly server: http.Server;
  /** Stops accepting connections, stops background timers, and resolves once in-flight requests finish. */
  close(): Promise<void>;
}

const jsonLogger: Logger = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);

class BodyTooLargeError extends Error {}
class ClientAbortedError extends Error {}

/**
 * Builds the gateway HTTP server from a validated config. Each route's pipeline
 * (and its state: rate-limit buckets, breaker, balancer cursor) is built once
 * here, not per request.
 */
export function createGateway(config: GatewayConfig, options: GatewayOptions = {}): Gateway {
  const log = options.log ?? jsonLogger;
  const startedAt = Date.now();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  const pipelines = new Map<RouteConfig, RoutePipeline>(
    config.routes.map((route) => [route, buildRoutePipeline(route, agent)]),
  );

  const server = http.createServer((req, res) => {
    const started = performance.now();
    const clientAbort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) clientAbort.abort();
    });
    handleRequest(req, clientAbort.signal, config, pipelines, startedAt)
      .catch((err: unknown) => {
        log({ level: "error", msg: "unhandled gateway error", error: String(err), path: req.url });
        return gatewayError(500, "internal_error", "the gateway encountered an unexpected error");
      })
      .then((response) => {
        writeResponse(res, response);
        log({
          level: "info",
          method: req.method,
          path: req.url,
          status: response.status,
          duration_ms: Math.round(performance.now() - started),
          client_ip: req.socket.remoteAddress,
        });
      })
      // Last line of defence: a failure while writing the response must cost one
      // connection, never the whole process.
      .catch((err: unknown) => {
        log({ level: "error", msg: "failed to write response", error: String(err), path: req.url });
        res.destroy();
      });
  });

  return {
    server,
    close: () =>
      new Promise((resolve) => {
        for (const pipeline of pipelines.values()) pipeline.close();
        server.close(() => resolve());
        server.closeIdleConnections();
        agent.destroy();
      }),
  };
}

async function handleRequest(
  req: IncomingMessage,
  clientSignal: AbortSignal,
  config: GatewayConfig,
  pipelines: Map<RouteConfig, RoutePipeline>,
  startedAt: number,
): Promise<GatewayResponse> {
  const url = parseRequestUrl(req.url ?? "/");
  if (url === null) return gatewayError(400, "bad_request", "request target is not a valid URL");
  const method = (req.method ?? "GET").toUpperCase();

  if (hasAmbiguousEncoding(url.pathname)) {
    return gatewayError(400, "bad_request", "encoded '/' or '\\' is not allowed in request paths");
  }
  const pathname = canonicalizePath(url.pathname);

  if (pathname === "/health") return healthResponse(method, startedAt);

  const route = matchRoute(config.routes, pathname);
  const pipeline = route ? pipelines.get(route) : undefined;
  if (!route || !pipeline) return gatewayError(404, "not_found", `no route matches ${pathname}`);
  if (!route.methods.includes(method)) {
    const response = gatewayError(405, "method_not_allowed", `${method} is not allowed on ${route.path}`);
    response.headers["allow"] = route.methods.join(", ");
    return response;
  }

  let body: Buffer;
  try {
    body = await readBody(req, MAX_REQUEST_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return gatewayError(413, "payload_too_large", `request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes`);
    }
    if (err instanceof ClientAbortedError) {
      return gatewayError(499, "client_closed_request", "client disconnected while sending the request body");
    }
    throw err;
  }

  const forwardedPath = route.stripPrefix ? stripPrefix(pathname, route.path) : pathname;
  const ctx: RequestContext = {
    requestId: headerValue(req.headers["x-request-id"]) ?? randomUUID(),
    req,
    route,
    clientIp: req.socket.remoteAddress ?? "unknown",
    requestTime: new Date(),
    clientSignal,
    method,
    upstreamPath: `${forwardedPath}${url.search}`,
    requestHeaders: { ...req.headers } as HeaderMap,
    requestBody: body,
    upstreamAttempts: 0,
    upstreamTarget: null,
    response: null,
  };
  await pipeline.handle(ctx);
  return ctx.response ?? gatewayError(500, "internal_error", "pipeline produced no response");
}

/**
 * WHATWG URL parsing resolves "." / ".." segments, so "/api/public/../internal"
 * is matched as "/api/internal" and cannot bypass that route's auth. Origin-form
 * targets are appended to a fixed origin rather than resolved against it: as a
 * relative reference, "//api/internal" would be read as host "api" with path
 * "/internal", silently dropping "/api".
 */
function parseRequestUrl(target: string): URL | null {
  try {
    return target.startsWith("/") ? new URL(`http://gateway.local${target}`) : new URL(target, "http://gateway.local");
  } catch {
    return null;
  }
}

function healthResponse(method: string, startedAt: number): GatewayResponse {
  if (method !== "GET") {
    const response = gatewayError(405, "method_not_allowed", "/health only supports GET");
    response.headers["allow"] = "GET";
    return response;
  }
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ status: "healthy", uptime_seconds: Math.floor((Date.now() - startedAt) / 1000) })),
    source: "gateway",
  };
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.removeAllListeners("data");
        req.resume();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    // A client that disconnects mid-upload is not a gateway fault; keep it out of error logs and 5xx counts.
    req.on("error", () => reject(new ClientAbortedError()));
    req.on("close", () => {
      if (!req.complete) reject(new ClientAbortedError());
    });
  });
}

function writeResponse(res: ServerResponse, response: GatewayResponse): void {
  if (res.headersSent) return;
  res.writeHead(response.status, { ...response.headers, "content-length": response.body.length });
  res.end(response.body);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
