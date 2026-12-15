import type { RateLimitConfig } from "../config/types.ts";
import type { Middleware } from "../context.ts";
import { gatewayError } from "../context.ts";

/** Outcome of counting one request against a bucket. */
type Decision = { readonly allowed: true; readonly remaining: number } | { readonly allowed: false; readonly retryAfterMs: number };

/**
 * Counts a request for `key` at time `now` and records it if allowed. Must stay
 * synchronous: with no await between reading and updating the bucket, Node's
 * single-threaded event loop makes check-and-record atomic, so N concurrent
 * requests can never all observe "one slot left".
 */
type Limiter = (key: string, now: number) => Decision;

/**
 * Builds the per-route rate-limit stage, or null when the route has no limit.
 * Bucket state lives in this closure, so every route is limited independently
 * (a `per: global` limit is global to the route, not to the gateway). State is
 * in-process memory: several gateway instances would each enforce their own
 * limit, which is why a shared store (e.g. Redis) would be needed to scale out.
 */
export function createRateLimiter(config: RateLimitConfig | null): Middleware | null {
  if (config === null) return null;
  const limiter = config.strategy === "fixed_window" ? createFixedWindow(config) : createSlidingWindow(config);
  const limit = String(config.requests);

  return async (ctx, next) => {
    // clientIp comes from the socket; X-Forwarded-For is client-controlled and deliberately not trusted.
    const key = config.per === "ip" ? ctx.clientIp : "global";
    const decision = limiter(key, Date.now());
    if (!decision.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      // Built directly (rather than via sendError) so headers can be attached, as server.ts does for 405 + Allow.
      const response = gatewayError(429, "rate_limited", `rate limit of ${config.requests} requests per ${config.windowMs}ms exceeded; retry in ${retryAfterSeconds}s`);
      response.headers["retry-after"] = String(retryAfterSeconds);
      response.headers["x-ratelimit-limit"] = limit;
      response.headers["x-ratelimit-remaining"] = "0";
      ctx.response = response;
      return;
    }
    await next();
    if (ctx.response === null) return;
    ctx.response.headers["x-ratelimit-limit"] = limit;
    ctx.response.headers["x-ratelimit-remaining"] = String(decision.remaining);
  };
}

/**
 * Fixed window: one counter per key; the window starts at the key's first
 * request and the counter resets once it elapses. O(1) memory per key, but a
 * client can burst up to 2x the limit across a window boundary. Windows are
 * anchored per key (not to the wall clock) so all clients don't reset at once.
 */
function createFixedWindow(config: RateLimitConfig): Limiter {
  const windows = new Map<string, { start: number; count: number }>();
  const sweep = createSweeper(config.windowMs, (now) => {
    for (const [key, w] of windows) if (now - w.start >= config.windowMs) windows.delete(key);
  });

  return (key, now) => {
    sweep(now);
    let w = windows.get(key);
    if (w === undefined || now - w.start >= config.windowMs) {
      w = { start: now, count: 0 };
      windows.set(key, w);
    }
    if (w.count >= config.requests) return { allowed: false, retryAfterMs: w.start + config.windowMs - now };
    w.count++;
    return { allowed: true, remaining: config.requests - w.count };
  };
}

/**
 * Sliding window log: keeps the timestamp of every allowed request in the last
 * window. Chosen over the weighted two-counter approximation because it is
 * exact (no boundary bursts, no estimation error), and memory stays bounded:
 * at most `requests` timestamps per key, since denied requests aren't logged.
 */
function createSlidingWindow(config: RateLimitConfig): Limiter {
  const logs = new Map<string, number[]>();
  const sweep = createSweeper(config.windowMs, (now) => {
    for (const [key, log] of logs) {
      const newest = log[log.length - 1];
      if (newest === undefined || now - newest >= config.windowMs) logs.delete(key);
    }
  });

  return (key, now) => {
    sweep(now);
    const log = logs.get(key) ?? [];
    const live = log.filter((t) => now - t < config.windowMs);
    logs.set(key, live);
    const oldest = live[0];
    if (oldest !== undefined && live.length >= config.requests) {
      return { allowed: false, retryAfterMs: oldest + config.windowMs - now };
    }
    live.push(now);
    return { allowed: true, remaining: config.requests - live.length };
  };
}

/**
 * Returns a function that runs `sweep` at most once per window. Lazy sweeping
 * during normal calls drops buckets of clients that went quiet, bounding memory
 * without a background timer that would need unref()/close() handling.
 */
function createSweeper(windowMs: number, sweep: (now: number) => void): (now: number) => void {
  let lastSweep = 0;
  return (now) => {
    if (now - lastSweep < windowMs) return;
    lastSweep = now;
    sweep(now);
  };
}
