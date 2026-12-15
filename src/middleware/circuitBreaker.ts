import type { CircuitBreakerConfig } from "../config/types.ts";
import { gatewayError, type Middleware, type RequestContext } from "../context.ts";

type BreakerState = "closed" | "open" | "half_open";

/**
 * Stops sending traffic to an upstream that keeps failing, so a broken
 * dependency gets time to recover and clients get an immediate 503 instead of
 * waiting on timeouts. One breaker per route: state lives in this closure.
 *
 *   closed    -> requests flow; failures (status >= 500) inside `windowMs` are
 *                counted and reaching `threshold` opens the breaker.
 *   open      -> requests are rejected without touching the upstream until
 *                `cooldownMs` has passed.
 *   half_open -> exactly one probe request is let through; success closes the
 *                breaker, failure re-opens it with a fresh cooldown.
 *
 * The breaker sits outside retry in the pipeline, so it judges the final
 * post-retry outcome: one client request counts as at most one failure.
 */
export function createCircuitBreaker(config: CircuitBreakerConfig | null): Middleware | null {
  if (config === null) return null;
  let state: BreakerState = "closed";
  let failures: number[] = [];
  let openedAt = 0;
  let probeInFlight = false;

  const open = (): void => {
    state = "open";
    openedAt = Date.now();
    failures = [];
  };

  return async (ctx, next) => {
    if (state === "open") {
      const remainingMs = openedAt + config.cooldownMs - Date.now();
      if (remainingMs > 0) return rejectOpen(ctx, Math.ceil(remainingMs / 1000));
      state = "half_open";
    }

    if (state === "half_open") {
      // Concurrent requests during the probe are turned away: letting them
      // through would defeat the point of testing with a single request.
      if (probeInFlight) return rejectOpen(ctx, 1);
      probeInFlight = true; // set synchronously, before any await, so only one request wins
      try {
        await next();
      } finally {
        probeInFlight = false;
      }
      if (isFailure(ctx)) {
        open();
      } else {
        state = "closed";
        failures = [];
      }
      return;
    }

    await next();
    // A request that started while closed may finish after the breaker has
    // already tripped; its outcome must not disturb the open/half_open cycle.
    if (state !== "closed" || !isFailure(ctx)) return;
    const now = Date.now();
    failures = failures.filter((at) => now - at < config.windowMs);
    failures.push(now);
    if (failures.length >= config.threshold) open();
  };
}

/** 5xx covers both upstream errors and gateway-generated 502/503/504 (unreachable, no healthy target, timeout). */
function isFailure(ctx: RequestContext): boolean {
  return ctx.response !== null && ctx.response.status >= 500;
}

/** Fast-fail response; `retry_after` and the header tell well-behaved clients when to come back. */
function rejectOpen(ctx: RequestContext, retryAfterSeconds: number): void {
  const response = gatewayError(503, "service_unavailable", "circuit breaker is open; upstream is temporarily unavailable", {
    retry_after: retryAfterSeconds,
  });
  response.headers["retry-after"] = String(retryAfterSeconds);
  ctx.response = response;
}
