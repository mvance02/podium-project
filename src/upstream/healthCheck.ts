import type { Agent } from "node:http";
import type { HealthCheckConfig, UpstreamTarget } from "../config/types.ts";
import { joinUrl } from "./forward.ts";
import { requestOnce } from "./http.ts";

export interface HealthChecker {
  isHealthy(target: UpstreamTarget): boolean;
  close(): void;
}

/** Probes never wait longer than this, even with a long interval. */
const MAX_PROBE_TIMEOUT_MS = 5000;

/**
 * A health body is never used, only read so the socket can be reused; a larger
 * one fails the probe instead of being buffered without bound.
 */
const MAX_PROBE_BODY_BYTES = 1024 * 1024;

interface TargetState {
  healthy: boolean;
  consecutiveFailures: number;
  probing: boolean;
}

/**
 * Active health checking. Targets start healthy so the gateway can serve
 * immediately after boot instead of waiting a full interval for the first probe.
 * A target is ejected after `unhealthyThreshold` consecutive failed probes
 * (tolerates a single blip) and readmitted after one success (recover fast).
 * With no config there is nothing to probe, so every target is always healthy.
 */
export function createHealthChecker(targets: readonly UpstreamTarget[], config: HealthCheckConfig | null, agent: Agent): HealthChecker {
  if (config === null) return { isHealthy: () => true, close: () => {} };

  const states = new Map<UpstreamTarget, TargetState>(
    targets.map((t) => [t, { healthy: true, consecutiveFailures: 0, probing: false }]),
  );
  const timeoutMs = Math.min(config.intervalMs, MAX_PROBE_TIMEOUT_MS);
  let closed = false;

  const record = (state: TargetState, ok: boolean): void => {
    state.probing = false;
    if (closed) return;
    state.consecutiveFailures = ok ? 0 : state.consecutiveFailures + 1;
    state.healthy = state.consecutiveFailures < config.unhealthyThreshold;
  };

  const tick = (): void => {
    for (const [target, state] of states) {
      // Skip targets whose previous probe is still in flight so a slow upstream doesn't pile up probes.
      if (state.probing) continue;
      state.probing = true;
      void probe(joinUrl(target.url, config.path), timeoutMs, agent).then((ok) => record(state, ok));
    }
  };

  const timer = setInterval(tick, config.intervalMs);
  timer.unref();

  return {
    isHealthy: (target) => states.get(target)?.healthy ?? true,
    close: () => {
      closed = true;
      clearInterval(timer);
    },
  };
}

/**
 * One GET; resolves true for 2xx, false for anything else (status, timeout,
 * connection error, upgrade, or a socket closed early). Never rejects and always
 * settles (guaranteed by requestOnce) - a probe that hangs would freeze that
 * target's health forever, because probes never overlap. The body is read to
 * the end so the socket returns to the keep-alive pool.
 */
async function probe(url: URL, timeoutMs: number, agent: Agent): Promise<boolean> {
  const outcome = await requestOnce(
    url,
    { method: "GET", signal: AbortSignal.timeout(timeoutMs), agent },
    { maxBodyBytes: MAX_PROBE_BODY_BYTES },
  );
  return outcome.kind === "response" && outcome.status >= 200 && outcome.status < 300;
}
