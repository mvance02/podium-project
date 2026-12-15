import type { UpstreamConfig, UpstreamTarget } from "../config/types.ts";
import type { HealthChecker } from "./healthCheck.ts";

export interface Balancer {
  /**
   * Returns the next target to use, avoiding `tried` (targets this request
   * already used) while another healthy target exists; null when none are healthy.
   */
  pick(tried: ReadonlySet<UpstreamTarget>): UpstreamTarget | null;
}

/**
 * Chooses a target per attempt. Unhealthy targets are filtered out on every
 * pick, so an ejected target stops receiving traffic immediately and rejoins
 * the rotation as soon as the health checker marks it healthy again. When no
 * target is healthy, pick() returns null and the proxy fails closed with 503.
 *
 * A retry must fail over, and the shared rotation alone cannot guarantee that
 * (smooth WRR 3:1 yields a,a,b,a; concurrent requests move the RR cursor), so
 * the rotation runs over the healthy targets this request has not tried yet,
 * falling back to all healthy targets only once every one was tried.
 */
export function createBalancer(upstream: UpstreamConfig, health: HealthChecker): Balancer {
  const healthyTargets = (): UpstreamTarget[] => upstream.targets.filter((t) => health.isHealthy(t));
  const pick = upstream.balance === "weighted_round_robin" ? createWeightedRoundRobin() : createRoundRobin();
  return { pick: (tried) => pick(preferUntried(healthyTargets(), tried)) };
}

/** Healthy targets not yet tried, or all healthy targets when every one was tried. */
function preferUntried(healthy: readonly UpstreamTarget[], tried: ReadonlySet<UpstreamTarget>): readonly UpstreamTarget[] {
  const untried = healthy.filter((t) => !tried.has(t));
  return untried.length > 0 ? untried : healthy;
}

type Picker = (eligible: readonly UpstreamTarget[]) => UpstreamTarget | null;

/** Plain rotation over whatever is currently eligible. */
function createRoundRobin(): Picker {
  let cursor = 0;
  return (eligible) => {
    if (eligible.length === 0) return null;
    const index = cursor % eligible.length;
    cursor = (index + 1) % eligible.length;
    return eligible[index] ?? null;
  };
}

/**
 * Smooth weighted round robin (nginx). Naive WRR sends `weight` requests in a
 * row to the same target (a,a,a,b), which bursts load onto heavy targets; the
 * smooth variant interleaves them (a,a,b,a for 3:1) while keeping the exact
 * ratio. Each pick: every eligible target gains its weight, the highest wins,
 * and the winner pays back the total eligible weight. Unhealthy targets are not
 * in `eligible`, so they neither accumulate weight nor get chosen.
 */
function createWeightedRoundRobin(): Picker {
  const currentWeight = new Map<UpstreamTarget, number>();
  return (eligible) => {
    let best: { target: UpstreamTarget; weight: number } | null = null;
    let total = 0;
    for (const target of eligible) {
      const weight = (currentWeight.get(target) ?? 0) + target.weight;
      currentWeight.set(target, weight);
      total += target.weight;
      if (best === null || weight > best.weight) best = { target, weight };
    }
    if (best === null) return null;
    currentWeight.set(best.target, best.weight - total);
    return best.target;
  };
}
