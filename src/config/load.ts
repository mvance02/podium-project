import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { canonicalizePath } from "../router.ts";
import { parseDuration } from "./duration.ts";
import type {
  AuthConfig,
  CircuitBreakerConfig,
  GatewayConfig,
  HeaderTransform,
  HealthCheckConfig,
  RateLimitConfig,
  RequestTransformConfig,
  ResponseTransformConfig,
  RetryConfig,
  RouteConfig,
  UpstreamConfig,
  UpstreamTarget,
} from "./types.ts";

/** Thrown when the config is invalid. Carries every problem found, not just the first. */
export class ConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`Invalid gateway config:\n  - ${problems.join("\n  - ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

export interface LoadResult {
  readonly config: GatewayConfig;
  /** Non-fatal issues such as unknown keys (likely typos). */
  readonly warnings: readonly string[];
}

type Raw = Record<string, unknown>;

/**
 * Collects errors and warnings while walking the raw YAML. Validation keeps going
 * after the first problem so an operator sees every mistake in one run.
 */
interface Issues {
  readonly errors: string[];
  readonly warnings: string[];
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const DEFAULT_PORT = 8080;
const DEFAULT_TIMEOUT = "30s";
const DEFAULT_RETRY_ON = [502, 503, 504];

export function loadConfigFile(path: string): LoadResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ConfigError([`cannot read config file "${path}": ${(err as Error).message}`]);
  }
  return parseConfig(text);
}

/** Parses and validates YAML text into a normalized GatewayConfig, or throws ConfigError. */
export function parseConfig(yamlText: string): LoadResult {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    throw new ConfigError([`YAML syntax error: ${(err as Error).message}`]);
  }
  const issues: Issues = { errors: [], warnings: [] };
  const config = readRoot(raw, issues);
  if (issues.errors.length > 0 || config === null) throw new ConfigError(issues.errors);
  return { config, warnings: issues.warnings };
}

function readRoot(raw: unknown, issues: Issues): GatewayConfig | null {
  if (!isObject(raw)) {
    issues.errors.push("config root must be a mapping with `gateway` and `routes`");
    return null;
  }
  warnUnknownKeys(raw, ["gateway", "routes"], "", issues);
  const gateway = optionalObject(raw, "gateway", "gateway", issues) ?? {};
  warnUnknownKeys(gateway, ["port", "global_timeout", "global_rate_limit"], "gateway", issues);

  const portRaw = { port: digitsToNumber(gateway["port"]) };
  const port = readInt(portRaw, "port", "gateway.port", issues, { min: 1, max: 65535, fallback: DEFAULT_PORT });
  const globalTimeoutMs = readDuration(gateway, "global_timeout", "gateway.global_timeout", issues, DEFAULT_TIMEOUT);
  const globalRateLimitRaw = optionalObject(gateway, "global_rate_limit", "gateway.global_rate_limit", issues);
  const globalRateLimit = globalRateLimitRaw
    ? readRateLimit(globalRateLimitRaw, "gateway.global_rate_limit", issues)
    : null;

  const routesRaw = raw["routes"];
  if (!Array.isArray(routesRaw)) {
    issues.errors.push("routes: must be a list");
    return null;
  }
  const routes = routesRaw.map((r, i) => readRoute(r, `routes[${i}]`, globalTimeoutMs, globalRateLimit, issues));
  rejectDuplicatePaths(routes, issues);
  if (port === null || globalTimeoutMs === null) return null;
  return { port, globalTimeoutMs, routes: routes.filter((r): r is RouteConfig => r !== null) };
}

function readRoute(
  raw: unknown,
  path: string,
  globalTimeoutMs: number | null,
  globalRateLimit: RateLimitConfig | null,
  issues: Issues,
): RouteConfig | null {
  if (!isObject(raw)) {
    issues.errors.push(`${path}: must be a mapping`);
    return null;
  }
  warnUnknownKeys(
    raw,
    [
      "path", "methods", "strip_prefix", "upstream", "rate_limit", "retry", "health_check",
      "auth", "circuit_breaker", "request_transform", "response_transform",
    ],
    path,
    issues,
  );
  const errorsBefore = issues.errors.length;

  const routePath = readString(raw, "path", `${path}.path`, issues);
  if (routePath !== null && !routePath.startsWith("/")) issues.errors.push(`${path}.path: must start with "/"`);
  if (routePath !== null && normalizeRoutePath(routePath) === "/health") {
    issues.warnings.push(`${path}.path: "/health" is reserved for the gateway's own health endpoint and will never be proxied`);
  }
  const methods = readMethods(raw, `${path}.methods`, issues);
  const stripPrefix = readBool(raw, "strip_prefix", `${path}.strip_prefix`, issues, false);

  const upstreamRaw = optionalObject(raw, "upstream", `${path}.upstream`, issues);
  if (!upstreamRaw) issues.errors.push(`${path}.upstream: is required`);
  const upstream = upstreamRaw ? readUpstream(upstreamRaw, `${path}.upstream`, globalTimeoutMs, issues) : null;

  const rateLimitRaw = optionalObject(raw, "rate_limit", `${path}.rate_limit`, issues);
  const rateLimit = rateLimitRaw ? readRateLimit(rateLimitRaw, `${path}.rate_limit`, issues) : globalRateLimit;

  const retry = mapOptional(raw, "retry", path, issues, readRetry);
  const healthCheck = mapOptional(raw, "health_check", path, issues, readHealthCheck);
  const auth = mapOptional(raw, "auth", path, issues, readAuth);
  const circuitBreaker = mapOptional(raw, "circuit_breaker", path, issues, readCircuitBreaker);
  const requestTransform = mapOptional(raw, "request_transform", path, issues, readRequestTransform);
  const responseTransform = mapOptional(raw, "response_transform", path, issues, readResponseTransform);

  if (issues.errors.length > errorsBefore || routePath === null || methods === null || upstream === null) return null;
  return {
    path: normalizeRoutePath(routePath),
    methods,
    stripPrefix: stripPrefix ?? false,
    upstream,
    rateLimit,
    retry,
    healthCheck,
    auth,
    circuitBreaker,
    requestTransform,
    responseTransform,
  };
}

