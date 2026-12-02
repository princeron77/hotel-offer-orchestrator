import type { Request } from 'express';
import { PriceRange } from '../cache/hotel-cache';
import { HttpError } from './errors';

export interface HotelQuery {
  city: string;
  /** Present when minPrice and/or maxPrice was given. */
  range: PriceRange | null;
}

// why: letters, spaces, dots, apostrophes and hyphens cover real city names ("new delhi",
// "st. louis"). It also keeps "{" and "}" out, which would break the Redis hash tag in the keys.
const CITY_PATTERN = /^[a-z][a-z .'-]{0,63}$/;
const PRICE_PATTERN = /^\d+(\.\d+)?$/;

function single(query: Request['query'], name: string): string | undefined {
  const value = query[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'INVALID_QUERY', `${name} must be given once`);
  return value;
}

function price(query: Request['query'], name: string): number | undefined {
  const raw = single(query, name)?.trim();
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  if (!PRICE_PATTERN.test(raw) || !Number.isFinite(value)) {
    throw new HttpError(400, 'INVALID_QUERY', `${name} must be a non-negative number`);
  }
  return value;
}

export function parseHotelQuery(query: Request['query']): HotelQuery {
  const city = single(query, 'city')?.trim().replace(/\s+/g, ' ').toLowerCase() ?? '';
  if (city === '') throw new HttpError(400, 'INVALID_QUERY', 'city is required, e.g. ?city=delhi');
  if (!CITY_PATTERN.test(city)) {
    throw new HttpError(400, 'INVALID_QUERY', 'city may contain only letters, spaces, dots, apostrophes and hyphens (max 64)');
  }

  const min = price(query, 'minPrice');
  const max = price(query, 'maxPrice');
  if (min !== undefined && max !== undefined && min > max) {
    throw new HttpError(400, 'INVALID_QUERY', 'minPrice must not be greater than maxPrice');
  }
  const range = min === undefined && max === undefined ? null : { ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
  return { city, range };
}
