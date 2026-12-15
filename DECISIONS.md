# DECISIONS

## 1. How I prioritized

The rubric weights architecture (35%) and production thinking (25%) above feature count, and the brief says a clean gateway with three features beats a brittle one with six. So the order was:

1. **Core requirements first** (port, `/health`, proxying, 404, 405) — they are pass/fail.
2. **Config loading and validation** before any feature. The graders will run a *different* config, so the gateway must be schema-driven and must fail loudly and precisely on bad input rather than half-start.
3. **The extension point** (middleware pipeline) before any feature, with every feature present as a pass-through stub. This made the architecture testable on day one and let features be built in parallel without touching shared files.
4. **Features by production impact**: rate limiting and auth (protect upstreams and the gateway itself), then resilience (timeouts, retry, circuit breaker), then load balancing + health checks, then transforms (most business-specific, least about gateway safety). The cut line was planned in that order: transforms would have been dropped first.

## 2. Architecture

```
client ─▶ server.ts ─┬─ /health
                     ├─ router.ts ── 404 / 405
                     └─ route pipeline (built once per route at startup)
                          rate limit ─▶ auth ─▶ circuit breaker ─▶ response transform ─▶ request transform
                                                                                              │
                                                         proxy: retry( balancer.pick ─▶ forward ) ◀┘
```

- **One extension point.** A feature is a `Middleware = (ctx, next) => Promise<void>` built by a factory `createX(routeConfig)` that returns `null` when the route doesn't configure it. Adding a config feature = one file + one line in `buildRoutePipeline`. Unconfigured features cost nothing per request.
- **Stage order lives in exactly one place** (`src/pipeline.ts`) with the rationale in a comment:
  - rate limit first: cheapest rejection, and it blunts API-key brute forcing (auth failures still consume quota);
  - auth before anything touches an upstream;
  - circuit breaker outside retry, so it judges the *final* outcome and an open breaker skips retries entirely;
  - response transform only wraps responses that came from the upstream (`source: "upstream"`), never gateway errors.
