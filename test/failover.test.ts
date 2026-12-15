import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { send, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

/** A URL nothing listens on: binding then closing an ephemeral port gives connection refused. */
async function closedPortUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

describe("retry failover", () => {
  let live: MockUpstream;
  let dead: string;
  let gw: RunningGateway;

  before(async () => {
    live = await startMockUpstream("live");
    dead = await closedPortUrl();
    gw = await startGateway(`
gateway:
  port: 8080
  global_timeout: "2s"
routes:
  - path: "/wrr"
    methods: ["GET"]
    upstream:
      targets: [{ url: "${dead}", weight: 3 }, { url: "${live.url}", weight: 1 }]
      balance: "weighted_round_robin"
    retry: { attempts: 2, backoff: "fixed", initial_delay: "10ms", on: [502] }
  - path: "/rr"
    methods: ["GET"]
    upstream:
      targets: [{ url: "${dead}" }, { url: "${live.url}" }]
      balance: "round_robin"
    retry: { attempts: 2, backoff: "fixed", initial_delay: "10ms", on: [502] }
`);
  });
  after(async () => {
    await gw.close();
    await live.close();
  });

  it("weighted_round_robin retries on a different target than the one that failed", async () => {
    for (let i = 0; i < 8; i++) assert.equal((await send(`${gw.url}/wrr/ok`)).status, 200);
  });

  it("round_robin retries on an untried target even when concurrent requests move the cursor", async () => {
    const statuses = await Promise.all(Array.from({ length: 20 }, async () => (await send(`${gw.url}/rr/ok`)).status));
    assert.deepEqual(statuses.filter((s) => s !== 200), []);
  });
});
