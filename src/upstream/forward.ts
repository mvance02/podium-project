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
 * Sends one request to one upstream target. Never throws for upstream problems:
 * a timeout becomes 504 and any connection/protocol failure becomes 502, so
 * retry and circuit-breaker logic can reason purely in status codes.
 */
export function forward(target: UpstreamTarget, ctx: RequestContext, timeoutMs: number, agent: Agent): Promise<GatewayResponse> {
  const url = joinUrl(target.url, ctx.upstreamPath);
  const signal = AbortSignal.timeout(timeoutMs);
  const transport = url.protocol === "https:" ? https : http;
  const headers = buildUpstreamHeaders(ctx, url);

  return new Promise((resolve) => {
    const onFailure = (err: Error): void => {
      resolve(
        signal.aborted
          ? gatewayError(504, "upstream_timeout", `upstream did not respond within ${timeoutMs}ms`)
          : gatewayError(502, "bad_gateway", `upstream request failed: ${describeError(err)}`),
      );
    };
    const req = transport.request(
      url,
      { method: ctx.method, headers, signal, agent: url.protocol === "https:" ? undefined : agent },
      (res) => {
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
        res.on("error", onFailure);
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 502,
            headers: stripHopByHop(res.headers),
            body: Buffer.concat(chunks),
            source: "upstream",
          });
        });
      },
    );
    req.on("error", onFailure);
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

function stripHopByHop(incoming: IncomingHttpHeaders): HeaderMap {
  const headers: HeaderMap = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value !== undefined && !HOP_BY_HOP.has(name) && name !== "content-length") headers[name] = value;
  }
  return headers;
}
