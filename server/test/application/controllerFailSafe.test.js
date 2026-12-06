import { describe, expect, it } from 'vitest';
import { JunctionManager } from '../../src/application/junctionManager.js';
import { TelemetryService } from '../../src/application/telemetryService.js';
import {
  AUDIT_TYPES,
  CONTROLLER_RESULTS,
  CONTROLLER_STATUS,
  DEGRADED_REASONS,
  MODES,
  SIGNALS,
  STAGES,
  VEHICLE_TYPE,
} from '../../src/domain/constants.js';
import { FakeClock } from '../../src/infrastructure/clock.js';
import { openDatabase } from '../../src/infrastructure/db.js';
import {
  CONTROLLER_BEHAVIOR,
  SimulatedController,
} from '../../src/infrastructure/simulatedController.js';
import { SqliteRepository } from '../../src/infrastructure/sqliteRepository.js';
import { FakeTimerScheduler } from '../../src/infrastructure/timers.js';

function setup({ behavior = CONTROLLER_BEHAVIOR.AUTO } = {}) {
  const db = openDatabase(':memory:');
  const repo = new SqliteRepository(db);
  const clock = new FakeClock(1000);
  const timers = new FakeTimerScheduler(clock);

  let manager;
  const controller = new SimulatedController({
    clock,
    timers,
    onReport: (junctionId, report) => manager.handleControllerReport(junctionId, report),
    autoLatencyMs: 150,
  });

  manager = new JunctionManager({
    repo,
    clock,
    timers,
    controllerPort: controller,
    throwOnInvariantViolation: true,
  });
  const telemetry = new TelemetryService({ repo, clock, junctionManager: manager });

  if (behavior !== CONTROLLER_BEHAVIOR.AUTO) {
    controller.setBehavior('A', behavior);
  }
  manager.createJunction({ id: 'A', name: 'Junction A' });

  return { db, repo, clock, timers, controller, manager, telemetry };
}

