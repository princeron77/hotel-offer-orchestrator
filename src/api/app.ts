import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import { pinoHttp } from 'pino-http';
import type { Logger } from 'pino';
import { HotelStore } from '../cache/hotel-cache';
import { HotelSearch } from '../search/hotel-search';
import { supplierRouter } from '../suppliers/router';
import { SupplierSimulation } from '../suppliers/simulation';
import { adminRouter } from './admin.router';
import { errorHandler, notFound } from './errors';
import { HealthDeps, healthRouter } from './health.router';
import { hotelsRouter } from './hotels.router';

export interface AppDeps {
  logger: Logger;
  search: HotelSearch;
  store: HotelStore;
  simulation: SupplierSimulation;
  health: HealthDeps;
  enableSupplierSimulation: boolean;
}

/** Builds the Express app from its dependencies; no globals, so tests can build one too. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(
    pinoHttp({
      logger: deps.logger,
      // why: reuse the caller's request id when given, so one id follows a request across services.
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id = typeof incoming === 'string' && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
      // why: one short line per request; full headers would bloat the logs and could leak tokens.
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      customLogLevel: (_req, res, error) => (error || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      // why: health checks every few seconds would drown the useful lines.
      autoLogging: { ignore: (req) => req.url?.startsWith('/health/live') ?? false },
    }),
  );
  app.use(express.json({ limit: '10kb' }));

  app.use(hotelsRouter(deps.search, deps.store));
  app.use(supplierRouter(deps.simulation));
  app.use(healthRouter(deps.health));
  if (deps.enableSupplierSimulation) app.use(adminRouter(deps.simulation));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
