import { Router } from 'express';
import { ValidationError } from '../../../application/errors.js';
import { historyQuerySchema } from '../schemas/historyQuerySchema.js';

/**
 * @param {{ junctionManager: import('../../../application/junctionManager.js').JunctionManager, repo: import('../../../infrastructure/sqliteRepository.js').SqliteRepository }} deps
 */
export function createHistoryRouter({ junctionManager, repo }) {
  const router = Router();

  router.get('/junctions/:id/history', (req, res) => {
    // Ensure junction exists (throws 404 NotFoundError if unknown)
    junctionManager.getActor(req.params.id);

    const parsed = historyQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ValidationError('Invalid history query parameters', {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const result = repo.queryAuditHistory(req.params.id, parsed.data);
    res.status(200).json({
      items: result.items.map((item) => ({
        ...item,
        ts: new Date(item.ts).toISOString(),
        ts_ms: item.ts,
      })),
      next_cursor: result.next_cursor,
    });
  });

  return router;
}
