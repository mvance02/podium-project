import type { HeaderMap, Middleware } from "../context.ts";
import type { HeaderTransform, RequestTransformConfig, ResponseTransformConfig } from "../config/types.ts";

/** Dynamic tokens available to a transform, e.g. { "$request_time": "2026-...Z" }. */
export type DynamicValues = Readonly<Record<string, unknown>>;

type JsonObject = Record<string, unknown>;

const LITERAL_PREFIX = "$literal:";

/** Path segments that would let a config write onto Object.prototype. */
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Rewrites the request right before it is forwarded: header add/remove, then an
 * optional body mapping. The mapping is a projection - the upstream receives a
 * NEW object holding only the mapped fields - because a legacy API usually wants
 * exactly its own schema, not the client's fields plus extras. Bodies that are
 * empty or not a JSON object (GET requests, form posts, text) pass through
 * untouched rather than being rejected.
 */
export function createRequestTransform(config: RequestTransformConfig | null): Middleware | null {
  if (config === null) return null;
  const { headers, bodyMapping } = config;
  // Fail at startup, not per request, if the mapping could pollute prototypes.
  for (const dest of Object.keys(bodyMapping ?? {})) assertSafePath(dest);

  return async (ctx, next) => {
    const values: DynamicValues = {
      $request_time: ctx.requestTime.toISOString(),
      $route_path: ctx.route.path,
    };
    applyHeaderTransform(ctx.requestHeaders, headers, values);

    const input = bodyMapping ? parseJsonObject(ctx.requestBody) : null;
    if (bodyMapping && input) {
      ctx.requestBody = Buffer.from(JSON.stringify(mapBody(input, bodyMapping, values)));
      ctx.requestHeaders["content-type"] = "application/json";
    }
    await next();
  };
}

/**
 * Rewrites what the upstream returned: header add/remove, then an optional
 * envelope. Only `source: "upstream"` responses are touched, so gateway errors
 * (429, 502, 504...) keep their documented `{"error": ...}` shape for clients.
 */
export function createResponseTransform(config: ResponseTransformConfig | null): Middleware | null {
  if (config === null) return null;
  const { headers, envelope } = config;

  return async (ctx, next) => {
    // The envelope embeds the upstream body, so it must arrive uncompressed.
    if (envelope !== null) delete ctx.requestHeaders["accept-encoding"];
    await next();

    const response = ctx.response;
    if (response?.source !== "upstream") return;
    // Decided on the upstream's own headers, before a header transform can hide them.
    const wrap = envelope !== null && canEnvelope(ctx.method, response.status, response.headers);
    const values: DynamicValues = {
      $request_time: ctx.requestTime.toISOString(),
      $response_time: new Date().toISOString(),
      $route_path: ctx.route.path,
      $body: parseResponseBody(response.body),
    };
    applyHeaderTransform(response.headers, headers, values);

    if (wrap) {
      response.body = Buffer.from(JSON.stringify(renderTemplate(envelope, values)));
      response.headers["content-type"] = "application/json";
      // Both describe the upstream's bytes; kept, they would make clients reject or mis-cache the new body.
      delete response.headers["etag"];
      delete response.headers["content-md5"];
    }
  };
}

/**
 * Whether an envelope can replace this response's body. Responses that must not
 * carry a body (HEAD, 1xx, 204, 304) would break HTTP framing if given one. An
 * encoded body (the upstream ignored our dropped accept-encoding) cannot be
 * safely re-wrapped: we would have to decompress arbitrary codings, so passing
 * it through untouched keeps the client working at the cost of the envelope.
 */
function canEnvelope(method: string, status: number, headers: HeaderMap): boolean {
  const bodiless = method === "HEAD" || status < 200 || status === 204 || status === 304;
  return !bodiless && !isEncoded(headers);
}

