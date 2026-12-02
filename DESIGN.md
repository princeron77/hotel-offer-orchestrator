# Design notes

Decisions that were not fixed by the brief, why I made them, and what I would change at scale.

## Choices the brief left open

**What counts as the same hotel.** The brief says "by name". Supplier data is messy, so names are
compared after Unicode NFKC normalisation, trimming, collapsing spaces and lower-casing. The
response shows the winning supplier's spelling with whitespace tidied. Matching by name alone can
merge two different hotels with the same name in one city; a real system would match on a
canonical hotel id or on name plus address and coordinates.

**Ties.** Equal price → higher `commissionPct` wins (same cost to the customer, more revenue).
Equal again → supplier name. A deterministic rule matters: without it the answer would depend on
which supplier responded first.

**Partial failure.** One supplier down still returns the other supplier's hotels, because a
partial list now is more useful than an error. The response body has to stay exactly the brief's
array, so the gap is reported in the `X-Failed-Suppliers` header and in `/health`. Both down is
a 503: an empty list would wrongly say "no hotels in this city".

**When the cache is used.** `GET /api/hotels?city=` always runs the workflow (fresh prices, and it
refreshes the cache). A price-filtered request reads Redis and only runs the workflow on a miss.
The TTL (5 minutes by default) bounds how stale a filtered answer can be. A partial result
(one supplier failed) is kept for only 30 seconds, so the missing hotels return soon after the
supplier recovers. Prices from the mock
suppliers never change, so this is a trade-off to tune with real data.

## Why it is built this way

**Filtering inside Redis.** A sorted set scored by price makes a range query `O(log n + m)`, and
ZRANGE returns members in price order, so no sorting in Node. The Lua script does the range query
and the hash lookups in one round trip and atomically, so a reader never sees a list half
replaced by a concurrent write. A separate `meta` key distinguishes "not cached" from "cached but
empty", which the sorted set alone cannot (Redis deletes empty sets).

**One expiry for the whole entry.** The three keys get the same absolute expiry (`PEXPIREAT` /
`PXAT`) in the same `MULTI`. Redis evaluates expiry against one frozen clock during a script, so
the script sees all three keys or none.

**Retries in the workflow, classification in the activity.** The activity only decides whether a
failure is retryable (by failure type). The retry policy lives in one place, in the workflow,
where it can be read next to the timeouts. Three attempts with a short backoff ride out a blip
without making the user wait long for a supplier that is really down.

**Request coalescing.** The workflow ID is per city with `USE_EXISTING`: ten simultaneous requests
for Delhi run one workflow and share its result. The cost: a request that arrives just after a
run started gets that run's result rather than starting a new one, which is fine for data that
is cached for minutes anyway.

**Mock suppliers inside the API.** The brief asks for them "within your service". The worker still
calls them over HTTP, like real suppliers, so timeouts, 5xx and bad payloads go through the real
code path. The outage switch is in Redis so every API replica agrees on it.

**Two workers.** Compose runs two worker replicas to show that the work is distributed through
the task queue, not tied to one process.

## What I would do next

- Per-supplier circuit breaker, so a supplier that is down is skipped immediately instead of being
  retried for every city.
- Serve the unfiltered endpoint from the cache too (stale-while-revalidate), with the workflow
  refreshing it in the background.
- Hotel identity by canonical id instead of name.
- Metrics (supplier latency and error rate, cache hit ratio, workflow duration) and tracing across
  API → Temporal → activities, via the Temporal OpenTelemetry interceptors.
- Authentication on the API, and the admin switch removed outside test environments.

## At 10× and 100×

- **More suppliers:** the workflow already fans out over a list; `SUPPLIERS` becomes configuration
  and the selection logic does not change.
- **More traffic:** the API is stateless and scales horizontally; the workers scale with the task
  queue backlog. Coalescing keeps supplier load proportional to distinct cities, not to requests.
- **Bigger cities:** the Lua script reads in batches of 500, so large result sets stay within
  Lua's limits; pagination (`LIMIT offset count` on the range) would be the next step.
- **Redis Cluster:** the `{city}` hash tag keeps each city's keys in one slot, so the script works
  unchanged.
