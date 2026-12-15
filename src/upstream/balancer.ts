import type { UpstreamConfig, UpstreamTarget } from "../config/types.ts";
import type { HealthChecker } from "./healthCheck.ts";

export interface Balancer {
  /** Returns the next target to use, or null when none are healthy. */
  pick(): UpstreamTarget | null;
}

/**
 * STUB (owned by the load-balancing agent): always the first healthy target.
 * Contract: implement round_robin and weighted_round_robin over healthy targets.
 */
export function createBalancer(upstream: UpstreamConfig, health: HealthChecker): Balancer {
  return { pick: () => upstream.targets.find((t) => health.isHealthy(t)) ?? null };
}
