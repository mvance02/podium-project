import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { canonicalizePath } from "../router.ts";
import {
  childPath,
  digitsToNumber,
  isObject,
  mapOptional,
  optionalObject,
  readBool,
  readDuration,
  readEnum,
  readInt,
  readStatusList,
  readString,
  readStringList,
  readStringMap,
  readUrl,
  warnUnknownKeys,
} from "./readers.ts";
import type { Issues, Raw } from "./readers.ts";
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

/**
 * Gateway-level settings every route inherits unless it overrides them.
 * `timeoutMs` is null when the global value itself was invalid (already reported).
 */
interface RouteDefaults {
  readonly timeoutMs: number | null;
  readonly rateLimit: RateLimitConfig | null;
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const DEFAULT_PORT = 8080;
const DEFAULT_TIMEOUT = "30s";
const DEFAULT_RETRY_ON: readonly number[] = [502, 503, 504];

/**
 * Entry point for `main.ts`: turns an unreadable file into a ConfigError so
 * startup reports one kind of failure whether the file or its content is bad.
 */
export function loadConfigFile(path: string): LoadResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ConfigError([`cannot read config file "${path}": ${(err as Error).message}`]);
  }
  return parseConfig(text);
}

/**
 * Validates and normalizes once so feature code can trust `types.ts`. Throws a
 * ConfigError listing every problem, so an operator fixes them in one pass.
 */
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
  const gateway = optionalObject(raw, "gateway", "", issues) ?? {};
  warnUnknownKeys(gateway, ["port", "global_timeout", "global_rate_limit"], "gateway", issues);

  const portRaw = { port: digitsToNumber(gateway["port"]) };
  const port = readInt(portRaw, "port", "gateway", issues, { min: 1, max: 65535, fallback: DEFAULT_PORT });
  const globalTimeoutMs = readDuration(gateway, "global_timeout", "gateway", issues, { fallback: DEFAULT_TIMEOUT });
  const defaults: RouteDefaults = {
    timeoutMs: globalTimeoutMs,
    rateLimit: mapOptional(gateway, "global_rate_limit", "gateway", issues, readRateLimit),
  };

  const routesRaw = raw["routes"];
  if (!Array.isArray(routesRaw)) {
    issues.errors.push("routes: must be a list");
    return null;
  }
  const routes = routesRaw.map((r, i) => readRoute(r, `routes[${i}]`, defaults, issues));
  rejectDuplicatePaths(routes, issues);
  if (port === null || globalTimeoutMs === null) return null;
  return { port, globalTimeoutMs, routes: routes.filter((r): r is RouteConfig => r !== null) };
}

function readRoute(raw: unknown, path: string, defaults: RouteDefaults, issues: Issues): RouteConfig | null {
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

  const routePath = readString(raw, "path", path, issues);
  if (routePath !== null && !routePath.startsWith("/")) issues.errors.push(`${path}.path: must start with "/"`);
  if (routePath !== null && normalizeRoutePath(routePath) === "/health") {
    issues.warnings.push(`${path}.path: "/health" is reserved for the gateway's own health endpoint and will never be proxied`);
  }
  const methods = readMethods(raw, path, issues);
  const stripPrefix = readBool(raw, "strip_prefix", path, issues, { fallback: false });

  const upstreamRaw = optionalObject(raw, "upstream", path, issues);
  if (!upstreamRaw) issues.errors.push(`${path}.upstream: is required`);
  const upstream = upstreamRaw ? readUpstream(upstreamRaw, childPath(path, "upstream"), defaults.timeoutMs, issues) : null;

  // An invalid route rate limit also falls back here, but its error already discards the route.
  const rateLimit = mapOptional(raw, "rate_limit", path, issues, readRateLimit) ?? defaults.rateLimit;
  const retry = mapOptional(raw, "retry", path, issues, readRetry);
  const healthCheck = mapOptional(raw, "health_check", path, issues, readHealthCheck);
  const auth = mapOptional(raw, "auth", path, issues, readAuth);
  const circuitBreaker = mapOptional(raw, "circuit_breaker", path, issues, readCircuitBreaker);
  const requestTransform = mapOptional(raw, "request_transform", path, issues, readRequestTransform);
  const responseTransform = mapOptional(raw, "response_transform", path, issues, readResponseTransform);

  if (
    issues.errors.length > errorsBefore ||
    routePath === null || methods === null || stripPrefix === null || upstream === null
  ) {
    return null;
  }
  return {
    path: normalizeRoutePath(routePath),
    methods,
    stripPrefix,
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

function readUpstream(raw: Raw, path: string, defaultTimeoutMs: number | null, issues: Issues): UpstreamConfig | null {
  warnUnknownKeys(raw, ["url", "targets", "balance", "timeout"], path, issues);
  const hasUrl = raw["url"] !== undefined;
  const hasTargets = raw["targets"] !== undefined;
  if (hasUrl === hasTargets) {
    issues.errors.push(`${path}: set exactly one of \`url\` or \`targets\``);
    return null;
  }
  const targets: UpstreamTarget[] = [];
  if (hasUrl) {
    const url = readUrl(raw, "url", path, issues);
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
      const url = readUrl(t, "url", tPath, issues);
      const weight = readInt(t, "weight", tPath, issues, { min: 1, fallback: 1 });
      if (url && weight !== null) targets.push({ url, weight });
    });
  }
  const balance = readEnum(raw, "balance", path, issues, {
    allowed: ["round_robin", "weighted_round_robin"] as const,
    fallback: "round_robin",
  });
  const hasWeights = Array.isArray(raw["targets"]) && raw["targets"].some((t) => isObject(t) && t["weight"] !== undefined);
  if (hasWeights && balance === "round_robin") {
    // Valid config, but the operator almost certainly expected the weights to matter.
    issues.warnings.push(`${path}: weights are ignored unless balance is weighted_round_robin`);
  }
  const timeoutMs = raw["timeout"] === undefined ? defaultTimeoutMs : readDuration(raw, "timeout", path, issues);
  if (balance === null || timeoutMs === null || targets.length === 0) return null;
  return { targets, balance, timeoutMs };
}