function readUpstream(raw: Raw, path: string, globalTimeoutMs: number | null, issues: Issues): UpstreamConfig | null {
  warnUnknownKeys(raw, ["url", "targets", "balance", "timeout"], path, issues);
  const hasUrl = raw["url"] !== undefined;
  const hasTargets = raw["targets"] !== undefined;
  if (hasUrl === hasTargets) {
    issues.errors.push(`${path}: set exactly one of \`url\` or \`targets\``);
    return null;
  }
  const targets: UpstreamTarget[] = [];
  if (hasUrl) {
    const url = readUrl(raw, "url", `${path}.url`, issues);
    if (url) targets.push({ url, weight: 1 });
  } else {
    const list = raw["targets"];
    if (!Array.isArray(list) || list.length === 0) {
      issues.errors.push(`${path}.targets: must be a non-empty list`);
      return null;
    }
    list.forEach((t, i) => {
      const tPath = `${path}.targets[${i}]`;
      if (!isObject(t)) {
        issues.errors.push(`${tPath}: must be a mapping with \`url\``);
        return;
      }
      warnUnknownKeys(t, ["url", "weight"], tPath, issues);
      const url = readUrl(t, "url", `${tPath}.url`, issues);
      const weight = readInt(t, "weight", `${tPath}.weight`, issues, { min: 1, fallback: 1 });
      if (url && weight !== null) targets.push({ url, weight });
    });
  }
  const balance = readEnum(raw, "balance", `${path}.balance`, ["round_robin", "weighted_round_robin"] as const, issues, "round_robin");
  const hasWeights = Array.isArray(raw["targets"]) && raw["targets"].some((t) => isObject(t) && t["weight"] !== undefined);
  if (hasWeights && balance === "round_robin") {
    // Valid config, but the operator almost certainly expected the weights to matter.
    issues.warnings.push(`${path}: weights are ignored unless balance is weighted_round_robin`);
  }
  const timeoutMs = raw["timeout"] === undefined ? globalTimeoutMs : readDuration(raw, "timeout", `${path}.timeout`, issues);
  if (balance === null || timeoutMs === null || targets.length === 0) return null;
  return { targets, balance, timeoutMs };
}

function readRateLimit(raw: Raw, path: string, issues: Issues): RateLimitConfig | null {
  warnUnknownKeys(raw, ["requests", "window", "strategy", "per"], path, issues);
  const requests = readInt(raw, "requests", `${path}.requests`, issues, { min: 1 });
  const windowMs = readDuration(raw, "window", `${path}.window`, issues);
  const strategy = readEnum(raw, "strategy", `${path}.strategy`, ["fixed_window", "sliding_window"] as const, issues, "fixed_window");
  const per = readEnum(raw, "per", `${path}.per`, ["ip", "global"] as const, issues, "ip");
  if (requests === null || windowMs === null || strategy === null || per === null) return null;
  return { requests, windowMs, strategy, per };
}

