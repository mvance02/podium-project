import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { send, sleep, startGateway, startMockUpstream, type MockUpstream, type RunningGateway, type TestResponse } from "./helpers.ts";

describe("rate limiting", () => {
  let upstream: MockUpstream;
  let gw: RunningGateway;

  // Each test uses its own routes: every route owns an independent limiter.
  before(async () => {
    upstream = await startMockUpstream("api");
    gw = await startGateway(`
gateway:
  port: 8080
routes:
  - path: "/burst-fixed"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 10, window: "60s", strategy: "fixed_window", per: "ip" }
  - path: "/burst-sliding"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 10, window: "60s", strategy: "sliding_window", per: "global" }
  - path: "/reset"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 2, window: "300ms", strategy: "fixed_window", per: "ip" }
  - path: "/edge-fixed"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 5, window: "600ms", strategy: "fixed_window", per: "ip" }
  - path: "/edge-sliding"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 5, window: "600ms", strategy: "sliding_window", per: "ip" }
  - path: "/route-a"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 1, window: "60s", strategy: "fixed_window", per: "global" }
  - path: "/route-b"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 1, window: "60s", strategy: "fixed_window", per: "global" }
  - path: "/unlimited"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
`);
  });
  after(async () => {
    await gw.close();
    await upstream.close();
  });

  const burst = (path: string, n: number): Promise<TestResponse[]> =>
    Promise.all(Array.from({ length: n }, () => send(`${gw.url}${path}`)));
  const statuses = (responses: TestResponse[]): number[] => responses.map((r) => r.status);
  const count = (responses: TestResponse[], status: number): number => statuses(responses).filter((s) => s === status).length;

  for (const path of ["/burst-fixed", "/burst-sliding"]) {
    it(`admits exactly the limit out of 50 concurrent requests (${path})`, async () => {
      const hitsBefore = upstream.hits();
      const responses = await burst(path, 50);
      assert.equal(count(responses, 200), 10);
      assert.equal(count(responses, 429), 40);
      assert.equal(upstream.hits() - hitsBefore, 10, "rejected requests must not reach the upstream");
      for (const res of responses.filter((r) => r.status === 429)) {
        assert.equal(res.json()["error"], "rate_limited");
        assert.ok(Number(res.headers.get("retry-after")) >= 1);
        assert.equal(res.headers.get("x-ratelimit-limit"), "10");
        assert.equal(res.headers.get("x-ratelimit-remaining"), "0");
      }
    });
  }

  it("reports the remaining quota on allowed responses", async () => {
    const res = await send(`${gw.url}/reset`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ratelimit-limit"), "2");
    assert.equal(res.headers.get("x-ratelimit-remaining"), "1");
  });

  it("fixed_window resets after the window elapses", async () => {
    await sleep(350); // start from a fresh window regardless of the previous test
    assert.deepEqual(statuses(await burst("/reset", 3)).sort(), [200, 200, 429]);
    await sleep(350);
    assert.equal((await send(`${gw.url}/reset`)).status, 200);
  });

  it("sliding_window blocks a burst straddling a window boundary that fixed_window lets through", async () => {
    // t=0: 1 request opens the window. t=450: 4 more fill it. t=700: the fixed
    // window has rolled over, but the sliding log still holds the 4 from t=450.
    for (const path of ["/edge-fixed", "/edge-sliding"]) assert.equal((await send(`${gw.url}${path}`)).status, 200);
    await sleep(450);
    for (const path of ["/edge-fixed", "/edge-sliding"]) assert.equal(count(await burst(path, 4), 200), 4);
    await sleep(250);
    const [fixed, sliding] = await Promise.all([burst("/edge-fixed", 5), burst("/edge-sliding", 5)]);
    assert.equal(count(fixed, 200), 5, "fixed_window allows a fresh full window");
    assert.equal(count(sliding, 200), 1, "sliding_window frees only the slot of the t=0 request");
    assert.equal(count(sliding, 429), 4);
  });

  it("keeps each route's limit independent", async () => {
    assert.equal((await send(`${gw.url}/route-a`)).status, 200);
    assert.equal((await send(`${gw.url}/route-a`)).status, 429);
    assert.equal((await send(`${gw.url}/route-b`)).status, 200);
  });

  it("never limits a route without rate_limit when no global_rate_limit is set", async () => {
    const responses = await burst("/unlimited", 50);
    assert.equal(count(responses, 200), 50);
    assert.equal(responses[0]?.headers.get("x-ratelimit-limit"), null);
  });
});
