import { setTimeout as sleep } from "node:timers/promises";
import type { RetryConfig } from "../config/types.ts";
import type { GatewayResponse } from "../context.ts";

/**
 * Upper bound for a single backoff sleep. Exponential growth doubles quickly
 * (1s initial reaches ~8.5 min by retry 10), and a client holding a connection
 * that long is worse than a fast failure, so no single wait exceeds this.
 */
export const MAX_BACKOFF_MS = 30_000;

/**
 * The result of one attempt. `final` marks a failure that waiting cannot fix
 * (e.g. no healthy target to send to), so it is returned at once instead of
 * holding the client through backoff sleeps for an identical answer.
 */
export interface AttemptOutcome {
  readonly response: GatewayResponse;
  readonly final: boolean;
}

/**
 * Calls `attempt` up to `config.attempts` times in total, retrying only while
 * the status is one the route opted into (`config.on`) and the attempt was not
 * final. Because `forward` never throws (timeouts are 504, connection errors
 * 502), retry decisions are purely status based. When attempts run out the
 * last response is returned unchanged so the client sees the real final failure.
 */
export async function withRetry(
  config: RetryConfig | null,
  attempt: () => Promise<AttemptOutcome>,
  clientSignal: AbortSignal,
): Promise<GatewayResponse> {
  let outcome = await attempt();
  if (config === null) return outcome.response;
  for (let retry = 1; retry < config.attempts && !outcome.final && config.on.includes(outcome.response.status); retry++) {
    // A client that has gone away must not keep costing the upstream more attempts:
    // under overload that multiplies load exactly when the upstream is struggling.
    if (clientSignal.aborted) return outcome.response;
    try {
      await sleep(backoffDelayMs(config, retry), undefined, { signal: clientSignal });
    } catch {
      return outcome.response; // client disconnected during the backoff
    }
    outcome = await attempt();
  }
  return outcome.response;
}

/**
 * Delay before retry number `retry` (1-based). Deterministic on purpose so
 * behaviour is predictable and testable; exponential backoff gives a
 * struggling upstream progressively more room to recover.
 */
export function backoffDelayMs(config: RetryConfig, retry: number): number {
  const delay = config.backoff === "exponential" ? config.initialDelayMs * 2 ** (retry - 1) : config.initialDelayMs;
  return Math.min(delay, MAX_BACKOFF_MS);
}

