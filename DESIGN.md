# Design

How the Hotel Offer Orchestrator is built and why. For setup and the API reference, see the
[README](README.md).

## 1. Goals

- Return the best-priced offer per hotel for a city, from two suppliers that list overlapping
  hotels.
- Orchestrate the supplier calls with Temporal: in parallel, with retries, and tolerant of one
  supplier failing.
- Save the de-duplicated list in Redis and answer price-range queries from Redis.
- Keep the response exactly in the brief's format.

## 2. High-level architecture

```mermaid
flowchart LR
    Client[Client / Postman]

    subgraph APIc[API container]
        Hotels[Hotels API<br/>/api/hotels]
        Mocks[Mock suppliers<br/>/supplierA, /supplierB]
        Health[/health/]
    end

    Temporal[(Temporal server)]

    subgraph Workers[Worker containers x2]
        WF[hotelOffersWorkflow]
        Act[Activities<br/>fetchSupplierHotels<br/>cacheOffers]
    end

    Redis[(Redis)]

    Client -->|GET /api/hotels| Hotels
    Hotels -->|start workflow,<br/>wait for result| Temporal
    Temporal <-->|task queue<br/>hotel-offers| WF
    WF --> Act
    Act -->|HTTP, in parallel| Mocks
    Act -->|save list| Redis
    Hotels -->|price filter<br/>Lua script| Redis
    Health -.->|probe| Mocks
    Health -.->|ping| Redis
    Health -.->|health check| Temporal
```

| Component | Responsibility |
|---|---|
| **API** (Express) | Validates requests, starts the workflow and waits for its result, runs price filters in Redis, serves `/health`. Also hosts the two mock suppliers, as the brief asks ("within your service"). |
| **Temporal server** | Durable orchestration: schedules the workflow and activity tasks, applies timeouts and retries, keeps the history. |
| **Workers** | Run the workflow and the activities. Two replicas share the task queue. |
| **Redis** | Holds the de-duplicated list per city, shaped for price-range queries. Also holds the outage switch for the mock suppliers. |

The API and the workers are the same Docker image with different commands, so they are deployed
and scaled independently.

## 3. Request flows

### 3.1 Search: `GET /api/hotels?city=delhi`

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant T as Temporal
    participant W as Worker
    participant S as Suppliers A, B
    participant R as Redis

    C->>A: GET /api/hotels?city=delhi
    A->>A: validate and normalise city
    A->>T: start hotelOffersWorkflow<br/>id hotel-offers:delhi (USE_EXISTING)
    T->>W: workflow task
    par
        W->>S: fetchSupplierHotels(A): GET /supplierA/hotels?city=delhi
    and
        W->>S: fetchSupplierHotels(B): GET /supplierB/hotels?city=delhi
    end
    W->>W: selectBestOffers: de-duplicate by name, keep the best offer
    W->>R: cacheOffers: one MULTI (sorted set + hash + meta, one expiry)
    W-->>T: result
    T-->>A: offers, failed suppliers
    A-->>C: 200 [ {name, price, supplier, commissionPct} ]<br/>X-Data-Source: live
```

### 3.2 Price filter: `GET /api/hotels?city=delhi&minPrice=5000&maxPrice=9000`

```mermaid
flowchart TD
    Q[Request with minPrice / maxPrice] --> V{Valid query?}
    V -- no --> E400[400 INVALID_QUERY]
    V -- yes --> L[Lua script in Redis:<br/>meta exists?]
    L -- yes --> R1[ZRANGE BYSCORE min max<br/>+ HMGET offers]
    R1 --> OK1[200 offers in range<br/>X-Data-Source: cache]
    L -- no: never searched or expired --> WF[Run the workflow<br/>it saves the list]
    WF --> R2[Same Lua script]
    R2 --> OK2[200 offers in range<br/>X-Data-Source: live]
