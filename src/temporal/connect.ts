import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';

/**
 * Retries a connection at startup. In Docker Compose the Temporal server can take a few seconds
 * to accept connections after its container starts; failing fast would just restart-loop.
 */
export async function connectWithRetry<T>(
  what: string,
  connect: () => Promise<T>,
  logger: Logger,
  { attempts = 30, delayMs = 1000 } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await connect();
    } catch (error) {
      if (attempt >= attempts) throw error;
      logger.warn({ attempt, err: error }, `${what} not reachable yet, retrying`);
      await sleep(delayMs);
    }
  }
}
