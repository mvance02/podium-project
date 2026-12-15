# DECISIONS

**TL;DR**
- **Schema-driven.** `config/load.ts` validates and normalizes any config of the published schema once. It reports every problem with its YAML path and exits 1 rather than half-starting. Nothing depends on the sample `gateway.yaml`.
- **One extension point.** Every per-request feature is a `Middleware` built by a factory that returns `null` when the route doesn't use it. Stage order is defined in exactly one function, `buildRoutePipeline`.
- **Failure behavior is designed, not incidental.** `forward()` turns every upstream failure into a status code (502, 504 or 499) and never hangs. Retry, the breaker and the logs all reason in status codes. Shutdown drains in-flight requests.
- **Built with an agent workflow and attacked twice.** I built a core with stubs, ran four parallel feature agents, then ran two rounds of adversarial review. Every confirmed finding was fixed with a regression test (§5, §7).

## 1. How I prioritized

A clean gateway with three solid features beats a brittle one with six, so correctness under failure came before feature count:

1. **Core requirements first** (port, `/health`, proxying, 404, 405). They are pass/fail.
2. **Config loading and validation** before any feature. The graders run a *different* config, so the gateway must be schema-driven and fail loudly and precisely on bad input.
3. **The extension point** (middleware pipeline) before any feature, with every feature present as a pass-through stub already wired in. This made the architecture testable immediately and let features be built in parallel without touching shared files.
4. **Features by production impact:**
   - rate limiting and auth, which protect the upstreams and the gateway;
   - resilience: timeouts, retry and the circuit breaker;
   - load balancing and health checks;
   - transforms, the most business-specific.

The four feature tracks ran in parallel, so step 4's order set the **cut line**: the order I'd have dropped work if an agent failed, with transforms going first. It is not the order in `git log`, where merges landed as agents finished.

## 2. Architecture

```
client ─▶ server.ts ─┬─ /health
                     ├─ router.ts ── 404 / 405
                     └─ route pipeline (built once per route at startup)
                          rate limit ─▶ auth ─▶ read body ─▶ circuit breaker ─▶ response transform ─▶ request transform
                                                                                                            │
                                                                       proxy: retry( balancer.pick ─▶ forward ) ◀┘
```

- **One extension point.** A feature is a `Middleware = (ctx, next) => Promise<void>` built by a factory `createX(routeConfig)`.
  - The factory returns `null` when the route doesn't configure the feature, so unused features cost nothing per request.
  - Adding a config feature touches four places: a type in `config/types.ts`, a reader in `config/load.ts`, one middleware file, and one line in `buildRoutePipeline`.
- **Stage order lives in one place** (`src/pipeline.ts`), with the rationale in a comment:
  - rate limit, then auth, *then* the body is read, so a rejected caller can't make the gateway buffer 10 MB first;
  - the circuit breaker sits outside retry, so it judges the *final* outcome and an open breaker skips retries entirely;
  - the response transform only touches responses that came from the upstream (`source: "upstream"`), never gateway errors.
- **Normalize config once.** Durations become milliseconds, a single `url` becomes one weighted target, and the global rate limit is merged into routes. Feature code trusts `config/types.ts` and never re-validates.
- **Errors as values on the upstream path.** `forward()` never throws:
  - timeout → 504;
  - connection failure → 502;
  - client gone → 499.

  Retry and the breaker stay small because they only look at status codes.
- **Per-route state in closures.** Rate-limit buckets, breaker state, the balancer cursor and the connection pool belong to the route's pipeline, built once at startup. There are no globals.
- **Consistent error contract.** Gateway errors are JSON `{"error": "<code>", "message": "..."}`. The one exception is the breaker's 503, which uses the spec's exact shape `{"error": "service_unavailable", "retry_after": n}`.

**Where the extension point stops.** Two things deliberately sit outside the middleware chain:
- **Routing and the method check** (404 and 405) live in `server.ts`. A CORS feature would therefore need its `OPTIONS` preflight handled there.
- **Retry and load balancing** are composed inside the terminal proxy step, because they wrap each upstream attempt rather than the whole request.

## 3. Production thinking

**Upstream failures**

| Scenario | Behavior |
|---|---|
| Upstream down | 502 with the connection error. Retried if 502 is in `retry.on`. On a load-balanced route the retry goes to an instance this request hasn't tried yet. Counted once by the breaker. |
| Upstream slow | The per-route `timeout` (or `global_timeout`) applies **per attempt** and returns 504. The worst case is `attempts × timeout + backoff`; a per-request deadline is next (§6). |
| No healthy target | 503 `no_healthy_upstream` immediately, without retry backoff. |
| Misbehaving upstream | Invalid status lines, protocol upgrades and hang-ups become 502. Every upstream call settles exactly once. |

**Clients and load**

