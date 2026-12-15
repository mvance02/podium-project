import { parseDuration } from "./duration.ts";

/**
 * Feature-agnostic readers for raw YAML values. Each one takes the parent
 * mapping, the key to read and the parent's YAML path, and derives the child
 * path itself, so an error always points at the key that was actually read.
 * On bad input a reader records an error and returns null instead of throwing,
 * so validation keeps going and the operator sees every mistake in one run.
 */

export type Raw = Record<string, unknown>;

/** Errors and warnings collected while walking the raw YAML. */
export interface Issues {
  readonly errors: string[];
  readonly warnings: string[];
}

/**
 * Node timers silently clamp delays above 2^31-1 ms to 1 ms, and a zero window
 * or timeout disables the feature it configures, so durations are bounded here.
 * Only `retry.initial_delay` may be zero (retry immediately).
 */
const MAX_DURATION_MS = 2_147_483_647;

/** Builds the YAML path of `key` under `path`; the root has an empty path, so its children have no leading dot. */
export function childPath(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

/** Narrows to a YAML mapping; arrays are objects to JS but are never valid where a mapping is expected. */
export function isObject(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Missing and empty strings are both errors: every string the gateway reads is an identifier, path or value it must use. */
export function readString(
  raw: Raw,
  key: string,
  path: string,
  issues: Issues,
  opts: { fallback?: string } = {},
): string | null {
  const value = raw[key] ?? opts.fallback;
  if (typeof value === "string" && value.length > 0) return value;
  const at = childPath(path, key);
  issues.errors.push(value === undefined ? `${at}: is required` : `${at}: must be a non-empty string`);
  return null;
}

/** Rejects YAML-ish truthy strings ("yes", "1") so a flag is never enabled by accident. */
export function readBool(raw: Raw, key: string, path: string, issues: Issues, opts: { fallback: boolean }): boolean | null {
  const value = raw[key] ?? opts.fallback;
  if (typeof value === "boolean") return value;
  issues.errors.push(`${childPath(path, key)}: must be true or false`);
  return null;
}

/** Bounds are part of the contract because a 0 or negative count silently disables most features. */
export function readInt(
  raw: Raw,
  key: string,
  path: string,
  issues: Issues,
  opts: { min?: number; max?: number; fallback?: number },
): number | null {
  const value = raw[key] ?? opts.fallback;
  const at = childPath(path, key);
  if (value === undefined) {
    issues.errors.push(`${at}: is required`);
    return null;
  }
  const min = opts.min ?? Number.MIN_SAFE_INTEGER;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    issues.errors.push(`${at}: must be an integer between ${min} and ${max}, got ${JSON.stringify(value)}`);
    return null;
  }
  return value;
}

/**
 * Converts a unit-suffixed duration to ms once, here, so feature code never
 * parses strings. `minMs` defaults to 1 because a zero duration disables the
 * feature it configures; pass 0 only where "immediately" is meaningful.
 */
export function readDuration(
  raw: Raw,
  key: string,
  path: string,
  issues: Issues,
  opts: { fallback?: string; minMs?: number } = {},
): number | null {
  const value = raw[key] ?? opts.fallback;
  const minMs = opts.minMs ?? 1;
  const at = childPath(path, key);
  if (value === undefined) {
    issues.errors.push(`${at}: is required`);
    return null;
  }
  const ms = typeof value === "string" ? parseDuration(value) : null;
  if (ms === null) {
    issues.errors.push(`${at}: invalid duration ${JSON.stringify(value)} (use e.g. "500ms", "30s", "5m")`);
    return null;
  }
  if (ms < minMs || ms > MAX_DURATION_MS) {
    issues.errors.push(`${at}: duration ${JSON.stringify(value)} must be between ${minMs}ms and ~24.8 days`);
    return null;
  }
  return ms;
}

/** Narrows to a string literal union so feature code can switch on it exhaustively. */
export function readEnum<T extends string>(
  raw: Raw,
  key: string,
  path: string,
  issues: Issues,
  opts: { allowed: readonly T[]; fallback?: T },
): T | null {
  const value = raw[key] ?? opts.fallback;
  if (typeof value === "string" && (opts.allowed as readonly string[]).includes(value)) return value as T;
  const choices = opts.allowed.map((a) => `"${a}"`).join(", ");
  issues.errors.push(`${childPath(path, key)}: must be one of ${choices}, got ${JSON.stringify(value)}`);
  return null;
}

/**
 * Accepts only plain http(s) base URLs: the forwarder joins origin + path, so
 * credentials, query strings and fragments would be silently dropped.
 */
export function readUrl(raw: Raw, key: string, path: string, issues: Issues): URL | null {
  const value = readString(raw, key, path, issues);
  if (value === null) return null;
  const at = childPath(path, key);
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) {
      issues.errors.push(`${at}: credentials, query strings and fragments are not supported in upstream URLs`);
      return null;
    }
    if (url.protocol === "http:" || url.protocol === "https:") return url;
  } catch {
    // fall through to the error below
  }
  issues.errors.push(`${at}: must be an absolute http(s) URL, got ${JSON.stringify(value)}`);
  return null;
}

/** The default is the caller's because which statuses matter depends on the feature (e.g. retry). */
export function readStatusList(
  raw: Raw,
  key: string,
  path: string,
  issues: Issues,
  opts: { fallback: readonly number[] },
): readonly number[] | null {
  const value = raw[key] ?? opts.fallback;
  if (Array.isArray(value) && value.every((v) => Number.isInteger(v) && v >= 100 && v <= 599)) return value as number[];
  issues.errors.push(`${childPath(path, key)}: must be a list of HTTP status codes`);
  return null;
}

/** Required list of strings; callers decide whether empty or blank entries are acceptable. */
export function readStringList(raw: Raw, key: string, path: string, issues: Issues): string[] | null {
  const value = raw[key];
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
  const at = childPath(path, key);
  issues.errors.push(value === undefined ? `${at}: is required` : `${at}: must be a list of strings`);
  return null;
}

/**
 * Validates an already-extracted mapping (so `path` is the mapping's own path)
 * and names every non-string key at once, since these maps are usually long.
 */
export function readStringMap(raw: Raw, path: string, issues: Issues): Record<string, string> | null {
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
export function digitsToNumber(value: unknown): unknown {
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
}

/** Treats an explicit `key: null` like an omitted key, because YAML writes an empty section that way. */
export function optionalObject(raw: Raw, key: string, path: string, issues: Issues): Raw | null {
  const value = raw[key];
  if (value === undefined || value === null) return null;
  if (isObject(value)) return value;
  issues.errors.push(`${childPath(path, key)}: must be a mapping`);
  return null;
}

/** Reads an optional sub-mapping with `reader`, handing it the sub-mapping's own path; null when the key is absent. */
export function mapOptional<T>(
  raw: Raw,
  key: string,
  path: string,
  issues: Issues,
  reader: (value: Raw, path: string, issues: Issues) => T | null,
): T | null {
  const value = optionalObject(raw, key, path, issues);
  return value ? reader(value, childPath(path, key), issues) : null;
}

/** Unknown keys are warnings, not errors: they are usually typos the operator should see, but must not block a boot. */
export function warnUnknownKeys(raw: Raw, known: readonly string[], path: string, issues: Issues): void {
  for (const key of Object.keys(raw)) {
    if (!known.includes(key)) issues.warnings.push(`${childPath(path, key)}: unknown key, ignored`);
  }
}