function readRetry(raw: Raw, path: string, issues: Issues): RetryConfig | null {
  warnUnknownKeys(raw, ["attempts", "backoff", "initial_delay", "on"], path, issues);
  const attempts = readInt(raw, "attempts", `${path}.attempts`, issues, { min: 1, max: 10 });
  const backoff = readEnum(raw, "backoff", `${path}.backoff`, ["fixed", "exponential"] as const, issues, "fixed");
  const initialDelayMs = readDuration(raw, "initial_delay", `${path}.initial_delay`, issues, "0ms", 0);
  const on = readStatusList(raw, "on", `${path}.on`, issues);
  if (attempts === null || backoff === null || initialDelayMs === null || on === null) return null;
  return { attempts, backoff, initialDelayMs, on };
}

function readHealthCheck(raw: Raw, path: string, issues: Issues): HealthCheckConfig | null {
  warnUnknownKeys(raw, ["path", "interval", "unhealthy_threshold"], path, issues);
  const checkPath = readString(raw, "path", `${path}.path`, issues);
  if (checkPath !== null && !checkPath.startsWith("/")) issues.errors.push(`${path}.path: must start with "/"`);
  const intervalMs = readDuration(raw, "interval", `${path}.interval`, issues);
  const unhealthyThreshold = readInt(raw, "unhealthy_threshold", `${path}.unhealthy_threshold`, issues, { min: 1, fallback: 3 });
  if (checkPath === null || intervalMs === null || unhealthyThreshold === null) return null;
  return { path: checkPath, intervalMs, unhealthyThreshold };
}

function readAuth(raw: Raw, path: string, issues: Issues): AuthConfig | null {
  warnUnknownKeys(raw, ["type", "header", "keys"], path, issues);
  const type = readEnum(raw, "type", `${path}.type`, ["api_key"] as const, issues);
  const header = readString(raw, "header", `${path}.header`, issues, "X-API-Key");
  const keys = readStringList(raw, "keys", `${path}.keys`, issues);
  if (keys !== null && (keys.length === 0 || keys.some((k) => k.length === 0))) {
    issues.errors.push(`${path}.keys: must be a non-empty list of non-empty strings`);
    return null;
  }
  if (type === null || header === null || keys === null) return null;
  return { type, header: header.toLowerCase(), keys };
}

function readCircuitBreaker(raw: Raw, path: string, issues: Issues): CircuitBreakerConfig | null {
  warnUnknownKeys(raw, ["threshold", "window", "cooldown"], path, issues);
  const threshold = readInt(raw, "threshold", `${path}.threshold`, issues, { min: 1 });
  const windowMs = readDuration(raw, "window", `${path}.window`, issues);
  const cooldownMs = readDuration(raw, "cooldown", `${path}.cooldown`, issues);
  if (threshold === null || windowMs === null || cooldownMs === null) return null;
  return { threshold, windowMs, cooldownMs };
}

function readRequestTransform(raw: Raw, path: string, issues: Issues): RequestTransformConfig | null {
  warnUnknownKeys(raw, ["headers", "body"], path, issues);
  const headers = readHeaderTransform(raw, `${path}.headers`, issues);
  const body = optionalObject(raw, "body", `${path}.body`, issues);
  if (body) warnUnknownKeys(body, ["mapping"], `${path}.body`, issues);
  const mappingRaw = body ? optionalObject(body, "mapping", `${path}.body.mapping`, issues) : null;
  const bodyMapping = mappingRaw ? readStringMap(mappingRaw, `${path}.body.mapping`, issues) : null;
  if (bodyMapping) rejectUnsafeMappingPaths(bodyMapping, `${path}.body.mapping`, issues);
  if (headers === null) return null;
  return { headers, bodyMapping };
}

function readResponseTransform(raw: Raw, path: string, issues: Issues): ResponseTransformConfig | null {
  warnUnknownKeys(raw, ["headers", "body"], path, issues);
  const headers = readHeaderTransform(raw, `${path}.headers`, issues);
  const body = optionalObject(raw, "body", `${path}.body`, issues);
  if (body) warnUnknownKeys(body, ["envelope"], `${path}.body`, issues);
  const envelope = body ? optionalObject(body, "envelope", `${path}.body.envelope`, issues) : null;
  if (headers === null) return null;
  return { headers, envelope };
}

