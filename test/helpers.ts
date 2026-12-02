import { Redis } from 'ioredis';
import pino from 'pino';
import { DefaultLogger } from '@temporalio/worker';

/** Integration tests use their own Redis database (15) so they never touch the app's data. */
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';

export function testRedis(): Redis {
  // why: no reconnect loop, so a missing Redis fails the tests at once instead of hanging them.
  return new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 0, retryStrategy: () => null });
}

export const silentLogger = pino({ level: 'silent' });

/** A city name no other test uses, so tests cannot see each other's cache entries. */
export function uniqueCity(label: string): string {
  return `${label}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Temporal logger that drops everything. The failure tests trigger retries and failures on
 * purpose; logging each one with a stack trace would bury the test results.
 */
export const silentTemporalLogger = new DefaultLogger('ERROR', () => undefined);
