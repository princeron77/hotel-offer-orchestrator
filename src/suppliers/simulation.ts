import type { Redis } from 'ioredis';
import type { Logger } from 'pino';

/**
 * Switch to take a mock supplier down at runtime, for the brief's optional "simulate one
 * supplier being down" case. Kept in Redis so every API instance sees the same state.
 */
export type SupplierStatus = 'up' | 'down';

export interface SupplierSimulation {
  isDown(code: string): Promise<boolean>;
  set(code: string, status: SupplierStatus): Promise<void>;
}

const keyFor = (code: string) => `supplier-down:${code}`;

export class RedisSupplierSimulation implements SupplierSimulation {
  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
  ) {}

  async isDown(code: string): Promise<boolean> {
    try {
      return (await this.redis.exists(keyFor(code))) === 1;
    } catch (error) {
      // why: the switch is a demo aid; if Redis is down the mock behaves normally rather than
      // turning a cache outage into a supplier outage.
      this.logger.warn({ err: error, supplier: code }, 'supplier switch unavailable, assuming up');
      return false;
    }
  }

  async set(code: string, status: SupplierStatus): Promise<void> {
    if (status === 'down') await this.redis.set(keyFor(code), '1');
    else await this.redis.del(keyFor(code));
  }
}
