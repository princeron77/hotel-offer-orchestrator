import { Router } from 'express';
import { SUPPLIER_CATALOG, supplierByCode } from '../suppliers/catalog';
import { MAX_SIMULATED_LATENCY_MS, SupplierMode, SupplierSimulation } from '../suppliers/simulation';
import { HttpError } from './errors';

/**
 * Outage simulation for the mock suppliers (demo and tests only; disabled with
 * ENABLE_SUPPLIER_SIMULATION=false).
 *   GET    /admin/suppliers          current mode of each supplier
 *   PUT    /admin/suppliers/:code    { "status": "down" | "up", "latencyMs"?: number }
 *   DELETE /admin/suppliers          everything back to normal
 */
export function adminRouter(simulation: SupplierSimulation): Router {
  const router = Router();

  router.get('/admin/suppliers', async (_req, res) => {
    const modes = await Promise.all(SUPPLIER_CATALOG.map(async (s) => ({ supplier: s.name, code: s.code, ...(await simulation.get(s.code)) })));
    res.json(modes);
  });

  router.put('/admin/suppliers/:code', async (req, res) => {
    const supplier = supplierByCode(String(req.params.code));
    if (!supplier) throw new HttpError(404, 'UNKNOWN_SUPPLIER', `Unknown supplier "${req.params.code}", use A or B`);
    const body: unknown = req.body;
    const { status, latencyMs = 0 } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    if (status !== 'up' && status !== 'down') {
      throw new HttpError(400, 'INVALID_BODY', 'status must be "up" or "down"');
    }
    if (typeof latencyMs !== 'number' || !Number.isInteger(latencyMs) || latencyMs < 0 || latencyMs > MAX_SIMULATED_LATENCY_MS) {
      throw new HttpError(400, 'INVALID_BODY', `latencyMs must be an integer between 0 and ${MAX_SIMULATED_LATENCY_MS}`);
    }
    const mode: SupplierMode = { status, latencyMs };
    await simulation.set(supplier.code, mode);
    req.log.info({ supplier: supplier.name, ...mode }, 'supplier simulation changed');
    res.json({ supplier: supplier.name, code: supplier.code, ...mode });
  });

  router.delete('/admin/suppliers', async (req, res) => {
    await simulation.reset();
    req.log.info('supplier simulation reset');
    res.status(204).end();
  });

  return router;
}
