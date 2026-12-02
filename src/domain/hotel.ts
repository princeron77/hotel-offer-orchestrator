/**
 * Hotel offers and the rule that picks the best one per hotel.
 *
 * This module is pure (no I/O, no clock, no randomness) because the Temporal workflow imports it,
 * and workflow code must be deterministic so it can be replayed.
 */

export const SUPPLIERS = ['Supplier A', 'Supplier B'] as const;
export type SupplierName = (typeof SUPPLIERS)[number];

/** One hotel as a supplier returns it, already validated. */
export interface SupplierHotel {
  hotelId: string;
  name: string;
  price: number;
  city: string;
  commissionPct: number;
}

/** One entry of the API response. The shape is fixed by the brief. */
export interface HotelOffer {
  name: string;
  price: number;
  supplier: SupplierName;
  commissionPct: number;
}

export interface SupplierListing {
  supplier: SupplierName;
  hotels: SupplierHotel[];
}

/**
 * The key two listings must share to count as the same hotel.
 * why: suppliers spell names differently ("Taj Palace " vs "taj palace"); NFKC also folds
 * look-alike Unicode characters. Matching is by name only, as the brief asks.
 */
export function hotelKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The name we show: the winning supplier's spelling, with whitespace tidied. */
export function displayName(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ');
}

/**
 * Is `a` a better offer than `b` for the same hotel?
 * 1. Lower price wins (the brief's rule).
 * 2. Same price: higher commission wins. The customer pays the same either way, so we prefer
 *    the offer that earns more.
 * 3. Still equal: supplier name, so the result never depends on which response arrived first.
 */
function isBetter(a: HotelOffer, b: HotelOffer): boolean {
  if (a.price !== b.price) return a.price < b.price;
  if (a.commissionPct !== b.commissionPct) return a.commissionPct > b.commissionPct;
  return a.supplier < b.supplier;
}

/**
 * Deduplicates hotels by name across all listings and keeps the best offer for each.
 * A hotel listed by only one supplier is kept as is. The result is sorted by price, then name,
 * which is also the order Redis returns for a price-range query.
 */
export function selectBestOffers(listings: readonly SupplierListing[]): HotelOffer[] {
  const best = new Map<string, HotelOffer>();
  for (const { supplier, hotels } of listings) {
    for (const hotel of hotels) {
      const key = hotelKey(hotel.name);
      if (key === '') continue;
      const offer: HotelOffer = {
        name: displayName(hotel.name),
        price: hotel.price,
        supplier,
        commissionPct: hotel.commissionPct,
      };
      const current = best.get(key);
      if (!current || isBetter(offer, current)) best.set(key, offer);
    }
  }
  return [...best.entries()]
    .sort(([keyA, a], [keyB, b]) => a.price - b.price || (keyA < keyB ? -1 : keyA > keyB ? 1 : 0))
    .map(([, offer]) => offer);
}
