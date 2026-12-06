import { JunctionManager } from '../application/junctionManager.js';
import { TelemetryService } from '../application/telemetryService.js';
import { SystemClock } from '../infrastructure/clock.js';
import { openDatabase } from '../infrastructure/db.js';
import { SimulatedController } from '../infrastructure/simulatedController.js';
import { SqliteRepository } from '../infrastructure/sqliteRepository.js';
import { RealTimerScheduler } from '../infrastructure/timers.js';
import { createApp } from '../transport/http/app.js';
import { seedDefaultJunction } from './seedDefaultJunction.js';

/**
 * Assemble the complete server runtime (DB, repository, clock, timers, controller,
 * junction manager, telemetry service, and Express app).
 */
export function createServerRuntime({
  dbPath = './data/interlock.db',
  corsOrigin = 'http://localhost:5173',
  autoLatencyMs = 150,
  clock = new SystemClock(),
  timers = null,
  seedDefault = true,
  throwOnInvariantViolation = false,
} = {}) {
  const db = openDatabase(dbPath);
  const repo = new SqliteRepository(db);
  const timerScheduler = timers ?? new RealTimerScheduler(clock);

  let manager;
  const controller = new SimulatedController({
    clock,
    timers: timerScheduler,
    onReport: (junctionId, report) => manager.handleControllerReport(junctionId, report),
    autoLatencyMs,
  });

  manager = new JunctionManager({
    repo,
    clock,
    timers: timerScheduler,
    controllerPort: controller,
    throwOnInvariantViolation,
  });

  manager.hydrateFromRepo();
  if (seedDefault) {
    seedDefaultJunction(manager);
  }

  const telemetryService = new TelemetryService({
    repo,
    clock,
    junctionManager: manager,
  });

  const app = createApp({
    clock,
    junctionManager: manager,
    telemetryService,
    controller,
    repo,
    corsOrigin,
  });

  async function close() {
    await manager.shutdown();
    timerScheduler.cancelAll();
    db.close();
  }

  return {
    db,
    repo,
    clock,
    timers: timerScheduler,
    controller,
    manager,
    telemetryService,
    app,
    close,
  };
}
