import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import type { Redis } from 'ioredis';
import { createApp } from '../../src/api/app';
import { HttpError } from '../../src/api/errors';
import { HotelStore, RedisHotelStore } from '../../src/cache/hotel-cache';
import { SupplierName, selectBestOffers } from '../../src/domain/hotel';
import { HotelSearch } from '../../src/search/hotel-search';
import { SUPPLIER_CATALOG } from '../../src/suppliers/catalog';
import { RedisSupplierSimulation } from '../../src/suppliers/simulation';
import { HotelOffersResult } from '../../src/temporal/shared';
import { silentLogger, testRedis } from '../helpers';

/**
 * Stands in for the Temporal workflow: same selection logic and the same cache write, without a
 * Temporal server. The real workflow is covered by the e2e tests in Docker Compose.
 */
class FakeSearch implements HotelSearch {
  calls: string[] = [];
  failedSuppliers: SupplierName[] = [];
  error: Error | null = null;
  cacheWorks = true;
  constructor(private readonly store: HotelStore) {}

  async search(city: string): Promise<HotelOffersResult> {
    this.calls.push(city);
    if (this.error) throw this.error;
    const listings = SUPPLIER_CATALOG.filter((s) => !this.failedSuppliers.includes(s.name)).map((s) => ({
      supplier: s.name,
      hotels: s.inventory.filter((h) => h.city === city),
    }));
    const offers = selectBestOffers(listings);
    if (this.cacheWorks) await this.store.save(city, offers, { fetchedAt: new Date().toISOString(), failedSuppliers: this.failedSuppliers });
    return { city, offers, failedSuppliers: this.failedSuppliers, cached: this.cacheWorks };
  }
}

