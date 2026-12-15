import type { Agent } from "node:http";
import type { RouteConfig } from "../config/types.ts";
import { gatewayError, type RequestContext } from "../context.ts";
import type { Balancer } from "./balancer.ts";
import { forward } from "./forward.ts";
import { withRetry } from "./retry.ts";

/**
 * Terminal pipeline stage: pick a target, forward, and retry per route config.
 * A fresh target is picked on every attempt so retries naturally fail over to
 * another instance when the route is load balanced.
 */
export function createProxyHandler(route: RouteConfig, balancer: Balancer, agent: Agent) {
  return async (ctx: RequestContext): Promise<void> => {
    ctx.response = await withRetry(route.retry, () => {
      const target = balancer.pick();
      if (target === null) {
        return Promise.resolve(gatewayError(503, "no_healthy_upstream", `no healthy upstream for ${route.path}`));
      }
      return forward(target, ctx, route.upstream.timeoutMs, agent);
    }, ctx.clientSignal);
  };
}
