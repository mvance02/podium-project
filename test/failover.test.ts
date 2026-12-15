import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { parseConfig } from "../src/config/load.ts";
import type { RequestContext } from "../src/context.ts";
import { createBalancer } from "../src/upstream/balancer.ts";
import { forward } from "../src/upstream/forward.ts";
import { createHealthChecker } from "../src/upstream/healthCheck.ts";
import { createProxyHandler } from "../src/upstream/proxy.ts";
import { send, sleep, startGateway, startMockUpstream, type MockUpstream, type RunningGateway } from "./helpers.ts";

/** A URL nothing listens on: binding then closing an ephemeral port gives connection refused. */
async function closedPortUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

/** Minimal context for driving the proxy and forward() directly, outside the server. */
function testContext(method: string, upstreamPath: string): RequestContext {
  return {
    requestId: "test",
    req: { headers: {} },
    route: null,
    clientIp: "127.0.0.1",
    requestTime: new Date(),
    method,
    clientSignal: new AbortController().signal,
    upstreamPath,
    requestHeaders: {},
    requestBody: Buffer.alloc(0),
    upstreamAttempts: 0,
    upstreamTarget: null,
    response: null,
  } as unknown as RequestContext;
}

describe("retry failover", () => {
  let live: MockUpstream;
  let dead: string;
  let gw: RunningGateway;

  before(async () => {
    live = await startMockUpstream("live");
    dead = await closedPortUrl();
    const deadA = await closedPortUrl();
    const deadB = await closedPortUrl();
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
  - path: "/all-down"
    methods: ["GET"]
    upstream:
      targets: [{ url: "${deadA}" }, { url: "${deadB}" }]
      balance: "round_robin"
    health_check: { path: "/healthz", interval: "50ms", unhealthy_threshold: 1 }
    retry: { attempts: 3, backoff: "fixed", initial_delay: "1s", on: [503] }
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

  it("returns no_healthy_upstream immediately instead of backing off", async () => {
    await sleep(200); // let the health checker eject both targets
    const started = Date.now();
    const res = await send(`${gw.url}/all-down/ok`);
    assert.equal(res.status, 503);
    assert.equal(res.json()["error"], "no_healthy_upstream");
    assert.ok(Date.now() - started < 500, `took ${Date.now() - started}ms; a 1s backoff must not run`);
  });

  it("records attempt count and last target origin for the access log", async () => {
    const { config } = parseConfig(`
routes:
  - path: "/trace"
    methods: ["GET"]
    upstream:
      targets: [{ url: "${dead}", weight: 3 }, { url: "${live.url}", weight: 1 }]
      balance: "weighted_round_robin"
    retry: { attempts: 3, backoff: "fixed", initial_delay: "10ms", on: [502] }
`);
    const route = config.routes[0]!;
    const agent = new http.Agent();
    const balancer = createBalancer(route.upstream, createHealthChecker(route.upstream.targets, null, agent));
    const ctx = testContext("GET", "/ok");
    await createProxyHandler(route, balancer, agent)(ctx);
    agent.destroy();
    assert.equal(ctx.response?.status, 200);
    assert.equal(ctx.upstreamAttempts, 2);
    assert.equal(ctx.upstreamTarget, new URL(live.url).origin);
  });
});

describe("forward", () => {
  it("keeps the upstream content-length on HEAD responses", async () => {
    const upstream = http.createServer((_req, res) => res.writeHead(200, { "content-length": "1234" }).end());
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const agent = new http.Agent();
    const target = { url: new URL(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`), weight: 1 };
    const res = await forward(target, testContext("HEAD", "/"), 1000, agent);
    agent.destroy();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-length"], "1234");
  });
});
