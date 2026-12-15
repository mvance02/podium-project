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
| Path tricks | WHATWG URL parsing resolves `..` segments before routing, so `/api/public/../internal` cannot bypass `/api/internal`'s auth. Routes match on segment boundaries (`/api/users` ≠ `/api/usersettings`). |
| Shutdown | SIGINT/SIGTERM stop accepting connections, stop health-check timers, let in-flight requests finish, and force-exit after 10 s. |
| Proxy hygiene | Hop-by-hop headers stripped both ways; `X-Forwarded-For/Host/Proto` and `X-Request-Id` added; keep-alive agent to upstreams. |

## 4. Trade-offs and ambiguity calls

- **Bodies are buffered, not streamed.** Retries need to replay the body and body transforms need the whole document. The cost is memory per request (bounded by the 10 MB cap) and no streaming/SSE. Streaming for routes without retry/transform is the first thing I'd add.
- **`retry.attempts` = total attempts** (3 → 1 try + 2 retries).
- **`global_rate_limit` is a template**, applied per route (each route gets its own buckets) unless the route overrides it.
- **Client IP comes from the socket**, not `X-Forwarded-For`, which is client-controlled. Behind a trusted load balancer this would need a configurable trusted-proxy list.
- **TypeScript without a build step.** Node ≥ 22.18 strips types natively; `tsc --noEmit` enforces strict types. Only erasable syntax is used (no enums/namespaces).

## 5. Partially implemented / current state

_(filled in after integration)_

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
6. **Adversarial review.** A fresh agent was given the code (not my conclusions) and asked to break it: concurrency, failure modes, security. Confirmed findings were fixed in their own commits.

I reviewed every diff before merging and can walk through any line.
