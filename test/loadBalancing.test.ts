import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { send, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

describe("load balancing", () => {
  let a: MockUpstream;
  let b: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    a = await startMockUpstream("a");
    b = await startMockUpstream("b");
    gw = await startGateway(`
gateway:
  port: 8080
  global_timeout: "2s"
routes:
  - path: "/rr"
    methods: ["GET"]
    upstream:
      targets: [{ url: "${a.url}" }, { url: "${b.url}" }]
      balance: "round_robin"
  - path: "/wrr"
    methods: ["GET"]
    upstream:
      targets: [{ url: "${a.url}", weight: 3 }, { url: "${b.url}", weight: 1 }]
      balance: "weighted_round_robin"
`);
  });
  after(async () => {
    await gw.close();
    await a.close();
    await b.close();
  });

  async function hitsDuring(path: string, requests: number): Promise<{ a: number; b: number; order: string[] }> {
    const startA = a.hits();
    const startB = b.hits();
    const order: string[] = [];
    for (let i = 0; i < requests; i++) {
      const res = await send(`${gw.url}${path}`);
      assert.equal(res.status, 200);
      order.push(res.json<{ upstream: string }>().upstream);
    }
    return { a: a.hits() - startA, b: b.hits() - startB, order };
  }

  it("round_robin alternates evenly across targets", async () => {
    const result = await hitsDuring("/rr", 6);
    assert.deepEqual(result.order, ["a", "b", "a", "b", "a", "b"]);
    assert.equal(result.a, 3);
    assert.equal(result.b, 3);
  });

  it("weighted_round_robin honours 3:1 weights with an interleaved (smooth) order", async () => {
    const result = await hitsDuring("/wrr", 8);
    assert.equal(result.a, 6);
    assert.equal(result.b, 2);
    assert.deepEqual(result.order.slice(0, 4), ["a", "a", "b", "a"]);
  });
});
