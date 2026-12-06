import { Router } from 'express';
import { asyncHandler } from '../errors.js';

/**
 * @param {{ junctionManager: import('../../../application/junctionManager.js').JunctionManager }} deps
 */
export function createJunctionsRouter({ junctionManager }) {
  const router = Router();

  router.get('/junctions', (req, res) => {
    const items = junctionManager.listSnapshots();
    res.status(200).json({ items });
  });

  router.post(
    '/junctions',
    asyncHandler(async (req, res) => {
      const snapshot = junctionManager.createJunction(req.body);
      res.status(201).json(snapshot);
    }),
  );

  router.get('/junctions/:id', (req, res) => {
    const snapshot = junctionManager.getSnapshot(req.params.id);
    res.status(200).json(snapshot);
  });

  return router;
}
