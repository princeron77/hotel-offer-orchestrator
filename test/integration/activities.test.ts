import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import express from 'express';
import type { Redis } from 'ioredis';
import { ApplicationFailure } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';
import { RedisHotelStore } from '../../src/cache/hotel-cache';
import { supplierRouter } from '../../src/suppliers/router';
import { RedisSupplierSimulation } from '../../src/suppliers/simulation';
import { createActivities } from '../../src/temporal/activities';
import { FailureType } from '../../src/temporal/shared';
import { silentLogger, silentTemporalLogger, testRedis, uniqueCity } from '../helpers';

describe('activities', () => {
  let redis: Redis;
  let simulation: RedisSupplierSimulation;
  let server: Server;
  let baseUrl: string;
  /** Lets a test replace Supplier B's answer (an error, a bad payload, a slow reply). */
  let override: ((res: express.Response) => void) | null = null;

  before(async () => {
    redis = testRedis();
    simulation = new RedisSupplierSimulation(redis, silentLogger);
    const app = express();
    app.use((req, res, next) => (override && req.path === '/supplierB/hotels' ? override(res) : next()));
    app.use(supplierRouter(simulation));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    override = null;
    await simulation.set('B', 'up');
  });
  after(async () => {
    server.close();
    await redis.quit();
  });

  const activities = (timeoutMs = 1000) =>
    createActivities({ supplierBaseUrl: baseUrl, supplierTimeoutMs: timeoutMs, store: new RedisHotelStore(redis, 60) });
  const env = () => new MockActivityEnvironment({ attempt: 1 }, { logger: silentTemporalLogger });

  async function failureOf(promise: Promise<unknown>): Promise<ApplicationFailure> {
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof ApplicationFailure, `expected ApplicationFailure, got ${String(error)}`);
      return error;
    }
    assert.fail('expected the activity to fail');
  }

  it('fetchSupplierHotels returns the validated hotels of one city', async () => {
    const hotels = await env().run(activities().fetchSupplierHotels, { supplier: 'Supplier A', city: 'delhi' });
    assert.ok(hotels.length > 0);
    assert.ok(hotels.every((h) => h.city === 'delhi'));
  });

  it('a 503 is a retryable SupplierUnavailable failure', async () => {
    await simulation.set('B', 'down');
    const failure = await failureOf(env().run(activities().fetchSupplierHotels, { supplier: 'Supplier B', city: 'delhi' }));
    assert.equal(failure.type, FailureType.SupplierUnavailable);
    assert.equal(failure.nonRetryable, false);
  });

  it('a slow supplier times out as a retryable failure', async () => {
    override = (res) => void setTimeout(() => res.json([]), 600);
    const failure = await failureOf(env().run(activities(200).fetchSupplierHotels, { supplier: 'Supplier B', city: 'delhi' }));
    assert.equal(failure.type, FailureType.SupplierUnavailable);
    assert.match(failure.message, /timed out after 200 ms/);
  });

  it('a 4xx is a non-retryable SupplierRejected failure', async () => {
    override = (res) => void res.status(400).json({ error: 'bad city' });
    const failure = await failureOf(env().run(activities().fetchSupplierHotels, { supplier: 'Supplier B', city: 'delhi' }));
    assert.equal(failure.type, FailureType.SupplierRejected);
    assert.equal(failure.nonRetryable, true);
  });

  it('a payload that is not an array is a non-retryable SupplierRejected failure', async () => {
    override = (res) => void res.json({ hotels: [] });
    const failure = await failureOf(env().run(activities().fetchSupplierHotels, { supplier: 'Supplier B', city: 'delhi' }));
    assert.equal(failure.type, FailureType.SupplierRejected);
    assert.equal(failure.nonRetryable, true);
  });

  it('cacheOffers stores the list for price filtering', async () => {
    const city = uniqueCity('activity');
    const offers = [{ name: 'Holtin', price: 5340, supplier: 'Supplier B' as const, commissionPct: 20 }];
    await env().run(activities().cacheOffers, { city, offers, failedSuppliers: ['Supplier A'] });
    const found = await new RedisHotelStore(redis, 60).findByPrice(city, {});
    assert.deepEqual(found?.offers, offers);
    assert.deepEqual(found?.meta.failedSuppliers, ['Supplier A']);
  });
});
