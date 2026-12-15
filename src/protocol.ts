/**
 * HTTP rules shared by config validation and the request path. They live in
 * their own module so the config layer doesn't depend on routing or on the
 * upstream client, and so both sides apply literally the same rule.
 */

/** Fixed origin for parsing origin-form request targets and route paths with WHATWG URL. */
export const GATEWAY_ORIGIN = "http://gateway.local";

/**
 * Headers the forwarder sets on every upstream request, after request
 * transforms have run. forward.ts builds them from a record keyed by this
 * tuple, so the compiler keeps the list and the forwarder in sync; config
 * loading uses it to warn about transform entries that would have no effect.
 */
export const GATEWAY_OWNED_REQUEST_HEADERS = [
  "host", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-request-id", "content-length",
] as const;
export type GatewayOwnedRequestHeader = (typeof GATEWAY_OWNED_REQUEST_HEADERS)[number];

const UNRESERVED_ESCAPE = /%([0-9A-Fa-f]{2})/g;
const UNRESERVED_CHAR = /^[A-Za-z0-9\-._~]$/;

/**
 * Canonical form used both for matching and for the path forwarded upstream, so
 * the gateway and the upstream always agree on which resource is addressed.
 * Collapses "//" and decodes percent-escapes of unreserved characters
 * ("/api/%69nternal" -> "/api/internal"). Without this, those variants would
 * skip a protected route and fall through to a broader unauthenticated one,
 * while many upstream frameworks still treat them as the protected path.
 * Dot segments are already resolved by the WHATWG URL parser.
 */
export function canonicalizePath(pathname: string): string {
  return pathname
    .replace(/\/{2,}/g, "/")
    .replace(UNRESERVED_ESCAPE, (escape, hex: string) => {
      const char = String.fromCharCode(Number.parseInt(hex, 16));
      return UNRESERVED_CHAR.test(char) ? char : escape.toUpperCase();
    });
}

/**
 * Encoded "/" or "\" can be decoded into path separators by an upstream after
 * the gateway has already made its routing decision ("/api/x/..%2Finternal"),
 * so such paths are refused outright.
 */
export function hasAmbiguousEncoding(pathname: string): boolean {
  return /%2f|%5c/i.test(pathname);
}
