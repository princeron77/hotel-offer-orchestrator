import { Router } from 'express';
import { setTimeout as sleep } from 'node:timers/promises';
import { SUPPLIER_CATALOG } from './catalog';
import { SupplierSimulation } from './simulation';

/**
 * The two mock supplier APIs: GET /supplierA/hotels and GET /supplierB/hotels.
 * They answer like a real supplier would: a JSON array, optionally filtered by ?city=, or a 503
 * when the simulation switch says the supplier is down.
 */
export function supplierRouter(simulation: SupplierSimulation): Router {
  const router = Router();
  for (const supplier of SUPPLIER_CATALOG) {
    router.get(supplier.path, async (req, res) => {
      const mode = await simulation.get(supplier.code);
      if (mode.latencyMs > 0) await sleep(mode.latencyMs);
      if (mode.status === 'down') {
        res.status(503).json({ error: 'SUPPLIER_UNAVAILABLE', message: `${supplier.name} is down (simulated)` });
        return;
      }
      const city = typeof req.query.city === 'string' ? req.query.city.trim().toLowerCase() : undefined;
      const hotels = city ? supplier.inventory.filter((h) => h.city === city) : supplier.inventory;
      res.json(hotels);
    });
  }
  return router;
}
