import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { send, sleep, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

describe("health checks", () => {
  let a: MockUpstream;
  let b: MockUpstream;
  let unchecked: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    a = await startMockUpstream("a");
    b = await startMockUpstream("b");
    unchecked = await startMockUpstream("unchecked");
    gw = await startGateway(`
gateway:
  port: 8080
  global_timeout: "2s"
routes:
  - path: "/checked"
    methods: ["GET"]
    upstream:
      targets: [{ url: "${a.url}" }, { url: "${b.url}" }]
      balance: "round_robin"
    health_check:
      path: "/healthz"
      interval: "50ms"
      unhealthy_threshold: 2
  - path: "/unchecked"
    methods: ["GET"]
    upstream: { url: "${unchecked.url}" }
`);
  });
  after(async () => {
    await gw.close();
    await a.close();
    await b.close();
    await unchecked.close();
  });

  async function upstreamsFor(requests: number): Promise<string[]> {
    const seen: string[] = [];
    for (let i = 0; i < requests; i++) {
      const res = await send(`${gw.url}/checked`);
      assert.equal(res.status, 200);
      seen.push(res.json<{ upstream: string }>().upstream);
    }
    return seen;
  }

  it("ejects a failing target and readmits it once it recovers", async () => {
    a.setHealthy(false);
    await sleep(300);
    assert.deepEqual(await upstreamsFor(4), ["b", "b", "b", "b"]);

    a.setHealthy(true);
    await sleep(150);
    assert.ok((await upstreamsFor(4)).includes("a"), "recovered target should receive traffic again");
  });

  it("returns 503 no_healthy_upstream when every target is unhealthy", async () => {
    a.setHealthy(false);
    b.setHealthy(false);
    await sleep(300);
    const res = await send(`${gw.url}/checked`);
    assert.equal(res.status, 503);
    assert.equal(res.json()["error"], "no_healthy_upstream");
    a.setHealthy(true);
    b.setHealthy(true);
  });

  it("sends no probes when health_check is not configured", async () => {
    const res = await send(`${gw.url}/unchecked`);
    assert.equal(res.status, 200);
    await sleep(150);
    assert.equal(unchecked.healthChecks(), 0);
    assert.ok(a.healthChecks() > 0, "configured route should be probing");
  });
});
