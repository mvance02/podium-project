import assert from "node:assert/strict";
import net, { type AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { send, startGateway, type RunningGateway } from "./helpers.ts";

/**
 * A raw TCP "upstream" that misbehaves in ways node:http alone can't produce:
 * the reply is chosen by the first path segment of the request line.
 */
function startRawUpstream(): Promise<{ url: string; close(): Promise<void> }> {
  const replies: Record<string, string | null> = {
    "/status099": "HTTP/1.1 099 Low\r\ncontent-length: 0\r\n\r\n",
    "/upgrade": "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n",
    "/hangup": null, // close the socket without replying
  };
  const server = net.createServer((socket) => {
    socket.once("data", (data) => {
      const path = data.toString("latin1").split(" ")[1] ?? "/";
      const reply = replies[path];
      if (reply) socket.write(reply);
      if (reply === null || path !== "/upgrade") socket.end();
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe("misbehaving upstreams", () => {
  let raw: { url: string; close(): Promise<void> };
  let gw: RunningGateway;

  before(async () => {
    raw = await startRawUpstream();
    gw = await startGateway(`
gateway: { global_timeout: "2s" }
routes:
  - path: "/"
    methods: ["GET"]
    upstream: { url: "${raw.url}" }
  - path: "/breaker"
    methods: ["GET"]
    strip_prefix: true
    upstream: { url: "${raw.url}" }
    circuit_breaker: { threshold: 1, window: "10s", cooldown: "50ms" }
`);
  });
  after(async () => {
    await gw.close();
    await raw.close();
  });

  it("turns an invalid status code into 502 instead of crashing the process", async () => {
    const res = await send(`${gw.url}/status099`);
    assert.equal(res.status, 502);
    assert.match(res.json<{ message: string }>().message, /invalid upstream status/);
    assert.equal((await send(`${gw.url}/health`)).status, 200, "gateway must still be alive");
  });

  it("answers a protocol upgrade or a silent hang-up with 502 well before the timeout", async () => {
    for (const path of ["/upgrade", "/hangup"]) {
      const started = Date.now();
      const res = await send(`${gw.url}${path}`);
      assert.equal(res.status, 502, path);
      assert.ok(Date.now() - started < 1500, `${path} must not wait for the 2s timeout`);
    }
  });

  it("a half-open probe that hits a broken upstream still settles, so the breaker can recover", async () => {
    await send(`${gw.url}/breaker/upgrade`); // trips the breaker (threshold 1)
    await new Promise((r) => setTimeout(r, 80)); // cooldown elapses -> next request is the probe
    const probe = await send(`${gw.url}/breaker/upgrade`);
    assert.equal(probe.status, 502, "probe must complete rather than hang");
    await new Promise((r) => setTimeout(r, 80));
    const next = await send(`${gw.url}/breaker/upgrade`);
    assert.equal(next.status, 502, "breaker cycles normally instead of being stuck half-open");
  });
});