| Scenario | Behavior |
|---|---|
| 50 concurrent requests on a limited route | The limiter's check-and-record is synchronous, so on Node's event loop it is atomic without locks. A test fires 50 concurrent requests and asserts exactly N pass. |
| Huge or slow requests | Bodies are capped at 10 MB: 413 for a request, 502 for an upstream reply. Slow clients are cut off by a 10 s header timeout and a 60 s request timeout. |
| Path tricks | Before routing, `..` is resolved, `//` collapsed and unreserved escapes decoded. The same canonical path is forwarded, so `/api//internal` or `/api/%69nternal` can't skip `/api/internal`'s auth. Encoded `/` or `\` returns 400. Routes match on segment boundaries. |
| Client disconnects | The upstream call and any pending retries are cancelled and logged as 499. This never counts as an upstream failure, and a half-open probe abandoned this way re-opens the breaker rather than closing it. |

**Operations**

| Scenario | Behavior |
|---|---|
| Malformed config | Exit 1 before listening, listing **every** problem with its YAML path. Unknown keys only warn, so forward-compatible configs still boot. A missing config path prints usage and exits 2. |
| Shutdown (SIGINT/SIGTERM) | Stop accepting connections and finish in-flight requests with `Connection: close`. Then close idle keep-alive connections, then stop health checks and upstream sockets. Force-exit after 10 s. |
| Observability | One JSON log line per request: `request_id`, route, upstream, attempts, status, duration and the gateway's failure reason. The request id is also sent upstream and echoed to the client. 5xx lines are logged at `error`. Query strings are left out because they often carry tokens. |
| Proxy hygiene | Hop-by-hop headers are stripped both ways. `X-Forwarded-For/Host/Proto` and `X-Request-Id` are added. Each route has its own keep-alive pool, so one slow route can't starve another's sockets. 204 and 304 responses carry no body. |

## 4. Spec ambiguities: the calls I made

The brief asks to make a call on anything the config leaves open and document the reasoning.

**Retry and timeouts**

| Question the YAML leaves open | Call | Why |
|---|---|---|
| `retry.attempts`: total or retries? | **Total** (3 = 1 try + 2 retries) | The word is "attempts", and it matches AWS SDK and gRPC `maxAttempts`. |
| `upstream.timeout`: per attempt or per request? | **Per attempt** | Each attempt gets the full budget. An overall deadline is listed in §6. |

**Rate limiting and the breaker**

| Question the YAML leaves open | Call | Why |
|---|---|---|
| `global_rate_limit`: one shared bucket or a default? | **A default copied to each route** that doesn't set its own. A route's own limit replaces it. 404s and `/health` are never limited. | A shared bucket lets one noisy route starve all the others. |
| What counts as a breaker "failure"? | The final, post-retry status ≥ 500, including the gateway's own 502, 503 and 504. It is an absolute count within a sliding `window`, not a ratio. 4xx and 499 don't count. | A 4xx is the client's fault, and a client hanging up says nothing about the upstream. |
| Breaker `retry_after` | The remaining cooldown, rounded up to whole seconds, plus a `Retry-After` header. Requests that arrive during the half-open probe get `1`. | Never tell a client to come back before the breaker could accept it. |
| 429 `Retry-After` | The time until the bucket frees a slot, rounded up, minimum 1 s | Same reasoning. |

**Transforms**

| Question the YAML leaves open | Call | Why |
|---|---|---|
| `$request_time` / `$response_time` | ISO 8601 UTC with milliseconds. Request time is taken when the request is routed; response time when the response transform runs. | Human-readable and sortable. The header and body show the same value. |
| `$route_path` | The configured route prefix (e.g. `/api/legacy`), not the request path | It identifies the route; the request path belongs to the client. |
| Body mapping: projection or merge? | **Projection**: the upstream receives only the mapped fields. Missing sources are skipped. Non-JSON or empty bodies pass through unchanged. | A legacy API wants its own schema, not the client's fields plus extras. |
| Envelope on upstream 4xx/5xx | Wrapped, with the status kept. Gateway errors, compressed bodies, HEAD, 204 and 304 are not wrapped. | The envelope describes upstream payloads, and wrapping bodiless or encoded responses would break HTTP. |

**Load balancing and health**

| Question the YAML leaves open | Call | Why |
|---|---|---|
| What is "healthy"? | A 2xx probe. Targets start healthy, are ejected after `unhealthy_threshold` consecutive failures, and come back after one success. | Serve immediately at boot. Protection against flapping is in §6. |
| `round_robin` with weights set | Weights ignored, **with a startup warning** | Silent misconfiguration is worse than a warning. |

**Routing and auth**

| Question the YAML leaves open | Call | Why |
|---|---|---|
| `strip_prefix` on the exact path | `/api/products` → `/` | The upstream always receives a valid path. |
| Paths: trailing slash and case | A route's trailing slash is dropped. Matching is case-sensitive (RFC 3986). `;` parameters pass through. | Case-folding could merge distinct upstream resources. This is a documented risk. |
| Methods | Case-insensitive in config. An omitted `methods` allows all methods. GET does not imply HEAD. | Explicit lists stay explicit. |
| Auth failure status | 401 for both a missing and an invalid key | Don't tell a caller which keys exist. |

**Omitted fields** fall back to safe, conventional defaults:

| Field | Default |
|---|---|
| `port` | 8080 |
| `global_timeout` | 30s |
| `strip_prefix` | false |
| `balance` | `round_robin` |
| target `weight` | 1 |
| rate-limit `strategy` | `fixed_window` |
| rate-limit `per` | `ip` |
| retry `backoff` | `fixed` |
| retry `initial_delay` | 0 |
| retry `on` | [502, 503, 504] |
| `unhealthy_threshold` | 3 |
| auth header | `X-API-Key` |

Required fields, such as the rate limit's `requests` and `window` or the breaker's thresholds, produce an error rather than a guess.

### Other trade-offs
- **Bodies are buffered, not streamed.** Retries replay the body and transforms need the whole document. The cost is memory (bounded by the 10 MB cap) and no streaming or SSE.
- **Retries replay POSTs** when a route opts in via `retry.on`. A 502 or 504 after the upstream already acted could apply the request twice. Next step: retry only idempotent methods by default, or require an `Idempotency-Key`.
- **One breaker per route, not per instance.** On a load-balanced route, a dead instance can still open the breaker for the healthy one before health checks eject it. Retry failover softens this; per-target outlier ejection is in §6.
- **`per: global` rate limiting runs before auth**, so unauthenticated traffic uses up the shared bucket. I kept rate limiting first because it blunts API-key brute forcing. Per-IP limits don't have this problem.
- **Client IP comes from the socket**, not the client-controlled `X-Forwarded-For`. Behind a trusted load balancer this would need a trusted-proxy list.
- **TypeScript without a build step.** Node ≥ 22.18 strips types natively, and `tsc --noEmit` enforces strict typing. Only erasable syntax is used.

### Per-feature calls
- **Rate limiting.**
  - The fixed window is anchored at each client's first request, so clients don't all reset together. It allows up to 2× the limit across a window edge, and a test shows this.
  - The sliding window is an exact log of timestamps, capped at `requests` entries per key. Above about 10,000 requests per window a two-counter approximation would be cheaper.
  - Stale keys are swept lazily.
- **Auth.** Presented and configured keys are hashed with SHA-256 and compared with `timingSafeEqual` against every key, without exiting early. The key header is stripped before forwarding, and a repeated key header is rejected.
- **Retry.** Decisions are based on status only. Exponential delay is `initial × 2^(n-1)`, capped at 30 s per wait, with no jitter yet.
- **Circuit breaker.** It moves closed → open after `threshold` failures within `window`, then open → half-open after `cooldown`. Exactly one probe goes through, because the flag is set synchronously before any `await`.
- **Load balancing.** *Smooth* weighted round robin, the nginx algorithm: weights 3:1 give `a,a,b,a`, never `a,a,a,b`. Unhealthy targets are excluded from each pick, so they don't build up weight while down.
- **Transforms.** The prototype-pollution guard (rejecting `__proto__`, `constructor` and `prototype` in mapping paths) runs once, at config load. When an envelope is configured, `Accept-Encoding` is dropped so that `$body` arrives in a form that can be parsed.

## 5. Hardening from two adversarial rounds

**Round 1.** One reviewer agent was told to break the merged gateway, with a reproduction for every claim. It found 9 issues. I found one more, the `//api/internal` case in #3, while writing the regression tests. Each fix has a test, and I confirmed the tests fail or hang on the pre-fix code.

