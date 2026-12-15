import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, loadConfigFile, parseConfig } from "../src/config/load.ts";
import { parseDuration } from "../src/config/duration.ts";

describe("config loading", () => {
  it("loads the spec gateway.yaml with normalized values", () => {
    const { config, warnings } = loadConfigFile("gateway.yaml");
    assert.deepEqual(warnings, []);
    assert.equal(config.port, 8080);
    assert.equal(config.globalTimeoutMs, 30_000);
    assert.equal(config.routes.length, 5);
    const [users, orders, products] = config.routes;
    assert.equal(users?.rateLimit?.strategy, "sliding_window");
    assert.equal(orders?.upstream.timeoutMs, 5_000);
    assert.equal(orders?.retry?.attempts, 3);
    assert.equal(products?.upstream.targets.length, 2);
    assert.equal(products?.rateLimit?.requests, 100, "global rate limit applies when a route has none");
  });

  it("reports every problem with its path instead of stopping at the first", () => {
    const yaml = `
gateway: { port: 99999, global_timeout: "soon" }
routes:
  - path: "no-slash"
    methods: ["FETCH"]
    upstream: { url: "ftp://x", targets: [] }
    retry: { attempts: 0 }
`;
    assert.throws(
      () => parseConfig(yaml),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        const text = err.problems.join("\n");
        for (const expected of ["gateway.port", "gateway.global_timeout", "routes[0].path", "routes[0].methods", "routes[0].upstream", "routes[0].retry.attempts"]) {
          assert.ok(text.includes(expected), `missing ${expected} in:\n${text}`);
        }
        return true;
      },
    );
  });

  it("rejects YAML syntax errors and duplicate routes", () => {
    assert.throws(() => parseConfig("routes: [unclosed"), ConfigError);
    const dup = `routes:\n  - { path: "/a", methods: [GET], upstream: { url: "http://x" } }\n  - { path: "/a/", methods: [GET], upstream: { url: "http://y" } }\n`;
    assert.throws(() => parseConfig(dup), /duplicate route path/);
  });

  it("warns on unknown keys without failing", () => {
    const { warnings } = parseConfig(`routes:\n  - { path: "/a", methods: [GET], upstream: { url: "http://x" }, rate_limt: {} }\n`);
    assert.deepEqual(warnings, ["routes[0].rate_limt: unknown key, ignored"]);
  });

  it("defaults a route without `methods` to every method the gateway accepts", () => {
    const { config } = parseConfig(`routes:\n  - { path: "/a", upstream: { url: "http://x" } }\n`);
    assert.deepEqual(config.routes[0]?.methods, ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  });

  it("warns when target weights are set but the balancer ignores them", () => {
    const targets = `targets: [{ url: "http://x", weight: 3 }, { url: "http://y" }]`;
    const warning = "routes[0].upstream: weights are ignored unless balance is weighted_round_robin";
    for (const balance of ["", ", balance: round_robin"]) {
      const { warnings } = parseConfig(`routes:\n  - { path: "/a", upstream: { ${targets}${balance} } }\n`);
      assert.deepEqual(warnings, [warning], balance || "balance omitted");
    }
    const weighted = parseConfig(`routes:\n  - { path: "/a", upstream: { ${targets}, balance: weighted_round_robin } }\n`);
    assert.deepEqual(weighted.warnings, []);
  });

  it("requires response_transform.body.envelope to be a mapping", () => {
    const yaml = `routes:\n  - { path: "/a", upstream: { url: "http://x" }, response_transform: { body: { envelope: 5 } } }\n`;
    assert.throws(() => parseConfig(yaml), /routes\[0\]\.response_transform\.body\.envelope: must be a mapping/);
  });

  it("accepts a digits-only string port but nothing looser", () => {
    const route = `routes:\n  - { path: "/a", upstream: { url: "http://x" } }\n`;
    assert.equal(parseConfig(`gateway: { port: "8081" }\n${route}`).config.port, 8081);
    for (const port of [`"80a"`, `"8080.5"`, `" 8080"`, `"-1"`]) {
      assert.throws(() => parseConfig(`gateway: { port: ${port} }\n${route}`), /gateway\.port/, port);
    }
  });

  it("parses durations and rejects unit-less values", () => {
    assert.equal(parseDuration("500ms"), 500);
    assert.equal(parseDuration("1.5s"), 1500);
    assert.equal(parseDuration("2m"), 120_000);
    assert.equal(parseDuration("30"), null);
  });
});
