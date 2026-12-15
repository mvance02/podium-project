import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { send, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

describe("api key auth", () => {
  let upstream: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    upstream = await startMockUpstream("api");
    gw = await startGateway(`
gateway:
  port: 8080
routes:
  - path: "/secure"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    auth:
      type: "api_key"
      header: "X-Gateway-Key"
      keys: ["key-one", "key-two"]
  - path: "/open"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
`);
  });
  after(async () => {
    await gw.close();
    await upstream.close();
  });

  const withKey = (key: string): RequestInit => ({ headers: { "X-Gateway-Key": key } });

  it("rejects a request without a key with 401 and does not reach the upstream", async () => {
    const hitsBefore = upstream.hits();
    const res = await send(`${gw.url}/secure`);
    assert.equal(res.status, 401);
    assert.equal(res.json()["error"], "unauthorized");
    assert.equal(upstream.hits(), hitsBefore);
  });

  it("rejects wrong keys, including prefixes of valid keys, with 401", async () => {
    for (const key of ["wrong", "key-on", "key-one-extra", ""]) {
      assert.equal((await send(`${gw.url}/secure`, withKey(key))).status, 401, key);
    }
  });

  it("accepts every configured key", async () => {
    for (const key of ["key-one", "key-two"]) {
      assert.equal((await send(`${gw.url}/secure`, withKey(key))).status, 200, key);
    }
  });

  it("strips the key header before forwarding upstream", async () => {
    const res = await send(`${gw.url}/secure`, withKey("key-one"));
    const echoed = res.json<{ headers: Record<string, string> }>().headers;
    assert.equal(echoed["x-gateway-key"], undefined);
  });

  it("only applies to the route that configures it", async () => {
    assert.equal((await send(`${gw.url}/open`)).status, 200);
  });
});
