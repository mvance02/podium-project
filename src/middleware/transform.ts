import type { RequestTransformConfig, ResponseTransformConfig } from "../config/types.ts";
import type { Middleware } from "../context.ts";

/**
 * STUB (owned by the transform agent): no request rewriting.
 * Contract: header add/remove, body mapping with dot paths and $literal:/$request_time.
 */
export function createRequestTransform(config: RequestTransformConfig | null): Middleware | null {
  void config;
  return null;
}

/**
 * STUB (owned by the transform agent): no response rewriting.
 * Contract: header add/remove on upstream responses, envelope with $body/$response_time/$route_path.
 */
export function createResponseTransform(config: ResponseTransformConfig | null): Middleware | null {
  void config;
  return null;
}