- **Normalize config once.** `config/load.ts` turns YAML into typed, normalized structures (durations in ms, a single `url` becomes one weighted target, the global rate limit is merged into routes that don't override it). Feature code trusts the types and never re-validates.
- **Errors as values on the upstream path.** `forward()` never throws for upstream problems: timeout → 504, connection failure → 502. Retry and the breaker reason purely in status codes, which keeps them small and easy to test.
- **Per-route state in closures.** Rate-limit buckets, breaker state and balancer cursors live in the closure created by each factory, built once at startup. No globals, no singletons.
- **Consistent error contract.** Every gateway-generated error is JSON `{"error": "<code>", "message": "..."}` with an appropriate status.

## 3. Production thinking

| Scenario | Behaviour |
|---|---|
| Upstream down | 502 `bad_gateway` with the connection error code; counted by the circuit breaker; retried if 502 is in `retry.on`. |
| Upstream slow | Per-route timeout (falls back to `global_timeout`) aborts the request → 504. |
| Malformed config | Process exits 1 before listening, listing **every** problem with its YAML path. Unknown keys warn instead of failing, so forward-compatible configs still boot. |
| 50 concurrent requests on a limited route | Node's event loop runs the limiter's check-and-record synchronously, so it is atomic without locks. A test fires 50 concurrent requests and asserts exactly N pass. |
| Huge bodies | Request and upstream response bodies are capped at 10 MB (413 / 502) instead of exhausting memory. |
| Path tricks | `..` segments are resolved, `//` collapsed and unreserved escapes decoded *before* routing, and the same canonical path is forwarded, so `/api/x/../internal`, `/api//internal` and `/api/%69nternal` all hit `/api/internal`'s auth. Encoded `/` or `\` → 400. Routes match on segment boundaries (`/api/users` ≠ `/api/usersettings`). |
| Misbehaving upstream | Invalid status lines, protocol upgrades and connections closed without a reply all become 502. Every upstream call settles exactly once, so nothing can hang a request or the breaker. |
| Client disconnects | The upstream call and any pending retries are cancelled; logged as 499, never counted as an upstream failure. |
| Shutdown | SIGINT/SIGTERM stop accepting connections, stop health-check timers, let in-flight requests finish, and force-exit after 10 s. |
| Proxy hygiene | Hop-by-hop headers stripped both ways; `X-Forwarded-For/Host/Proto` and `X-Request-Id` added; keep-alive agent to upstreams. |

## 4. Trade-offs and ambiguity calls

- **Bodies are buffered, not streamed.** Retries need to replay the body and body transforms need the whole document. The cost is memory per request (bounded by the 10 MB cap) and no streaming/SSE. Streaming for routes without retry/transform is the first thing I'd add.
- **`retry.attempts` = total attempts** (3 → 1 try + 2 retries).
- **`global_rate_limit` is a template**, applied per route (each route gets its own buckets) unless the route overrides it.
- **Client IP comes from the socket**, not `X-Forwarded-For`, which is client-controlled. Behind a trusted load balancer this would need a configurable trusted-proxy list.
- **TypeScript without a build step.** Node ≥ 22.18 strips types natively; `tsc --noEmit` enforces strict types. Only erasable syntax is used (no enums/namespaces).

### Per-feature calls

**Rate limiting** (`middleware/rateLimit.ts`)
- *Fixed window* is anchored at each client's first request, not the wall clock, so clients don't all reset at once. It still allows up to 2× the limit across a window edge (a test demonstrates this).
- *Sliding window* is an exact timestamp log rather than the two-counter approximation: no estimation error, and memory is bounded at `requests` timestamps per key because denied requests aren't logged.
- `per: global` means one bucket for the route, not the whole gateway. Stale buckets are swept lazily (at most once per window), so there's no background timer.
- 429 responses carry `Retry-After`, `X-RateLimit-Limit` and `X-RateLimit-Remaining`; allowed responses carry the latter two.

**Auth** (`middleware/auth.ts`)
- Presented and configured keys are SHA-256'd, then compared with `timingSafeEqual` against every key without an early exit: no leak of key length, matching prefix, or which key matched.
- The key header is removed before forwarding, so the gateway credential never reaches the upstream. A repeated key header is rejected rather than guessed at.

**Retry** (`upstream/retry.ts`)
- Status-based only (`forward` never throws). Exponential delay is `initial × 2^(n-1)`, capped at 30 s per wait. It is deterministic, with no jitter yet.
- **Known risk:** retries replay non-idempotent requests (POST) whenever the status is in `on`, because the route explicitly opts in. A 502/504 after the upstream already acted could double-apply. Next step: retry only idempotent methods by default, or require an `Idempotency-Key`.
- Each attempt re-picks a target, so on load-balanced routes retries fail over to another instance.

**Circuit breaker** (`middleware/circuitBreaker.ts`)
- closed → open after `threshold` failures (status ≥ 500, upstream or gateway-generated) inside a sliding `window`; open → half-open after `cooldown`; exactly one probe is allowed (the flag is set synchronously before any `await`). Concurrent requests during the probe get 503 with `retry_after: 1`.
- Because it sits outside retry, one client request counts as at most one failure. Requests already in flight when it trips can't disturb the open/half-open cycle.

**Load balancing + health checks** (`upstream/balancer.ts`, `upstream/healthCheck.ts`)
- *Smooth* weighted round robin (the nginx algorithm): weights 3:1 give `a,a,b,a`, never bursts of `a,a,a`. Unhealthy targets are excluded from each pick, so they don't accumulate weight and get flooded when they recover.
- Active probes only. Targets start healthy (serve immediately at boot), are ejected after `unhealthy_threshold` consecutive failures, and readmitted after one success. Probes never overlap per target, time out at min(interval, 5 s), and drain bodies to reuse sockets.
- All targets unhealthy → fail closed with 503 `no_healthy_upstream` (no Envoy-style panic mode).

**Transforms** (`middleware/transform.ts`)
- Body mapping is a **projection**: the upstream receives a new object with only the mapped fields (a legacy API wants its own schema, not the client's fields plus extras). Missing sources are skipped, not written as `null`.
- Empty or non-JSON bodies pass through unchanged. Only rewritten bodies get `content-type: application/json`.
- Only `source: "upstream"` responses are enveloped/rewritten. Gateway errors keep the documented `{"error": ...}` shape.
- When an envelope is configured, `Accept-Encoding` is dropped before forwarding so `$body` arrives uncompressed and parseable.
- Dot-path writes reject `__proto__` / `constructor` / `prototype` (prototype-pollution guard). Reads follow own properties only.

### Hardening from the adversarial review

A fresh review agent was told to break the merged gateway and had to reproduce every claim. It found 9 issues; all are fixed, each with a regression test that fails on the old code:

| # | Finding | Fix |
|---|---|---|
| 1 | **Critical:** an upstream status line like `099` made `writeHead` throw in an unhandled promise and **killed the process** | `forward` maps invalid statuses to 502; a final `.catch` destroys only that connection |
| 2 | A `101` upgrade or a silent hang-up left `forward()` pending forever, **wedging the breaker in half-open** (and freezing health probes) | `forward` and probes settle exactly once on every close path |
| 3 | `/api//internal`, `/api/%69nternal` skipped a protected route and hit a broader unauthenticated one; `//api/internal` was parsed as host `api` | One canonical path for routing *and* forwarding; encoded `/` or `\` → 400; origin-form targets no longer resolved as relative URLs |
| 4 | Header values like `gatewaykit — v2` (non-Latin-1) crashed or 500'd every request | RFC 9110 name/value validation at load time |
| 5 | `0s` / huge durations disabled features or overflowed Node timers | Durations bounded to 1 ms … 2³¹−1 ms (`initial_delay` may be 0) |
| 6 | Retries kept hammering a failing upstream after the client disconnected | Per-request client `AbortSignal` cancels the upstream call and the backoff; reported as 499 |
| 7 | Credentials / query in a target URL were silently dropped | Rejected at load time with a clear error |
| 8 | Non-ASCII route paths could never match | Route paths normalized like request paths |
| 9 | `__proto__` mapping destinations failed at boot with a raw stack trace | Reported as a normal config error |

Deliberately *not* changed: paths stay case-sensitive (RFC 3986), and `;` matrix parameters are passed through. Both are documented risks for upstreams that normalize differently.

## 5. Partially implemented / current state

Every field in the sample config is implemented and covered by integration tests. Known gaps, all deliberate:
- No streaming: bodies are buffered with a 10 MB cap.
- No idempotency guard on retries (see above).
- State (rate limits, breaker, balancer, health) is per process.
- Health checks are active only, with no passive outlier detection and no "healthy threshold" (one success readmits a flapping target).
- `$response_time` / `$body` resolve only in response transforms. In request transforms they are treated as literal strings / dot-paths.

## 6. What I'd build next

- Streaming proxy path for routes without retry/body transforms.
- Shared rate-limit / breaker state (Redis) for multi-instance deployments; today state is per process.
- Retry budgets and jittered backoff to avoid retry storms; honour `Retry-After` from upstreams.
- Passive health checking (outlier detection from live traffic) alongside the active probes.
- Hot config reload (validate the new file, swap pipelines atomically, drain the old ones).
- Secrets via environment references (`$env:API_KEYS`) instead of literal keys in YAML.
- Metrics endpoint (per-route latency histograms, status counts, breaker state) and trusted-proxy handling for client IPs.

## 7. How I used AI tools

Built with Claude Code, deliberately orchestrated rather than "prompt and paste":

1. **Plan mode first.** Read the brief, asked clarifying questions (language, workflow, submission), and wrote a time-boxed plan with an explicit cut line before any code.
2. **Conventions as a contract.** [CLAUDE.md](CLAUDE.md) holds the rules every agent follows (erasable TypeScript only, middleware shape, error format, test style, commit format).
3. **Contract-first core, written in the main session.** Config, router, pipeline, forwarder, mock upstream and test harness — plus a pass-through stub for every feature, already wired into the pipeline.
4. **Parallel fan-out.** Four sub-agents ran at once, each in its own git worktree and branch, each owning disjoint files: (A) rate limiting + auth, (B) retry + circuit breaker, (C) load balancing + health checks, (D) transforms. Because the stubs fixed every signature up front, the branches merged without conflicts.
5. **Integration with verification.** Branches merged one at a time with the full suite and typecheck after each, then a live smoke test against the real `gateway.yaml`.
6. **Adversarial review.** A fresh agent was given the code (not my conclusions) and asked to break it: concurrency, failure modes, security, with a reproduction required for every claim. It found 9 real issues, including a process crash. I fixed each one with a regression test and confirmed the tests fail on the pre-fix code. Writing those tests surfaced one more bug the reviewer missed (`//api/internal` parsed as a hostname).

I reviewed every diff before merging and can walk through any line.
