/**
 * Workflow code runs inside Temporal's deterministic sandbox and is replayed from history after
 * a worker restart. So: no I/O here, only orchestration. Activities do the work.
 */
import { ApplicationFailure, log, proxyActivities } from '@temporalio/workflow';
import { SUPPLIERS, SupplierListing, SupplierName, selectBestOffers } from '../domain/hotel';
import type { HotelActivities } from './activities';
import { FailureType, HotelOffersInput, HotelOffersResult } from './shared';

const { fetchSupplierHotels } = proxyActivities<HotelActivities>({
  // why: covers the supplier's own 2 s HTTP timeout plus parsing, with headroom.
  startToCloseTimeout: '5s',
  retry: {
    initialInterval: '200ms',
    backoffCoefficient: 2,
    maximumInterval: '2s',
    // why: 3 attempts ride out a blip; beyond that the user is better served by the other
    // supplier's hotels now than by everything later.
    maximumAttempts: 3,
    nonRetryableErrorTypes: [FailureType.SupplierRejected],
  },
});

const { cacheOffers } = proxyActivities<HotelActivities>({
  startToCloseTimeout: '3s',
  retry: { initialInterval: '100ms', maximumAttempts: 3 },
});

/** The root cause of a failed activity, for logs. */
function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.cause instanceof Error ? error.cause.message : error.message;
  return String(error);
}

export async function hotelOffersWorkflow({ city }: HotelOffersInput): Promise<HotelOffersResult> {
  // Both suppliers are called in parallel; allSettled lets one fail without cancelling the other.
  const settled = await Promise.allSettled(SUPPLIERS.map((supplier) => fetchSupplierHotels({ supplier, city })));

  const listings: SupplierListing[] = [];
  const failedSuppliers: SupplierName[] = [];
  settled.forEach((outcome, i) => {
    const supplier = SUPPLIERS[i] as SupplierName;
    if (outcome.status === 'fulfilled') {
      listings.push({ supplier, hotels: outcome.value });
    } else {
      failedSuppliers.push(supplier);
      log.warn('Supplier failed after retries, continuing without it', { city, supplier, reason: reasonOf(outcome.reason) });
    }
  });

  if (listings.length === 0) {
    throw ApplicationFailure.nonRetryable(`No supplier answered for ${city}`, FailureType.AllSuppliersUnavailable, {
      failedSuppliers,
    });
  }

  const offers = selectBestOffers(listings);

  // why: the cache feeds the price filter, but a Redis problem must not hide offers we already
  // have from the caller. Report it instead of failing the search.
  let cached = true;
  try {
    await cacheOffers({ city, offers, failedSuppliers });
  } catch (error) {
    cached = false;
    log.error('Could not cache offers, returning them uncached', { city, reason: reasonOf(error) });
  }

  log.info('Selected best offers', {
    city,
    listed: listings.reduce((n, l) => n + l.hotels.length, 0),
    hotels: offers.length,
    failedSuppliers,
    cached,
  });
  return { city, offers, failedSuppliers, cached };
}
