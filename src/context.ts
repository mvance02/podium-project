import type { IncomingMessage } from "node:http";
import type { RouteConfig } from "./config/types.ts";

/** Headers as forwarded: lowercase names, string or multi-value. */
export type HeaderMap = Record<string, string | string[]>;

/**
 * A response flowing back through the pipeline. `source` distinguishes real
 * upstream replies from errors the gateway generated itself (429, 502, 504...),
 * so the response transform leaves gateway errors unwrapped and the access log
 * can say which side failed.
 */
export interface GatewayResponse {
  status: number;
  headers: HeaderMap;
  body: Buffer;
  readonly source: "upstream" | "gateway";
  /** Why the gateway produced this response (e.g. "ECONNREFUSED"); logged, never sent beyond the body. */
  readonly reason?: string;
}

/** Per-request state shared by every middleware in a route's pipeline. */
export interface RequestContext {
  readonly requestId: string;
  readonly req: IncomingMessage;
  readonly route: RouteConfig;
  readonly clientIp: string;
  readonly requestTime: Date;
  readonly method: string;
  /** Aborts when the client disconnects before its response is written; stops upstream work done on its behalf. */
  readonly clientSignal: AbortSignal;
  /** Path (after strip_prefix) plus query string, sent to the upstream. */
  upstreamPath: string;
  /** Request headers to forward; middleware may add/remove entries. */
  requestHeaders: HeaderMap;
  /** Empty until the body-reading stage runs (after rate limit and auth, so rejected requests are never buffered). */
  requestBody: Buffer;
  /** Upstream attempts made by the proxy (0 if the request never reached it); for the access log. */
  upstreamAttempts: number;
  /** Origin of the last upstream target tried, or null; for the access log. */
  upstreamTarget: string | null;
  /** Set by the terminal proxy handler or by a middleware that short-circuits. */
  response: GatewayResponse | null;
}

export type Next = () => Promise<void>;

/**
 * The single extension point of the gateway. A middleware may act before
 * `next()` (reject, rewrite the request), after it (inspect/rewrite
 * ctx.response), or short-circuit by setting ctx.response without calling next.
 */
export type Middleware = (ctx: RequestContext, next: Next) => Promise<void>;

/**
 * The single way the gateway builds its own error responses, so every one has
 * the same `{"error", "message"}` shape and a `reason` for the access log.
 * `headers` carries protocol headers some errors need (Allow, Retry-After).
 * A middleware short-circuits by assigning the result to `ctx.response`.
 */
export function gatewayError(status: number, code: string, message: string, headers: HeaderMap = {}): GatewayResponse {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    body: Buffer.from(JSON.stringify({ error: code, message })),
    source: "gateway",
    reason: message,
  };
}
