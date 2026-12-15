import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { send, sleep, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

describe("client disconnects", () => {
  let upstream: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    upstream = await startMockUpstream("struggling");
    gw = await startGateway(`
routes:
  - path: "/api"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    retry: { attempts: 5, backoff: "fixed", initial_delay: "200ms", on: [503] }
`);
  });
  after(async () => {
    await gw.close();
    await upstream.close();
  });

  it("stops retrying once the client has gone away", async () => {
    const controller = new AbortController();
    const pending = fetch(`${gw.url}/api/status/503`, { signal: controller.signal }).catch(() => null);
    await sleep(100); // first attempt done, gateway is in its first backoff
    controller.abort();
    await pending;
    await sleep(1200); // long enough for all 5 attempts if retries continued
    assert.ok(upstream.hits() <= 2, `expected at most 2 upstream hits after disconnect, got ${upstream.hits()}`);
  });

  it("keeps serving other clients normally", async () => {
    assert.equal((await send(`${gw.url}/api/ok`)).status, 200);
  });
});
