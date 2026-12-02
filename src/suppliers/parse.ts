import { SupplierHotel } from '../domain/hotel';

export interface ParsedSupplierResponse {
  hotels: SupplierHotel[];
  /** Entries dropped because they were malformed or for another city. */
  dropped: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates a supplier payload. A supplier is an outside system: one bad entry should cost us
 * that entry, not the whole list, so invalid entries are dropped and counted, not thrown.
 * A payload that is not an array at all is a broken supplier and does throw.
 */
export function parseSupplierHotels(payload: unknown, city: string): ParsedSupplierResponse {
  if (!Array.isArray(payload)) {
    throw new TypeError('Supplier response is not a JSON array');
  }
  const hotels: SupplierHotel[] = [];
  let dropped = 0;
  for (const entry of payload) {
    if (
      !isRecord(entry) ||
      typeof entry.hotelId !== 'string' ||
      typeof entry.name !== 'string' ||
      entry.name.trim() === '' ||
      typeof entry.city !== 'string' ||
      typeof entry.price !== 'number' ||
      !Number.isFinite(entry.price) ||
      entry.price < 0 ||
      typeof entry.commissionPct !== 'number' ||
      !Number.isFinite(entry.commissionPct) ||
      entry.commissionPct < 0 ||
      entry.commissionPct > 100
    ) {
      dropped += 1;
      continue;
    }
    // why: we ask for one city; a supplier that ignores the filter must not leak other cities in.
    if (entry.city.trim().toLowerCase() !== city) {
      dropped += 1;
      continue;
    }
    hotels.push({
      hotelId: entry.hotelId,
      name: entry.name,
      price: entry.price,
      city,
      commissionPct: entry.commissionPct,
    });
  }
  return { hotels, dropped };
}
