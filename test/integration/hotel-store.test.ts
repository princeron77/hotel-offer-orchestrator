import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { RedisHotelStore } from '../../src/cache/hotel-cache';
import { HotelOffer } from '../../src/domain/hotel';
import { testRedis, uniqueCity } from '../helpers';

const offers: HotelOffer[] = [
  { name: 'Ibis Aerocity', price: 3400, supplier: 'Supplier A', commissionPct: 8 },
  { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
  { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
  { name: 'Taj Palace', price: 9800, supplier: 'Supplier B', commissionPct: 14 },
];
const meta = { fetchedAt: '2026-12-02T10:00:00.000Z', failedSuppliers: [] };

describe('RedisHotelStore', () => {
  let redis: Redis;
  let store: RedisHotelStore;

  before(() => {
    redis = testRedis();
    store = new RedisHotelStore(redis, 60);
  });
  after(async () => {
    await redis.quit();
  });

  it('returns null for a city that was never cached', async () => {
    assert.equal(await store.findByPrice(uniqueCity('never'), {}), null);
  });

  it('round-trips the list in price order when no range is given', async () => {
    const city = uniqueCity('all');
    await store.save(city, offers, meta);
    const found = await store.findByPrice(city, {});
    assert.deepEqual(found, { offers, meta });
  });

  it('filters by price inside Redis, bounds inclusive', async () => {
    const city = uniqueCity('range');
    await store.save(city, offers, meta);
    const found = await store.findByPrice(city, { min: 5340, max: 5900 });
    assert.deepEqual(found?.offers.map((o) => o.name), ['Holtin', 'Radison']);
  });

  it('supports an open-ended range on either side', async () => {
    const city = uniqueCity('open');
    await store.save(city, offers, meta);
    assert.deepEqual((await store.findByPrice(city, { min: 9000 }))?.offers.map((o) => o.name), ['Taj Palace']);
    assert.deepEqual((await store.findByPrice(city, { max: 3400 }))?.offers.map((o) => o.name), ['Ibis Aerocity']);
  });

  it('distinguishes "cached but nothing in range" ([]) from "not cached" (null)', async () => {
    const city = uniqueCity('empty-range');
    await store.save(city, offers, meta);
    assert.deepEqual(await store.findByPrice(city, { min: 1, max: 2 }), { offers: [], meta });
  });

  it('caches an empty list for a city with no hotels (a hit, not a miss)', async () => {
    const city = uniqueCity('no-hotels');
    await store.save(city, [], meta);
    assert.deepEqual(await store.findByPrice(city, {}), { offers: [], meta });
  });

  it('replaces the previous list completely on save', async () => {
    const city = uniqueCity('replace');
    await store.save(city, offers, meta);
    const fresh: HotelOffer[] = [{ name: 'Holtin', price: 4999, supplier: 'Supplier A', commissionPct: 11 }];
    await store.save(city, fresh, { ...meta, failedSuppliers: ['Supplier B'] });
    const found = await store.findByPrice(city, {});
    assert.deepEqual(found?.offers, fresh);
    assert.deepEqual(found?.meta.failedSuppliers, ['Supplier B']);
  });

  it('puts all keys of a city in one cluster slot and expires them at the same moment', async () => {
    const city = uniqueCity('ttl');
    await store.save(city, offers, meta);
    const keys = RedisHotelStore.keys(city);
    const expiries = await Promise.all(Object.values(keys).map((k) => redis.pexpiretime(k)));
    assert.ok(expiries.every((e) => e > 0 && e === expiries[0]), `expiries differ: ${expiries.join(',')}`);
    // Redis Cluster hashes only the part inside {...}, so a shared tag means a shared slot.
    assert.ok(Object.values(keys).every((k) => k.includes(`{${city}}`)));
  });

  it('keeps a partial result (a supplier failed) for the shorter TTL', async () => {
    const city = uniqueCity('partial');
    await new RedisHotelStore(redis, 300, 30).save(city, offers, { ...meta, failedSuppliers: ['Supplier B'] });
    const ttl = await redis.pttl(RedisHotelStore.keys(city).meta);
    assert.ok(ttl > 0 && ttl <= 30_000, `ttl was ${ttl} ms`);
  });

  it('expires the whole entry after the TTL', async () => {
    const shortLived = new RedisHotelStore(redis, 1);
    const city = uniqueCity('expire');
    await shortLived.save(city, offers, meta);
    assert.notEqual(await shortLived.findByPrice(city, {}), null);
    await sleep(1100);
    assert.equal(await shortLived.findByPrice(city, {}), null);
  });

  it('handles more hotels than one HMGET batch', async () => {
    const city = uniqueCity('large');
    const many: HotelOffer[] = Array.from({ length: 1200 }, (_, i) => ({
      name: `Hotel ${String(i).padStart(4, '0')}`,
      price: 1000 + i,
      supplier: 'Supplier A',
      commissionPct: 10,
    }));
    await store.save(city, many, meta);
    const found = await store.findByPrice(city, { min: 1100, max: 2099 });
    assert.equal(found?.offers.length, 1000);
    assert.equal(found?.offers[0]?.price, 1100);
    assert.equal(found?.offers.at(-1)?.price, 2099);
  });
});