describe('HTTP API', () => {
  let redis: Redis;
  let store: RedisHotelStore;
  let search: FakeSearch;
  let simulation: RedisSupplierSimulation;
  let server: Server;
  let temporalUp = true;

  before(async () => {
    redis = testRedis();
    store = new RedisHotelStore(redis, 60);
    simulation = new RedisSupplierSimulation(redis, silentLogger);
    search = new FakeSearch(store);
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const app = createApp({
      logger: silentLogger,
      search,
      store,
      simulation,
      enableSupplierSimulation: true,
      health: {
        supplierBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        timeoutMs: 1000,
        pingRedis: () => redis.ping(),
        pingTemporal: async () => {
          if (!temporalUp) throw new Error('connection refused');
        },
      },
    });
    server.on('request', app);
  });
  beforeEach(async () => {
    search.calls = [];
    search.failedSuppliers = [];
    search.error = null;
    search.cacheWorks = true;
    temporalUp = true;
    // Each run must start cold for the cities these tests use.
    await redis.del(...['delhi', 'mumbai', 'atlantis'].flatMap((c) => Object.values(RedisHotelStore.keys(c))));
  });
  afterEach(() => simulation.reset());
  after(async () => {
    server.close();
    await redis.quit();
  });

  describe('GET /api/hotels?city=', () => {
    it('returns the deduplicated best offers in the brief format', async () => {
      const res = await request(server).get('/api/hotels?city=delhi').expect(200);
      assert.equal(res.headers['x-data-source'], 'live');
      assert.equal(res.headers['x-failed-suppliers'], undefined);
      assert.equal(res.body.length, 7);
      assert.deepEqual(res.body[2], { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 });
      assert.deepEqual(res.body[3], { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 });
      for (const offer of res.body) assert.deepEqual(Object.keys(offer), ['name', 'price', 'supplier', 'commissionPct']);
    });

    it('normalises the city (case and spaces)', async () => {
      await request(server).get('/api/hotels?city=%20DeLhI%20').expect(200);
      assert.deepEqual(search.calls, ['delhi']);
    });

    it('returns [] for a city with no hotels', async () => {
      const res = await request(server).get('/api/hotels?city=atlantis').expect(200);
      assert.deepEqual(res.body, []);
    });

    it('names a failed supplier in X-Failed-Suppliers', async () => {
      search.failedSuppliers = ['Supplier B'];
      const res = await request(server).get('/api/hotels?city=delhi').expect(200);
      assert.equal(res.headers['x-failed-suppliers'], 'Supplier B');
      assert.ok(res.body.every((o: { supplier: string }) => o.supplier === 'Supplier A'));
    });

    it('passes search errors through with their status and code', async () => {
      search.error = new HttpError(503, 'SUPPLIERS_UNAVAILABLE', 'No hotel supplier is available');
      const res = await request(server).get('/api/hotels?city=delhi').expect(503);
      assert.equal(res.body.error, 'SUPPLIERS_UNAVAILABLE');
      assert.ok(res.body.requestId);
    });

    for (const [query, why] of [
      ['', 'missing city'],
      ['city=', 'empty city'],
      ['city=del{hi}', 'braces (would break the Redis hash tag)'],
      ['city=delhi&city=mumbai', 'repeated city'],
      ['city=delhi&minPrice=abc', 'non-numeric price'],
      ['city=delhi&minPrice=-5', 'negative price'],
      ['city=delhi&minPrice=1e3', 'exponent notation'],
      ['city=delhi&minPrice=6000&maxPrice=5000', 'min > max'],
      ['city=delhi&maxPrice=1&maxPrice=2', 'repeated maxPrice'],
    ]) {
      it(`answers 400 INVALID_QUERY for ${why}`, async () => {
        const res = await request(server).get(`/api/hotels?${query}`).expect(400);
        assert.equal(res.body.error, 'INVALID_QUERY');
        assert.deepEqual(search.calls, []);
      });
    }
  });

  describe('GET /api/hotels?city=&minPrice=&maxPrice=', () => {
    it('on a cache miss runs the search once, then filters in Redis', async () => {
      const res = await request(server).get('/api/hotels?city=delhi&minPrice=5000&maxPrice=9000').expect(200);
      assert.equal(res.headers['x-data-source'], 'live');
      assert.deepEqual(search.calls, ['delhi']);
      assert.deepEqual(res.body.map((o: { name: string }) => o.name), ['Holtin', 'Radison', 'Hyatt Regency']);
    });

    it('on a cache hit answers from Redis without searching', async () => {
      await request(server).get('/api/hotels?city=delhi').expect(200);
      search.calls = [];
      const res = await request(server).get('/api/hotels?city=delhi&minPrice=9000').expect(200);
      assert.equal(res.headers['x-data-source'], 'cache');
      assert.deepEqual(search.calls, []);
      assert.deepEqual(res.body.map((o: { price: number }) => o.price), [9800, 10950]);
    });

    it('accepts only maxPrice, with inclusive bounds', async () => {
      const res = await request(server).get('/api/hotels?city=delhi&maxPrice=4100').expect(200);
      assert.deepEqual(res.body.map((o: { price: number }) => o.price), [3400, 4100]);
    });

    it('returns [] when nothing is in range', async () => {
      const res = await request(server).get('/api/hotels?city=delhi&minPrice=1&maxPrice=2').expect(200);
      assert.deepEqual(res.body, []);
    });

    it('keeps reporting the failed supplier on cache hits', async () => {
      search.failedSuppliers = ['Supplier A'];
      await request(server).get('/api/hotels?city=delhi').expect(200);
      const res = await request(server).get('/api/hotels?city=delhi&minPrice=0').expect(200);
      assert.equal(res.headers['x-data-source'], 'cache');
      assert.equal(res.headers['x-failed-suppliers'], 'Supplier A');
    });

    it('answers 503 CACHE_UNAVAILABLE when the list could not be cached', async () => {
      search.cacheWorks = false;
      const res = await request(server).get('/api/hotels?city=mumbai&minPrice=1').expect(503);
      assert.equal(res.body.error, 'CACHE_UNAVAILABLE');
    });
  });

  describe('GET /health', () => {
    it('is ok with both suppliers and all dependencies up', async () => {
      const res = await request(server).get('/health').expect(200);
      assert.equal(res.body.status, 'ok');
      assert.equal(res.body.suppliers['Supplier A'].status, 'up');
      assert.equal(res.body.suppliers['Supplier B'].status, 'up');
      assert.equal(res.body.dependencies.redis.status, 'up');
      assert.equal(res.body.dependencies.temporal.status, 'up');
    });

    it('is degraded (still 200) with one supplier down', async () => {
      await simulation.set('B', { status: 'down', latencyMs: 0 });
      const res = await request(server).get('/health').expect(200);
      assert.equal(res.body.status, 'degraded');
      assert.equal(res.body.suppliers['Supplier B'].status, 'down');
      assert.equal(res.body.suppliers['Supplier B'].error, 'HTTP 503');
    });

    it('is down (503) with both suppliers down', async () => {
      await simulation.set('A', { status: 'down', latencyMs: 0 });
      await simulation.set('B', { status: 'down', latencyMs: 0 });
      const res = await request(server).get('/health').expect(503);
      assert.equal(res.body.status, 'down');
    });

    it('is down (503) when Temporal is unreachable', async () => {
      temporalUp = false;
      const res = await request(server).get('/health').expect(503);
      assert.equal(res.body.dependencies.temporal.status, 'down');
    });

    it('reports a slow supplier as down after the probe timeout', async () => {
      await simulation.set('A', { status: 'up', latencyMs: 1500 });
      const res = await request(server).get('/health').expect(200);
      assert.equal(res.body.status, 'degraded');
      assert.match(res.body.suppliers['Supplier A'].error, /no answer within|aborted/);
    });

    it('GET /health/live does not depend on anything', async () => {
      temporalUp = false;
      await request(server).get('/health/live').expect(200, { status: 'ok' });
    });
  });

  describe('admin and plumbing', () => {
    it('PUT /admin/suppliers/:code validates its input', async () => {
      await request(server).put('/admin/suppliers/C').send({ status: 'down' }).expect(404);
      await request(server).put('/admin/suppliers/B').send({ status: 'sideways' }).expect(400);
      await request(server).put('/admin/suppliers/B').send({ status: 'down', latencyMs: -1 }).expect(400);
      await request(server).put('/admin/suppliers/B').set('content-type', 'application/json').send('{bad').expect(400);
      const res = await request(server).put('/admin/suppliers/b').send({ status: 'down' }).expect(200);
      assert.deepEqual(res.body, { supplier: 'Supplier B', code: 'B', status: 'down', latencyMs: 0 });
    });

    it('answers 413 PAYLOAD_TOO_LARGE for an oversized body, not 500', async () => {
      const res = await request(server).put('/admin/suppliers/B').send({ status: 'down', pad: 'x'.repeat(20_000) }).expect(413);
      assert.equal(res.body.error, 'PAYLOAD_TOO_LARGE');
    });

    it('does not leak the cause of a 5xx to the client', async () => {
      search.error = new HttpError(503, 'ORCHESTRATOR_UNAVAILABLE', 'The search service is unavailable', new Error('connect ECONNREFUSED 10.0.0.7:7233'));
      const res = await request(server).get('/api/hotels?city=delhi').expect(503);
      assert.doesNotMatch(JSON.stringify(res.body), /ECONNREFUSED|10\.0\.0\.7/);
    });

    it('unknown routes answer 404 in the error format', async () => {
      const res = await request(server).get('/nope').expect(404);
      assert.equal(res.body.error, 'NOT_FOUND');
    });

    it('echoes a valid X-Request-Id and generates one otherwise', async () => {
      const echoed = await request(server).get('/health/live').set('X-Request-Id', 'abc-123');
      assert.equal(echoed.headers['x-request-id'], 'abc-123');
      const generated = await request(server).get('/health/live').set('X-Request-Id', 'bad id with spaces');
      assert.match(generated.headers['x-request-id'] ?? '', /^[0-9a-f-]{36}$/);
    });
  });
});
