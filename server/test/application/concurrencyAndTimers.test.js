import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JunctionManager } from '../../src/application/junctionManager.js';
import { TelemetryService } from '../../src/application/telemetryService.js';
import {
  CONTROLLER_RESULTS,
  DIRECTIONS,
  STAGES,
  VEHICLE_TYPE,
} from '../../src/domain/constants.js';
import { assertNoConflictingGreens } from '../../src/domain/invariants.js';
import { FakeClock } from '../../src/infrastructure/clock.js';
import { openDatabase } from '../../src/infrastructure/db.js';
import { SqliteRepository } from '../../src/infrastructure/sqliteRepository.js';
import { FakeTimerScheduler } from '../../src/infrastructure/timers.js';

const tempDirs = [];

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interlock-actor-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'interlock.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('JunctionActor concurrency & non-blocking timers', () => {
  it('processes 200 concurrent events at one junction without lost updates or invariant violations', async () => {
    const db = openDatabase(':memory:');
    const repo = new SqliteRepository(db);
    const clock = new FakeClock(1000);
    const timers = new FakeTimerScheduler(clock);

    // Inline fake controller that auto-ACKs asynchronously via queueMicrotask
    let manager;
    const controllerPort = {
      send: (junctionId, { commandId }) => {
        queueMicrotask(() => {
          manager.handleControllerReport(junctionId, {
            commandId,
            result: CONTROLLER_RESULTS.ACK,
          });
        });
      },
    };

    manager = new JunctionManager({
      repo,
      clock,
      timers,
      controllerPort,
      throwOnInvariantViolation: true,
    });
    const telemetry = new TelemetryService({ repo, clock, junctionManager: manager });

    manager.createJunction({ id: 'A', name: 'Junction A' });
    await manager.drainAll();

    // Advance past ALL_RED (2000ms) -> GREEN(NS)
    await timers.advanceBy(2100, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);

    // Fire 200 concurrent telemetry events (arrivals, duplicates, clears, ticks)
    const tasks = [];
    for (let i = 0; i < 160; i += 1) {
      const dir = DIRECTIONS[i % DIRECTIONS.length];
      tasks.push(
        telemetry.ingest({
          event_id: `evt-${i}`,
          event_type: 'VEHICLE_ARRIVED',
          junction_id: 'A',
          direction: dir,
          vehicle_id: `V-${i}`,
          vehicle_type: i % 5 === 0 ? VEHICLE_TYPE.TRUCK : VEHICLE_TYPE.FORKLIFT,
          sequence_no: 1,
          timestamp: '2026-12-07T10:00:00.000Z',
        }),
      );
    }
    // 20 duplicates of existing events + 20 clears for V-0..V-19
    for (let i = 0; i < 20; i += 1) {
      tasks.push(
        telemetry.ingest({
          event_id: `evt-${i}`,
          event_type: 'VEHICLE_ARRIVED',
          junction_id: 'A',
          direction: DIRECTIONS[i % DIRECTIONS.length],
          vehicle_id: `V-${i}`,
          vehicle_type: i % 5 === 0 ? VEHICLE_TYPE.TRUCK : VEHICLE_TYPE.FORKLIFT,
          sequence_no: 1,
          timestamp: '2026-12-07T10:00:00.000Z',
        }),
      );
      tasks.push(
        telemetry.ingest({
          event_id: `evt-clear-${i}`,
          event_type: 'VEHICLE_CLEARED',
          junction_id: 'A',
          direction: DIRECTIONS[i % DIRECTIONS.length],
          vehicle_id: `V-${i}`,
          vehicle_type: i % 5 === 0 ? VEHICLE_TYPE.TRUCK : VEHICLE_TYPE.FORKLIFT,
          sequence_no: 2,
          timestamp: '2026-12-07T10:00:01.000Z',
        }),
      );
    }

    expect(tasks).toHaveLength(200);
    const results = await Promise.all(tasks);
    expect(results.filter((r) => r.status === 'APPLIED')).toHaveLength(180);
    expect(results.filter((r) => r.status === 'DUPLICATE')).toHaveLength(20);

    await manager.drainAll();

    const snap = manager.getSnapshot('A');
    const totalQueued = Object.values(snap.queue_counts).reduce((a, b) => a + b, 0);
    expect(totalQueued).toBe(140); // 160 arrived - 20 cleared
    assertNoConflictingGreens(snap.desired_signals, manager.getActor('A').config, 'desired');
    assertNoConflictingGreens(snap.actual_signals, manager.getActor('A').config, 'actual');

    // Audit IDs strictly increasing and match DB count
    const history = repo.queryAuditHistory('A', { limit: 500 });
    const idsDesc = history.items.map((x) => x.id);
    for (let i = 1; i < idsDesc.length; i += 1) {
      expect(idsDesc[i]).toBeLessThan(idsDesc[i - 1]);
    }

    await manager.shutdown();
    db.close();
  });

  it('routes stage and tick timers through the actor and hydrates from SQLite on restart', async () => {
    const dbPath = createTempDbPath();
    let db = openDatabase(dbPath);
    let repo = new SqliteRepository(db);
    const clock = new FakeClock(1000);
    let timers = new FakeTimerScheduler(clock);

    let manager;
    const makeController = () => ({
      send: (junctionId, { commandId }) => {
        queueMicrotask(() => {
          manager.handleControllerReport(junctionId, {
            commandId,
            result: CONTROLLER_RESULTS.ACK,
          });
        });
      },
    });

    manager = new JunctionManager({
      repo,
      clock,
      timers,
      controllerPort: makeController(),
      throwOnInvariantViolation: true,
    });
    const telemetry = new TelemetryService({ repo, clock, junctionManager: manager });

    manager.createJunction({ id: 'A', name: 'Junction A' });
    await manager.drainAll();

    // Advance 2500ms -> ALL_RED(2000ms) completes -> GREEN(NS)
    await timers.advanceBy(2500, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);
    expect(manager.getSnapshot('A').active_phase).toBe('NS');

    // Queue a truck on EAST and advance past minGreenMs (10s) -> ticks fire -> YELLOW(NS->EW) -> ALL_RED -> GREEN(EW)
    await telemetry.ingest({
      event_id: 'evt-east-trk',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'TRK-EAST',
      vehicle_type: VEHICLE_TYPE.TRUCK,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:05.000Z',
    });

    // Advance 20s: 10s minGreen + 5s YELLOW + 2s ALL_RED = ~17s -> lands in GREEN(EW)
    await timers.advanceBy(20000, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);
    expect(manager.getSnapshot('A').active_phase).toBe('EW');

    await manager.shutdown();
    db.close();

    // Simulate process restart and hydrate from SQLite
    db = openDatabase(dbPath);
    repo = new SqliteRepository(db);
    timers = new FakeTimerScheduler(clock);
    manager = new JunctionManager({
      repo,
      clock,
      timers,
      controllerPort: makeController(),
      throwOnInvariantViolation: true,
    });

    const hydratedIds = manager.hydrateFromRepo({ recover: false });
    expect(hydratedIds).toEqual(['A']);
    const snap = manager.getSnapshot('A');
    expect(snap.active_phase).toBe('EW');
    expect(snap.queue_counts.EAST).toBe(1);

    await manager.shutdown();
    db.close();
  });
});
