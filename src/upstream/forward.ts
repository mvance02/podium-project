import type { Agent, IncomingHttpHeaders } from "node:http";
import type { UpstreamTarget } from "../config/types.ts";
import { gatewayError, type GatewayResponse, type HeaderMap, type RequestContext } from "../context.ts";
import type { GatewayOwnedRequestHeader } from "../protocol.ts";
import { requestOnce } from "./http.ts";

/** Upstream responses larger than this are refused (502) instead of exhausting memory. */
const MAX_UPSTREAM_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Hop-by-hop headers describe a single TCP connection and must not be forwarded
 * by a proxy (RFC 9110 §7.6.1).
 */
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection",
]);

/**
 * Sends one request to one upstream target. Never throws and always settles:
 * a timeout becomes 504; a connection failure, invalid status line, protocol
 * upgrade, or a socket that closes without a complete response becomes 502.
 * Retry and circuit-breaker logic can therefore reason purely in status codes,
 * and no upstream behaviour can leave a request (or a half-open breaker probe) hanging.
 */
export async function forward(target: UpstreamTarget, ctx: RequestContext, timeoutMs: number, agent: Agent): Promise<GatewayResponse> {
  const url = joinUrl(target.url, ctx.upstreamPath);
  // Not AbortSignal.timeout(): its timer cannot be cleared, so every finished
  // request would stay in memory until the full timeout elapsed.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  timer.unref();
  const signal = AbortSignal.any([timeout.signal, ctx.clientSignal]);

  const outcome = await requestOnce(
    url,
    { method: ctx.method, headers: buildUpstreamHeaders(ctx, url), body: ctx.requestBody, signal, agent },
    { maxBodyBytes: MAX_UPSTREAM_BODY_BYTES },
  );
  clearTimeout(timer);

  if (outcome.kind === "response") {
    return { status: outcome.status, headers: responseHeaders(ctx.method, outcome.headers), body: outcome.body, source: "upstream" };
  }
  if (ctx.clientSignal.aborted) {
    // nginx's 499: nobody will read this; it only feeds logs and must not count as an upstream failure.
    return gatewayError(499, "client_closed_request", "client disconnected before the upstream responded");
  }
  if (timeout.signal.aborted) {
    return gatewayError(504, "upstream_timeout", `upstream did not respond within ${timeoutMs}ms`);
  }
  return gatewayError(502, "bad_gateway", `upstream request failed: ${outcome.reason}`);
}

/** Appends the (already prefix-stripped) request path to the target's base URL. */
export function joinUrl(base: URL, pathAndQuery: string): URL {
  const basePath = base.pathname.replace(/\/+$/, "");
  return new URL(`${base.origin}${basePath}${pathAndQuery}`);
}

/**
 * Client headers (after transforms) minus hop-by-hop ones, then the headers the
 * gateway owns. Typing `owned` by GATEWAY_OWNED_REQUEST_HEADERS makes the
 * compiler reject any drift between this function and the config warning.
 */
function buildUpstreamHeaders(ctx: RequestContext, url: URL): HeaderMap {
  const headers: HeaderMap = {};
  for (const [name, value] of Object.entries(ctx.requestHeaders)) {
    if (!HOP_BY_HOP.has(name)) headers[name] = value;
  }
  const priorForwardedFor = ctx.req.headers["x-forwarded-for"];
  const owned: Record<GatewayOwnedRequestHeader, string> = {
    "host": url.host,
    "x-forwarded-for": priorForwardedFor ? `${priorForwardedFor}, ${ctx.clientIp}` : ctx.clientIp,
    "x-forwarded-host": ctx.req.headers.host ?? "",
    "x-forwarded-proto": "http",
    "x-request-id": ctx.requestId,
    "content-length": String(ctx.requestBody.length),
  };
  return { ...headers, ...owned };
}

/**
 * The body is re-buffered, so content-length is normally recomputed downstream
 * from it. A HEAD reply has no body, so its content-length is the only place
 * the size of the GET representation survives and must be passed through.
 */
function responseHeaders(method: string, incoming: IncomingHttpHeaders): HeaderMap {
  const headers = stripHopByHop(incoming);
  const contentLength = incoming["content-length"];
  if (method === "HEAD" && contentLength !== undefined) headers["content-length"] = contentLength;
  return headers;
}

function stripHopByHop(incoming: IncomingHttpHeaders): HeaderMap {
  const headers: HeaderMap = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && !HOP_BY_HOP.has(name) && name !== "content-length") headers[name] = value;
  }
  return headers;
}
