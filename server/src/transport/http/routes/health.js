import { Router } from 'express';

/**
 * @param {{ clock: { now: () => number } }} deps
 */
export function createHealthRouter({ clock }) {
  const router = Router();

  router.get('/health', (req, res) => {
    res.status(200).json({
      status: 'ok',
      server_time: new Date(clock.now()).toISOString(),
    });
  });

  return router;
}
