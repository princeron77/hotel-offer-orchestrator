import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SupplierHotel, SupplierListing, hotelKey, selectBestOffers } from '../../src/domain/hotel';
import { SUPPLIER_A_HOTELS, SUPPLIER_B_HOTELS } from '../../src/suppliers/data';

const hotel = (name: string, price: number, commissionPct = 10): SupplierHotel => ({
  hotelId: name,
  name,
  price,
  city: 'delhi',
  commissionPct,
});

describe('selectBestOffers', () => {
  it('keeps the cheaper offer when both suppliers list a hotel', () => {
    const result = selectBestOffers([
      { supplier: 'Supplier A', hotels: [hotel('Holtin', 6000, 10)] },
      { supplier: 'Supplier B', hotels: [hotel('Holtin', 5340, 20)] },
    ]);
    assert.deepEqual(result, [{ name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 }]);
  });

  it('keeps a hotel that only one supplier returns', () => {
    const result = selectBestOffers([
      { supplier: 'Supplier A', hotels: [hotel('Lemon Tree', 4100)] },
      { supplier: 'Supplier B', hotels: [] },
    ]);
    assert.deepEqual(result, [{ name: 'Lemon Tree', price: 4100, supplier: 'Supplier A', commissionPct: 10 }]);
  });

  it('treats names that differ only in case and spacing as the same hotel', () => {
    const result = selectBestOffers([
      { supplier: 'Supplier A', hotels: [hotel('Taj  Palace', 9900)] },
      { supplier: 'Supplier B', hotels: [hotel(' taj palace ', 9800)] },
    ]);
    assert.equal(result.length, 1);
    assert.deepEqual(result[0], { name: 'taj palace', price: 9800, supplier: 'Supplier B', commissionPct: 10 });
  });

  it('on equal price, prefers the higher commission, whichever supplier comes first', () => {
    const a: SupplierListing = { supplier: 'Supplier A', hotels: [hotel('Taj Palace', 9800, 12)] };
    const b: SupplierListing = { supplier: 'Supplier B', hotels: [hotel('Taj Palace', 9800, 14)] };
    assert.equal(selectBestOffers([a, b])[0]?.supplier, 'Supplier B');
    assert.equal(selectBestOffers([b, a])[0]?.supplier, 'Supplier B');
  });

  it('on equal price and commission, the result does not depend on input order', () => {
    const a: SupplierListing = { supplier: 'Supplier A', hotels: [hotel('Holtin', 5000, 10)] };
    const b: SupplierListing = { supplier: 'Supplier B', hotels: [hotel('Holtin', 5000, 10)] };
    assert.deepEqual(selectBestOffers([a, b]), selectBestOffers([b, a]));
    assert.equal(selectBestOffers([b, a])[0]?.supplier, 'Supplier A');
  });

  it('deduplicates repeats inside one supplier list too', () => {
    const result = selectBestOffers([
      { supplier: 'Supplier A', hotels: [hotel('Holtin', 6000), hotel('HOLTIN', 5800)] },
    ]);
    assert.deepEqual(result.map((o) => o.price), [5800]);
  });

  it('sorts by price, then name', () => {
    const result = selectBestOffers([
      { supplier: 'Supplier A', hotels: [hotel('Zeta', 5000), hotel('Alpha', 5000), hotel('Mid', 1000)] },
    ]);
    assert.deepEqual(result.map((o) => o.name), ['Mid', 'Alpha', 'Zeta']);
  });

  it('returns an empty list when no supplier has hotels', () => {
    assert.deepEqual(selectBestOffers([]), []);
    assert.deepEqual(selectBestOffers([{ supplier: 'Supplier A', hotels: [] }]), []);
  });

  it('produces the documented result for the delhi mock data', () => {
    const delhi = (list: readonly SupplierHotel[]) => list.filter((h) => h.city === 'delhi');
    const result = selectBestOffers([
      { supplier: 'Supplier A', hotels: delhi(SUPPLIER_A_HOTELS) },
      { supplier: 'Supplier B', hotels: delhi(SUPPLIER_B_HOTELS) },
    ]);
    assert.deepEqual(result, [
      { name: 'Ibis Aerocity', price: 3400, supplier: 'Supplier A', commissionPct: 8 },
      { name: 'Lemon Tree', price: 4100, supplier: 'Supplier A', commissionPct: 9 },
      { name: 'Holtin', price: 5340, supplier: 'Supplier B', commissionPct: 20 },
      { name: 'Radison', price: 5900, supplier: 'Supplier A', commissionPct: 13 },
      { name: 'Hyatt Regency', price: 8700, supplier: 'Supplier B', commissionPct: 18 },
      { name: 'Taj Palace', price: 9800, supplier: 'Supplier B', commissionPct: 14 },
      { name: 'The Leela', price: 10950, supplier: 'Supplier B', commissionPct: 12 },
    ]);
  });
});

describe('hotelKey', () => {
  it('folds case, outer spaces and repeated spaces', () => {
    assert.equal(hotelKey('  The   LEELA '), 'the leela');
  });
  it('folds Unicode look-alikes (NFKC)', () => {
    assert.equal(hotelKey('Ｈｏｌｔｉｎ'), 'holtin');
  });
});
