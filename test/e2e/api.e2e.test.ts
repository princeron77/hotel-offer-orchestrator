/**
 * The whole stack as a client sees it: API -> Temporal -> worker -> mock suppliers -> Redis.
 * Runs inside Docker Compose (the `test` service) against http://api:3000.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { RedisHotelStore } from '../../src/cache/hotel-cache';

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const APP_REDIS_URL = process.env.E2E_REDIS_URL ?? 'redis://localhost:6379';

const DELHI = [
  { name: 'Ibis Aerocity', price: 3400, supplier: 'Supplier A', commissionPct: 8 },
  { name: 'Lemon Tree', price: 4100, supplier: 'Supplier A', commissionPct: 9 },
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
  { name: 'Hyatt Regency', price: 8700, supplier: 'Supplier B', commissionPct: 18 },
  { name: 'Taj Palace', price: 9800, supplier: 'Supplier B', commissionPct: 14 },
  { name: 'The Leela', price: 10950, supplier: 'Supplier B', commissionPct: 12 },
];

interface Offer {
  name: string;
  price: number;
  supplier: string;
  commissionPct: number;
}
interface ErrorBody {
  error: string;
  message: string;
}
interface HealthBody {
  status: string;
  suppliers: Record<string, { status: string }>;
  dependencies: Record<string, { status: string }>;
}

async function get<T = Offer[]>(path: string): Promise<{ status: number; headers: Headers; body: T }> {
  const response = await fetch(`${BASE}${path}`);
  return { status: response.status, headers: response.headers, body: (await response.json()) as T };
}

async function setSupplier(code: 'A' | 'B', status: 'up' | 'down'): Promise<void> {
  const response = await fetch(`${BASE}/admin/suppliers/${code}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  assert.equal(response.status, 200);
}

describe('end to end (Docker Compose stack)', () => {
  let redis: Redis;

  before(async () => {
    redis = new Redis(APP_REDIS_URL);
    // The worker bundles its workflows on start; wait until a search goes through.
    for (let i = 0; ; i++) {
      const res = await fetch(`${BASE}/api/hotels?city=delhi`).catch(() => null);
      if (res?.status === 200) break;
      if (i >= 60) throw new Error(`stack not ready: last status ${res?.status}`);
      await sleep(1000);
    }
  });
  beforeEach(async () => {
    await setSupplier('A', 'up');
    await setSupplier('B', 'up');
    await redis.del(...['delhi', 'goa'].flatMap((c) => Object.values(RedisHotelStore.keys(c))));
  });
  after(async () => {
    await setSupplier('A', 'up');
    await setSupplier('B', 'up');
    await redis.quit();
  });

  it('GET /api/hotels?city=delhi returns the best offer per hotel', async () => {
    const res = await get('/api/hotels?city=delhi');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers.get('x-data-source'), 'live');
    assert.deepEqual(res.body, DELHI);
  });

  it('saves the deduplicated list in Redis as a price-scored sorted set', async () => {
    await get('/api/hotels?city=delhi');
    const keys = RedisHotelStore.keys('delhi');
    const members = await redis.zrange(keys.prices, 0, -1, 'WITHSCORES');
    assert.equal(members.length, DELHI.length * 2);
    assert.deepEqual(members.slice(0, 2), ['ibis aerocity', '3400']);
    assert.ok((await redis.pttl(keys.meta)) > 0);
  });

  it('filters by price range inside Redis', async () => {
    await get('/api/hotels?city=delhi');
    const res = await get('/api/hotels?city=delhi&minPrice=5000&maxPrice=9000');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers.get('x-data-source'), 'cache');
    assert.deepEqual(res.body, DELHI.filter((o) => o.price >= 5000 && o.price <= 9000));
  });

  it('a price filter on a cold cache runs the workflow first', async () => {
    const res = await get('/api/hotels?city=delhi&maxPrice=4100');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers.get('x-data-source'), 'live');
    assert.deepEqual(res.body.map((o) => o.name), ['Ibis Aerocity', 'Lemon Tree']);
  });

  it('a city with no hotels returns []', async () => {
    const res = await get('/api/hotels?city=atlantis');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, []);
  });

  it('a city only one supplier serves returns that supplier\'s hotels', async () => {
    const res = await get('/api/hotels?city=goa');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.length > 0);
    assert.ok(res.body.every((o) => o.supplier === 'Supplier B'));
    assert.equal(res.headers.get('x-failed-suppliers'), null);
  });

  it('with Supplier B down, returns Supplier A\'s hotels and says so', async () => {
    await setSupplier('B', 'down');
    const res = await get('/api/hotels?city=delhi');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.headers.get('x-failed-suppliers'), 'Supplier B');
    assert.ok(res.body.length > 0);
    assert.ok(res.body.every((o) => o.supplier === 'Supplier A'));
    const health = await get<HealthBody>('/health');
    assert.equal(health.status, 200, JSON.stringify(health.body));
    assert.equal(health.body.status, 'degraded');
    assert.equal(health.body.suppliers['Supplier B'].status, 'down');
  });

  it('with both suppliers down, answers 503 SUPPLIERS_UNAVAILABLE', async () => {
    await setSupplier('A', 'down');
    await setSupplier('B', 'down');
    const res = await get<ErrorBody>('/api/hotels?city=delhi');
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.error, 'SUPPLIERS_UNAVAILABLE');
  });

  it('concurrent searches for one city all get the same answer', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => get('/api/hotels?city=delhi')));
    for (const res of results) {
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body, DELHI);
    }
  });

  it('GET /health reports both suppliers and the dependencies', async () => {
    const res = await get<HealthBody>('/health');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, 'ok');
    assert.deepEqual(Object.keys(res.body.suppliers), ['Supplier A', 'Supplier B']);
    assert.equal(res.body.dependencies.redis.status, 'up');
    assert.equal(res.body.dependencies.temporal.status, 'up');
  });
});
