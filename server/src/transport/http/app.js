import cors from 'cors';
import express from 'express';
import { errorHandlerMiddleware, notFoundMiddleware } from '../errors.js';
import { createHealthRouter } from './health.js';

/**
 * Create and configure the Express HTTP application.
 * Thin transport layer only: no domain logic or raw SQL.
 *
 * @param {Object} deps
 * @param {{ now: () => number }} deps.clock
 * @param {string} [deps.corsOrigin]
 */
export function createApp({
  clock,
  corsOrigin = 'http://localhost:5173',
}) {
  const app = express();

  app.use(
    cors({
      origin: corsOrigin,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type'],
    }),
  );
  app.use(express.json({ limit: '100kb' }));

  app.use('/api', createHealthRouter({ clock }));

  app.use(notFoundMiddleware);
  app.use(errorHandlerMiddleware);

  return app;
}
