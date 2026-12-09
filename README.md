# Hotel Offer Orchestrator

Aggregates hotel offers from two mock suppliers, de-duplicates hotels by name, keeps the
best-priced offer for each, and filters the result by price range inside Redis. The supplier
calls and the comparison are orchestrated by **Temporal**.

**Stack:** Node.js 24, TypeScript, Express 5, Temporal (TypeScript SDK), Redis, Docker Compose.

Architecture, data model and design decisions: **[DESIGN.md](DESIGN.md)**.

## Requirements covered

| Requirement | Implementation |
|---|---|
| Two mock supplier APIs with overlapping hotel names | `GET /supplierA/hotels`, `GET /supplierB/hotels` ([data](src/suppliers/data.ts)) |
| Temporal: call both suppliers in parallel | [`hotelOffersWorkflow`](src/temporal/workflows.ts) |
| De-duplicate by name; the cheaper offer wins; single-supplier hotels kept | [`selectBestOffers`](src/domain/hotel.ts) |
| `GET /api/hotels?city=delhi` | [hotels router](src/api/hotels.router.ts) |
| Save the de-duplicated list in Redis | `cacheOffers` activity → [Redis store](src/cache/hotel-cache.ts) |
| `GET /api/hotels?city=delhi&minPrice=&maxPrice=`, filtering inside Redis | sorted set + Lua script ([Redis store](src/cache/hotel-cache.ts)) |
| Containerised with Docker | [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml) |
| Postman collection: overlaps, no results, supplier down | [postman/](postman/hotel-offer-orchestrator.postman_collection.json) |
| Bonus: `/health` with the health of both suppliers | [health router](src/api/health.router.ts) |
| Bonus: logging and error handling in activities and workflows | [activities](src/temporal/activities.ts), [workflow](src/temporal/workflows.ts) |

## Quick start

Requires Docker (Docker Desktop on macOS and Windows).

```bash
docker compose up --build
```

| Service | Role | Address |
|---|---|---|
| `api` | Express API and the two mock suppliers | http://localhost:3000 |
| `worker` ×2 | Temporal workers: run the workflow and its activities | – |
| `temporal` | Temporal server (dev mode) with its Web UI | http://localhost:8233 |
| `redis` | Stores the de-duplicated list per city | internal |

Each service starts only once the services it depends on are healthy. Then:

```bash
curl http://localhost:3000/health
curl "http://localhost:3000/api/hotels?city=delhi"
curl "http://localhost:3000/api/hotels?city=delhi&minPrice=5000&maxPrice=9000"
```

