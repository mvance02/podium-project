import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

/** Raw request so the client does not normalize the path before sending it (fetch would). */
function rawGet(base: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    http
      .get({ host: url.hostname, port: url.port, path }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
      .on("error", reject);
  });
}

describe("path canonicalization protects authenticated routes", () => {
  let upstream: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    upstream = await startMockUpstream("shared");
    // A broad unauthenticated catch-all plus a protected route on the same backend.
    gw = await startGateway(`
routes:
  - path: "/"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
  - path: "/api/internal"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    auth: { type: "api_key", header: "X-API-Key", keys: ["k1"] }
`);
  });
  after(async () => {
    await gw.close();
    await upstream.close();
  });

  it("routes path variants of the protected route to its auth check", async () => {
    for (const path of ["/api/internal", "/api//internal", "//api/internal/x", "/api/%69nternal", "/api/./internal", "/api/x/../internal"]) {
      assert.equal(await rawGet(gw.url, path), 401, path);
    }
  });

  it("refuses encoded slashes that an upstream could decode after routing", async () => {
    assert.equal(await rawGet(gw.url, "/api/x/..%2Finternal"), 400);
    assert.equal(await rawGet(gw.url, "/api/x/..%5cinternal"), 400);
  });

  it("still serves the unauthenticated catch-all normally", async () => {
    assert.equal(await rawGet(gw.url, "/public/page"), 200);
  });
});
