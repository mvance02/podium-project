import type { AuthConfig } from "../config/types.ts";
import type { Middleware } from "../context.ts";

/**
 * STUB (owned by the rate-limit/auth agent): no auth.
 * Contract: api_key auth on config.header (already lowercased); 401 when missing/invalid.
 */
export function createAuth(config: AuthConfig | null): Middleware | null {
  void config;
  return null;
}
