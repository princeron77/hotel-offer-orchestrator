import type { Redis } from 'ioredis';
import { HotelOffer, SupplierName, hotelKey } from '../domain/hotel';

/** Stored next to the offers, so a cache hit can say how complete the data was. */
export interface CacheMeta {
  fetchedAt: string;
  failedSuppliers: SupplierName[];
}

export interface PriceRange {
  min?: number;
  max?: number;
}

export interface CachedHotels {
  offers: HotelOffer[];
  meta: CacheMeta;
}

export interface HotelStore {
  save(city: string, offers: readonly HotelOffer[], meta: CacheMeta): Promise<void>;
  /** `null` means nothing cached for the city (never fetched, or expired). */
  findByPrice(city: string, range: PriceRange): Promise<CachedHotels | null>;
}

/**
 * Range query + fetch in one round trip, atomically.
 * - The meta key marks "this city is cached". Without it, an empty result would be ambiguous:
 *   no hotels in range, or nothing cached? Its absence is returned as nil (a cache miss).
 * - ZRANGE ... BYSCORE does the price filtering inside Redis; members come back ordered by
 *   price, then by name, which is the API's sort order.
 * - HMGET runs in batches because Lua's unpack() has a stack limit (~8,000 values).
 */
const FIND_BY_PRICE_LUA = `
local meta = redis.call('GET', KEYS[3])
if not meta then return false end
local ids = redis.call('ZRANGE', KEYS[1], ARGV[1], ARGV[2], 'BYSCORE')
local result = { meta }
for i = 1, #ids, 500 do
  local batch = redis.call('HMGET', KEYS[2], unpack(ids, i, math.min(i + 499, #ids)))
  for _, offer in ipairs(batch) do
    if offer then result[#result + 1] = offer end
  end
end
return result
`;

type FindByPrice = (prices: string, offers: string, meta: string, min: string, max: string) => Promise<string[] | null>;

/**
 * Redis layout per city (the `{city}` hash tag keeps all three keys in one cluster slot, which a
 * multi-key Lua script requires on Redis Cluster):
 *   hotels:{delhi}:prices   sorted set  member = hotel key, score = price
 *   hotels:{delhi}:offers   hash        hotel key -> offer JSON
 *   hotels:{delhi}:meta     string      CacheMeta JSON
 */
export class RedisHotelStore implements HotelStore {
  private readonly findByPriceScript: FindByPrice;

  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
    /** TTL when a supplier was missing, so a recovered supplier shows up again quickly. */
    private readonly partialTtlSeconds = Math.min(30, ttlSeconds),
  ) {
    redis.defineCommand('hotelsFindByPrice', { numberOfKeys: 3, lua: FIND_BY_PRICE_LUA });
    const command = (redis as unknown as Record<string, FindByPrice>).hotelsFindByPrice;
    if (!command) throw new Error('Failed to register the hotelsFindByPrice Lua script');
    this.findByPriceScript = command.bind(redis);
  }

  static keys(city: string) {
    const tag = `{${city}}`;
    return { prices: `hotels:${tag}:prices`, offers: `hotels:${tag}:offers`, meta: `hotels:${tag}:meta` };
  }

  async save(city: string, offers: readonly HotelOffer[], meta: CacheMeta): Promise<void> {
    const keys = RedisHotelStore.keys(city);
    // why: one absolute expiry for all three keys. A Lua script sees a single, frozen clock, so a
    // reader gets either the whole entry or a miss, never meta without its offers.
    const ttl = meta.failedSuppliers.length > 0 ? this.partialTtlSeconds : this.ttlSeconds;
    const expireAt = Date.now() + ttl * 1000;
    const tx = this.redis.multi().del(keys.prices, keys.offers);
    if (offers.length > 0) {
      tx.hset(keys.offers, Object.fromEntries(offers.map((o) => [hotelKey(o.name), JSON.stringify(o)])));
      tx.zadd(keys.prices, ...offers.flatMap((o) => [o.price, hotelKey(o.name)]));
      tx.pexpireat(keys.prices, expireAt).pexpireat(keys.offers, expireAt);
    }
    tx.set(keys.meta, JSON.stringify(meta), 'PXAT', expireAt);
    const results = await tx.exec();
    const failed = results?.find(([error]) => error !== null);
    if (!results || failed) throw failed?.[0] ?? new Error('Redis transaction was aborted');
  }

  async findByPrice(city: string, range: PriceRange): Promise<CachedHotels | null> {
    const keys = RedisHotelStore.keys(city);
    const reply = await this.findByPriceScript(
      keys.prices,
      keys.offers,
      keys.meta,
      range.min === undefined ? '-inf' : String(range.min),
      range.max === undefined ? '+inf' : String(range.max),
    );
    if (reply === null) return null;
    const [meta, ...offers] = reply;
    return {
      meta: JSON.parse(meta as string) as CacheMeta,
      offers: offers.map((o) => JSON.parse(o) as HotelOffer),
    };
  }
}
