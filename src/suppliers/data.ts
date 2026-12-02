import { SupplierHotel } from '../domain/hotel';

/**
 * Static inventory of the two mock suppliers.
 *
 * The overlaps are chosen so every rule shows up with city=delhi:
 * - Holtin: B is cheaper (5,340 vs 6,000), B wins.
 * - Radison: A is cheaper (5,900 vs 6,100), A wins.
 * - Taj Palace: same price, B pays more commission, B wins. B also spells it with a trailing
 *   space, which must still count as the same hotel.
 * - Lemon Tree (A only) and Hyatt Regency (B only) are kept as they are.
 * Other cities: mumbai overlaps, bangalore is A-only, goa is B-only, anything else is empty.
 */
export const SUPPLIER_A_HOTELS: readonly SupplierHotel[] = [
  { hotelId: 'a1', name: 'Holtin', price: 6000, city: 'delhi', commissionPct: 10 },
  { hotelId: 'a2', name: 'Radison', price: 5900, city: 'delhi', commissionPct: 13 },
  { hotelId: 'a3', name: 'Taj Palace', price: 9800, city: 'delhi', commissionPct: 12 },
  { hotelId: 'a4', name: 'The Leela', price: 11200, city: 'delhi', commissionPct: 15 },
  { hotelId: 'a5', name: 'Ibis Aerocity', price: 3400, city: 'delhi', commissionPct: 8 },
  { hotelId: 'a6', name: 'Lemon Tree', price: 4100, city: 'delhi', commissionPct: 9 },
  { hotelId: 'a7', name: 'Trident', price: 7200, city: 'mumbai', commissionPct: 11 },
  { hotelId: 'a8', name: 'Sea Princess', price: 5100, city: 'mumbai', commissionPct: 9 },
  { hotelId: 'a9', name: 'ITC Gardenia', price: 8800, city: 'bangalore', commissionPct: 14 },
  { hotelId: 'a10', name: 'Lemon Tree', price: 3900, city: 'bangalore', commissionPct: 9 },
];

export const SUPPLIER_B_HOTELS: readonly SupplierHotel[] = [
  { hotelId: 'b1', name: 'Holtin', price: 5340, city: 'delhi', commissionPct: 20 },
  { hotelId: 'b2', name: 'Radison', price: 6100, city: 'delhi', commissionPct: 11 },
  { hotelId: 'b3', name: 'Taj Palace ', price: 9800, city: 'delhi', commissionPct: 14 },
  { hotelId: 'b4', name: 'The Leela', price: 10950, city: 'delhi', commissionPct: 12 },
  { hotelId: 'b5', name: 'Hyatt Regency', price: 8700, city: 'delhi', commissionPct: 18 },
  { hotelId: 'b6', name: 'Ibis Aerocity', price: 3550, city: 'delhi', commissionPct: 10 },
  { hotelId: 'b7', name: 'Trident', price: 6900, city: 'mumbai', commissionPct: 15 },
  { hotelId: 'b8', name: 'Marine Plaza', price: 5600, city: 'mumbai', commissionPct: 12 },
  { hotelId: 'b9', name: 'Sea Princess', price: 5300, city: 'mumbai', commissionPct: 10 },
  { hotelId: 'b10', name: 'Taj Exotica', price: 12500, city: 'goa', commissionPct: 16 },
  { hotelId: 'b11', name: 'Novotel Candolim', price: 6200, city: 'goa', commissionPct: 11 },
];
