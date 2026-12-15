import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { createRequestTransform, getPath, resolveValue, setPath } from "../src/middleware/transform.ts";
import { send, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

interface Echo {
  upstream: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("request and response transforms", () => {
  let legacy: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    legacy = await startMockUpstream("legacy");
    gw = await startGateway(`
gateway:
  port: 8080
  global_timeout: "2s"
routes:
  - path: "/api/legacy"
    methods: ["GET", "POST"]
    strip_prefix: true
    upstream: { url: "${legacy.url}", timeout: "200ms" }
    request_transform:
      headers:
        add:
          X-Gateway: "gatewaykit"
          X-Request-Start: "$request_time"
        remove: ["X-Debug", "X-Internal"]
      body:
        mapping:
          user.id: "userId"
          user.name: "userName"
          meta.source: "$literal:gateway"
          meta.timestamp: "$request_time"
    response_transform:
      headers:
        add:
          X-Served-By: "gatewaykit"
        remove: ["Server", "X-Powered-By"]
      body:
        envelope:
          data: "$body"
          gateway_metadata:
            served_at: "$response_time"
            route: "$route_path"
`);
  });
  after(async () => {
    await gw.close();
    await legacy.close();
  });

  it("adds and removes request headers before forwarding", async () => {
    const res = await send(`${gw.url}/api/legacy/v1/data`, { headers: { "X-Debug": "1", "X-Internal": "secret" } });
    const echo = res.json<{ data: Echo }>().data;
    assert.equal(echo.path, "/v1/data");
    assert.equal(echo.headers["x-gateway"], "gatewaykit");
    assert.match(echo.headers["x-request-start"] ?? "", ISO_TIME);
    assert.equal(echo.headers["x-debug"], undefined);
    assert.equal(echo.headers["x-internal"], undefined);
    assert.equal(echo.body, null, "GET without a body stays empty");
  });

  it("projects a JSON request body through the mapping", async () => {
    const res = await send(`${gw.url}/api/legacy/users`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: 7, userName: "Ada", extra: "dropped" }),
    });
    const body = res.json<{ data: Echo }>().data.body as { user: unknown; meta: { source: string; timestamp: string } };
    assert.deepEqual(body.user, { id: 7, name: "Ada" });
    assert.equal(body.meta.source, "gateway");
    assert.match(body.meta.timestamp, ISO_TIME);
    assert.deepEqual(Object.keys(body).sort(), ["meta", "user"], "unmapped fields are not forwarded");
  });

  it("forwards a non-JSON request body unchanged", async () => {
    const res = await send(`${gw.url}/api/legacy/upload`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not json at all",
    });
    const echo = res.json<{ data: Echo }>().data;
    assert.equal(echo.body, "not json at all");
    assert.equal(echo.headers["content-type"], "text/plain");
  });

  it("rewrites response headers and wraps the upstream body in the envelope", async () => {
    const res = await send(`${gw.url}/api/legacy/v1/data`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-served-by"), "gatewaykit");
    assert.equal(res.headers.get("server"), null);
    assert.equal(res.headers.get("x-powered-by"), null);
    assert.equal(res.headers.get("content-type"), "application/json");
    const body = res.json<{ data: Echo; gateway_metadata: { served_at: string; route: string } }>();
    assert.equal(body.data.upstream, "legacy");
    assert.equal(body.data.path, "/v1/data");
    assert.match(body.gateway_metadata.served_at, ISO_TIME);
    assert.equal(body.gateway_metadata.route, "/api/legacy");
  });

  it("keeps the upstream status code when enveloping", async () => {
    const res = await send(`${gw.url}/api/legacy/status/404`);
    assert.equal(res.status, 404);
    assert.equal(res.json<{ data: Echo }>().data.path, "/status/404");
  });

  it("does not envelope gateway-generated errors", async () => {
    const res = await send(`${gw.url}/api/legacy/slow/1000`);
    assert.equal(res.status, 504);
    const body = res.json();
    assert.equal(body["error"], "upstream_timeout");
    assert.equal(body["data"], undefined);
    assert.equal(res.headers.get("x-served-by"), null);
  });
});

