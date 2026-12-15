import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, parseConfig } from "../src/config/load.ts";

/** Wraps one route body into a minimal config. */
function withRoute(routeYaml: string): string {
  return `routes:\n  - path: "/a"\n    methods: [GET]\n${routeYaml}`;
}

function problemsOf(yaml: string): string {
  try {
    parseConfig(yaml);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems.join("\n");
    throw err;
  }
  return "";
}

describe("config hardening (values that are valid YAML but unsafe at runtime)", () => {
  it("rejects zero and timer-overflowing durations, but allows a zero retry delay", () => {
    assert.match(problemsOf(withRoute(`    upstream: { url: "http://x", timeout: "0s" }\n`)), /timeout: duration "0s"/);
    assert.match(problemsOf(withRoute(`    upstream: { url: "http://x", timeout: "600h" }\n`)), /timeout: duration "600h"/);
    assert.match(problemsOf(withRoute(`    upstream: { url: "http://x" }\n    rate_limit: { requests: 1, window: "0ms" }\n`)), /window/);
    assert.equal(problemsOf(withRoute(`    upstream: { url: "http://x" }\n    retry: { attempts: 2, initial_delay: "0ms" }\n`)), "");
  });

  it("rejects header names and values that Node cannot put on the wire", () => {
    const yaml = withRoute(`    upstream: { url: "http://x" }
    response_transform:
      headers:
        add: { "X Served By": "ok", "X-Version": "gatewaykit — v2" }
`);
    const problems = problemsOf(yaml);
    assert.match(problems, /invalid header name\(s\): X Served By/);
    assert.match(problems, /X-Version contain characters/);
  });

  it("rejects upstream URLs whose credentials or query would be silently dropped", () => {
    assert.match(problemsOf(withRoute(`    upstream: { url: "http://svc:secret@up:9000/v1" }\n`)), /credentials, query strings/);
    assert.match(problemsOf(withRoute(`    upstream: { targets: [{ url: "http://up/v1?tenant=a" }] }\n`)), /credentials, query strings/);
  });

  it("rejects prototype-polluting body mapping destinations as a config error", () => {
    // load.ts is the only guard: transform.ts trusts validated config and does not re-check per request.
    for (const dest of ["__proto__.polluted", "a.constructor.prototype.polluted", "prototype"]) {
      const yaml = withRoute(`    upstream: { url: "http://x" }
    request_transform:
      body:
        mapping: { "${dest}": "userId" }
`);
      assert.match(problemsOf(yaml), /forbidden segment/, dest);
    }
  });

  it("normalizes route paths into the same canonical form as requests", () => {
    const { config } = parseConfig(`routes:\n  - { path: "/api//café/", methods: [GET], upstream: { url: "http://x" } }\n`);
    assert.equal(config.routes[0]?.path, "/api/caf%C3%A9");
  });

  it("warns when a request transform targets a header the forwarder always overwrites", () => {
    const { config, warnings } = parseConfig(withRoute(`    upstream: { url: "http://x" }
    request_transform:
      headers:
        add: { X-Request-Id: "mine", X-Tenant: "a", Host: "evil" }
        remove: [X-Custom, Content-Length]
    response_transform:
      headers:
        add: { X-Request-Id: "fine on responses" }
`));
    assert.equal(config.routes.length, 1, "a warning, not an error");
    assert.deepEqual(warnings, [
      "routes[0].request_transform.headers.add.X-Request-Id: set by the gateway on every upstream request; this entry has no effect",
      "routes[0].request_transform.headers.add.Host: set by the gateway on every upstream request; this entry has no effect",
      "routes[0].request_transform.headers.remove[1]: content-length is set by the gateway on every upstream request; this entry has no effect",
    ]);
  });

  it("warns that a /health route can never be reached", () => {
    const { warnings } = parseConfig(`routes:\n  - { path: "/health", methods: [GET], upstream: { url: "http://x" } }\n`);
    assert.match(warnings.join("\n"), /reserved for the gateway's own health endpoint/);
  });
});
