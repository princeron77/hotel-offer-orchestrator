import { Response, Router } from 'express';
import { CachedHotels, HotelStore } from '../cache/hotel-cache';
import { SupplierName } from '../domain/hotel';
import { HotelSearch } from '../search/hotel-search';
import { HttpError } from './errors';
import { parseHotelQuery } from './query';

/**
 * GET /api/hotels?city=delhi                         -> runs the workflow, returns the best offers
 * GET /api/hotels?city=delhi&minPrice=..&maxPrice=.. -> filters the cached list inside Redis
 *
 * The body is always the brief's array. Context goes in headers:
 *   X-Data-Source: live | cache       where the list came from
 *   X-Failed-Suppliers: Supplier B    present only when a supplier's hotels are missing
 */
export function hotelsRouter(search: HotelSearch, store: HotelStore): Router {
  const router = Router();

  router.get('/api/hotels', async (req, res) => {
    const { city, range } = parseHotelQuery(req.query);

    if (range === null) {
      const result = await search.search(city);
      setContext(res, 'live', result.failedSuppliers);
      res.json(result.offers);
      return;
    }

    let source: 'cache' | 'live' = 'cache';
    let found = await findInRedis(store, city, range);
    if (found === null) {
      // Cache miss (first search for this city, or expired): run the workflow, which stores
      // the list, then filter in Redis like any other request.
      source = 'live';
      const result = await search.search(city);
      if (!result.cached) {
        throw new HttpError(503, 'CACHE_UNAVAILABLE', 'Offers were fetched but could not be stored for price filtering');
      }
      found = await findInRedis(store, city, range);
      if (found === null) throw new HttpError(503, 'CACHE_UNAVAILABLE', 'Cached offers expired before they could be filtered');
    }
    setContext(res, source, found.meta.failedSuppliers);
    res.json(found.offers);
  });

  return router;
}

async function findInRedis(store: HotelStore, city: string, range: Parameters<HotelStore['findByPrice']>[1]): Promise<CachedHotels | null> {
  try {
    return await store.findByPrice(city, range);
  } catch (error) {
    throw new HttpError(503, 'CACHE_UNAVAILABLE', `Price filtering is unavailable: ${(error as Error).message}`);
  }
}

function setContext(res: Response, source: 'cache' | 'live', failedSuppliers: SupplierName[]): void {
  res.setHeader('X-Data-Source', source);
  if (failedSuppliers.length > 0) res.setHeader('X-Failed-Suppliers', failedSuppliers.join(', '));
}
