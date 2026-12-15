import type { RouteConfig } from "./config/types.ts";

/**
 * Finds the route whose path is the longest prefix of `pathname`, matching only
 * on segment boundaries: "/api/users" matches "/api/users" and "/api/users/42"
 * but never "/api/usersettings". Longest-prefix wins so a more specific route
 * (e.g. "/api/users/admin") can override a general one regardless of YAML order.
 */
export function matchRoute(routes: readonly RouteConfig[], pathname: string): RouteConfig | null {
  let best: RouteConfig | null = null;
  for (const route of routes) {
    if (isUnderPrefix(pathname, route.path) && (best === null || route.path.length > best.path.length)) {
      best = route;
    }
  }
  return best;
}

/** Segment-boundary prefix test; "/" is the catch-all route. */
function isUnderPrefix(pathname: string, prefix: string): boolean {
  if (prefix === "/") return true;
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * "/api/products/123" with prefix "/api/products" -> "/123". The bare prefix
 * becomes "/" rather than "" so the upstream always receives a valid path.
 */
export function stripPrefix(pathname: string, prefix: string): string {
  if (prefix === "/") return pathname;
  const rest = pathname.slice(prefix.length);
  return rest.length === 0 ? "/" : rest;
}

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
