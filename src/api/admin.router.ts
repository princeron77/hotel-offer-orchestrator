import { Router } from 'express';
import { supplierByCode } from '../suppliers/catalog';
import { SupplierSimulation } from '../suppliers/simulation';
import { HttpError } from './errors';

/**
 * PUT /admin/suppliers/:code  { "status": "down" | "up" }
 * Takes a mock supplier down or brings it back, to demonstrate the "one supplier down" case.
 * Disabled with ENABLE_SUPPLIER_SIMULATION=false.
 */
export function adminRouter(simulation: SupplierSimulation): Router {
  const router = Router();

  router.put('/admin/suppliers/:code', async (req, res) => {
    const supplier = supplierByCode(String(req.params.code));
    if (!supplier) throw new HttpError(404, 'UNKNOWN_SUPPLIER', `Unknown supplier "${req.params.code}", use A or B`);
    const status: unknown = (req.body as { status?: unknown } | undefined)?.status;
    if (status !== 'up' && status !== 'down') {
      throw new HttpError(400, 'INVALID_BODY', 'Body must be { "status": "up" } or { "status": "down" }');
    }
    await simulation.set(supplier.code, status);
    req.log.info({ supplier: supplier.name, status }, 'supplier switched');
    res.json({ supplier: supplier.name, status });
  });

  return router;
}
