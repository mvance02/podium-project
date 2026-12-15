import { Agent } from "node:http";
import type { RouteConfig } from "./config/types.ts";
import type { Middleware, RequestContext } from "./context.ts";
import { createAuth } from "./middleware/auth.ts";
import { createCircuitBreaker } from "./middleware/circuitBreaker.ts";
import { createMethodGuard } from "./middleware/methods.ts";
import { createRateLimiter } from "./middleware/rateLimit.ts";
import { createBodyReader, MAX_REQUEST_BODY_BYTES } from "./middleware/readBody.ts";
import { createRequestTransform, createResponseTransform } from "./middleware/transform.ts";
import { createBalancer } from "./upstream/balancer.ts";
import { createHealthChecker } from "./upstream/healthCheck.ts";
import { createProxyHandler } from "./upstream/proxy.ts";

export type Handler = (ctx: RequestContext) => Promise<void>;

export interface RoutePipeline {
  readonly handle: Handler;
  /** Stops this route's health checks and closes its upstream sockets; call once in-flight requests are done. */
  readonly close: () => void;
}

/**
 * The ONE place where stage order is decided. Each feature factory returns
 * null when the route doesn't configure it, so unconfigured features cost
 * nothing at request time. Order rationale:
 *   1. method guard - 405 costs nothing and needs no state
 *   2. rate limit   - cheapest stateful rejection; also blunts API-key brute forcing
 *   3. auth         - reject unauthenticated callers before touching upstreams
 *   4. read body    - only callers that passed 1-3 get up to 10 MB buffered
 *   5. circuit breaker - fail fast when the upstream is known-bad; observes the final (post-retry) outcome
 *   6. response transform - wraps only what the upstream returned
 *   7. request transform  - rewrites headers/body right before forwarding
 *   terminal: proxy = retry( balancer.pick -> forward )
 *
 * Each route gets its own connection pool, so a slow route saturating its
 * sockets cannot queue requests for another route on the same upstream host.
 */
export function buildRoutePipeline(route: RouteConfig): RoutePipeline {
  const agent = new Agent({ keepAlive: true, maxSockets: 256 });
  const health = createHealthChecker(route.upstream.targets, route.healthCheck, agent);
  const balancer = createBalancer(route.upstream, health);
  const stages: Middleware[] = [
    createMethodGuard(route.methods, route.path),
    createRateLimiter(route.rateLimit),
    createAuth(route.auth),
    createBodyReader(MAX_REQUEST_BODY_BYTES),
    createCircuitBreaker(route.circuitBreaker),
    createResponseTransform(route.responseTransform),
    createRequestTransform(route.requestTransform),
  ].filter((m): m is Middleware => m !== null);
  return {
    handle: compose(stages, createProxyHandler(route, balancer, agent)),
    close: () => {
      health.close();
      agent.destroy();
    },
  };
}

/** Koa-style composition: each middleware receives a `next` that runs the rest of the chain. */
function compose(stages: readonly Middleware[], terminal: Handler): Handler {
  return (ctx) => {
    const dispatch = (i: number): Promise<void> => {
      const stage = stages[i];
      return stage ? stage(ctx, () => dispatch(i + 1)) : terminal(ctx);
    };
    return dispatch(0);
  };
}