/**
 * An upstream that ignores the gateway's request for an uncompressed body and
 * answers in shapes an envelope must not touch: gzip, 204, plus a plain body
 * carrying validators (etag, content-md5) that describe its original bytes.
 */
function startQuirkyUpstream(): Promise<{ url: string; close(): Promise<void> }> {
  const payload = JSON.stringify({ hello: "world" });
  const server = http.createServer((req, res) => {
    const validators = { etag: '"v1"', "content-md5": "Q2hlY2sgSW50ZWdyaXR5IQ==" };
    if (req.url === "/gzip") {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", ...validators });
      res.end(gzipSync(payload));
    } else if (req.url === "/empty") {
      res.writeHead(204, { "content-type": "text/plain", ...validators }).end();
    } else {
      res.writeHead(200, { "content-type": "text/plain", ...validators }).end(payload);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

describe("response envelope safety", () => {
  let upstream: { url: string; close(): Promise<void> };
  let gw: RunningGateway;

  before(async () => {
    upstream = await startQuirkyUpstream();
    gw = await startGateway(`
routes:
  - path: "/q"
    methods: [GET, HEAD]
    strip_prefix: true
    upstream: { url: "${upstream.url}" }
    response_transform:
      headers: { add: { X-Served-By: "gatewaykit" } }
      body: { envelope: { data: "$body" } }
`);
  });
  after(async () => {
    await gw.close();
    await upstream.close();
  });

  it("passes a compressed upstream body through unchanged instead of corrupting it", async () => {
    const res = await send(`${gw.url}/q/gzip`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.equal(res.headers.get("x-served-by"), "gatewaykit", "header transforms still apply");
    assert.deepEqual(res.json(), { hello: "world" }, "decompresses to the original, un-enveloped body");
  });

  it("does not add a body to a 204", async () => {
    const res = await send(`${gw.url}/q/empty`);
    assert.equal(res.status, 204);
    assert.equal(res.text, "");
    assert.equal(res.headers.get("content-type"), "text/plain");
    assert.equal(res.headers.get("x-served-by"), "gatewaykit");
  });

  it("does not envelope HEAD responses", async () => {
    const res = await send(`${gw.url}/q/plain`, { method: "HEAD" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain");
    assert.equal(res.headers.get("etag"), '"v1"');
  });

  it("drops validators of the original bytes when it does envelope", async () => {
    const res = await send(`${gw.url}/q/plain`);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("etag"), null);
    assert.equal(res.headers.get("content-md5"), null);
    assert.deepEqual(res.json(), { data: { hello: "world" } });
  });
});

describe("transform helpers", () => {
  it("setPath creates nested objects", () => {
    const target: Record<string, unknown> = {};
    setPath(target, "a.b.c", 1);
    assert.deepEqual(target, { a: { b: { c: 1 } } });
  });

  it("setPath rejects prototype-polluting segments", () => {
    for (const path of ["__proto__.polluted", "a.constructor.prototype.polluted", "prototype"]) {
      assert.throws(() => setPath({}, path, true), /forbidden segment/);
    }
    assert.equal((Object.prototype as Record<string, unknown>)["polluted"], undefined);
  });

  it("createRequestTransform refuses a polluting mapping at startup", () => {
    assert.throws(
      () => createRequestTransform({ headers: { add: {}, remove: [] }, bodyMapping: { "__proto__.x": "y" } }),
      /forbidden segment/,
    );
  });

  it("getPath returns undefined for missing or non-object paths", () => {
    const input = { user: { name: "Ada" }, count: 3 };
    assert.equal(getPath(input, "user.name"), "Ada");
    assert.equal(getPath(input, "user.email"), undefined);
    assert.equal(getPath(input, "count.value"), undefined);
    assert.equal(getPath(input, "constructor"), undefined, "inherited members are not readable");
  });

  it("resolveValue handles literals, known tokens, and unknown strings", () => {
    const values = { $request_time: "2026-01-01T00:00:00.000Z" };
    assert.equal(resolveValue("$literal:gateway", values), "gateway");
    assert.equal(resolveValue("$request_time", values), "2026-01-01T00:00:00.000Z");
    assert.equal(resolveValue("userId", values), undefined);
  });
});