Every search is visible as a workflow run in the Temporal UI at http://localhost:8233.
Stop with `docker compose down`.

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/hotels?city={city}` | best offer per hotel, live from both suppliers |
| GET | `/api/hotels?city={city}&minPrice={min}&maxPrice={max}` | the same list, filtered by price in Redis |
| GET | `/supplierA/hotels`, `/supplierB/hotels` | mock suppliers (optional `?city=`) |
| GET | `/health` | health of both suppliers, Redis and Temporal |
| PUT | `/admin/suppliers/{A\|B}` | switch a mock supplier down or up (to simulate an outage) |

### `GET /api/hotels?city={city}`

Runs the workflow: both suppliers are called in parallel, hotels are de-duplicated by name, the
cheaper offer is kept, and the list is saved in Redis and returned sorted by price.

```bash
curl "http://localhost:3000/api/hotels?city=delhi"
```
```json
[
  { "name": "Ibis Aerocity", "price": 3400, "supplier": "Supplier A", "commissionPct": 8 },
  { "name": "Lemon Tree", "price": 4100, "supplier": "Supplier A", "commissionPct": 9 },
  { "name": "Holtin", "price": 5340, "supplier": "Supplier B", "commissionPct": 20 },
  { "name": "Radison", "price": 5900, "supplier": "Supplier A", "commissionPct": 13 },
  { "name": "Hyatt Regency", "price": 8700, "supplier": "Supplier B", "commissionPct": 18 },
  { "name": "Taj Palace", "price": 9800, "supplier": "Supplier B", "commissionPct": 14 },
  { "name": "The Leela", "price": 10950, "supplier": "Supplier B", "commissionPct": 12 }
]
```

The suppliers return 12 Delhi listings between them; after de-duplication there are 7 hotels.
For Holtin, Supplier B is cheaper; for Radison, Supplier A. Taj Palace has the same price at
both, and the higher commission wins. Lemon Tree is only at A and Hyatt Regency only at B.

A city with no hotels returns `200 []`.

### `GET /api/hotels?city={city}&minPrice={min}&maxPrice={max}`

Filters the saved list **inside Redis**. Either bound may be omitted; both are inclusive. If the
city has not been searched yet, or its cached list has expired, the workflow runs first and the
filter then runs in Redis.

```bash
curl "http://localhost:3000/api/hotels?city=delhi&minPrice=5000&maxPrice=9000"
# Holtin 5340, Radison 5900, Hyatt Regency 8700
```

### Response headers

The response body is always exactly the array above. Extra information is in headers:

| Header | Value |
|---|---|
| `X-Data-Source` | `live` (the workflow ran) or `cache` (answered from Redis) |
| `X-Failed-Suppliers` | only when a supplier failed, e.g. `Supplier B`; its hotels are missing from the list |
| `X-Request-Id` | id of the request, also present in every log line |

### Errors

Errors are JSON: `{ "error": "CODE", "message": "...", "requestId": "..." }`.

| Status | `error` | When |
|---|---|---|
| 400 | `INVALID_QUERY` | `city` missing or invalid; a price that is not a non-negative number; `minPrice` > `maxPrice` |
| 503 | `SUPPLIERS_UNAVAILABLE` | both suppliers failed after retries |
| 503 | `CACHE_UNAVAILABLE` | a price filter was requested but Redis is unavailable |
| 503 | `ORCHESTRATOR_UNAVAILABLE` | Temporal is unreachable |
| 504 | `SEARCH_TIMEOUT` | the search did not finish within 15 s |

If one supplier fails, the request still succeeds with the other supplier's hotels, and
`X-Failed-Suppliers` names the missing one.

### Mock suppliers

`GET /supplierA/hotels` and `GET /supplierB/hotels` return static JSON arrays in the brief's format:

```json
[{ "hotelId": "a1", "name": "Holtin", "price": 6000, "city": "delhi", "commissionPct": 10 }]
```

Cities: `delhi` and `mumbai` (both suppliers, with overlapping names), `bangalore` (only A),
`goa` (only B). Any other city returns `[]`.

### `GET /health`

```json
{
  "status": "degraded",
  "suppliers": {
    "Supplier A": { "status": "up", "latencyMs": 4 },
    "Supplier B": { "status": "down", "latencyMs": 3, "error": "HTTP 503" }
  },
  "dependencies": {
    "redis": { "status": "up", "latencyMs": 1 },
    "temporal": { "status": "up", "latencyMs": 2 }
  },
  "checkedAt": "2026-12-02T09:00:00.000Z"
}
```

Each supplier is checked through its HTTP endpoint (1.5 s timeout), together with Redis and
Temporal.

| `status` | Meaning | HTTP |
|---|---|---|
| `ok` | everything up | 200 |
| `degraded` | one supplier down; searches still work | 200 |
| `down` | both suppliers, Redis or Temporal down | 503 |

`GET /health/live` only reports that the process is running; the Docker healthcheck uses it.

### Simulating a supplier outage

```bash
curl -X PUT localhost:3000/admin/suppliers/B -H 'content-type: application/json' -d '{"status":"down"}'
curl -i "localhost:3000/api/hotels?city=delhi"    # Supplier A's hotels + X-Failed-Suppliers: Supplier B
curl -X PUT localhost:3000/admin/suppliers/B -H 'content-type: application/json' -d '{"status":"up"}'
```

Set `ENABLE_SUPPLIER_SIMULATION=false` to disable this endpoint.

## Postman

Import [`postman/hotel-offer-orchestrator.postman_collection.json`](postman/hotel-offer-orchestrator.postman_collection.json)
and run the collection in order (Collection Runner). The `baseUrl` variable defaults to
`http://localhost:3000`.

