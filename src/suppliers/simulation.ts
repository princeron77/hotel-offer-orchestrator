import type { Redis } from 'ioredis';
import type { Logger } from 'pino';

/**
 * Runtime switch for the mock suppliers, so an outage can be demonstrated (Postman, tests)
 * without restarting anything. Kept in Redis so every API replica sees the same state.
 */
export interface SupplierMode {
  status: 'up' | 'down';
  /** Extra delay before the mock answers, to show timeouts. */
  latencyMs: number;
}

export const NORMAL_MODE: SupplierMode = { status: 'up', latencyMs: 0 };
export const MAX_SIMULATED_LATENCY_MS = 30_000;

export interface SupplierSimulation {
  get(code: string): Promise<SupplierMode>;
  set(code: string, mode: SupplierMode): Promise<void>;
  reset(): Promise<void>;
}

const KEY = 'supplier-simulation';

export class RedisSupplierSimulation implements SupplierSimulation {
  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
  ) {}

  async get(code: string): Promise<SupplierMode> {
    try {
      const raw = await this.redis.hget(KEY, code);
      return raw ? (JSON.parse(raw) as SupplierMode) : NORMAL_MODE;
    } catch (error) {
      // why: the switch is a demo aid; if Redis is down the mock behaves normally rather than
      // turning a cache outage into a supplier outage.
      this.logger.warn({ err: error, supplier: code }, 'supplier simulation unavailable, assuming up');
      return NORMAL_MODE;
    }
  }

  async set(code: string, mode: SupplierMode): Promise<void> {
    await this.redis.hset(KEY, code, JSON.stringify(mode));
  }

  async reset(): Promise<void> {
    await this.redis.del(KEY);
  }
}
