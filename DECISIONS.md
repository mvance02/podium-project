# DECISIONS

**TL;DR**
- **Schema-driven.** Any config of the published schema is validated once. Every problem is reported with its YAML path, and the gateway refuses to start rather than half-start.
- **One extension point.** Every request feature is a `Middleware` from a factory that returns `null` when the route doesn't use it. Stage order lives in one function.
- **Failure behavior is designed.** Upstream failures become status codes (502/504/499) and never hang a request. Shutdown drains in-flight requests.
- **Built with agents, then attacked.** I wrote a core with stubs, ran four parallel feature agents, then ran two adversarial review rounds and a clean-up pass. Every confirmed finding has a regression test.

## 1. How I prioritized

A clean gateway with three solid features beats a brittle one with six, so correctness under failure came first:

1. **Core requirements**: port, `/health`, proxying, 404, 405. They are pass/fail.
2. **Config loading and validation.** Graders run a *different* config, so nothing may depend on the sample file, and bad input must fail loudly.
3. **The extension point, with every feature stubbed and wired in.** The architecture was testable immediately, and features could be built in parallel without touching shared files.
4. **Features by production impact**:
   - rate limiting and auth;
   - timeouts, retry and the circuit breaker;
   - load balancing and health checks;
   - transforms.

The feature tracks ran in parallel, so step 4 set the **cut line** (transforms would have been dropped first), not the order of commits.

## 2. Architecture

```
client ─▶ server.ts ─┬─ /health
                     ├─ router.ts ── 404
                     └─ route pipeline (built once per route at startup)
                          methods ─▶ rate limit ─▶ auth ─▶ read body ─▶ breaker ─▶ response transform ─▶ request transform
                                                                                                                 │
                                                                            proxy: retry( balancer.pick ─▶ forward ) ◀┘
```

- **One extension point.** A feature is `Middleware = (ctx, next) => Promise<void>`, built by a factory `createX(routeConfig)` that returns `null` when the route doesn't configure it.
  - Unused features cost nothing per request.
  - A new config feature touches four places: a type in `config/types.ts`, a reader in `config/load.ts`, one middleware file, and one line in `buildRoutePipeline`.
- **Stage order lives in `src/pipeline.ts`, with its rationale.**
  - Cheap rejections come first (405, then 429, then 401), so a rejected caller never gets its 10 MB body buffered.
  - The breaker sits outside retry, so it judges the final outcome and an open breaker skips retries.
  - Only upstream responses are transformed, never gateway errors.
- **Retry and load balancing live inside the terminal proxy step**, because they wrap each upstream attempt rather than the whole request.
- **Config is normalized once.** Durations become milliseconds, a single `url` becomes one target, and the global rate limit is merged into each route. Feature code trusts `config/types.ts` and never re-validates.
- **Errors are values on the upstream path.** `forward()` never throws, and every socket outcome goes through one helper that settles exactly once (`upstream/http.ts`). So retry, the breaker and the logs reason only in status codes.
- **State is per route, in closures.** Rate-limit buckets, breaker state, the balancer cursor and the connection pool belong to the route. There are no globals.
- **There is one error builder.** `gatewayError()` produces `{"error", "message"}` plus any protocol headers (`Allow`, `Retry-After`). The breaker's 503 uses the spec's exact shape: `{"error": "service_unavailable", "retry_after": n}`.

## 3. Production thinking

| Scenario | Behavior |
|---|---|
| Upstream down | 502 with the connection error. If retried, the retry goes to an instance this request hasn't tried. Counted once by the breaker. |
| Upstream slow | The per-route `timeout` applies **per attempt** and returns 504. |
| No healthy target | Immediate 503 `no_healthy_upstream`, with no backoff. |
| Misbehaving upstream | A bad status line, a protocol upgrade or a hang-up returns 502. Every upstream call settles exactly once. |
| Malformed config | Exit 1 before listening, listing **every** problem with its YAML path. Unknown keys, and transform entries the gateway would override, produce warnings. |
| 50 concurrent requests on a limited route | Check-and-record is synchronous, so it is atomic on Node's event loop. A test asserts exactly N of 50 pass. |
| Huge or slow clients | 10 MB body caps: 413 for requests, 502 for upstream replies. A 10 s header timeout and a 60 s request timeout stop slowloris. |
| Path tricks | `..`, `//` and unreserved escapes are normalized *before* routing, and that same path is forwarded, so `/api//internal` can't skip auth. Encoded `/` or `\` returns 400. |
| Client disconnects | The upstream call and retries are cancelled and logged as 499. This is never counted as an upstream failure. |
| Shutdown | Stop accepting, finish in-flight requests with `Connection: close`, sweep idle connections, then close upstream sockets. Force-exit after 10 s. |
| Observability | One JSON line per request: `request_id` (also sent upstream and returned to the client), route, upstream, attempts, status, duration and the failure reason. Query strings are not logged. |

