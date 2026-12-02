# CLAUDE.md — working rules for this repo

Hotel Offer Orchestrator: aggregate hotel offers from two suppliers, keep the cheapest offer per
hotel, cache the result in Redis and filter it by price inside Redis. Temporal orchestrates the
supplier calls.

## Hard rules
- The response body of `GET /api/hotels` is exactly the brief's array:
  `[{ "name", "price", "supplier", "commissionPct" }]`. Extra information goes in headers.
- Workflow code is deterministic: no I/O, no `Date.now()`, no `Math.random()`, no Node APIs.
  Everything that touches the network or Redis is an activity.
- Price filtering runs inside Redis (sorted set + Lua), never in Node.
- One supplier failing must not fail the request. Both failing is a 503.
- Every external call has a timeout. Every error that reaches a client has a stable `error` code.
- No `any`. Validate everything that comes from outside (query strings, supplier payloads).

## Conventions
- TypeScript strict, CommonJS (the Temporal worker bundles workflow code with webpack).
- Small modules, dependencies passed in (no hidden singletons), so tests can swap them.
- Comments explain *why*, not what.
- Tests: `node:test` on compiled JS. Unit tests need nothing; integration tests need Redis;
  e2e tests need the full Docker Compose stack.

## Commands
- `docker compose up --build` — the system (Redis, Temporal, API, 2 workers)
- `docker compose run --rm --build test` — all tests
- `docker compose --profile test up --build` — all tests, then the Postman collection (never in parallel)
- `npm run build && npm test` — unit + integration (needs `REDIS_URL`)
