import type { CircuitBreakerConfig } from "../config/types.ts";
import type { Middleware } from "../context.ts";

/**
 * STUB (owned by the retry/circuit-breaker agent): never trips.
 * Contract: closed/open/half-open; when open respond 503
 * { "error": "service_unavailable", "retry_after": <seconds_remaining> }.
 */
export function createCircuitBreaker(config: CircuitBreakerConfig | null): Middleware | null {
  void config;
  return null;
}
