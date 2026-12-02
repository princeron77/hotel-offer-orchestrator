/** All configuration comes from the environment, read once at startup, with safe defaults. */

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

function boolFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}

export interface Config {
  port: number;
  redisUrl: string;
  temporalAddress: string;
  temporalNamespace: string;
  taskQueue: string;
  /** Where the worker (and /health) reach the supplier APIs. */
  supplierBaseUrl: string;
  /** Timeout of one HTTP call to a supplier. */
  supplierTimeoutMs: number;
  /** How long a city's deduplicated list stays in Redis for price filtering. */
  cacheTtlSeconds: number;
  /** Upper bound on one search, from the API's point of view. */
  searchTimeoutMs: number;
  /** Enables PUT /admin/suppliers/:code (switch a mock supplier down). Off in a real deployment. */
  enableSupplierSimulation: boolean;
  logLevel: string;
}

export function loadConfig(): Config {
  return {
    port: intFromEnv('PORT', 3000, 1, 65535),
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    temporalAddress: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
    temporalNamespace: process.env.TEMPORAL_NAMESPACE ?? 'default',
    taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'hotel-offers',
    supplierBaseUrl: (process.env.SUPPLIER_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
    supplierTimeoutMs: intFromEnv('SUPPLIER_TIMEOUT_MS', 2000, 100, 60_000),
    cacheTtlSeconds: intFromEnv('CACHE_TTL_SECONDS', 300, 1, 86_400),
    searchTimeoutMs: intFromEnv('SEARCH_TIMEOUT_MS', 15_000, 1000, 120_000),
    enableSupplierSimulation: boolFromEnv('ENABLE_SUPPLIER_SIMULATION', true),
    logLevel: process.env.LOG_LEVEL ?? 'info',
  };
}