function readRateLimit(raw: Raw, path: string, issues: Issues): RateLimitConfig | null {
  warnUnknownKeys(raw, ["requests", "window", "strategy", "per"], path, issues);
  const requests = readInt(raw, "requests", path, issues, { min: 1 });
  const windowMs = readDuration(raw, "window", path, issues);
  const strategy = readEnum(raw, "strategy", path, issues, {
    allowed: ["fixed_window", "sliding_window"] as const,
    fallback: "fixed_window",
  });
  const per = readEnum(raw, "per", path, issues, { allowed: ["ip", "global"] as const, fallback: "ip" });
  if (requests === null || windowMs === null || strategy === null || per === null) return null;
  return { requests, windowMs, strategy, per };
}

function readRetry(raw: Raw, path: string, issues: Issues): RetryConfig | null {
  warnUnknownKeys(raw, ["attempts", "backoff", "initial_delay", "on"], path, issues);
  const attempts = readInt(raw, "attempts", path, issues, { min: 1, max: 10 });
  const backoff = readEnum(raw, "backoff", path, issues, { allowed: ["fixed", "exponential"] as const, fallback: "fixed" });
  const initialDelayMs = readDuration(raw, "initial_delay", path, issues, { fallback: "0ms", minMs: 0 });
  const on = readStatusList(raw, "on", path, issues, { fallback: DEFAULT_RETRY_ON });
  if (attempts === null || backoff === null || initialDelayMs === null || on === null) return null;
  return { attempts, backoff, initialDelayMs, on };
}

function readHealthCheck(raw: Raw, path: string, issues: Issues): HealthCheckConfig | null {
  warnUnknownKeys(raw, ["path", "interval", "unhealthy_threshold"], path, issues);
  const checkPath = readString(raw, "path", path, issues);
  if (checkPath !== null && !checkPath.startsWith("/")) issues.errors.push(`${path}.path: must start with "/"`);
  const intervalMs = readDuration(raw, "interval", path, issues);
  const unhealthyThreshold = readInt(raw, "unhealthy_threshold", path, issues, { min: 1, fallback: 3 });
  if (checkPath === null || intervalMs === null || unhealthyThreshold === null) return null;
  return { path: checkPath, intervalMs, unhealthyThreshold };
}

function readAuth(raw: Raw, path: string, issues: Issues): AuthConfig | null {
  warnUnknownKeys(raw, ["type", "header", "keys"], path, issues);
  const type = readEnum(raw, "type", path, issues, { allowed: ["api_key"] as const });
  const header = readString(raw, "header", path, issues, { fallback: "X-API-Key" });
  const keys = readStringList(raw, "keys", path, issues);
  if (keys !== null && (keys.length === 0 || keys.some((k) => k.length === 0))) {
    issues.errors.push(`${path}.keys: must be a non-empty list of non-empty strings`);
    return null;
  }
  if (type === null || header === null || keys === null) return null;
  return { type, header: header.toLowerCase(), keys };
}

