import type { CircuitBreakerConfig } from "../config/types.ts";
import type { Middleware, RequestContext } from "../context.ts";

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
 *                breaker, failure re-opens it with a fresh cooldown. A probe
 *                the client abandoned (499) proves nothing about recovery, so
 *                it also re-opens with a fresh cooldown rather than closing:
 *                clients often give up because the upstream is still slow,
 *                and staying open is the side that protects the upstream.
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
      if (isFailure(ctx) || isClientAbort(ctx)) {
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

/** 499: the client left before the upstream answered, so the outcome says nothing about upstream health. */
function isClientAbort(ctx: RequestContext): boolean {
  return ctx.response !== null && ctx.response.status === 499;
}

/**
 * Fast-fail response; `retry_after` and the header tell well-behaved clients
 * when to come back. Built directly rather than via gatewayError because the
 * spec fixes the body to exactly {"error","retry_after"} with no `message`;
 * the explanation still reaches the access log through `reason`.
 */
function rejectOpen(ctx: RequestContext, retryAfterSeconds: number): void {
  ctx.response = {
    status: 503,
    headers: { "content-type": "application/json", "retry-after": String(retryAfterSeconds) },
    body: Buffer.from(JSON.stringify({ error: "service_unavailable", retry_after: retryAfterSeconds })),
    source: "gateway",
    reason: "circuit breaker is open",
  };
}
