# GatewayKit

A lightweight, config-driven API gateway built from scratch on Node's standard library (`node:http`), with `yaml` as the only runtime dependency. It reads a `gateway.yaml` and handles routing, rate limiting, auth, retries, circuit breaking, load balancing with health checks, and request/response transformation.

See [DECISIONS.md](DECISIONS.md) for prioritization, architecture and trade-offs.

## Prerequisites
- Node.js **>= 22.18** (tested on Node 22.21 and 25.1). Node runs the TypeScript sources directly via type stripping, so there is **no build step**.
- npm

## Setup
```bash
npm ci
```

## Run the gateway
```bash
# config path as an argument...
npm start -- gateway.yaml
# ...or via environment variable
GATEWAY_CONFIG=gateway.yaml npm start
```
The gateway listens on `gateway.port` (8080 in the sample) and logs one JSON line per request. Ctrl-C / SIGTERM drains in-flight requests before exiting. Invalid config exits with code 1 and lists every problem with its location, e.g. `routes[2].rate_limit.window: invalid duration "abc"`. Unknown keys produce warnings, not failures.

### Try it with the mock upstreams
```bash
npm run mock            # terminal 1: mock upstreams on ports 3001-3006
npm start -- gateway.yaml   # terminal 2: the gateway
# terminal 3:
curl localhost:8080/health
curl localhost:8080/api/users/42
curl localhost:8080/api/products/123                          # strip_prefix + weighted load balancing
curl -H 'X-API-Key: sk_live_abc123' localhost:8080/api/internal
curl -X POST localhost:8080/api/legacy/v1/data \
  -H 'content-type: application/json' -d '{"userId":1,"userName":"Ada"}'
```
Mock upstream behavior is selected by path segments, so it works behind any prefix: `.../status/503`, `.../slow/2000`, `.../flaky/2` (first 2 calls to that path fail with 503), `/healthz`.

## Run the tests
```bash
npm test            # 88 tests, mostly real HTTP against in-process mock upstreams, plus unit tests for config and helpers
npm run typecheck   # strict TypeScript check (tsc --noEmit)
```
Tests are self-contained: each suite starts its own mock upstreams and a gateway on ephemeral ports from its own inline config, so nothing needs to be running beforehand.

## Feature checklist
| Config feature | Status |
|---|---|
| `gateway.port`, config path via argv / `GATEWAY_CONFIG` | ✅ |
| `GET /health` → `{status, uptime_seconds}` | ✅ |
| Path routing (longest prefix, segment boundaries), 404 | ✅ |
| `methods` filtering → 405 with `Allow` header | ✅ |
| `strip_prefix` | ✅ |
| `global_timeout` / `upstream.timeout` → 504 | ✅ |
| Upstream unreachable → 502 | ✅ |
| Config validation with path-qualified errors | ✅ |
| `global_rate_limit` / `rate_limit` (fixed & sliding window, per ip / global) | ✅ |
| `auth` (api_key) | ✅ |
| `retry` (fixed / exponential backoff, status codes) | ✅ |
| `circuit_breaker` | ✅ |
| `upstream.targets` + `balance` (round robin / weighted) | ✅ |
| `health_check` | ✅ |
| `request_transform` (headers, body mapping) | ✅ |
| `response_transform` (headers, envelope) | ✅ |

## Project layout
```
src/
  main.ts               entry point: load config, start server, graceful shutdown
  server.ts             HTTP server: /health, routing, 404, access log, graceful drain
  router.ts             longest-prefix route matching, strip_prefix
  protocol.ts           HTTP rules shared by config and request path (path canonicalization, gateway-owned headers)
  pipeline.ts           composes each route's middleware chain (the only place stage order lives)
  context.ts            RequestContext, Middleware type, gatewayError
  config/               load.ts (schema + feature readers), readers.ts (generic typed readers), types.ts, duration.ts
  middleware/           methods, rateLimit, auth, readBody, circuitBreaker, transform
  upstream/             proxy, retry, balancer, forward, healthCheck, http (one settle-once request helper)
mock/upstream.ts        controllable mock upstream (tests + local demo)
test/                   integration tests per feature
```
