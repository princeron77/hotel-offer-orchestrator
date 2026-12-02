import { ApplicationFailure, Context } from '@temporalio/activity';
import { HotelStore } from '../cache/hotel-cache';
import { SupplierHotel } from '../domain/hotel';
import { supplierByName } from '../suppliers/catalog';
import { parseSupplierHotels } from '../suppliers/parse';
import { CacheOffersInput, FailureType, FetchSupplierInput } from './shared';

export interface ActivityDeps {
  supplierBaseUrl: string;
  supplierTimeoutMs: number;
  store: HotelStore;
}

/**
 * Activities are the only place that does I/O. Each one is a plain async function; Temporal
 * retries it according to the policy the workflow sets, so these functions only decide *whether*
 * a failure is worth retrying, by its failure type.
 */
export function createActivities(deps: ActivityDeps) {
  return {
    async fetchSupplierHotels({ supplier, city }: FetchSupplierInput): Promise<SupplierHotel[]> {
      const { log, info, cancellationSignal } = Context.current();
      const url = `${deps.supplierBaseUrl}${supplierByName(supplier).path}?city=${encodeURIComponent(city)}`;
      const started = Date.now();

      let response: Response;
      try {
        response = await fetch(url, {
          // why: our own timeout, plus Temporal's cancellation (e.g. the workflow timed out).
          signal: AbortSignal.any([AbortSignal.timeout(deps.supplierTimeoutMs), cancellationSignal]),
          headers: { accept: 'application/json' },
        });
      } catch (error) {
        const reason = error instanceof Error && error.name === 'TimeoutError' ? `timed out after ${deps.supplierTimeoutMs} ms` : String(error);
        log.warn('Supplier call failed', { supplier, city, attempt: info.attempt, reason });
        throw ApplicationFailure.retryable(`${supplier} unreachable: ${reason}`, FailureType.SupplierUnavailable);
      }

      if (response.status >= 500 || response.status === 429) {
        log.warn('Supplier unavailable', { supplier, city, attempt: info.attempt, status: response.status });
        throw ApplicationFailure.retryable(`${supplier} answered ${response.status}`, FailureType.SupplierUnavailable);
      }
      if (!response.ok) {
        throw ApplicationFailure.nonRetryable(`${supplier} rejected the request with ${response.status}`, FailureType.SupplierRejected);
      }

      let parsed;
      try {
        parsed = parseSupplierHotels(await response.json(), city);
      } catch (error) {
        throw ApplicationFailure.nonRetryable(`${supplier} sent an unusable response: ${String(error)}`, FailureType.SupplierRejected);
      }
      if (parsed.dropped > 0) {
        log.warn('Dropped invalid supplier entries', { supplier, city, dropped: parsed.dropped });
      }
      log.info('Supplier answered', {
        supplier,
        city,
        hotels: parsed.hotels.length,
        attempt: info.attempt,
        durationMs: Date.now() - started,
      });
      return parsed.hotels;
    },

    async cacheOffers({ city, offers, failedSuppliers }: CacheOffersInput): Promise<void> {
      await deps.store.save(city, offers, { fetchedAt: new Date().toISOString(), failedSuppliers });
      Context.current().log.info('Cached offers', { city, hotels: offers.length });
    },
  };
}

export type HotelActivities = ReturnType<typeof createActivities>;
