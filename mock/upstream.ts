import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

/**
 * A tiny controllable upstream for tests and local demos. Behaviour is chosen by
 * path segments so it works no matter what prefix the gateway strips:
 *   .../status/<code>  respond with that status
 *   .../slow/<ms>      wait <ms> before responding
 *   .../flaky/<n>      first <n> requests to this exact path get 503, then 200
 *   /healthz           200, or 503 after setHealthy(false)
 *   anything else      200 echo of method, path, headers and body as JSON
 */
export interface MockUpstream {
  readonly name: string;
  readonly url: string;
  readonly port: number;
  /** Requests served, excluding /healthz probes. */
  hits(): number;
  healthChecks(): number;
  setHealthy(healthy: boolean): void;
  close(): Promise<void>;
}

/**
 * Starts a mock upstream on `port` (0 = ephemeral, so parallel test suites
 * never collide). `name` is echoed in every reply, which is how tests see
 * which load-balanced target served a request.
 */
export function startMockUpstream(name: string, port = 0): Promise<MockUpstream> {
  let hits = 0;
  let healthChecks = 0;
  let healthy = true;
  const flakyCounts = new Map<string, number>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = req.url ?? "/";
      if (path === "/healthz") {
        healthChecks++;
        res.writeHead(healthy ? 200 : 503).end(healthy ? "ok" : "down");
        return;
      }
      hits++;
      const body = Buffer.concat(chunks).toString("utf8");
      const reply = (status: number): void => {
        res.writeHead(status, { "content-type": "application/json", server: "mock-upstream", "x-powered-by": "mock" });
        res.end(JSON.stringify({ upstream: name, method: req.method, path, headers: req.headers, body: parseBody(body) }));
      };

      const status = /\/status\/(\d{3})/.exec(path);
      const slow = /\/slow\/(\d+)/.exec(path);
      const flaky = /\/flaky\/(\d+)/.exec(path);
      if (status) return reply(Number(status[1]));
      if (slow) return void setTimeout(() => reply(200), Number(slow[1]));
      if (flaky) {
        const seen = (flakyCounts.get(path) ?? 0) + 1;
        flakyCounts.set(path, seen);
        return reply(seen <= Number(flaky[1]) ? 503 : 200);
      }
      reply(200);
    });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const actualPort = (server.address() as AddressInfo).port;
      resolve({
        name,
        port: actualPort,
        url: `http://127.0.0.1:${actualPort}`,
        hits: () => hits,
        healthChecks: () => healthChecks,
        setHealthy: (h) => {
          healthy = h;
        },
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

function parseBody(body: string): unknown {
  if (body.length === 0) return null;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

// `npm run mock` starts one upstream per port used by gateway.yaml (3001-3006).
// Not `import.meta.main`: it is missing on Node 23.x and 24.0-24.1, which the
// engines range allows, and there this block would silently start nothing.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const port of [3001, 3002, 3003, 3004, 3005, 3006]) {
    const upstream = await startMockUpstream(`mock-${port}`, port);
    process.stdout.write(`mock upstream ${upstream.name} listening on ${upstream.url}\n`);
  }
}
