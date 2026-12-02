import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseSupplierHotels } from '../../src/suppliers/parse';

const valid = { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 };

describe('parseSupplierHotels', () => {
  it('accepts well-formed entries for the requested city', () => {
    assert.deepEqual(parseSupplierHotels([valid], 'delhi'), { hotels: [valid], dropped: 0 });
  });

  it('drops malformed entries instead of failing the whole list', () => {
    const payload = [
      valid,
      null,
      'Holtin',
      { ...valid, name: '   ' },
      { ...valid, price: '6000' },
      { ...valid, price: -1 },
      { ...valid, price: Number.NaN },
      { ...valid, commissionPct: 120 },
      { ...valid, hotelId: 7 },
    ];
    const result = parseSupplierHotels(payload, 'delhi');
    assert.equal(result.hotels.length, 1);
    assert.equal(result.dropped, 8);
  });

  it('drops hotels from other cities, comparing case-insensitively', () => {
    const result = parseSupplierHotels([{ ...valid, city: ' Delhi ' }, { ...valid, city: 'mumbai' }], 'delhi');
    assert.equal(result.hotels.length, 1);
    assert.equal(result.hotels[0]?.city, 'delhi');
    assert.equal(result.dropped, 1);
  });

  it('throws when the payload is not an array', () => {
    assert.throws(() => parseSupplierHotels({ hotels: [] }, 'delhi'), /not a JSON array/);
  });
});