function readCircuitBreaker(raw: Raw, path: string, issues: Issues): CircuitBreakerConfig | null {
  warnUnknownKeys(raw, ["threshold", "window", "cooldown"], path, issues);
  const threshold = readInt(raw, "threshold", path, issues, { min: 1 });
  const windowMs = readDuration(raw, "window", path, issues);
  const cooldownMs = readDuration(raw, "cooldown", path, issues);
  if (threshold === null || windowMs === null || cooldownMs === null) return null;
  return { threshold, windowMs, cooldownMs };
}

function readRequestTransform(raw: Raw, path: string, issues: Issues): RequestTransformConfig | null {
  warnUnknownKeys(raw, ["headers", "body"], path, issues);
  const headers = readHeaderTransform(raw, path, issues);
  const bodyPath = childPath(path, "body");
  const body = optionalObject(raw, "body", path, issues);
  if (body) warnUnknownKeys(body, ["mapping"], bodyPath, issues);
  const bodyMapping = body ? mapOptional(body, "mapping", bodyPath, issues, readStringMap) : null;
  if (bodyMapping) rejectUnsafeMappingPaths(bodyMapping, childPath(bodyPath, "mapping"), issues);
  if (headers === null) return null;
  warnGatewayOwnedHeaders(headers, childPath(path, "headers"), issues);
  return { headers, bodyMapping };
}

/**
 * Headers the forwarder overwrites on every upstream request, after request
 * transforms have run (see buildUpstreamHeaders in upstream/forward.ts; keep
 * this list in sync with it).
 */
const GATEWAY_OWNED_REQUEST_HEADERS = new Set([
  "host", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-request-id", "content-length",
]);
const GATEWAY_OWNED_NOTE = "set by the gateway on every upstream request; this entry has no effect";

/**
 * A request transform that adds or removes a gateway-owned header is valid
 * YAML but silently does nothing, so the operator is warned instead of
 * debugging why the upstream never sees their value.
 */
function warnGatewayOwnedHeaders(headers: HeaderTransform, path: string, issues: Issues): void {
  for (const name of Object.keys(headers.add)) {
    if (GATEWAY_OWNED_REQUEST_HEADERS.has(name.toLowerCase())) issues.warnings.push(`${path}.add.${name}: ${GATEWAY_OWNED_NOTE}`);
  }
  headers.remove.forEach((name, i) => {
    if (GATEWAY_OWNED_REQUEST_HEADERS.has(name)) issues.warnings.push(`${path}.remove[${i}]: ${name} is ${GATEWAY_OWNED_NOTE}`);
  });
}

function readResponseTransform(raw: Raw, path: string, issues: Issues): ResponseTransformConfig | null {
  warnUnknownKeys(raw, ["headers", "body"], path, issues);
  const headers = readHeaderTransform(raw, path, issues);
  const bodyPath = childPath(path, "body");
  const body = optionalObject(raw, "body", path, issues);
  if (body) warnUnknownKeys(body, ["envelope"], bodyPath, issues);
  const envelope = body ? optionalObject(body, "envelope", bodyPath, issues) : null;
  if (headers === null) return null;
  return { headers, envelope };
}

/** Reads `<path>.headers`; shared by request and response transforms, which validate header names identically. */
function readHeaderTransform(parent: Raw, path: string, issues: Issues): HeaderTransform | null {
  const headersPath = childPath(path, "headers");
  const raw = optionalObject(parent, "headers", path, issues);
  if (!raw) return { add: {}, remove: [] };
  warnUnknownKeys(raw, ["add", "remove"], headersPath, issues);
  const addRaw = optionalObject(raw, "add", headersPath, issues);
  const add = addRaw ? readStringMap(addRaw, childPath(headersPath, "add"), issues) : {};
  const remove = raw["remove"] === undefined ? [] : readStringList(raw, "remove", headersPath, issues);
  if (add === null || remove === null) return null;
  const badNames = [...Object.keys(add), ...remove].filter((name) => !HEADER_NAME.test(name));
  const badValues = Object.entries(add).filter(([, value]) => !HEADER_VALUE.test(value)).map(([name]) => name);
  if (badNames.length > 0) issues.errors.push(`${headersPath}: invalid header name(s): ${badNames.join(", ")}`);
  if (badValues.length > 0) {
    issues.errors.push(`${headersPath}.add: header value(s) for ${badValues.join(", ")} contain characters HTTP headers cannot carry`);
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
    const detail = unknown.length ? `, unknown: ${unknown.join(", ")}` : "";
    issues.errors.push(`${path}.methods: must be a non-empty list of HTTP methods${detail}`);
    return null;
  }
  return methods;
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
