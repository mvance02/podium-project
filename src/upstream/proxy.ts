import type { Agent } from "node:http";
import type { RouteConfig, UpstreamTarget } from "../config/types.ts";
import { gatewayError, type RequestContext } from "../context.ts";
import type { Balancer } from "./balancer.ts";
import { forward } from "./forward.ts";
import { withRetry, type AttemptOutcome } from "./retry.ts";

/**
 * Terminal pipeline stage: pick a target, forward, and retry per route config.
 * Targets this request already tried are passed to the balancer, so a retry
 * fails over to another instance instead of re-hitting the one that just failed.
 * Having no healthy target is final: backing off would only delay the same 503.
 * Attempts and the last target are recorded on ctx because a final status alone
 * cannot tell the access log whether a request failed over or which instance answered.
 */
export function createProxyHandler(route: RouteConfig, balancer: Balancer, agent: Agent) {
  return async (ctx: RequestContext): Promise<void> => {
    const tried = new Set<UpstreamTarget>();
    ctx.response = await withRetry(route.retry, async (): Promise<AttemptOutcome> => {
      const target = balancer.pick(tried);
      if (target === null) {
        return { response: gatewayError(503, "no_healthy_upstream", `no healthy upstream for ${route.path}`), final: true };
      }
      tried.add(target);
      ctx.upstreamAttempts++;
      ctx.upstreamTarget = target.url.origin;
      return { response: await forward(target, ctx, route.upstream.timeoutMs, agent), final: false };
    }, ctx.clientSignal);
  };
}
