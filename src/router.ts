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
