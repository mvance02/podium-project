import { gatewayError, type Middleware } from "../context.ts";

/**
 * Rejects methods the route doesn't allow with 405 and an `Allow` header
 * (RFC 9110 §15.5.6). It is a pipeline stage rather than a check in the server
 * so it has a defined place in the stage order: a future feature that must see
 * other methods first (e.g. answering CORS `OPTIONS` preflights) is one line
 * placed before it in `buildRoutePipeline`.
 */
export function createMethodGuard(methods: readonly string[], routePath: string): Middleware {
  const allow = methods.join(", ");
  return async (ctx, next) => {
    if (!methods.includes(ctx.method)) {
      ctx.response = gatewayError(405, "method_not_allowed", `${ctx.method} is not allowed on ${routePath}`, { allow });
      return;
    }
    await next();
  };
}