| # | Finding | Fix |
|---|---|---|
| 1 | **Critical:** an upstream status line like `099` made `writeHead` throw in an unhandled promise and **killed the process** | `forward` maps invalid statuses to 502, and a final `.catch` destroys only that connection |
| 2 | A `101` upgrade or a silent hang-up left `forward()` pending forever, **wedging the breaker in half-open** | `forward` and health probes settle exactly once on every close path |
| 3 | `/api//internal`, `/api/%69nternal` and `//api/internal` reached a broader route with no auth | One canonical path is used for routing *and* forwarding; encoded `/` or `\` returns 400 |
| 4 | Non-Latin-1 header values crashed every request | Header names and values are validated at load time (values must be ASCII, stricter than RFC 9110) |
| 5 | `0s` or very large durations disabled features or overflowed Node's timers | Durations are bounded to 1 ms … 2³¹−1 ms |
| 6 | Retries kept hitting the upstream after the client left | The client's `AbortSignal` cancels the call and the backoff, giving 499 |
| 7–9 | Credentials in target URLs were silently dropped; non-ASCII route paths never matched; `__proto__` mappings crashed at boot | Clear config errors; route paths are normalized like request paths |

**Round 2.** Four reviewers each graded one rubric area: hidden-config acceptance, code quality, production failure modes under load, and docs checked against the code. They confirmed:
- the core requirements pass on Node 22 and Node 25 with three hidden-style configs;
- rate-limit counts are exact at 1000 concurrent requests;
- every round-1 fix still holds.

They also reproduced these defects, all now fixed with tests:

| Finding | Fix |
|---|---|
| Shutdown cut in-flight requests with 502 because the upstream agent was destroyed immediately, so DECISIONS claimed a behavior the code didn't have | A real drain: `Connection: close`, an idle-connection sweep, and upstream sockets closed last |
| Retries on load-balanced routes often re-picked the dead instance: 20 of 40 failed at a 3:1 weighting | The balancer skips targets this request already tried |
| A client hanging up during the half-open probe closed the breaker on an upstream that was still dead | An abandoned (499) probe re-opens the breaker with a fresh cooldown |
| `no_healthy_upstream` still waited through the retry backoff | Returned immediately |
| Bodies were read before rate limiting and auth, so an unauthenticated 11 MB POST got 413 instead of 401 | Body reading is now a pipeline stage after auth |
| One shared socket pool let a slow route add about 3 s of latency to another route | One pool per route |
| Logs had no request id or failure cause, and included secret query strings | A traceable log line (§3), with the query string dropped |
| An envelope over a gzip body broke the client, and HEAD and 204 responses got the wrong framing | The envelope skips encoded and bodiless responses, and framing is correct |
| `AbortSignal.timeout` timers kept about 1 KB per request alive for the whole timeout | A timer that can be cleared, and is cleared when the request settles |
| The breaker's 503 body had an extra `message` key compared with the spec | The exact spec shape |
| Valid-looking configs failed to boot or were misread: no `methods`, `port: "8080"`, weights without `balance`, `envelope: 5` | A sensible default, string-to-number conversion, a warning, and an error respectively |

Deliberately *not* changed: paths stay case-sensitive and `;` parameters still pass through (documented risks above).

## 6. Current state and what I'd build next

Every field in the sample config is implemented and tested. The known gaps are all deliberate:
- bodies are buffered, not streamed;
- no idempotency guard on retries;
- state is per process;
- health checks are active only, with no "healthy threshold";
- `$response_time` and `$body` resolve only in response transforms.

Next, in order:
1. A **per-request deadline** shared by all attempts and backoff, plus retry budgets with jitter.
2. **Streaming** for routes without retry or body transforms.
3. **Per-target passive outlier ejection**, so one bad instance can't open a route-wide breaker.
4. **Shared state (Redis)** for rate limits and breakers across instances.
5. Hot config reload (validate, swap pipelines, drain the old ones), secrets via `$env:` references, a metrics endpoint, and a trusted-proxy list for client IPs.

## 7. How I used AI tools

I built this with Claude Code. The git history shows the shape of the work:

| Time | Phase |
|---|---|
| 10:53–11:02 | Plan mode: read the brief, answered clarifying questions, wrote a time-boxed plan with a cut line |
| 11:02–11:07 | Core and test harness: config loader, router, pipeline with **every feature stubbed**, forwarder, mock upstream |
| 11:07–11:11 | Four parallel agents in separate git worktrees: rate limit + auth, retry + breaker, load balancing + health, transforms |
| 11:11–11:26 | Merge, live smoke test against `gateway.yaml`, round-1 adversarial review, fixes |
| 11:26–12:00 | Round-2 review by four reviewers, one per rubric area; fixes split across two parallel agents plus my own server work |

**Where I made the calls:**
- **Stubs first, so the parallel work couldn't conflict.** Every agent owned separate files against fixed signatures, and the merges had zero conflicts. For round 2 I committed the shared contract change (`context.ts`) *before* fanning out, for the same reason.
- **Merges were gated on the full test suite and typecheck, not on a line-by-line read.** The four agents finished within a minute of each other. The adversarial reviews, not my reading, found the bugs. I have since read the merged code, own it, and can walk through any line.
- **Reviewers got the code, not my conclusions**, and every finding needed a reproduction. I triaged before fixing. Some findings became fixes; others became documented trade-offs: POST retries, a per-route breaker, and rate limiting before auth. I deliberately left path case-sensitivity alone.
- **Docs follow the code.** Round 2 caught DECISIONS claiming a graceful shutdown the code didn't do. I fixed the code rather than the sentence. The first docs draft was written while the agents were running and corrected after integration.

[CLAUDE.md](CLAUDE.md) is the contract every agent worked to: stack rules, middleware shape, error format, test style, commit format, and how parallel agents split files.
