import { DefaultLogger, LogLevel, NativeConnection, Runtime, Worker } from '@temporalio/worker';
import { Redis } from 'ioredis';
import { RedisHotelStore } from './cache/hotel-cache';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { createActivities } from './temporal/activities';
import { connectWithRetry } from './temporal/connect';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, 'worker');

  // why: route the SDK's logs (including workflow and activity `log` calls, which carry the
  // workflow id, run id and attempt) through pino, so the worker writes one JSON log format.
  const level = config.logLevel.toUpperCase() as LogLevel;
  Runtime.install({
    logger: new DefaultLogger(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR'].includes(level) ? level : 'INFO', (entry) => {
      const method = entry.level === 'TRACE' ? 'trace' : (entry.level.toLowerCase() as 'debug' | 'info' | 'warn' | 'error');
      // why: the SDK puts errors under `error`; pino only serialises Error objects under `err`,
      // so without the rename the message and stack would be logged as {}.
      const { error, ...meta } = entry.meta ?? {};
      logger[method](error === undefined ? meta : { ...meta, err: error }, entry.message);
    }),
  });

  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
  redis.on('error', (err) => logger.warn({ err }, 'redis error'));

  const connection = await connectWithRetry('Temporal', () => NativeConnection.connect({ address: config.temporalAddress }), logger);
  try {
    const worker = await Worker.create({
      connection,
      namespace: config.temporalNamespace,
      taskQueue: config.taskQueue,
      workflowsPath: require.resolve('./temporal/workflows'),
      activities: createActivities({
        supplierBaseUrl: config.supplierBaseUrl,
        supplierTimeoutMs: config.supplierTimeoutMs,
        store: new RedisHotelStore(redis, config.cacheTtlSeconds),
      }),
    });
    logger.info({ taskQueue: config.taskQueue }, 'worker started');
    // Runs until SIGINT/SIGTERM, then finishes in-flight tasks before resolving.
    await worker.run();
  } finally {
    await Promise.allSettled([connection.close(), redis.quit()]);
  }
}

main().catch((error) => {
  console.error('worker failed', error);
  process.exit(1);
});
