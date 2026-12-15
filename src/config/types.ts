/**
 * The normalized, validated gateway configuration. The loader converts the raw
 * YAML into these shapes once at startup (durations in ms, single `url` upstreams
 * turned into one weighted target, global defaults merged into each route), so
 * feature code never has to re-validate or re-parse anything.
 */

export type RateLimitStrategy = "fixed_window" | "sliding_window";
export type RateLimitKey = "ip" | "global";
export type BalanceStrategy = "round_robin" | "weighted_round_robin";
export type BackoffStrategy = "fixed" | "exponential";

export interface RateLimitConfig {
  readonly requests: number;
  readonly windowMs: number;
  readonly strategy: RateLimitStrategy;
  readonly per: RateLimitKey;
}

export interface UpstreamTarget {
  readonly url: URL;
  readonly weight: number;
}

export interface UpstreamConfig {
  readonly targets: readonly UpstreamTarget[];
  readonly balance: BalanceStrategy;
  readonly timeoutMs: number;
}

export interface RetryConfig {
  /** Total attempts including the first one (attempts: 3 => 1 try + 2 retries). */
  readonly attempts: number;
  readonly backoff: BackoffStrategy;
  readonly initialDelayMs: number;
  readonly on: readonly number[];
}

export interface HealthCheckConfig {
  readonly path: string;
  readonly intervalMs: number;
  readonly unhealthyThreshold: number;
}

export interface HeaderTransform {
  readonly add: Readonly<Record<string, string>>;
  readonly remove: readonly string[];
}

export interface RequestTransformConfig {
  readonly headers: HeaderTransform;
  /** destination dot-path -> source dot-path or dynamic value ($literal:x, $request_time). */
  readonly bodyMapping: Readonly<Record<string, string>> | null;
}

export interface ResponseTransformConfig {
  readonly headers: HeaderTransform;
  /** Template mapping; string leaves may be dynamic values ($body, $response_time, $route_path). */
  readonly envelope: Readonly<Record<string, unknown>> | null;
}

export interface AuthConfig {
  readonly type: "api_key";
  readonly header: string;
  readonly keys: readonly string[];
}

export interface CircuitBreakerConfig {
  readonly threshold: number;
  readonly windowMs: number;
  readonly cooldownMs: number;
}

export interface RouteConfig {
  readonly path: string;
  readonly methods: readonly string[];
  readonly stripPrefix: boolean;
  readonly upstream: UpstreamConfig;
  readonly rateLimit: RateLimitConfig | null;
  readonly retry: RetryConfig | null;
  readonly healthCheck: HealthCheckConfig | null;
  readonly auth: AuthConfig | null;
  readonly circuitBreaker: CircuitBreakerConfig | null;
  readonly requestTransform: RequestTransformConfig | null;
  readonly responseTransform: ResponseTransformConfig | null;
}

export interface GatewayConfig {
  readonly port: number;
  readonly globalTimeoutMs: number;
  readonly routes: readonly RouteConfig[];
}
