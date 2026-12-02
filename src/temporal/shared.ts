import { HotelOffer, SupplierName } from '../domain/hotel';

/** Names shared by the client (API), the worker and the workflow. */
export const WORKFLOW_TYPE = 'hotelOffersWorkflow';

/** Failure types, so callers can branch on `ApplicationFailure.type` instead of messages. */
export const FailureType = {
  /** Supplier 5xx/429 or network error: worth retrying. */
  SupplierUnavailable: 'SupplierUnavailable',
  /** Supplier 4xx or an unusable payload: retrying would give the same answer. */
  SupplierRejected: 'SupplierRejected',
  /** Every supplier failed after retries: the search has nothing to return. */
  AllSuppliersUnavailable: 'AllSuppliersUnavailable',
} as const;

export interface HotelOffersInput {
  city: string;
}

export interface HotelOffersResult {
  city: string;
  offers: HotelOffer[];
  /** Suppliers whose hotels are missing from `offers` because they failed after retries. */
  failedSuppliers: SupplierName[];
  /** False if Redis could not store the list; the offers are still valid. */
  cached: boolean;
}

export interface FetchSupplierInput {
  supplier: SupplierName;
  city: string;
}

export interface CacheOffersInput {
  city: string;
  offers: HotelOffer[];
  failedSuppliers: SupplierName[];
}

/**
 * One workflow ID per city. With the USE_EXISTING conflict policy, concurrent searches for the
 * same city join the run already in progress instead of calling the suppliers again.
 */
export function workflowIdFor(city: string): string {
  // why: the city as is. Replacing spaces would map "new delhi" and "new-delhi" to one id, and a
  // search for one would join the other's run and return the wrong city's hotels.
  return `hotel-offers:${city}`;
}
