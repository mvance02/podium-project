import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { backoffDelayMs, MAX_BACKOFF_MS } from "../src/upstream/retry.ts";
import { send, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

describe("retry", () => {
  let upstream: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    upstream = await startMockUpstream("retry");
    gw = await startGateway(`
gateway:
  port: 8080
  global_timeout: "2s"
routes:
  - path: "/fixed"
    methods: ["GET", "POST"]
    upstream: { url: "${upstream.url}" }
    retry: { attempts: 3, backoff: "fixed", initial_delay: "10ms", on: [502, 503, 504] }
  - path: "/exponential"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    retry: { attempts: 3, backoff: "exponential", initial_delay: "50ms", on: [503] }
  - path: "/timeout"
    methods: ["GET"]
    upstream: { url: "${upstream.url}", timeout: "100ms" }
    retry: { attempts: 2, backoff: "fixed", initial_delay: "10ms", on: [504] }
`);
  });
  after(async () => {
    await gw.close();
    await upstream.close();
  });

  /** Runs one request and reports how many upstream hits it caused. */
  async function sendCountingHits(path: string): Promise<{ status: number; hits: number }> {
    const before = upstream.hits();
    const res = await send(`${gw.url}${path}`);
    return { status: res.status, hits: upstream.hits() - before };
  }

  it("retries a flaky upstream until it succeeds", async () => {
    const { status, hits } = await sendCountingHits("/fixed/flaky/2");
    assert.equal(status, 200);
    assert.equal(hits, 3);
  });

  it("returns the last failing response once attempts are exhausted", async () => {
    const { status, hits } = await sendCountingHits("/fixed/status/503");
    assert.equal(status, 503);
    assert.equal(hits, 3);
  });

  it("does not retry statuses outside `on`", async () => {
    const { status, hits } = await sendCountingHits("/fixed/status/500");
    assert.equal(status, 500);
    assert.equal(hits, 1);
  });

  it("grows exponential delays between attempts (50ms + 100ms)", async () => {
    const started = Date.now();
    const { status, hits } = await sendCountingHits("/exponential/status/503");
    assert.equal(status, 503);
    assert.equal(hits, 3);
    assert.ok(Date.now() - started >= 150, "two backoff sleeps of 50ms and 100ms");
  });

  it("retries gateway timeouts (504) when configured", async () => {
    const { status, hits } = await sendCountingHits("/timeout/slow/300");
    assert.equal(status, 504);
    assert.equal(hits, 2);
  });

  it("caps exponential backoff", () => {
    const config = { attempts: 10, backoff: "exponential", initialDelayMs: 1000, on: [503] } as const;
    assert.equal(backoffDelayMs(config, 1), 1000);
    assert.equal(backoffDelayMs(config, 3), 4000);
    assert.equal(backoffDelayMs(config, 10), MAX_BACKOFF_MS);
  });
});
