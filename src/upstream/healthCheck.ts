import http, { type Agent } from "node:http";
import https from "node:https";
import type { HealthCheckConfig, UpstreamTarget } from "../config/types.ts";
import { joinUrl } from "./forward.ts";

export interface HealthChecker {
  isHealthy(target: UpstreamTarget): boolean;
  close(): void;
}

/** Probes never wait longer than this, even with a long interval. */
const MAX_PROBE_TIMEOUT_MS = 5000;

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
 * settles - a probe that hangs would freeze that target's health forever,
 * because probes never overlap. The body is drained so the socket returns to
 * the keep-alive pool.
 */
function probe(url: URL, timeoutMs: number, agent: Agent): Promise<boolean> {
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = transport.get(url, { signal: AbortSignal.timeout(timeoutMs), agent: isHttps ? undefined : agent }, (res) => {
      const status = res.statusCode ?? 0;
      res.on("error", () => settle(false));
      res.on("end", () => settle(status >= 200 && status < 300));
      res.on("close", () => settle(false));
      res.resume();
    });
    req.on("error", () => settle(false));
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      settle(false);
    });
    req.on("close", () => settle(false));
  });
}
