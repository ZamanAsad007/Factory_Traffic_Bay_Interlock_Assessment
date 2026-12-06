import cors from 'cors';
import express from 'express';
import { errorHandlerMiddleware, notFoundMiddleware } from './errors.js';
import { createCommandsRouter } from './routes/commands.js';
import { createControllerRouter } from './routes/controller.js';
import { createHealthRouter } from './routes/health.js';
import { createHistoryRouter } from './routes/history.js';
import { createJunctionsRouter } from './routes/junctions.js';
import { createTelemetryRouter } from './routes/telemetry.js';

/**
 * Create and configure the Express HTTP application.
 * Thin transport layer only: no domain logic or raw SQL.
 *
 * @param {Object} deps
 * @param {{ now: () => number }} deps.clock
 * @param {import('../../application/junctionManager.js').JunctionManager} [deps.junctionManager]
 * @param {import('../../application/telemetryService.js').TelemetryService} [deps.telemetryService]
 * @param {import('../../infrastructure/simulatedController.js').SimulatedController} [deps.controller]
 * @param {import('../../infrastructure/sqliteRepository.js').SqliteRepository} [deps.repo]
 * @param {string} [deps.corsOrigin]
 */
export function createApp({
  clock,
  junctionManager = null,
  telemetryService = null,
  controller = null,
  repo = null,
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
  if (telemetryService) {
    app.use('/api', createTelemetryRouter({ telemetryService }));
  }
  if (junctionManager) {
    app.use('/api', createJunctionsRouter({ junctionManager }));
    app.use('/api', createCommandsRouter({ junctionManager }));
    if (repo) {
      app.use('/api', createHistoryRouter({ junctionManager, repo }));
    }
    if (controller) {
      app.use('/api', createControllerRouter({ junctionManager, controller }));
    }
  }

  app.use(notFoundMiddleware);
  app.use(errorHandlerMiddleware);

  return app;
}