```

### 3.3 Supplier failure

| Situation | Behaviour | Response |
|---|---|---|
| Supplier answers 5xx, 429, times out or is unreachable | retried up to 3 attempts (backoff 200 ms, 400 ms) | if it recovers: normal result |
| Supplier still failing after 3 attempts | the workflow continues with the other supplier | `200`, that supplier's hotels only, `X-Failed-Suppliers` header |
| Supplier answers 4xx or a payload that is not an array | not retried: asking again gives the same answer | as above |
| Both suppliers fail | the workflow fails with `AllSuppliersUnavailable` | `503 SUPPLIERS_UNAVAILABLE` |
| Redis fails while saving | the offers are still returned; the failure is logged | `200` (a later price filter answers `503 CACHE_UNAVAILABLE`) |

## 4. Data model

There is no relational database: the suppliers are the source of truth, and Redis holds a
derived, expiring copy of each city's de-duplicated list.

### 4.1 Entities

```mermaid
erDiagram
    SUPPLIER ||--o{ SUPPLIER_HOTEL : lists
    SUPPLIER_HOTEL }o--|| HOTEL_OFFER : "selected as best offer (by name)"
    CITY_LIST ||--o{ HOTEL_OFFER : contains

    SUPPLIER {
        string name "Supplier A | Supplier B"
        string code "A | B"
        string path "/supplierA/hotels"
    }
    SUPPLIER_HOTEL {
        string hotelId "a1, b1, ..."
        string name
        number price "0 or more"
        string city "lower case"
        number commissionPct "0 to 100"
    }
    HOTEL_OFFER {
        string name "display name of the winning listing"
        number price
        string supplier "Supplier A | Supplier B"
        number commissionPct
    }
    CITY_LIST {
        string city
        string fetchedAt "ISO timestamp"
        string failedSuppliers "suppliers missing from the list"
    }
```

- **SupplierHotel**: what a supplier returns (the brief's supplier format). Validated entry by
  entry: an invalid entry, or one for another city, is dropped and counted rather than failing
  the whole response.
- **HotelOffer**: one element of the API response (the brief's response format).
- **CityList**: the de-duplicated list for one city, as stored in Redis.

### 4.2 Redis schema

| Key | Type | Content | Expiry |
|---|---|---|---|
| `hotels:{city}:prices` | sorted set | member = hotel key, score = price | 300 s (30 s if a supplier was missing) |
| `hotels:{city}:offers` | hash | field = hotel key, value = `HotelOffer` JSON | same moment as `prices` |
| `hotels:{city}:meta` | string | `{ "fetchedAt": "...", "failedSuppliers": [] }` | same moment as `prices` |
| `supplier-down:{A\|B}` | string | present while that mock supplier is switched down | none |

The **hotel key** is the normalised name (see 6.2), e.g. `taj palace`. Example for Delhi:

```
ZRANGE hotels:{delhi}:prices 0 -1 WITHSCORES
  ibis aerocity 3400 · lemon tree 4100 · holtin 5340 · radison 5900 · ...
HGET hotels:{delhi}:offers holtin
  {"name":"Holtin","price":5340,"supplier":"Supplier B","commissionPct":20}
```

**Write** (activity `cacheOffers`): one `MULTI` deletes the old entry, writes the hash and the
sorted set, and sets the same absolute expiry (`PEXPIREAT` / `PXAT`) on all three keys.

**Read** (price filter): one Lua script, so the read is atomic and takes one round trip:

```lua
local meta = redis.call('GET', KEYS[3])                                  -- hotels:{city}:meta
if not meta then return false end                                        -- not cached -> miss
local ids = redis.call('ZRANGE', KEYS[1], ARGV[1], ARGV[2], 'BYSCORE')   -- min, max
-- then HMGET hotels:{city}:offers in batches of 500; returns { meta, offer, offer, ... }
```

## 5. Temporal design

### 5.1 Workflow `hotelOffersWorkflow({ city })`

1. Start `fetchSupplierHotels` for Supplier A and Supplier B at the same time and wait for both
   with `Promise.allSettled`, so a failure of one never cancels the other.
2. Record which suppliers failed. If none answered, fail with `AllSuppliersUnavailable`.
3. `selectBestOffers` over the successful listings.
4. `cacheOffers`. If it fails, return the offers anyway with `cached: false`.
5. Return `{ city, offers, failedSuppliers, cached }`.

Workflow code does no I/O and uses no clock or randomness: Temporal may replay it from its
history, for example after a worker restart, and must get the same decisions.

### 5.2 Activities, timeouts and retries

| Activity | Does | Timeout | Retries |
|---|---|---|---|
| `fetchSupplierHotels` | HTTP GET to one supplier (2 s request timeout), validates the payload | 5 s per attempt | 3 attempts, 200 ms → 400 ms backoff; `SupplierRejected` not retried |
| `cacheOffers` | saves the list in Redis | 3 s per attempt | 3 attempts, 100 ms initial backoff |
| whole workflow | – | 15 s (`workflowExecutionTimeout`) | – |

The activity only classifies failures; the retry policy is declared once, in the workflow, next
to the timeouts.

| Failure type | Raised for | Retried |
|---|---|---|
| `SupplierUnavailable` | 5xx, 429, network error, timeout | yes |
| `SupplierRejected` | 4xx, invalid JSON, payload not an array | no |
| `AllSuppliersUnavailable` | raised by the workflow when both suppliers failed | no (fails the workflow) |

### 5.3 Workflow id and concurrent requests

The workflow id is `hotel-offers:{city}`, started with the `USE_EXISTING` conflict policy. If a
search for a city is already running, a new request for the same city attaches to that run and
gets its result instead of calling the suppliers again. The city is used unchanged in the id, so
two different cities can never share a run.

## 6. Decisions and trade-offs

### 6.1 Redis sorted set + Lua for the price filter
**Why:** the brief asks for the filtering to happen inside Redis. A sorted set scored by price
answers a range in O(log n + m) and returns it already ordered by price. The Lua script combines
the range query with the hash lookup in one atomic call, so a reader never sees a list that is
half replaced by a concurrent write.
**Alternative:** store the list as one JSON string and filter in Node, which would not meet the
brief; or RediSearch, which needs a Redis module.

### 6.2 Matching hotels by name
**Why:** the brief de-duplicates by name. Names are compared after Unicode normalisation (NFKC),
trimming, collapsing spaces and lower-casing, so `"Taj Palace "` and `"taj palace"` are the same
hotel. The response shows the winning supplier's spelling.
**Trade-off:** two different hotels with the same name in one city would be merged. A production
system would match on a canonical hotel id, or on name plus address.

### 6.3 Tie-break on equal price
**Why:** the brief does not say. The higher `commissionPct` wins (the customer pays the same, the
business earns more); if that is equal too, the supplier name decides. The result never depends
on which supplier answered first.

### 6.4 One supplier down still returns results
**Why:** a partial list now is more useful than an error. The body must stay in the brief's
format, so the missing supplier is named in the `X-Failed-Suppliers` header and shown by
`/health`. Both down is a `503`, because an empty list would wrongly mean "no hotels here".

### 6.5 Cache lifetime
**Why:** an unfiltered search always runs the workflow (fresh prices, and it refreshes Redis); a
filtered search reads Redis and runs the workflow only on a miss. The list lives 5 minutes; a
list missing a supplier lives only 30 seconds, so that supplier's hotels reappear soon after it
recovers. A separate `meta` key tells "not cached" apart from "cached, nothing in this range"
(Redis deletes empty sorted sets, so the set alone cannot).

### 6.6 Mock suppliers inside the API, called over HTTP
**Why:** the brief asks for them inside the service. The workers still call them over HTTP like
real suppliers, so timeouts, errors and invalid payloads go through the real code path. The
outage switch is stored in Redis so every API instance agrees on it.

### 6.7 Temporal dev server in Docker Compose
**Why:** one container, no database to set up, and it includes the Web UI. It keeps its state in
memory, which is fine for this assignment. Production would use Temporal Cloud or a Temporal
cluster with persistent storage; only `TEMPORAL_ADDRESS` changes.

## 7. Errors, logging and health

- **Errors:** every API error is `{ error, message, requestId }` with a stable code (see the
  README). Internal details (stack traces, hostnames) are logged, never returned.
- **Logging:** JSON logs (pino). Each API request logs one line with its request id. Workflow and
  activity logs go through Temporal's logger, so each line carries the workflow id, run id and
  attempt number; supplier calls log their duration and hotel count, failures their reason.
- **Health:** `/health` probes both suppliers over HTTP plus Redis and Temporal (`ok`,
  `degraded`, `down`). Docker healthchecks cover Redis, Temporal and the API process, and each
  service starts only once its dependencies are healthy.

## 8. Scaling and next steps

- **More traffic:** the API is stateless and scales horizontally; workers scale with the task
  queue backlog. Concurrent searches for the same city share one workflow run, so supplier load
  grows with the number of distinct cities, not the number of requests.
- **More suppliers:** the workflow already loops over the supplier list; adding one is a catalog
  entry.
- **Redis Cluster:** the `{city}` hash tag puts a city's keys in one slot, which the multi-key
  Lua script requires; it works unchanged.
- **Next:** a per-supplier circuit breaker, serving unfiltered searches from the cache while
  refreshing in the background, matching hotels by a canonical id, metrics and tracing, and
  authentication on the API.
