import { Router } from 'express';
import { asyncHandler } from '../errors.js';

/**
 * @param {{ telemetryService: import('../../../application/telemetryService.js').TelemetryService }} deps
 */
export function createTelemetryRouter({ telemetryService }) {
  const router = Router();

  router.post(
    '/telemetry/events',
    asyncHandler(async (req, res) => {
      const result = await telemetryService.ingest(req.body);
      const statusCode = result.status === 'APPLIED' ? 202 : 200;
      res.status(statusCode).json(result);
    }),
  );

  return router;
}
