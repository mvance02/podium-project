import http, { type Agent, type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import type { UpstreamTarget } from "../config/types.ts";
import { gatewayError, type GatewayResponse, type HeaderMap, type RequestContext } from "../context.ts";

/** Upstream responses larger than this are refused (502) instead of exhausting memory. */
export const MAX_UPSTREAM_BODY_BYTES = 10 * 1024 * 1024;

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
export function forward(target: UpstreamTarget, ctx: RequestContext, timeoutMs: number, agent: Agent): Promise<GatewayResponse> {
  const url = joinUrl(target.url, ctx.upstreamPath);
  // Not AbortSignal.timeout(): its timer cannot be cleared, so every finished
  // request would stay in memory until the full timeout elapsed.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  timer.unref();
  const timeoutSignal = timeout.signal;
  const signal = AbortSignal.any([timeoutSignal, ctx.clientSignal]);
  const transport = url.protocol === "https:" ? https : http;
  const headers = buildUpstreamHeaders(ctx, url);

  return new Promise((resolve) => {
    let settled = false;
    const settle = (response: GatewayResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(response);
    };
    const fail = (reason: string): void => {
      if (ctx.clientSignal.aborted) {
        // nginx's 499: nobody will read this; it only feeds logs and must not count as an upstream failure.
        settle(gatewayError(499, "client_closed_request", "client disconnected before the upstream responded"));
      } else if (timeoutSignal.aborted) {
        settle(gatewayError(504, "upstream_timeout", `upstream did not respond within ${timeoutMs}ms`));
      } else {
        settle(gatewayError(502, "bad_gateway", `upstream request failed: ${reason}`));
      }
    };

    const req = transport.request(
      url,
      { method: ctx.method, headers, signal, agent: url.protocol === "https:" ? undefined : agent },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 100 || status > 599) {
          res.destroy();
          fail(`invalid upstream status code ${status}`);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_UPSTREAM_BODY_BYTES) {
            res.destroy(new Error(`upstream body exceeded ${MAX_UPSTREAM_BODY_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => fail(describeError(err)));
        res.on("end", () =>
          settle({ status, headers: responseHeaders(ctx.method, res.headers), body: Buffer.concat(chunks), source: "upstream" }),
        );
        res.on("close", () => fail("upstream closed the connection mid-response"));
      },
    );
    req.on("error", (err) => fail(describeError(err)));
    // A 101 reply with no 'upgrade' listener destroys the socket silently; the gateway doesn't proxy upgrades.
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      fail("upstream attempted a protocol upgrade, which is not supported");
    });
    req.on("close", () => fail("upstream closed the connection without a response"));
    req.end(ctx.requestBody);
  });
}

/** Connection errors to dual-stack hosts arrive as an AggregateError with an empty message; the code is what matters. */
function describeError(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  return [code, err.message].filter(Boolean).join(": ") || err.name;
}

/** Appends the (already prefix-stripped) request path to the target's base URL. */
export function joinUrl(base: URL, pathAndQuery: string): URL {
  const basePath = base.pathname.replace(/\/+$/, "");
  return new URL(`${base.origin}${basePath}${pathAndQuery}`);
}

function buildUpstreamHeaders(ctx: RequestContext, url: URL): HeaderMap {
  const headers: HeaderMap = {};
  for (const [name, value] of Object.entries(ctx.requestHeaders)) {
    if (!HOP_BY_HOP.has(name)) headers[name] = value;
  }
  const priorForwardedFor = ctx.req.headers["x-forwarded-for"];
  headers["host"] = url.host;
  headers["x-forwarded-for"] = priorForwardedFor ? `${priorForwardedFor}, ${ctx.clientIp}` : ctx.clientIp;
  headers["x-forwarded-host"] = ctx.req.headers.host ?? "";
  headers["x-forwarded-proto"] = "http";
  headers["x-request-id"] = ctx.requestId;
  headers["content-length"] = String(ctx.requestBody.length);
  return headers;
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