/** True when content-encoding lists any coding other than `identity`. */
function isEncoded(headers: HeaderMap): boolean {
  const raw = headers["content-encoding"];
  if (raw === undefined) return false;
  const codings = [raw].flat().join(",").split(",").map((c) => c.trim().toLowerCase());
  return codings.some((coding) => coding !== "" && coding !== "identity");
}

/**
 * Resolves a config string to its dynamic value: `$literal:<text>` yields the
 * text, a known token (`$request_time`, `$body`...) yields its value. Returns
 * undefined for anything else so each caller picks its own fallback (headers
 * use the string as-is, body mappings treat it as a dot-path).
 */
export function resolveValue(raw: string, values: DynamicValues): unknown {
  if (raw.startsWith(LITERAL_PREFIX)) return raw.slice(LITERAL_PREFIX.length);
  return Object.hasOwn(values, raw) ? values[raw] : undefined;
}

/**
 * Reads a dot-path ("user.address.city") from parsed JSON. Only own properties
 * are followed, so paths like "constructor" never reach inherited members.
 * Returns undefined when any segment is missing.
 */
export function getPath(source: unknown, path: string): unknown {
  let current = source;
  for (const segment of path.split(".")) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, segment)) return undefined;
    current = (current as JsonObject)[segment];
  }
  return current;
}

/**
 * Writes `value` at a dot-path, creating (or replacing non-object) intermediate
 * objects. Throws on `__proto__` / `constructor` / `prototype` segments, which
 * would otherwise let a mapping modify Object.prototype for the whole process.
 */
export function setPath(target: JsonObject, path: string, value: unknown): void {
  assertSafePath(path);
  const segments = path.split(".");
  const last = segments.pop() as string;
  let current = target;
  for (const segment of segments) {
    const child = current[segment];
    if (!isJsonObject(child)) current[segment] = {};
    current = current[segment] as JsonObject;
  }
  current[last] = value;
}

function assertSafePath(path: string): void {
  const bad = path.split(".").find((segment) => FORBIDDEN_SEGMENTS.has(segment));
  if (bad !== undefined) throw new Error(`transform path "${path}" contains forbidden segment "${bad}"`);
}

/** Removes first, then adds, so a header can be replaced by listing it in both. */
function applyHeaderTransform(target: HeaderMap, transform: HeaderTransform, values: DynamicValues): void {
  for (const name of transform.remove) delete target[name];
  for (const [name, raw] of Object.entries(transform.add)) {
    const resolved = resolveValue(raw, values);
    target[name.toLowerCase()] = typeof resolved === "string" ? resolved : raw;
  }
}

/** Builds the projected body: each `dest: source` pulls a dynamic value or a field of the input. */
function mapBody(input: JsonObject, mapping: Readonly<Record<string, string>>, values: DynamicValues): JsonObject {
  const output: JsonObject = {};
  for (const [dest, source] of Object.entries(mapping)) {
    const resolved = resolveValue(source, values);
    const value = resolved === undefined ? getPath(input, source) : resolved;
    if (value !== undefined) setPath(output, dest, value);
  }
  return output;
}

/** Deep-copies the envelope template, resolving string leaves; unknown strings stay literal. */
function renderTemplate(template: unknown, values: DynamicValues): unknown {
  if (typeof template === "string") {
    const resolved = resolveValue(template, values);
    return resolved === undefined ? template : resolved;
  }
  if (Array.isArray(template)) return template.map((item) => renderTemplate(item, values));
  if (isJsonObject(template)) {
    return Object.fromEntries(Object.entries(template).map(([key, item]) => [key, renderTemplate(item, values)]));
  }
  return template;
}

/** Returns the body as a JSON object, or null when it is empty, invalid JSON, or not an object. */
function parseJsonObject(body: Buffer): JsonObject | null {
  if (body.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null; // Not JSON: the caller forwards the body unchanged by design.
  }
}

/** `$body` for envelopes: parsed JSON when possible, otherwise the text; empty -> null. */
function parseResponseBody(body: Buffer): unknown {
  if (body.length === 0) return null;
  const text = body.toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    return text; // Not JSON: embed the raw text by design.
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
