import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { parseConfig } from "../src/config/load.ts";
import { createGateway } from "../src/server.ts";
import { send, sleep, startGateway, startMockUpstream, type MockUpstream } from "./helpers.ts";

const ELEVEN_MB = Buffer.alloc(11 * 1024 * 1024, "a");

describe("server behaviour", () => {
  let upstream: MockUpstream;

  before(async () => {
    upstream = await startMockUpstream("server");
  });
  after(async () => {
    await upstream.close();
  });

  const routes = (): string => `
routes:
  - path: "/open"
    methods: ["GET", "POST", "HEAD"]
    upstream: { url: "${upstream.url}" }
  - path: "/locked"
    methods: ["POST"]
    upstream: { url: "${upstream.url}" }
    auth: { type: api_key, keys: ["k1"] }
  - path: "/dead"
    methods: ["GET"]
    upstream: { url: "http://127.0.0.1:1" }
`;

  it("lets in-flight requests finish during shutdown and closes their connection", async () => {
    const gw = await startGateway(routes());
    const inFlight = send(`${gw.url}/open/slow/300`);
    await sleep(50);
    const closed = gw.close();
    const res = await inFlight;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("connection"), "close");
    await closed;
  });

  it("rejects a body over the 10 MB cap with 413", async () => {
    const gw = await startGateway(routes());
    try {
      const res = await send(`${gw.url}/open/upload`, { method: "POST", body: ELEVEN_MB });
      assert.equal(res.status, 413);
    } finally {
      await gw.close();
    }
  });

  it("rejects unauthenticated callers before buffering their body", async () => {
    const gw = await startGateway(routes());
    try {
      const res = await send(`${gw.url}/locked/upload`, { method: "POST", body: ELEVEN_MB });
      assert.equal(res.status, 401);
    } finally {
      await gw.close();
    }
  });

  it("sends 204 without a body or Content-Length", async () => {
    const gw = await startGateway(routes());
    try {
      const res = await send(`${gw.url}/open/status/204`);
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("content-length"), null);
      assert.equal(res.text, "");
    } finally {
      await gw.close();
    }
  });

  it("answers HEAD with the upstream's Content-Length and no body", async () => {
    const head = http.createServer((_req, res) => {
      res.writeHead(200, { "content-length": "1234" });
      res.end();
    });
    await new Promise<void>((resolve) => head.listen(0, "127.0.0.1", resolve));
    const gw = await startGateway(`
routes:
  - path: "/h"
    methods: ["HEAD"]
    upstream: { url: "http://127.0.0.1:${(head.address() as AddressInfo).port}" }
`);
    try {
      const res = await send(`${gw.url}/h/file`, { method: "HEAD" });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-length"), "1234");
    } finally {
      await gw.close();
      await new Promise((resolve) => head.close(resolve));
    }
  });

  it("answers a disallowed method with 405 before rate limiting counts it", async () => {
    const gw = await startGateway(`
routes:
  - path: "/limited"
    methods: ["GET"]
    upstream: { url: "${upstream.url}" }
    rate_limit: { requests: 1, window: "1m" }
`);
    try {
      const rejected = await send(`${gw.url}/limited/x`, { method: "DELETE" });
      assert.equal(rejected.status, 405);
      assert.equal(rejected.headers.get("allow"), "GET");
      assert.equal((await send(`${gw.url}/limited/x`)).status, 200);
    } finally {
      await gw.close();
    }
  });

  it("logs one traceable line per request without the query string", async () => {
    const entries: Record<string, unknown>[] = [];
    const gateway = createGateway(parseConfig(routes()).config, { log: (entry) => entries.push(entry) });
    await new Promise<void>((resolve) => gateway.server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
    try {
      const res = await send(`${url}/dead/reset?token=SECRET`);
      assert.equal(res.status, 502);
      const entry = entries.at(-1);
      assert.ok(entry);
      assert.equal(entry["request_id"], res.headers.get("x-request-id"));
      assert.equal(entry["level"], "error");
      assert.equal(entry["path"], "/dead/reset");
      assert.equal(entry["route"], "/dead");
      assert.match(String(entry["reason"]), /ECONNREFUSED/);
      assert.equal(entry["upstream"], "http://127.0.0.1:1");
      assert.equal(entry["attempts"], 1);
      assert.ok(!JSON.stringify(entry).includes("SECRET"));
    } finally {
      await gateway.close();
    }
  });
});