function readHeaderTransform(parent: Raw, path: string, issues: Issues): HeaderTransform | null {
  const raw = optionalObject(parent, "headers", path, issues);
  if (!raw) return { add: {}, remove: [] };
  warnUnknownKeys(raw, ["add", "remove"], path, issues);
  const addRaw = optionalObject(raw, "add", `${path}.add`, issues);
  const add = addRaw ? readStringMap(addRaw, `${path}.add`, issues) : {};
  const remove = raw["remove"] === undefined ? [] : readStringList(raw, "remove", `${path}.remove`, issues);
  if (add === null || remove === null) return null;
  const badNames = [...Object.keys(add), ...remove].filter((name) => !HEADER_NAME.test(name));
  const badValues = Object.entries(add).filter(([, value]) => !HEADER_VALUE.test(value)).map(([name]) => name);
  if (badNames.length > 0) issues.errors.push(`${path}: invalid header name(s): ${badNames.join(", ")}`);
  if (badValues.length > 0) {
    issues.errors.push(`${path}.add: header value(s) for ${badValues.join(", ")} contain characters HTTP headers cannot carry`);
  }
  if (badNames.length > 0 || badValues.length > 0) return null;
  return { add, remove: remove.map((h) => h.toLowerCase()) };
}

/**
 * RFC 9110 token / field-value rules. Node throws when writing a header that
 * breaks them, so an invalid name or value (e.g. an em dash) is rejected at
 * load time instead of failing on every request.
 */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

/** Dot-path segments that would let a body mapping write onto Object.prototype. */
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function rejectUnsafeMappingPaths(mapping: Readonly<Record<string, string>>, path: string, issues: Issues): void {
  for (const dest of Object.keys(mapping)) {
    if (dest.split(".").some((segment) => FORBIDDEN_PATH_SEGMENTS.has(segment))) {
      issues.errors.push(`${path}: destination "${dest}" contains a forbidden segment (__proto__, constructor, prototype)`);
    }
  }
}

// ---------- small typed readers: each returns null and records an error on bad input ----------

function readString(raw: Raw, key: string, path: string, issues: Issues, fallback?: string): string | null {
  const value = raw[key] ?? fallback;
  if (typeof value === "string" && value.length > 0) return value;
  issues.errors.push(value === undefined ? `${path}: is required` : `${path}: must be a non-empty string`);
  return null;
}

function readBool(raw: Raw, key: string, path: string, issues: Issues, fallback: boolean): boolean | null {
  const value = raw[key] ?? fallback;
  if (typeof value === "boolean") return value;
  issues.errors.push(`${path}: must be true or false`);
  return null;
}

function readInt(
  raw: Raw,
  key: string,
  path: string,
  issues: Issues,
  opts: { min?: number; max?: number; fallback?: number },
): number | null {
  const value = raw[key] ?? opts.fallback;
  if (value === undefined) {
    issues.errors.push(`${path}: is required`);
    return null;
  }
  const min = opts.min ?? Number.MIN_SAFE_INTEGER;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    issues.errors.push(`${path}: must be an integer between ${min} and ${max}, got ${JSON.stringify(value)}`);
    return null;
  }
  return value;
}

/**
 * Node timers silently clamp delays above 2^31-1 ms to 1 ms, and a zero window
 * or timeout disables the feature it configures, so durations are bounded here.
 * Only `retry.initial_delay` may be zero (retry immediately).
 */
const MAX_DURATION_MS = 2_147_483_647;

function readDuration(raw: Raw, key: string, path: string, issues: Issues, fallback?: string, minMs = 1): number | null {
  const value = raw[key] ?? fallback;
  if (value === undefined) {
    issues.errors.push(`${path}: is required`);
    return null;
  }
  const ms = typeof value === "string" ? parseDuration(value) : null;
  if (ms === null) {
    issues.errors.push(`${path}: invalid duration ${JSON.stringify(value)} (use e.g. "500ms", "30s", "5m")`);
    return null;
  }
  if (ms < minMs || ms > MAX_DURATION_MS) {
    issues.errors.push(`${path}: duration ${JSON.stringify(value)} must be between ${minMs}ms and ~24.8 days`);
    return null;
  }
  return ms;
}

function readEnum<T extends string>(
  raw: Raw,
  key: string,
  path: string,
  allowed: readonly T[],
  issues: Issues,
  fallback?: T,
): T | null {
  const value = raw[key] ?? fallback;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  issues.errors.push(`${path}: must be one of ${allowed.map((a) => `"${a}"`).join(", ")}, got ${JSON.stringify(value)}`);
  return null;
}

