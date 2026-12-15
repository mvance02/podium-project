import type { RetryConfig } from "../config/types.ts";
import type { GatewayResponse } from "../context.ts";

/**
 * STUB (owned by the retry/circuit-breaker agent): performs a single attempt.
 * Contract: call `attempt` up to config.attempts times, retrying when the
 * response status is in config.on, sleeping per the backoff strategy between tries.
 */
export async function withRetry(config: RetryConfig | null, attempt: () => Promise<GatewayResponse>): Promise<GatewayResponse> {
  void config;
  return attempt();
}
