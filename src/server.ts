import { randomUUID } from "node:crypto";
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { GatewayConfig, RouteConfig } from "./config/types.ts";
import { gatewayError, type GatewayResponse, type HeaderMap, type RequestContext } from "./context.ts";
import { buildRoutePipeline, type RoutePipeline } from "./pipeline.ts";
import { canonicalizePath, GATEWAY_ORIGIN, hasAmbiguousEncoding } from "./protocol.ts";
import { matchRoute, stripPrefix } from "./router.ts";

/** Slow-client (slowloris) limits: a client can't hold a connection open by trickling its request. */
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** How often a draining server closes connections that have just gone idle. */
const DRAIN_SWEEP_MS = 50;

export type Logger = (entry: Record<string, unknown>) => void;

export interface GatewayOptions {
  readonly log?: Logger;
}

export interface Gateway {
  readonly server: http.Server;
  /**
   * Graceful drain: stops accepting connections, lets in-flight requests finish
   * (their responses carry `Connection: close`), then stops health checks and
   * closes upstream sockets.
   */
  close(): Promise<void>;
}

/** What one request produced; `ctx` is null when the gateway answered before routing (400, 404, /health). */
interface Handled {
  readonly response: GatewayResponse;
  readonly ctx: RequestContext | null;
}

const jsonLogger: Logger = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);

/**
 * Builds the gateway HTTP server from a validated config. Each route's pipeline
 * (and its state: rate-limit buckets, breaker, balancer cursor, connection
 * pool) is built once here, not per request.
 */
