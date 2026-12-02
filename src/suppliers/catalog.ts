import { SupplierHotel, SupplierName } from '../domain/hotel';
import { SUPPLIER_A_HOTELS, SUPPLIER_B_HOTELS } from './data';

/** Everything that differs between the two mock suppliers, in one place. */
export interface SupplierDefinition {
  name: SupplierName;
  /** Short id used in URLs and the admin API ("A", "B"). */
  code: 'A' | 'B';
  path: string;
  inventory: readonly SupplierHotel[];
}

export const SUPPLIER_CATALOG: readonly SupplierDefinition[] = [
  { name: 'Supplier A', code: 'A', path: '/supplierA/hotels', inventory: SUPPLIER_A_HOTELS },
  { name: 'Supplier B', code: 'B', path: '/supplierB/hotels', inventory: SUPPLIER_B_HOTELS },
];

export function supplierByName(name: SupplierName): SupplierDefinition {
  const found = SUPPLIER_CATALOG.find((s) => s.name === name);
  if (!found) throw new Error(`Unknown supplier ${name}`);
  return found;
}

export function supplierByCode(code: string): SupplierDefinition | undefined {
  return SUPPLIER_CATALOG.find((s) => s.code === code.toUpperCase());
}
