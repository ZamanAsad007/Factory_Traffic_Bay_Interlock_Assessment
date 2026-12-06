import { Router } from 'express';
import { asyncHandler } from '../errors.js';

/**
 * @param {{ junctionManager: import('../../../application/junctionManager.js').JunctionManager }} deps
 */
export function createCommandsRouter({ junctionManager }) {
  const router = Router();

  router.post(
    '/junctions/:id/commands',
    asyncHandler(async (req, res) => {
      const result = await junctionManager.submitCommand(req.params.id, req.body);
      res.status(202).json(result);
    }),
  );

  return router;
}
