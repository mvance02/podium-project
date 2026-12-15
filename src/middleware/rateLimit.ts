import type { RateLimitConfig } from "../config/types.ts";
import type { Middleware } from "../context.ts";

/**
 * STUB (owned by the rate-limit/auth agent): no limiting.
 * Contract: fixed_window and sliding_window, keyed per client IP or globally;
 * over-limit requests get 429 with Retry-After.
 */
export function createRateLimiter(config: RateLimitConfig | null): Middleware | null {
  void config;
  return null;
}