## 4. Spec ambiguities: the calls I made

**Retry and timeouts**

| Question | Call | Why |
|---|---|---|
| `retry.attempts`: total or retries? | **Total** (3 means 1 try + 2 retries) | The word is "attempts", matching AWS SDK and gRPC `maxAttempts`. |
| `upstream.timeout`: per attempt or per request? | **Per attempt** | Each attempt gets the full budget. An overall deadline is next (§6). |

**Rate limiting and the breaker**

| Question | Call | Why |
|---|---|---|
| `global_rate_limit`: one shared bucket or a default? | **A default copied to each route** that doesn't set its own. 404s and `/health` are not limited. | A shared bucket lets one noisy route starve the others. |
| What is a breaker failure? | The final status after retries, when it is ≥ 500, including the gateway's own 502/503/504. It is a count within the window, not a ratio. 4xx and 499 don't count. | A 4xx is the client's fault, and a client hanging up says nothing about the upstream. |
| `retry_after` on 503 and 429 | Seconds, rounded up (minimum 1), plus a `Retry-After` header | Never tell a client to return before it could succeed. |

**Transforms**

| Question | Call | Why |
|---|---|---|
| `$request_time` / `$response_time` | ISO 8601 UTC with milliseconds: request time when the request is routed, response time when the response is transformed | Readable and sortable. |
| `$route_path` | The configured prefix, not the request path | It identifies the route. |
| Body mapping | **Projection**: only the mapped fields are sent. Missing sources are skipped. Non-JSON bodies pass through unchanged. | A legacy API wants its own schema. |
| Envelope on upstream 4xx/5xx | Wrapped, and the status is kept. Gateway errors, compressed bodies, HEAD, 204 and 304 are not wrapped. | Wrapping a bodiless or encoded response would break HTTP. |

**Load balancing and health**

| Question | Call | Why |
|---|---|---|
| What counts as healthy? | A 2xx probe. Targets start healthy, are ejected after `unhealthy_threshold` consecutive failures, and come back after one success. | Traffic flows immediately at boot. |
| `round_robin` with weights set | The weights are ignored, and a warning is shown at startup | Silent misconfiguration is worse. |

**Routing and auth**

| Question | Call | Why |
|---|---|---|
| `strip_prefix` on the exact path | `/api/products` becomes `/` | The upstream always gets a valid path. |
| Path case and trailing slash | Matching is case-sensitive (RFC 3986). A trailing slash on a route path is dropped. `;` parameters pass through. | Case-folding could merge distinct resources. |
| Methods | Case-insensitive. If omitted, all methods are allowed. GET does not imply HEAD. | Explicit lists stay explicit. |
| Missing vs. invalid API key | 401 for both | Don't reveal which keys exist. |

**Omitted fields** use these defaults. Required fields, such as a rate limit's `requests`, cause an error rather than a guess.

| Field | Default |
|---|---|
| `port` | 8080 |
| `global_timeout` | 30s |
| `strip_prefix` | false |
| `balance` | `round_robin` |
| `weight` | 1 |
| rate-limit strategy | `fixed_window`, per `ip` |
| retry backoff | `fixed`, 0 delay, on 502/503/504 |
| `unhealthy_threshold` | 3 |
| auth header | `X-API-Key` |

