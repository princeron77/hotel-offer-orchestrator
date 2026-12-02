import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import type { Redis } from 'ioredis';
import { supplierRouter } from '../../src/suppliers/router';
import { RedisSupplierSimulation } from '../../src/suppliers/simulation';
import { silentLogger, testRedis } from '../helpers';

describe('mock supplier APIs', () => {
  let redis: Redis;
  let simulation: RedisSupplierSimulation;
  let app: express.Express;

  before(() => {
    redis = testRedis();
    simulation = new RedisSupplierSimulation(redis, silentLogger);
    app = express().use(supplierRouter(simulation));
  });
  afterEach(() => simulation.reset());
  after(async () => {
    await redis.quit();
  });

  it('GET /supplierA/hotels returns the whole static list', async () => {
    const res = await request(app).get('/supplierA/hotels').expect(200);
    assert.ok(Array.isArray(res.body));
    assert.ok(res.body.length > 0);
    assert.deepEqual(Object.keys(res.body[0]).sort(), ['city', 'commissionPct', 'hotelId', 'name', 'price']);
  });

  it('filters by city, case-insensitively', async () => {
    const res = await request(app).get('/supplierB/hotels?city=Delhi').expect(200);
    assert.ok(res.body.length > 0);
    assert.ok(res.body.every((h: { city: string }) => h.city === 'delhi'));
  });

  it('returns [] for a city it does not serve', async () => {
    const res = await request(app).get('/supplierA/hotels?city=goa').expect(200);
    assert.deepEqual(res.body, []);
  });

  it('A and B share hotel names in delhi, so comparison is meaningful', async () => {
    const [a, b] = await Promise.all([
      request(app).get('/supplierA/hotels?city=delhi'),
      request(app).get('/supplierB/hotels?city=delhi'),
    ]);
    const names = (list: { name: string }[]) => new Set(list.map((h) => h.name.trim().toLowerCase()));
    const shared = [...names(a.body)].filter((n) => names(b.body).has(n));
    assert.ok(shared.length >= 3, `only ${shared.length} shared names`);
  });

  it('answers 503 while switched down, and recovers when switched back up', async () => {
    await simulation.set('B', { status: 'down', latencyMs: 0 });
    const down = await request(app).get('/supplierB/hotels?city=delhi').expect(503);
    assert.equal(down.body.error, 'SUPPLIER_UNAVAILABLE');
    await request(app).get('/supplierA/hotels?city=delhi').expect(200);
    await simulation.set('B', { status: 'up', latencyMs: 0 });
    await request(app).get('/supplierB/hotels?city=delhi').expect(200);
  });

  it('adds the simulated latency', async () => {
    await simulation.set('A', { status: 'up', latencyMs: 300 });
    const started = Date.now();
    await request(app).get('/supplierA/hotels?city=delhi').expect(200);
    assert.ok(Date.now() - started >= 290);
  });
});