function readUrl(raw: Raw, key: string, path: string, issues: Issues): URL | null {
  const value = readString(raw, key, path, issues);
  if (value === null) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) {
      // The forwarder joins only origin + path, so these would be silently dropped.
      issues.errors.push(`${path}: credentials, query strings and fragments are not supported in upstream URLs`);
      return null;
    }
    if (url.protocol === "http:" || url.protocol === "https:") return url;
  } catch {
    // fall through to the error below
  }
  issues.errors.push(`${path}: must be an absolute http(s) URL, got ${JSON.stringify(value)}`);
  return null;
}

/**
 * Omitted `methods` defaults to every method the gateway accepts (GET, POST,
 * PUT, PATCH, DELETE, HEAD, OPTIONS): a route that just proxies a service
 * should not need the full list spelled out to boot.
 */
function readMethods(raw: Raw, path: string, issues: Issues): string[] | null {
  if (raw["methods"] === undefined) return [...HTTP_METHODS];
  const list = readStringList(raw, "methods", path, issues);
  if (list === null) return null;
  const methods = list.map((m) => m.toUpperCase());
  const unknown = methods.filter((m) => !HTTP_METHODS.has(m));
  if (methods.length === 0 || unknown.length > 0) {
    issues.errors.push(`${path}: must be a non-empty list of HTTP methods${unknown.length ? `, unknown: ${unknown.join(", ")}` : ""}`);
    return null;
  }
  return methods;
}

function readStatusList(raw: Raw, key: string, path: string, issues: Issues): number[] | null {
  const value = raw[key] ?? DEFAULT_RETRY_ON;
  if (Array.isArray(value) && value.every((v) => Number.isInteger(v) && v >= 100 && v <= 599)) return value as number[];
  issues.errors.push(`${path}: must be a list of HTTP status codes`);
  return null;
}

function readStringList(raw: Raw, key: string, path: string, issues: Issues): string[] | null {
  const value = raw[key];
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
  issues.errors.push(value === undefined ? `${path}: is required` : `${path}: must be a list of strings`);
  return null;
}

function readStringMap(raw: Raw, path: string, issues: Issues): Record<string, string> | null {
  const entries = Object.entries(raw);
  const bad = entries.filter(([, v]) => typeof v !== "string").map(([k]) => k);
  if (bad.length > 0) {
    issues.errors.push(`${path}: values must be strings (check ${bad.join(", ")})`);
    return null;
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * Env-templated YAML often quotes numbers (`port: "8080"`). Only plain digit
 * strings are converted, so "80a" or " 8080" still fail with a clear error.
 */
function digitsToNumber(value: unknown): unknown {
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
}

function optionalObject(raw: Raw, key: string, path: string, issues: Issues): Raw | null {
  const value = raw[key];
  if (value === undefined || value === null) return null;
  if (isObject(value)) return value;
  issues.errors.push(`${path}: must be a mapping`);
  return null;
}

function mapOptional<T>(
  raw: Raw,
  key: string,
  routePath: string,
  issues: Issues,
  reader: (value: Raw, path: string, issues: Issues) => T | null,
): T | null {
  const path = `${routePath}.${key}`;
  const value = optionalObject(raw, key, path, issues);
  return value ? reader(value, path, issues) : null;
}

function warnUnknownKeys(raw: Raw, known: readonly string[], path: string, issues: Issues): void {
  for (const key of Object.keys(raw)) {
    if (!known.includes(key)) issues.warnings.push(`${path ? `${path}.` : ""}${key}: unknown key, ignored`);
  }
}

function rejectDuplicatePaths(routes: readonly (RouteConfig | null)[], issues: Issues): void {
  const seen = new Set<string>();
  for (const route of routes) {
    if (!route) continue;
    if (seen.has(route.path)) issues.errors.push(`routes: duplicate route path "${route.path}"`);
    seen.add(route.path);
  }
}

/**
 * Puts a route path in the same canonical form as incoming request paths
 * (see canonicalizePath in router.ts): percent-encoded like the WHATWG URL
 * parser does, duplicate slashes collapsed, no trailing slash ("/" stays "/").
 * Without this, a route like "/api/café" could never match a request.
 */
function normalizeRoutePath(path: string): string {
  const canonical = canonicalizePath(new URL(path, "http://gateway.local").pathname);
  return canonical.length > 1 ? canonical.replace(/\/+$/, "") : canonical;
}

function isObject(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
