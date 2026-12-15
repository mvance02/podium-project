import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { send, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

describe("core proxying", () => {
  let users: MockUpstream;
  let products: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    users = await startMockUpstream("users");
    products = await startMockUpstream("products");
    gw = await startGateway(`
gateway:
  port: 8080
  global_timeout: "2s"
routes:
  - path: "/api/users"
    methods: ["GET", "POST"]
    upstream: { url: "${users.url}" }
  - path: "/api/users/admin"
    methods: ["GET"]
    strip_prefix: true
    upstream: { url: "${products.url}" }
  - path: "/api/products"
    methods: ["GET"]
    strip_prefix: true
    upstream: { url: "${products.url}", timeout: "200ms" }
  - path: "/api/dead"
    methods: ["GET"]
    upstream: { url: "http://127.0.0.1:1" }
`);
  });
  after(async () => {
    await gw.close();
    await users.close();
    await products.close();
  });

  it("GET /health returns status and integer uptime", async () => {
    const res = await send(`${gw.url}/health`);
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body["status"], "healthy");
    assert.ok(Number.isInteger(body["uptime_seconds"]));
  });

  it("forwards path, query and body to the upstream and relays the response", async () => {
    const res = await send(`${gw.url}/api/users/42?expand=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Ada" }),
    });
    assert.equal(res.status, 200);
    const echo = res.json<{ upstream: string; method: string; path: string; body: unknown; headers: Record<string, string> }>();
    assert.equal(echo.upstream, "users");
    assert.equal(echo.method, "POST");
    assert.equal(echo.path, "/api/users/42?expand=true");
    assert.deepEqual(echo.body, { name: "Ada" });
    assert.ok(echo.headers["x-forwarded-for"]);
    assert.ok(echo.headers["x-request-id"]);
  });

  it("relays upstream error statuses unchanged", async () => {
    const res = await send(`${gw.url}/api/users/status/418`);
    assert.equal(res.status, 418);
  });

  it("returns 404 JSON for unmatched paths, including prefix look-alikes", async () => {
    for (const path of ["/nope", "/api/usersettings"]) {
      const res = await send(`${gw.url}${path}`);
      assert.equal(res.status, 404, path);
      assert.equal(res.json()["error"], "not_found");
    }
  });

  it("returns 405 with an Allow header for disallowed methods", async () => {
    const res = await send(`${gw.url}/api/products/1`, { method: "POST", body: "{}" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET");
  });

  it("prefers the longest matching route prefix", async () => {
    const res = await send(`${gw.url}/api/users/admin/panel`);
    assert.equal(res.json()["upstream"], "products");
    assert.equal(res.json()["path"], "/panel");
  });

  it("strips the route prefix when strip_prefix is true", async () => {
    assert.equal((await send(`${gw.url}/api/products/123`)).json()["path"], "/123");
    assert.equal((await send(`${gw.url}/api/products`)).json()["path"], "/");
  });

  it("resolves dot segments before routing so paths cannot escape their route", async () => {
    const res = await send(`${gw.url}/api/products/../users/1`);
    assert.equal(res.json()["upstream"], "users");
  });

  it("returns 504 when the upstream exceeds the route timeout", async () => {
    const started = Date.now();
    const res = await send(`${gw.url}/api/products/slow/1000`);
    assert.equal(res.status, 504);
    assert.equal(res.json()["error"], "upstream_timeout");
    assert.ok(Date.now() - started < 900, "timeout should fire near 200ms");
  });

  it("returns 502 when the upstream is unreachable", async () => {
    const res = await send(`${gw.url}/api/dead`);
    assert.equal(res.status, 502);
    assert.equal(res.json()["error"], "bad_gateway");
  });
});
