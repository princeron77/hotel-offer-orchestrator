import { Router } from 'express';
import { SupplierName } from '../domain/hotel';
import { SUPPLIER_CATALOG } from '../suppliers/catalog';

export interface ProbeResult {
  status: 'up' | 'down';
  latencyMs: number;
  error?: string;
}

export interface HealthDeps {
  supplierBaseUrl: string;
  timeoutMs: number;
  /** Resolves if Redis answers. */
  pingRedis: () => Promise<unknown>;
  /** Resolves if the Temporal frontend answers. */
  pingTemporal: () => Promise<unknown>;
}

async function probe(check: (signal: AbortSignal) => Promise<unknown>, timeoutMs: number): Promise<ProbeResult> {
  const started = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    await Promise.race([
      check(signal),
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error(`no answer within ${timeoutMs} ms`)))),
    ]);
    return { status: 'up', latencyMs: Date.now() - started };
  } catch (error) {
    return { status: 'down', latencyMs: Date.now() - started, error: (error as Error).message };
  }
}

/**
 * GET /health      -> suppliers + dependencies. 200 when usable (ok or degraded), 503 when down.
 * GET /health/live -> the process is up; used by the container healthcheck, so a supplier outage
 *                     never makes Docker restart the API.
 */
export function healthRouter(deps: HealthDeps): Router {
  const router = Router();

  router.get('/health/live', (_req, res) => {
    res.json({ status: 'ok' });
  });

  router.get('/health', async (_req, res) => {
    // why: probe the suppliers through their real HTTP endpoints, the same way the worker
    // calls them, so a simulated outage shows up here too.
    const supplierChecks = SUPPLIER_CATALOG.map((s) =>
      probe(async (signal) => {
        const response = await fetch(`${deps.supplierBaseUrl}${s.path}?city=delhi`, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (!Array.isArray(await response.json())) throw new Error('response is not an array');
      }, deps.timeoutMs),
    );
    const [redis, temporal, ...supplierResults] = await Promise.all([
      probe(() => deps.pingRedis(), deps.timeoutMs),
      probe(() => deps.pingTemporal(), deps.timeoutMs),
      ...supplierChecks,
    ]);

    const suppliers = Object.fromEntries(
      SUPPLIER_CATALOG.map((s, i) => [s.name, supplierResults[i] as ProbeResult]),
    ) as Record<SupplierName, ProbeResult>;
    const suppliersUp = Object.values(suppliers).filter((s) => s.status === 'up').length;

    const status =
      redis?.status === 'down' || temporal?.status === 'down' || suppliersUp === 0
        ? 'down'
        : suppliersUp < SUPPLIER_CATALOG.length
          ? 'degraded'
          : 'ok';

    res.status(status === 'down' ? 503 : 200).json({
      status,
      suppliers,
      dependencies: { redis, temporal },
      checkedAt: new Date().toISOString(),
    });
  });

  return router;
}