| Folder | Requests |
|---|---|
| 1. Health | both suppliers and the dependencies are up |
| 2. Mock suppliers | Supplier A and Supplier B for Delhi |
| 3. Hotels | **Delhi with overlaps** (checks each winner), price range, max price only, Mumbai, **city with no results**, two validation errors |
| 4. Supplier outage (optional) | **Supplier B down** (degraded health, Supplier A's hotels only), both down (503), both back up, full list again |

19 requests, each with test assertions. The price-range request first runs the live Delhi search, so it passes in any order, also on its own.

## Tests

```bash
docker compose run --rm --build test
```

This runs all tests inside Docker. It starts the stack first if needed.

| Suite | What it covers |
|---|---|
| `test/unit` | de-duplication and tie-break rules, name normalisation, supplier payload validation, workflow ids |
| `test/integration` (Redis) | Redis store and price filter, mock suppliers, activities (retryable and non-retryable failures, timeouts), HTTP API (validation, cache hit and miss, headers, health, errors) |
| `test/e2e` (whole stack) | the workflow on the real Temporal server (parallel calls, retries, one or both suppliers down, cache failure) and the system end to end over HTTP |

Without Docker, unit and integration tests run with `npm ci && npm run build && npm test`; they
need a Redis on `localhost:6379`.

## Configuration

Environment variables; Docker Compose sets them for you.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | API port |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection |
| `TEMPORAL_ADDRESS` | `localhost:7233` | Temporal server |
| `TEMPORAL_NAMESPACE` | `default` | Temporal namespace |
| `TEMPORAL_TASK_QUEUE` | `hotel-offers` | task queue shared by the API and the workers |
| `SUPPLIER_BASE_URL` | `http://localhost:3000` | where the workers and `/health` reach the suppliers |
| `SUPPLIER_TIMEOUT_MS` | `2000` | timeout of one supplier call |
| `CACHE_TTL_SECONDS` | `300` | how long a city's list stays in Redis |
| `SEARCH_TIMEOUT_MS` | `15000` | maximum duration of one search |
| `ENABLE_SUPPLIER_SIMULATION` | `true` | enables `PUT /admin/suppliers/{A\|B}` |
| `LOG_LEVEL` | `info` | log level |

## Build and deploy with Docker

The application is one Docker image that runs either the API or the worker. Redis and Temporal
use their official images.

```bash
docker compose build          # build the application image
docker compose up -d          # start Redis, Temporal, the API and two workers in the background
docker compose ps             # every service should be running; api, redis and temporal "healthy"
curl http://localhost:3000/health
docker compose logs -f api worker
docker compose down           # stop
```

**On a server:** any Linux machine with Docker. Clone the repository, run
`docker compose up -d --build`, and open port 3000. To update: `git pull && docker compose up -d --build`.

**Running the image on its own**, against an existing Redis and Temporal:

```bash
docker build --target runtime -t hotel-offer-orchestrator .

docker run -p 3000:3000 \
  -e REDIS_URL=redis://<redis-host>:6379 -e TEMPORAL_ADDRESS=<temporal-host>:7233 \
  hotel-offer-orchestrator                                    # API

docker run \
  -e REDIS_URL=redis://<redis-host>:6379 -e TEMPORAL_ADDRESS=<temporal-host>:7233 \
  -e SUPPLIER_BASE_URL=http://<api-host>:3000 \
  hotel-offer-orchestrator node dist/src/main.worker.js       # worker
```

## Project layout

```
src/
  domain/hotel.ts          best-offer selection (pure; used by the workflow)
  suppliers/               mock supplier data and routes, payload validation, outage switch
  cache/hotel-cache.ts     Redis store: price-scored sorted set, Lua price filter
  temporal/                workflow, activities, shared types
  search/hotel-search.ts   starts the workflow from the API; maps failures to HTTP errors
  api/                     Express app, routes, query validation, error handling
  main.api.ts              API entry point
  main.worker.ts           worker entry point
test/                      unit, integration, e2e
postman/                   Postman collection
Dockerfile, docker-compose.yml
DESIGN.md                  architecture, data model, decisions
```
