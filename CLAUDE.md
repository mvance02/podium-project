# GatewayKit — Agent Conventions

Instructions for every AI agent (and human) working in this repo.

## Stack
- TypeScript executed natively by Node >= 22.18 (type stripping). No build step.
- Only erasable TS syntax: no `enum`, `namespace`, parameter properties, or decorators. Use `import type` for types.
- Relative imports use the `.ts` extension (`import { x } from "./router.ts"`).
- Runtime deps: `yaml` only. Use `node:http`, `node:crypto`, `node:test`. Never add a proxy/gateway/HTTP framework.

## Architecture contract
- A request flows: `server.ts` → `/health` or `router.ts` (404/405) → the route's pipeline from `pipeline.ts` → `upstream/forward.ts`.
- A feature is a `Middleware` (`(ctx, next) => Promise<void>`, see `src/context.ts`) built by a factory `createX(routeConfig)` returning `Middleware | null` (null = feature not configured for this route).
- `buildRoutePipeline` in `src/pipeline.ts` is the ONLY place stage order is defined. Features never call each other.
- Config is validated and normalized once in `src/config/load.ts`; feature code trusts `src/config/types.ts` (durations already in ms).
- Errors to clients use `sendError(ctx, status, code, message)` → `{"error": code, "message": ...}`.

## Style
- Small, single-purpose, pure functions where possible. No flag parameters that switch logic.
- Per-route state (buckets, breaker state, balancer cursor) lives in the closure created by the factory.
- Timers must be `unref()`'d and cleaned up by `close()` hooks.
- Docstrings on exported functions explain *why*, not what.

## Tests
- `npm test` (node:test, real HTTP against `mock/upstream.ts`, no mocking libraries). `npm run typecheck` must be clean.
- Use helpers in `test/helpers.ts`: start mock upstreams and a gateway on ephemeral ports from an in-memory config.
- Each feature owns `test/<feature>.test.ts`.

## Git
- Conventional commits (`feat(ratelimit): ...`), small and focused.