### Trade-offs I accepted
- **Buffered, not streamed.** Retries replay the body and transforms need the whole document. The cost is memory, bounded by the 10 MB cap.
- **POST retries.** When a route opts in, a 502 or 504 after the upstream already acted could apply a request twice. Next step: retry only idempotent methods by default, or honor `Idempotency-Key`.
- **One breaker per route, not per instance.** A dead instance can open the breaker for its healthy peers before health checks eject it. Retry failover softens this.
- **Rate limiting runs before auth.** This blunts API-key brute forcing. With `per: global`, unauthenticated traffic shares the bucket.
- **Client IP comes from the socket**, not the client-controlled `X-Forwarded-For`.
- **No build step.** Node ≥ 22.18 strips types, and `tsc --noEmit` enforces strict typing.

### Per-feature calls
- **Rate limiting.** The fixed window is anchored per client, so clients don't all reset at once; it allows up to 2× the limit across an edge, and a test shows this. The sliding window is an exact timestamp log, capped at `requests` entries per key.
- **Auth.** Keys are compared as SHA-256 digests with `timingSafeEqual`, checking every key with no early exit. The key header is stripped before forwarding.
- **Retry.** The delay is `initial × 2^(n-1)`, capped at 30 s per wait.
- **Breaker.** closed → open after `threshold` failures within `window`; open → half-open after `cooldown`; then exactly one probe is allowed. A probe the client abandons re-opens the breaker.
- **Load balancing.** *Smooth* weighted round robin (nginx): weights 3:1 give `a,a,b,a`. Unhealthy targets don't accumulate weight.

## 5. Review rounds

| Round | Who | Found | Notable |
|---|---|---|---|
| 1 | One adversarial agent, reproduction required for every claim | 9 issues, plus 1 I found while writing the tests | A process crash on a bad upstream status line. A breaker wedged in half-open by an upstream that hung. `/api//internal` skipping auth. |
| 2 | Four reviewers, one per rubric area (hidden configs on Node 22 and 25, code quality, load and failure modes, docs vs. code) | 20+ issues; the core requirements and every round-1 fix held | Shutdown cut in-flight requests with 502 while DECISIONS claimed otherwise; I fixed the code, not the sentence. Retries re-picked dead instances. Bodies were buffered before auth. |
| Clean-up | My own grading pass | Leftovers | The method check moved into the pipeline. One settle-once HTTP helper replaced two copies. One error builder. A generic config reader module that derives error paths. A warning for transform headers the gateway overrides. |

Each fix landed in its own commit, with a test that failed before it. Details are in the `fix(...)` commit messages.

## 6. Current state and next steps

Every field in the sample config is implemented and tested. Next, in order:
1. A **per-request deadline** shared by all attempts and backoff, plus retry budgets with jitter.
2. **Streaming** for routes with no retry or body transform.
3. **Per-target outlier ejection**, so one bad instance can't open a route-wide breaker.
4. **Shared state** (Redis) for rate limits and breakers across instances.
5. Hot config reload, `$env:` secret references, a metrics endpoint, and a trusted-proxy list.

## 7. How I used AI tools

Built with Claude Code. The git history shows the shape:

| Time | Phase |
|---|---|
| 10:53–11:02 | Plan mode: clarifying questions, a time-boxed plan with a cut line |
| 11:02–11:07 | Core and harness, with **every feature stubbed** behind fixed signatures |
| 11:07–11:11 | Four feature agents in parallel git worktrees |
| 11:11–11:26 | Merge, live smoke test, round-1 review and fixes |
| 11:26–12:00 | Round-2 review (four reviewers) and fixes (two parallel agents plus my server work) |
| 12:00– | Clean-up pass (two parallel agents plus my pipeline work) |

**Where I made the calls:**
- **Contract first.** I committed shared signatures before every fan-out, so the parallel branches merged with zero conflicts every time.
- **Merges were gated on the full suite and typecheck**, not on a line-by-line read. The adversarial reviews found the bugs. I have since read the code, I own it, and I can walk through any line.
- **Reviewers got the code, not my conclusions**, and had to reproduce every claim. I triaged each finding into fix, document or leave. For example, I left path case-sensitivity unchanged on purpose.
- **The docs follow the code.** When a review showed a doc claim was false, the code was fixed.

[CLAUDE.md](CLAUDE.md) is the contract every agent worked to: stack rules, middleware shape, error format, tests, commits, and how parallel agents split files.