describe('SimulatedController & DEGRADED fail-safe', () => {
  it('progresses from ALL_RED to GREEN only after AUTO ACK and allRedMs elapsed', async () => {
    const { db, repo, timers, manager } = setup();

    // Initially AWAITING_ACK on ALL_RED with actual_signals = null
    expect(manager.getSnapshot('A').actual_signals).toBeNull();

    // Advance 150ms -> controller ACKs initial ALL_RED
    await timers.advanceBy(150, () => manager.drainAll());
    let snap = manager.getSnapshot('A');
    expect(snap.stage).toBe(STAGES.ALL_RED);
    expect(snap.stage_status).toBe('CONFIRMED');
    expect(snap.actual_signals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });
    expect(repo.getControllerCommand('cmd-A-v1').status).toBe('ACKED');

    // Advance 2000ms + 150ms -> GREEN(NS) confirmed
    await timers.advanceBy(2200, () => manager.drainAll());
    snap = manager.getSnapshot('A');
    expect(snap.stage).toBe(STAGES.GREEN);
    expect(snap.active_phase).toBe('NS');
    expect(snap.controller.status).toBe(CONTROLLER_STATUS.ONLINE);

    await manager.shutdown();
    db.close();
  });

  it('enters DEGRADED(NACK) on controller NACK and sends fail-safe ALL_RED once', async () => {
    const { db, timers, controller, manager, telemetry } = setup({
      behavior: CONTROLLER_BEHAVIOR.MANUAL_ACK,
    });

    // Confirm initial ALL_RED -> wait allRedMs -> sends GREEN(NS)
    controller.submitReport('A', { result: CONTROLLER_RESULTS.ACK });
    await manager.drainAll();
    await timers.advanceBy(2000, () => manager.drainAll());

    const greenCmd = manager.getSnapshot('A').controller.pending_command_id;
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);

    // Controller NACKs GREEN(NS)
    controller.submitReport('A', { command_id: greenCmd, result: CONTROLLER_RESULTS.NACK });
    await manager.drainAll();

    const snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.DEGRADED);
    expect(snap.degraded_reason).toBe(DEGRADED_REASONS.NACK);
    expect(snap.stage).toBe(STAGES.ALL_RED);
    expect(snap.desired_signals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });

    // Even if controller ACKs the fail-safe ALL_RED, mode stays DEGRADED and never transitions to GREEN
    controller.submitReport('A', { result: CONTROLLER_RESULTS.ACK });
    await manager.drainAll();
    await timers.advanceBy(10000, () => manager.drainAll());
    expect(manager.getSnapshot('A').mode).toBe(MODES.DEGRADED);
    expect(manager.getSnapshot('A').stage).toBe(STAGES.ALL_RED);

    // Telemetry still accepted and queued while DEGRADED
    const res = await telemetry.ingest({
      event_id: 'evt-deg-1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'FK-9',
      vehicle_type: VEHICLE_TYPE.FORKLIFT,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:00.000Z',
    });
    expect(res.status).toBe('APPLIED');
    expect(manager.getSnapshot('A').queue_counts.NORTH).toBe(1);

    await manager.shutdown();
    db.close();
  });

  it('supports armed one-shot OFFLINE response and sets controller.status = OFFLINE', async () => {
    const { db, timers, controller, manager } = setup();

    // Let initial ALL_RED -> GREEN(NS) finish
    await timers.advanceBy(2400, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);

    // Arm OFFLINE when nothing is currently pending
    const armed = controller.submitReport('A', { result: CONTROLLER_RESULTS.OFFLINE });
    expect(armed.status).toBe('ARMED');

    // Trigger a command by switching to MANUAL_ACK? Or send via telemetry -> switch to EW after minGreenMs
    await manager.dispatchEvent('A', {
      type: 'CONTROLLER_REPORT',
      commandId: 'unmatched',
      result: CONTROLLER_RESULTS.OFFLINE,
    });
    const snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.DEGRADED);
    expect(snap.degraded_reason).toBe(DEGRADED_REASONS.OFFLINE);
    expect(snap.controller.status).toBe(CONTROLLER_STATUS.OFFLINE);

    await manager.shutdown();
    db.close();
  });

  it('enters DEGRADED(DIVERGENCE) when reported_signals differ from desired_signals', async () => {
    const { db, controller, manager } = setup({ behavior: CONTROLLER_BEHAVIOR.MANUAL_ACK });

    // Desired is ALL_RED, controller reports NORTH=GREEN!
    controller.submitReport('A', {
      result: CONTROLLER_RESULTS.ACK,
      reported_signals: {
        NORTH: SIGNALS.GREEN,
        SOUTH: SIGNALS.RED,
        EAST: SIGNALS.RED,
        WEST: SIGNALS.RED,
      },
    });
    await manager.drainAll();

    const snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.DEGRADED);
    expect(snap.degraded_reason).toBe(DEGRADED_REASONS.DIVERGENCE);
    expect(snap.desired_signals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });
    expect(snap.actual_signals.NORTH).toBe(SIGNALS.GREEN);

    await manager.shutdown();
    db.close();
  });

  it('flags critical INVARIANT_VIOLATION and enters DEGRADED if controller reports conflicting greens', async () => {
    const { db, repo, controller, manager } = setup({ behavior: CONTROLLER_BEHAVIOR.MANUAL_ACK });

    controller.submitReport('A', {
      result: CONTROLLER_RESULTS.ACK,
      reported_signals: {
        NORTH: SIGNALS.GREEN,
        SOUTH: SIGNALS.RED,
        EAST: SIGNALS.GREEN,
        WEST: SIGNALS.RED,
      },
    });
    await manager.drainAll();

    const snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.DEGRADED);
    expect(snap.degraded_reason).toBe(DEGRADED_REASONS.INVARIANT_VIOLATION);

    const invAudit = repo.queryAuditHistory('A', { type: AUDIT_TYPES.INVARIANT_VIOLATION });
    expect(invAudit.items).toHaveLength(1);
    expect(invAudit.items[0].details.critical).toBe(true);

    await manager.shutdown();
    db.close();
  });

  it('enters DEGRADED(ACK_TIMEOUT) at ackTimeoutMs and logs LATE_ACK without auto-recovery when delayed ACK arrives', async () => {
    const { db, repo, timers, controller, manager } = setup({
      behavior: CONTROLLER_BEHAVIOR.MANUAL_ACK,
    });

    const firstCmd = manager.getSnapshot('A').controller.pending_command_id;
    expect(firstCmd).toBe('cmd-A-v1');

    // Delayed ACK at 4000ms (> ackTimeoutMs 3000ms)
    controller.submitReport('A', {
      command_id: firstCmd,
      result: CONTROLLER_RESULTS.ACK,
      delay_ms: 4000,
    });

    // At 3000ms -> ACK_TIMEOUT fires -> DEGRADED(ACK_TIMEOUT)
    await timers.advanceBy(3000, () => manager.drainAll());
    let snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.DEGRADED);
    expect(snap.degraded_reason).toBe(DEGRADED_REASONS.ACK_TIMEOUT);
    expect(repo.getControllerCommand(firstCmd).status).toBe('TIMED_OUT');

    // At 4000ms -> delayed ACK arrives -> LATE_ACK audited, command becomes LATE_ACKED, still DEGRADED!
    await timers.advanceBy(1500, () => manager.drainAll());
    snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.DEGRADED);
    expect(repo.getControllerCommand(firstCmd).status).toBe('LATE_ACKED');

    const lateAckAudit = repo.queryAuditHistory('A', { type: AUDIT_TYPES.LATE_ACK });
    expect(lateAckAudit.items).toHaveLength(1);

    await manager.shutdown();
    db.close();
  });
});
