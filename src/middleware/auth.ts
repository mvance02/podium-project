import { createHash, timingSafeEqual } from "node:crypto";
import type { AuthConfig } from "../config/types.ts";
import type { Middleware } from "../context.ts";
import { sendError } from "../context.ts";

/**
 * Builds the per-route API-key stage, or null when the route has no auth.
 * Configured keys are hashed once at startup. On success the key header is
 * removed before forwarding so the gateway credential never reaches upstreams.
 */
export function createAuth(config: AuthConfig | null): Middleware | null {
  if (config === null) return null;
  const keyDigests = config.keys.map(sha256);

  return async (ctx, next) => {
    const presented = ctx.requestHeaders[config.header];
    // A repeated header arrives as an array; treat it as invalid rather than guess which value counts.
    if (typeof presented !== "string" || !matchesAnyDigest(sha256(presented), keyDigests)) {
      sendError(ctx, 401, "unauthorized", `missing or invalid API key in ${config.header} header`);
      return;
    }
    delete ctx.requestHeaders[config.header];
    await next();
  };
}

/**
 * Hashing first gives both sides a fixed 32-byte length, which timingSafeEqual
 * requires and which stops comparison time leaking the key's length or a
 * matching prefix. Every key is checked (no early exit) so timing doesn't
 * reveal which key matched or how many are configured before it.
 */
function matchesAnyDigest(digest: Buffer, keyDigests: readonly Buffer[]): boolean {
  let matched = false;
  for (const keyDigest of keyDigests) matched = timingSafeEqual(digest, keyDigest) || matched;
  return matched;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}
