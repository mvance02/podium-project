# GatewayKit — Agent Conventions

Instructions for every AI agent (and human) working in this repo.

## Stack
- TypeScript executed natively by Node >= 22.18 (type stripping). No build step.
- Only erasable TS syntax: no `enum`, `namespace`, parameter properties, or decorators. Use `import type` for types.
- Relative imports use the `.ts` extension (`import { x } from "./router.ts"`).
- Runtime deps: `yaml` only. Use `node:http`, `node:crypto`, `node:test`. Never add a proxy/gateway/HTTP framework.

## Architecture contract
- A request flows: `server.ts` → `/health` or `router.ts` (404) → the route's pipeline from `pipeline.ts` → terminal `upstream/proxy.ts` = retry(balancer.pick → `upstream/forward.ts`).
- A feature is a `Middleware` (`(ctx, next) => Promise<void>`, see `src/context.ts`) built by a factory `createX(routeConfig)` returning `Middleware | null` (null = feature not configured for this route).
- `buildRoutePipeline` in `src/pipeline.ts` is the ONLY place stage order is defined. Features never call each other.
- Config is validated and normalized once in `src/config/load.ts`; feature code trusts `src/config/types.ts` (durations already in ms).
- Errors to clients are built only with `gatewayError(status, code, message, headers?)` → `{"error": code, "message": ...}`; a middleware short-circuits with `ctx.response = gatewayError(...)`.

## Style
- Small, single-purpose, pure functions where possible. No flag parameters that switch logic.
- Per-route state (buckets, breaker state, balancer cursor) lives in the closure created by the factory.
- Timers must be `unref()`'d and cleaned up by `close()` hooks.
- Docstrings on exported functions explain *why*, not what.

## Tests
- `npm test` (node:test, real HTTP against `mock/upstream.ts`, no mocking libraries). `npm run typecheck` must be clean.
- Use helpers in `test/helpers.ts`: start mock upstreams and a gateway on ephemeral ports from an in-memory config.
- Each feature owns `test/<feature>.test.ts`.

## Parallel work
- Each agent owns only the files listed in its brief. Shared contracts (`context.ts`, `pipeline.ts`, `config/*`, `server.ts`) are changed and committed by the integrator *before* fan-out, never by a feature agent.
- Done = `npm test` and `npm run typecheck` green on the agent's branch, with a regression test that failed before each fix.
- The final report lists each commit, every design decision with a one-line reason, and anything left undone.

## Git
- Conventional commits (`feat(ratelimit): ...`), small and focused.