export function createGateway(config: GatewayConfig, options: GatewayOptions = {}): Gateway {
  const log = options.log ?? jsonLogger;
  const startedAt = Date.now();
  const pipelines = new Map<RouteConfig, RoutePipeline>(config.routes.map((route) => [route, buildRoutePipeline(route)]));
  let draining = false;

  const server = http.createServer((req, res) => {
    const started = performance.now();
    const requestId = headerValue(req.headers["x-request-id"]) ?? randomUUID();
    const clientAbort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) clientAbort.abort();
    });
    handleRequest(req, requestId, clientAbort.signal, config, pipelines, startedAt)
      .catch((err: unknown): Handled => {
        log({ level: "error", msg: "unhandled gateway error", request_id: requestId, error: String(err) });
        return { response: gatewayError(500, "internal_error", "the gateway encountered an unexpected error"), ctx: null };
      })
      .then(({ response, ctx }) => {
        // While draining, close each connection after its response instead of keeping it alive.
        if (draining) res.shouldKeepAlive = false;
        res.setHeader("x-request-id", requestId);
        writeResponse(res, response, req.method ?? "GET");
        log(accessLogEntry(req, requestId, response, ctx, performance.now() - started));
      })
      // Last line of defence: a failure while writing the response must cost one
      // connection, never the whole process.
      .catch((err: unknown) => {
        log({ level: "error", msg: "failed to write response", request_id: requestId, error: String(err) });
        res.destroy();
      });
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;

  return {
    server,
    close: () =>
      new Promise((resolve) => {
        draining = true;
        // A keep-alive connection that goes idle after this point (e.g. one still
        // uploading a rejected body) would otherwise hold close() open until its
        // keep-alive timeout, so idle connections are swept until the server closes.
        const sweep = setInterval(() => server.closeIdleConnections(), DRAIN_SWEEP_MS).unref();
        server.close(() => {
          clearInterval(sweep);
          for (const pipeline of pipelines.values()) pipeline.close();
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}

async function handleRequest(
  req: IncomingMessage,
  requestId: string,
  clientSignal: AbortSignal,
  config: GatewayConfig,
  pipelines: Map<RouteConfig, RoutePipeline>,
  startedAt: number,
): Promise<Handled> {
  const url = parseRequestUrl(req.url ?? "/");
  if (url === null) return { response: gatewayError(400, "bad_request", "request target is not a valid URL"), ctx: null };
  const method = (req.method ?? "GET").toUpperCase();

  if (hasAmbiguousEncoding(url.pathname)) {
    return { response: gatewayError(400, "bad_request", "encoded '/' or '\\' is not allowed in request paths"), ctx: null };
  }
  const pathname = canonicalizePath(url.pathname);

  if (pathname === "/health") return { response: healthResponse(method, startedAt), ctx: null };

  const route = matchRoute(config.routes, pathname);
  const pipeline = route ? pipelines.get(route) : undefined;
  if (!route || !pipeline) return { response: gatewayError(404, "not_found", `no route matches ${pathname}`), ctx: null };

  const forwardedPath = route.stripPrefix ? stripPrefix(pathname, route.path) : pathname;
  const ctx: RequestContext = {
    requestId,
    req,
    route,
    clientIp: req.socket.remoteAddress ?? "unknown",
    requestTime: new Date(),
    clientSignal,
    method,
    upstreamPath: `${forwardedPath}${url.search}`,
    requestHeaders: toHeaderMap(req.headers),
    requestBody: Buffer.alloc(0),
    upstreamAttempts: 0,
    upstreamTarget: null,
    response: null,
  };
  await pipeline.handle(ctx);
  return { response: ctx.response ?? gatewayError(500, "internal_error", "pipeline produced no response"), ctx };
}

/**
 * One JSON line per request, enough to debug a failure without a repro: the
 * request id (also sent upstream and echoed to the client), which route and
 * upstream handled it, how many attempts, and why the gateway itself failed it.
 * The query string is left out because it often carries tokens.
 */
function accessLogEntry(
  req: IncomingMessage,
  requestId: string,
  response: GatewayResponse,
  ctx: RequestContext | null,
  durationMs: number,
): Record<string, unknown> {
  return {
    level: response.status >= 500 ? "error" : "info",
    request_id: requestId,
    method: req.method,
    path: (req.url ?? "/").split("?")[0],
    route: ctx?.route.path ?? null,
    status: response.status,
    duration_ms: Math.round(durationMs),
    client_ip: req.socket.remoteAddress,
    upstream: ctx?.upstreamTarget ?? null,
    attempts: ctx?.upstreamAttempts ?? 0,
    ...(response.source === "gateway" && response.reason !== undefined ? { reason: response.reason } : {}),
  };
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
    return target.startsWith("/") ? new URL(`${GATEWAY_ORIGIN}${target}`) : new URL(target, GATEWAY_ORIGIN);
  } catch {
    return null;
  }
}

function healthResponse(method: string, startedAt: number): GatewayResponse {
  if (method !== "GET") return gatewayError(405, "method_not_allowed", "/health only supports GET", { allow: "GET" });
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify({ status: "healthy", uptime_seconds: Math.floor((Date.now() - startedAt) / 1000) })),
    source: "gateway",
  };
}

/**
 * Framing follows RFC 9110: 204/304 carry no body and no Content-Length, and a
 * HEAD reply keeps the length the upstream reported for the equivalent GET
 * (the gateway itself received no body to measure).
 */
function writeResponse(res: ServerResponse, response: GatewayResponse, method: string): void {
  if (res.headersSent) return;
  if (response.status === 204 || response.status === 304) {
    res.writeHead(response.status, withoutContentLength(response.headers));
    res.end();
    return;
  }
  const length = method === "HEAD" ? (headerValue(response.headers["content-length"]) ?? response.body.length) : response.body.length;
  res.writeHead(response.status, { ...response.headers, "content-length": length });
  res.end(response.body);
}

function withoutContentLength(headers: HeaderMap): HeaderMap {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "content-length"));
}

/** Node types header values as possibly undefined; the pipeline only ever sees present ones. */
function toHeaderMap(headers: IncomingHttpHeaders): HeaderMap {
  const map: HeaderMap = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) map[name] = value;
  }
  return map;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
