import type { Agent } from "node:http";
import type { HealthCheckConfig, UpstreamTarget } from "../config/types.ts";

export interface HealthChecker {
  isHealthy(target: UpstreamTarget): boolean;
  close(): void;
}

/**
 * STUB (owned by the load-balancing agent): every target is always healthy.
 * Contract: when config is non-null, probe `target.url + config.path` every
 * intervalMs; mark a target unhealthy after unhealthyThreshold consecutive
 * failures; close() stops all timers.
 */
export function createHealthChecker(targets: readonly UpstreamTarget[], config: HealthCheckConfig | null, agent: Agent): HealthChecker {
  void targets;
  void config;
  void agent;
  return { isHealthy: () => true, close: () => {} };
}
