import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { send, sleep, startGateway, startMockUpstream, type MockUpstream, type RunningGateway, type TestResponse } from "./helpers.ts";

/** Each test uses its own route because breaker state is per route. */
const ROUTES = ["/trip", "/recover", "/reopen", "/window", "/probe", "/aborted"];

describe("circuit breaker", () => {
  let upstream: MockUpstream;
  let gw: RunningGateway;

  before(async () => {
    upstream = await startMockUpstream("breaker");
    const routes = ROUTES.map(
      (path) => `
  - path: "${path}"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    circuit_breaker: { threshold: 2, window: "${path === "/window" ? "200ms" : "5s"}", cooldown: "300ms" }`,
    ).join("");
    gw = await startGateway(`
gateway:
  port: 8080
  global_timeout: "2s"
routes:${routes}
`);
  });
  after(async () => {
    await gw.close();
    await upstream.close();
  });

  async function trip(route: string): Promise<void> {
    for (let i = 0; i < 2; i++) assert.equal((await send(`${gw.url}${route}/status/500`)).status, 500);
  }

  function assertOpen(res: TestResponse): void {
    assert.equal(res.status, 503);
    const retryAfter = Number(res.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
    assert.deepEqual(res.json(), { error: "service_unavailable", retry_after: retryAfter });
  }

  it("opens after threshold failures and rejects without hitting the upstream", async () => {
    await trip("/trip");
    const hitsBefore = upstream.hits();
    assertOpen(await send(`${gw.url}/trip/ok`));
    assertOpen(await send(`${gw.url}/trip/ok`));
    assert.equal(upstream.hits(), hitsBefore);
  });

  it("closes after a successful probe once the cooldown elapses", async () => {
    await trip("/recover");
    assertOpen(await send(`${gw.url}/recover/ok`));
    await sleep(350);
    assert.equal((await send(`${gw.url}/recover/ok`)).status, 200);
    // Closed with failures cleared: a single new failure must not re-open it.
    assert.equal((await send(`${gw.url}/recover/status/500`)).status, 500);
    assert.equal((await send(`${gw.url}/recover/ok`)).status, 200);
  });

  it("re-opens with a fresh cooldown when the probe fails", async () => {
    await trip("/reopen");
    await sleep(350);
    const hitsBefore = upstream.hits();
    assert.equal((await send(`${gw.url}/reopen/status/500`)).status, 500);
    assert.equal(upstream.hits(), hitsBefore + 1);
    assertOpen(await send(`${gw.url}/reopen/ok`));
    assert.equal(upstream.hits(), hitsBefore + 1);
  });

  it("ignores failures older than the window", async () => {
    assert.equal((await send(`${gw.url}/window/status/500`)).status, 500);
    await sleep(250);
    assert.equal((await send(`${gw.url}/window/status/500`)).status, 500);
    assert.equal((await send(`${gw.url}/window/ok`)).status, 200);
  });

  it("lets only one probe through while half-open", async () => {
    await trip("/probe");
    await sleep(350);
    const probe = send(`${gw.url}/probe/slow/200`);
    await sleep(50);
    const concurrent = await send(`${gw.url}/probe/ok`);
    assertOpen(concurrent);
    assert.equal(concurrent.json()["retry_after"], 1);
    assert.equal((await probe).status, 200);
    assert.equal((await send(`${gw.url}/probe/ok`)).status, 200);
  });

  it("stays open when the client abandons the half-open probe", async () => {
    await trip("/aborted");
    await sleep(350);
    const controller = new AbortController();
    const probe = fetch(`${gw.url}/aborted/slow/500`, { signal: controller.signal }).catch(() => null);
    await sleep(50);
    controller.abort();
    await probe;
    await sleep(50); // let the gateway observe the disconnect and settle the probe as 499
    const hitsBefore = upstream.hits();
    assertOpen(await send(`${gw.url}/aborted/ok`));
    assert.equal(upstream.hits(), hitsBefore);
  });
});
