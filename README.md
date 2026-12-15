# GatewayKit

A lightweight, config-driven API gateway built from scratch on Node's standard library (`node:http`), with `yaml` as the only runtime dependency. It reads a `gateway.yaml` and handles routing, rate limiting, auth, retries, circuit breaking, load balancing with health checks, and request/response transformation.

See [DECISIONS.md](DECISIONS.md) for prioritization, architecture and trade-offs.

## Prerequisites
- Node.js **>= 22.18** (developed on Node 25). Node runs the TypeScript sources directly via type stripping, so there is **no build step**.
- npm

## Setup
```bash
npm install
```

## Run the gateway
```bash
# config path as an argument...
npm start -- gateway.yaml
# ...or via environment variable
GATEWAY_CONFIG=gateway.yaml npm start
```
The gateway listens on `gateway.port` (8080 in the sample). Invalid config exits with code 1 and lists every problem with its location, e.g. `routes[2].rate_limit.window: invalid duration "abc"`. Unknown keys produce warnings, not failures.

### Try it with the mock upstreams
```bash
npm run mock            # starts mock upstreams on ports 3001-3006
npm start -- gateway.yaml
curl localhost:8080/health
curl localhost:8080/api/users/42
curl localhost:8080/api/products/123                          # strip_prefix + weighted load balancing
curl -H 'X-API-Key: sk_live_abc123' localhost:8080/api/internal
curl -X POST localhost:8080/api/legacy/v1/data \
  -H 'content-type: application/json' -d '{"userId":1,"userName":"Ada"}'
```
Mock upstream behaviour is selected by path segments, so it works behind any prefix: `.../status/503`, `.../slow/2000`, `.../flaky/2` (first 2 calls to that path fail with 503), `/healthz`.

## Run the tests
```bash
npm test            # integration tests: real HTTP against in-process mock upstreams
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
| `global_rate_limit` / `rate_limit` (fixed & sliding window, per ip / global) | _pending merge_ |
| `auth` (api_key) | _pending merge_ |
| `retry` (fixed / exponential backoff, status codes) | _pending merge_ |
| `circuit_breaker` | _pending merge_ |
| `upstream.targets` + `balance` (round robin / weighted) | _pending merge_ |
| `health_check` | _pending merge_ |
| `request_transform` (headers, body mapping) | _pending merge_ |
| `response_transform` (headers, envelope) | _pending merge_ |

## Project layout
```
src/
  main.ts               entry point: load config, start server, graceful shutdown
  server.ts             HTTP server: /health, routing, 404/405, body limits, access log
  router.ts             longest-prefix route matching, strip_prefix
  pipeline.ts           composes each route's middleware chain (the only place stage order lives)
  context.ts            RequestContext, Middleware type, JSON error helpers
  config/               YAML loading, validation, normalization, durations
  middleware/           rateLimit, auth, circuitBreaker, transform
  upstream/             forward (HTTP client), proxy, retry, balancer, healthCheck
mock/upstream.ts        controllable mock upstream (tests + local demo)
test/                   integration tests per feature
```
