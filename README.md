# Hotel Offer Orchestrator

Aggregates hotel offers from two suppliers, keeps the cheapest offer per hotel, and filters the
result by price inside Redis. **Temporal** orchestrates the supplier calls; **Express** serves the
API; **Redis** stores the de-duplicated list; everything runs with **Docker Compose**.

```bash
docker compose up --build
curl "http://localhost:3000/api/hotels?city=delhi"
```

| Brief requirement | Where |
|---|---|
| Two mock supplier APIs with overlapping hotels | `GET /supplierA/hotels`, `GET /supplierB/hotels` ([data](src/suppliers/data.ts)) |
| Call both suppliers in parallel, with Temporal | [`hotelOffersWorkflow`](src/temporal/workflows.ts) |
| De-duplicate by name, keep the cheaper offer | [`selectBestOffers`](src/domain/hotel.ts) |
| `GET /api/hotels?city=delhi` | [hotels router](src/api/hotels.router.ts) |
| Save the list in Redis, filter by price **inside Redis** | [Redis store](src/cache/hotel-cache.ts): sorted set + Lua script |
| `GET /api/hotels?city=delhi&minPrice=&maxPrice=` | same router |
| Containerised with Docker (build and run) | [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml), [Build and deploy](#build-and-deploy-with-docker) |
| Postman collection (overlaps, no results, supplier down) | [postman/](postman/hotel-offer-orchestrator.postman_collection.json) |
| Bonus: `/health` with the health of both suppliers | [health router](src/api/health.router.ts) |
| Bonus: logging and error handling in activities and workflows | [activities](src/temporal/activities.ts), [workflow](src/temporal/workflows.ts) |

## Architecture

```mermaid
flowchart LR
    C[Client / Postman] -->|GET /api/hotels| API
    subgraph API[API container - Express]
        H[hotels router]
        S[mock Supplier A and B]
        HL[/health/]
    end
    H -->|start workflow, wait for result| T[(Temporal server)]
    T -->|task queue hotel-offers| W[Worker x2]
    W -->|fetchSupplierHotels A and B, in parallel| S
    W -->|cacheOffers| R[(Redis)]
    H -->|price filter: Lua ZRANGE BYSCORE| R
```

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant T as Temporal
    participant W as Worker
    participant S as Suppliers A and B
    participant R as Redis
    C->>A: GET /api/hotels?city=delhi
    A->>T: start hotelOffersWorkflow (id hotel-offers:delhi)
    T->>W: workflow task
    par Supplier A
        W->>S: GET /supplierA/hotels?city=delhi
    and Supplier B
        W->>S: GET /supplierB/hotels?city=delhi
    end
    W->>W: de-duplicate by name, keep the cheaper offer
    W->>R: MULTI: sorted set (score = price) + hash + meta, one expiry
    W-->>A: offers
    A-->>C: 200 [ { name, price, supplier, commissionPct } ]
    C->>A: GET /api/hotels?city=delhi&minPrice=5000&maxPrice=9000
    A->>R: Lua: ZRANGE BYSCORE + HMGET (one atomic call)
    A-->>C: 200 (X-Data-Source: cache)
```

## Run it

Requires Docker (Docker Desktop on macOS/Windows).

```bash
docker compose up --build
```

This starts:

| Service | What | Port |
|---|---|---|
| `redis` | Redis 7.4 | internal only |
| `temporal` | Temporal dev server, with the Web UI | UI on **http://localhost:8233** |
| `api` | Express API + the two mock suppliers | **http://localhost:3000** |
| `worker` ×2 | Temporal workers (run the workflow and activities) | – |

Every service waits for what it needs to be **healthy** before it starts (Redis → Temporal →
API → workers). Check with `docker compose ps`, then:

```bash
curl http://localhost:3000/health
curl "http://localhost:3000/api/hotels?city=delhi"
```

Stop everything with `docker compose down`.

### Health checks

| What | Check | Used by |
|---|---|---|
| Redis | `redis-cli ping` | Docker healthcheck |
| Temporal | `temporal operator cluster health` | Docker healthcheck |
| API process | `GET /health/live` | Docker healthcheck (restarts the API if it hangs) |
| Suppliers A and B, Redis, Temporal | `GET /health` | you, a load balancer or monitoring; see [below](#get-health) |

## API

### `GET /api/hotels?city={city}`

Runs the workflow: calls both suppliers in parallel, de-duplicates hotels by name, keeps the
cheaper offer, saves the list in Redis, returns it sorted by price.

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
12 supplier listings become 7 hotels. Holtin: B is cheaper. Radison: A is cheaper. Taj Palace:
same price, B pays more commission. Lemon Tree is only at A, Hyatt Regency only at B.

### `GET /api/hotels?city={city}&minPrice={min}&maxPrice={max}`

Filters the saved list **inside Redis**. Either bound can be omitted; both are inclusive. If the
city is not cached yet (or the entry expired), the workflow runs first, then the filter runs in
Redis.

```bash
curl -i "http://localhost:3000/api/hotels?city=delhi&minPrice=5000&maxPrice=9000"
```
```
X-Data-Source: cache
[{"name":"Holtin","price":5340,...},{"name":"Radison","price":5900,...},{"name":"Hyatt Regency","price":8700,...}]
```

**Response headers.** The body is always exactly the brief's array, so extra context is in headers:

| Header | Meaning |
|---|---|
| `X-Data-Source` | `live` (the workflow just ran) or `cache` (answered from Redis) |
| `X-Failed-Suppliers` | present only when a supplier failed, e.g. `Supplier B`; its hotels are missing |
| `X-Request-Id` | the request's id (yours if you sent one), also in every log line |

**Errors** are JSON `{ "error": CODE, "message": "...", "requestId": "..." }`:

| Status | `error` | When |
|---|---|---|
| 400 | `INVALID_QUERY` | missing or invalid `city`; price not a non-negative number; `minPrice > maxPrice`; a parameter repeated |
| 503 | `SUPPLIERS_UNAVAILABLE` | both suppliers failed after retries |
| 503 | `CACHE_UNAVAILABLE` | a price filter was asked for but Redis is unavailable |
| 503 | `ORCHESTRATOR_UNAVAILABLE` | Temporal is unreachable |
| 504 | `SEARCH_TIMEOUT` | the search did not finish within `SEARCH_TIMEOUT_MS` (e.g. no worker running) |

A city with no hotels is not an error: `200 []`.

### Mock suppliers: `GET /supplierA/hotels`, `GET /supplierB/hotels`

Static JSON arrays in the brief's format (`hotelId, name, price, city, commissionPct`), optionally
filtered with `?city=`. Cities: `delhi` and `mumbai` (both suppliers, overlapping), `bangalore`
(A only), `goa` (B only).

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
Each supplier is probed through its real HTTP endpoint, with a 1.5 s timeout. `ok` and
`degraded` (one supplier down) answer 200; `down` (both suppliers, Redis or Temporal down)
answers 503. `GET /health/live` only says the process is up; Docker's healthcheck uses it, so a
supplier outage never restarts the API.

### Simulating a supplier outage

```bash
curl -X PUT localhost:3000/admin/suppliers/B -H 'content-type: application/json' -d '{"status":"down"}'
curl -i "localhost:3000/api/hotels?city=delhi"     # Supplier A's hotels, X-Failed-Suppliers: Supplier B
curl -X PUT localhost:3000/admin/suppliers/A -H 'content-type: application/json' -d '{"status":"down"}'
curl -i "localhost:3000/api/hotels?city=delhi"     # 503 SUPPLIERS_UNAVAILABLE
curl -X DELETE localhost:3000/admin/suppliers      # both back up
```
`{"status":"up","latencyMs":3000}` makes a supplier slow instead (it then times out after 2 s).
The switch is stored in Redis, so every API instance sees it. Disable it with
`ENABLE_SUPPLIER_SIMULATION=false`.

## Postman

Import [`postman/hotel-offer-orchestrator.postman_collection.json`](postman/hotel-offer-orchestrator.postman_collection.json)
and run the collection (Runner) in order. `baseUrl` defaults to `http://localhost:3000`.

| Folder | Requests |
|---|---|
| 1. Health | both suppliers and the dependencies up |
| 2. Mock suppliers | Supplier A and B for delhi |
| 3. Hotels | delhi with overlaps (checks each winner), price range, max only, mumbai, **city with no results**, two validation errors |
| 4. Supplier outage (optional) | **Supplier B down** → degraded health and A-only results, both down → 503, restore |

17 requests, 46 assertions. To run it from the command line instead (newman in a container,
nothing to install): `docker compose --profile test up --build`, which runs the tests first and
then the collection.

## How it works

**Workflow** ([`workflows.ts`](src/temporal/workflows.ts)). One activity per supplier, started
together and awaited with `Promise.allSettled`, so one failure never cancels the other call.

- Supplier calls: 5 s per attempt (the HTTP call itself times out at 2 s), up to **3 attempts**
  with backoff 200 ms → 400 ms.
- 5xx, 429, network errors and timeouts are retried. 4xx and unusable payloads are not: asking
  again would give the same answer.
- If a supplier still fails, the workflow continues with the other one and records the failure.
  If both fail, the workflow fails with `AllSuppliersUnavailable` → 503.
- The cache write is an activity too. If it fails, the offers are still returned (and the failure
  is logged), because the user's answer should not depend on the cache.
- Workflow code has no I/O, clock or randomness, so Temporal can replay it after a worker restart.

**De-duplication** ([`hotel.ts`](src/domain/hotel.ts)). Hotels match by name, ignoring case and
extra spaces (`"Taj Palace "` = `"taj palace"`). The cheaper offer wins. On the same price the
higher commission wins: the customer pays the same, and we earn more. If that is equal too, the
supplier name decides, so the result never depends on which supplier answered first.

**Redis** ([`hotel-cache.ts`](src/cache/hotel-cache.ts)). Per city:

| Key | Type | Content |
|---|---|---|
| `hotels:{delhi}:prices` | sorted set | member = hotel key, score = price |
| `hotels:{delhi}:offers` | hash | hotel key → offer JSON |
| `hotels:{delhi}:meta` | string | when it was fetched, which suppliers failed |

- Written in one `MULTI` with **one absolute expiry** for all three keys: 5 minutes by default,
  30 seconds when a supplier was missing, so its hotels come back soon after it recovers.
- The price filter is **one Lua script**: `ZRANGE … BYSCORE` then `HMGET`, in a single atomic
  round trip, already sorted by price.
- The `meta` key tells "not cached" (run the workflow) apart from "cached, nothing in range" (`[]`).
- The `{city}` hash tag keeps a city's keys in one slot, which a multi-key script needs on Redis
  Cluster.

**Concurrency.** The workflow ID is per city (`hotel-offers:delhi`) with the `USE_EXISTING`
conflict policy, so concurrent searches for the same city join the run in progress instead of
calling the suppliers again.

**Logging.** JSON logs (pino) from the API and the worker. Every API line has the request id.
Workflow and activity logs go through Temporal's logger, so they carry the workflow id, run id
and attempt number. Each run is also visible in the Temporal UI at http://localhost:8233.

More on the choices and trade-offs: [DESIGN.md](DESIGN.md).

## Tests

| Suite | Needs | What |
|---|---|---|
| `test/unit` | nothing | de-duplication rules (tie-breaks, spelling, Unicode, order), supplier payload validation |
| `test/integration` | Redis | Redis store (range, open bounds, miss vs empty, expiry, 1,200 hotels), mock suppliers, activities (retryable vs non-retryable failures, timeouts), HTTP API (validation, cache hit and miss, headers, health, admin) |
| `test/e2e` | the Compose stack | the real workflow on the real Temporal server with fake activities (parallel calls, retries, one or both suppliers down, cache down), and the whole system over HTTP |

```bash
docker compose run --rm --build test           # all tests; starts the stack it needs first
docker compose --profile test up --build        # all tests, then the Postman collection
npm ci && npm run build && npm test             # unit + integration only, needs a Redis on localhost:6379
```

The `test` and `postman` services belong to the `test` profile, so `docker compose up` never
starts them. They run one after the other, never together: both switch the mock suppliers
down and up, and would see each other's outages.

## Configuration

| Variable | Default | |
|---|---|---|
| `PORT` | `3000` | API port |
| `REDIS_URL` | `redis://localhost:6379` | |
| `TEMPORAL_ADDRESS` | `localhost:7233` | |
| `TEMPORAL_NAMESPACE` | `default` | |
| `TEMPORAL_TASK_QUEUE` | `hotel-offers` | |
| `SUPPLIER_BASE_URL` | `http://localhost:3000` | where the worker and `/health` reach the suppliers |
| `SUPPLIER_TIMEOUT_MS` | `2000` | per supplier HTTP call |
| `CACHE_TTL_SECONDS` | `300` | how long a city's list stays in Redis |
| `SEARCH_TIMEOUT_MS` | `15000` | upper bound for one search |
| `ENABLE_SUPPLIER_SIMULATION` | `true` | the `/admin/suppliers` outage switch |
| `LOG_LEVEL` | `info` | |

## Build and deploy with Docker

Everything ships as Docker images: one application image (it runs the API or the worker) plus the
public Redis and Temporal images. Docker Compose builds and runs the whole system:

```bash
docker compose build                          # build the application image
docker compose up -d                          # run the system in the background
docker compose ps                             # api should be "healthy"
curl http://localhost:3000/health
docker compose down                           # stop
```

To build and run the image on its own (pointing it at your own Redis and Temporal):

```bash
docker build --target runtime -t hotel-offer-orchestrator .
docker run -p 3000:3000 -e REDIS_URL=redis://<redis-host>:6379 -e TEMPORAL_ADDRESS=<temporal-host>:7233 \
  hotel-offer-orchestrator                                         # API
docker run -e REDIS_URL=redis://<redis-host>:6379 -e TEMPORAL_ADDRESS=<temporal-host>:7233 \
  -e SUPPLIER_BASE_URL=http://<api-host>:3000 hotel-offer-orchestrator node dist/src/main.worker.js   # worker
```

**On a server** (any Linux host with Docker: a VM on AWS, GCP, DigitalOcean…):

```bash
git clone https://github.com/princeron77/hotel-offer-orchestrator.git
cd hotel-offer-orchestrator
docker compose up -d --build                 # API, workers, Redis and Temporal
curl http://<host>:3000/health
```
Open port 3000 in the firewall or security group. Logs: `docker compose logs -f api worker`.
Update: `git pull && docker compose up -d --build`.

**For production**, the same image runs the API (`node dist/src/main.api.js`) and the worker
(`node dist/src/main.worker.js`), configured only through environment variables:

- Temporal: Temporal Cloud or a self-hosted cluster with a persistent database, instead of the
  in-memory dev server.
- Redis: a managed Redis (ElastiCache, Memorystore). The key layout already works on Redis Cluster.
- Run the API and the workers as separate services (ECS, Kubernetes) and scale them separately:
  the API by request rate, the workers by task-queue backlog.
- Set `ENABLE_SUPPLIER_SIMULATION=false` and point `SUPPLIER_BASE_URL` at the real suppliers.

## Project layout

```
src/
  domain/hotel.ts          best-offer selection (pure, used by the workflow)
  suppliers/               mock supplier data, router, payload validation, outage switch
  cache/hotel-cache.ts     Redis store: sorted set + hash, Lua price filter
  temporal/                workflow, activities, shared names and types
  search/hotel-search.ts   starts the workflow from the API, maps its failures to HTTP
  api/                     Express app, routers, query validation, error handling
  main.api.ts, main.worker.ts
test/unit, test/integration, test/e2e
postman/                   Postman collection
```
