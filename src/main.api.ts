import { Client, Connection } from '@temporalio/client';
import { Redis } from 'ioredis';
import { createApp } from './api/app';
import { RedisHotelStore } from './cache/hotel-cache';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { TemporalHotelSearch } from './search/hotel-search';
import { RedisSupplierSimulation } from './suppliers/simulation';
import { connectWithRetry } from './temporal/connect';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, 'api');

  // why: fail a request fast when Redis is down instead of queueing it until Redis returns.
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
  redis.on('error', (err) => logger.warn({ err }, 'redis error'));

  const connection = await connectWithRetry('Temporal', () => Connection.connect({ address: config.temporalAddress }), logger);
  const client = new Client({ connection, namespace: config.temporalNamespace });

  const app = createApp({
    logger,
    search: new TemporalHotelSearch(client, { taskQueue: config.taskQueue, timeoutMs: config.searchTimeoutMs }),
    store: new RedisHotelStore(redis, config.cacheTtlSeconds),
    simulation: new RedisSupplierSimulation(redis, logger),
    enableSupplierSimulation: config.enableSupplierSimulation,
    health: {
      supplierBaseUrl: config.supplierBaseUrl,
      timeoutMs: 1500,
      pingRedis: () => redis.ping(),
      pingTemporal: () => connection.healthService.check({}),
    },
  });

  const server = app.listen(config.port, () => logger.info({ port: config.port }, 'api listening'));

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    server.close(async () => {
      await Promise.allSettled([redis.quit(), connection.close()]);
      process.exit(0);
    });
    // why: don't hang forever on a stuck keep-alive connection.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  console.error('api failed to start', error);
  process.exit(1);
});
