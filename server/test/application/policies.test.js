import { describe, expect, it } from 'vitest';
import { JunctionManager } from '../../src/application/junctionManager.js';
import { TelemetryService } from '../../src/application/telemetryService.js';
import {
  AUDIT_TYPES,
  CONTROLLER_RESULTS,
  MODES,
  SIGNALS,
  STAGES,
  VEHICLE_TYPE,
} from '../../src/domain/constants.js';
import { FakeClock } from '../../src/infrastructure/clock.js';
import { openDatabase } from '../../src/infrastructure/db.js';
import { SimulatedController } from '../../src/infrastructure/simulatedController.js';
import { SqliteRepository } from '../../src/infrastructure/sqliteRepository.js';
import { FakeTimerScheduler } from '../../src/infrastructure/timers.js';

async function setupToGreenNS() {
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

  manager.createJunction({ id: 'A', name: 'Junction A' });
  await timers.advanceBy(2400, () => manager.drainAll());
  expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);
  expect(manager.getSnapshot('A').active_phase).toBe('NS');

  return { db, repo, clock, timers, controller, manager, telemetry };
}

describe('Emergency preemption & manual override policies (Section 5.7)', () => {
  it('preempts immediately through full YELLOW and ALL_RED when emergency arrives on other phase', async () => {
    const { db, timers, manager, telemetry } = await setupToGreenNS();

    // Arrive EMERGENCY on EAST (other phase than active NS) right away (ignoring minGreenMs)
    await telemetry.ingest({
      event_id: 'em-1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'AMB-1',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:00.000Z',
    });

    // Must be in YELLOW(NS -> EW), never skipping clearance!
    let snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.EMERGENCY);
    expect(snap.stage).toBe(STAGES.YELLOW);
    expect(snap.active_phase).toBe('NS');
    expect(snap.next_phase).toBe('EW');

    // Halfway through YELLOW (2500ms) -> still YELLOW
    await timers.advanceBy(2500, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.YELLOW);

    // Finish YELLOW (5000ms + 150ms ACK) -> ALL_RED(EW)
    await timers.advanceBy(2800, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.ALL_RED);

    // Finish ALL_RED (2000ms + 150ms ACK) -> GREEN(EW)
    await timers.advanceBy(2300, () => manager.drainAll());
    snap = manager.getSnapshot('A');
    expect(snap.stage).toBe(STAGES.GREEN);
    expect(snap.active_phase).toBe('EW');
    expect(snap.mode).toBe(MODES.EMERGENCY);

    // Emergency clears -> returns to AUTOMATIC, keeps current green
    await telemetry.ingest({
      event_id: 'em-1-clr',
      event_type: 'VEHICLE_CLEARED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'AMB-1',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 2,
      timestamp: '2026-12-07T10:00:10.000Z',
    });
    snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.AUTOMATIC);
    expect(snap.stage).toBe(STAGES.GREEN);
    expect(snap.active_phase).toBe('EW');

    await manager.shutdown();
    db.close();
  });

  it('holds green when emergency target phase is already GREEN, and serves oldest of two emergencies first', async () => {
    const { db, timers, manager, telemetry } = await setupToGreenNS();

    // Emergency 1 on NORTH (already GREEN)
    await telemetry.ingest({
      event_id: 'em-n1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'AMB-N',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:00.000Z',
    });
    expect(manager.getSnapshot('A').mode).toBe(MODES.EMERGENCY);
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);
    expect(manager.getSnapshot('A').active_phase).toBe('NS');

    // Emergency 2 arrives later on WEST -> oldest (NS) keeps green first
    await timers.advanceBy(500, () => manager.drainAll());
    await telemetry.ingest({
      event_id: 'em-w1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'WEST',
      vehicle_id: 'AMB-W',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:01.000Z',
    });
    expect(manager.getSnapshot('A').emergency.phase).toBe('NS');
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);

    // Clear Emergency 1 -> immediately transitions to serve Emergency 2 (EW)
    await telemetry.ingest({
      event_id: 'em-n1-clr',
      event_type: 'VEHICLE_CLEARED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'AMB-N',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 2,
      timestamp: '2026-12-07T10:00:05.000Z',
    });
    expect(manager.getSnapshot('A').mode).toBe(MODES.EMERGENCY);
    expect(manager.getSnapshot('A').emergency.phase).toBe('EW');
    expect(manager.getSnapshot('A').stage).toBe(STAGES.YELLOW);

    await timers.advanceBy(7600, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);
    expect(manager.getSnapshot('A').active_phase).toBe('EW');

    await manager.shutdown();
    db.close();
  });

  it('retargets nextPhase during YELLOW without shortening clearance when emergency arrives', async () => {
    const { db, timers, manager, telemetry } = await setupToGreenNS();

    // Start a manual override to EW (enters YELLOW NS -> EW)
    await manager.submitCommand('A', {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'EAST',
      operator_id: 'op-1',
    });
    expect(manager.getSnapshot('A').stage).toBe(STAGES.YELLOW);
    expect(manager.getSnapshot('A').next_phase).toBe('EW');

    // Wait 2000ms into YELLOW (after ACK), then emergency arrives on NORTH
    await timers.advanceBy(2000, () => manager.drainAll());
    const deadlineBefore = manager.getSnapshot('A').stage_deadline_at;

    await telemetry.ingest({
      event_id: 'em-retarget',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'AMB-RET',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:02.000Z',
    });

    const snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.EMERGENCY);
    expect(snap.stage).toBe(STAGES.YELLOW);
    expect(snap.next_phase).toBe('NS');
    // Deadline preserved (not shortened)
    expect(snap.stage_deadline_at).toBe(deadlineBefore);

    // Finishes clearance -> GREEN(NS)
    await timers.advanceBy(6000, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);
    expect(manager.getSnapshot('A').active_phase).toBe('NS');

    await manager.shutdown();
    db.close();
  });

  it('drops stuck emergency after emergencyMaxHoldMs and lets scheduler resume', async () => {
    const { db, repo, timers, manager, telemetry } = await setupToGreenNS();

    await telemetry.ingest({
      event_id: 'em-stuck',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'AMB-STUCK',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:00.000Z',
    });
    // Also queue normal truck on EAST
    await telemetry.ingest({
      event_id: 'trk-east',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'TRK-E',
      vehicle_type: VEHICLE_TYPE.TRUCK,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:05.000Z',
    });

    // Advance 90s -> EMERGENCY_HOLD_EXPIRED fires -> mode returns to AUTOMATIC
    await timers.advanceBy(90500, () => manager.drainAll());
    expect(manager.getSnapshot('A').mode).toBe(MODES.AUTOMATIC);
    const expiredAudit = repo.queryAuditHistory('A', { type: AUDIT_TYPES.EMERGENCY_HOLD_EXPIRED });
    expect(expiredAudit.items).toHaveLength(1);

    // Scheduler can now rotate to EAST (tick + 5s YELLOW + 2s ALL_RED < 10s)
    await timers.advanceBy(10000, () => manager.drainAll());
    expect(manager.getSnapshot('A').active_phase).toBe('EW');

    await manager.shutdown();
    db.close();
  });

  it('queues and audits EMERGENCY_WHILE_DEGRADED without altering ALL_RED signals', async () => {
    const { db, repo, manager, telemetry } = await setupToGreenNS();

    await manager.dispatchEvent('A', {
      type: 'CONTROLLER_REPORT',
      commandId: 'x',
      result: CONTROLLER_RESULTS.OFFLINE,
    });
    expect(manager.getSnapshot('A').mode).toBe(MODES.DEGRADED);

    await telemetry.ingest({
      event_id: 'em-deg',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'AMB-DEG',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:00.000Z',
    });

    const snap = manager.getSnapshot('A');
    expect(snap.mode).toBe(MODES.DEGRADED);
    expect(snap.desired_signals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });
    expect(snap.queue_counts.NORTH).toBe(1);
    expect(
      repo.queryAuditHistory('A', { type: AUDIT_TYPES.EMERGENCY_WHILE_DEGRADED }).items,
    ).toHaveLength(1);

    await manager.shutdown();
    db.close();
  });

  it('enforces manual lock single-holder, TTL expiry, preemption by emergency, and operator conflicts', async () => {
    const { db, repo, timers, manager, telemetry } = await setupToGreenNS();

    // Operator 1 takes lock on already-GREEN NS for 30s
    const grant = await manager.submitCommand('A', {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'NORTH',
      duration_sec: 30,
      operator_id: 'op-1',
    });
    expect(grant.outcome.accepted).toBe(true);
    expect(grant.snapshot.mode).toBe(MODES.MANUAL);
    expect(grant.snapshot.stage).toBe(STAGES.GREEN);

    // Operator 2 is rejected with 409 MANUAL_LOCKED_BY_OTHER
    await expect(
      manager.submitCommand('A', {
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'op-2',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'MANUAL_LOCKED_BY_OTHER' });

    // Operator 2 cannot RETURN_TO_AUTOMATIC either
    await expect(
      manager.submitCommand('A', {
        type: 'RETURN_TO_AUTOMATIC',
        operator_id: 'op-2',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'MANUAL_LOCKED_BY_OTHER' });

    // Same operator (op-1) can switch target to EAST -> runs YELLOW -> ALL_RED -> GREEN(EW)
    await manager.submitCommand('A', {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'EAST',
      duration_sec: 30,
      operator_id: 'op-1',
    });
    await timers.advanceBy(7600, () => manager.drainAll());
    expect(manager.getSnapshot('A').active_phase).toBe('EW');
    expect(manager.getSnapshot('A').mode).toBe(MODES.MANUAL);

    // Emergency arrives during MANUAL -> preempts manual lock!
    await telemetry.ingest({
      event_id: 'em-preempt-man',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'AMB-MAN',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:10.000Z',
    });
    expect(manager.getSnapshot('A').mode).toBe(MODES.EMERGENCY);
    expect(manager.getSnapshot('A').manual).toBeNull();
    expect(
      repo.queryAuditHistory('A', { type: AUDIT_TYPES.MANUAL_PREEMPTED_BY_EMERGENCY }).items,
    ).toHaveLength(1);

    // Manual request & RETURN_TO_AUTOMATIC during EMERGENCY rejected with 409 EMERGENCY_ACTIVE
    await expect(
      manager.submitCommand('A', {
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'op-1',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EMERGENCY_ACTIVE' });
    await expect(
      manager.submitCommand('A', {
        type: 'RETURN_TO_AUTOMATIC',
        operator_id: 'op-1',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EMERGENCY_ACTIVE' });

    // Clear emergency -> AUTOMATIC; take manual lock and test TTL expiry
    await telemetry.ingest({
      event_id: 'em-preempt-clr',
      event_type: 'VEHICLE_CLEARED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'AMB-MAN',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 2,
      timestamp: '2026-12-07T10:00:20.000Z',
    });
    await timers.advanceBy(7600, () => manager.drainAll());
    expect(manager.getSnapshot('A').mode).toBe(MODES.AUTOMATIC);

    await manager.submitCommand('A', {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'NORTH',
      duration_sec: 15,
      operator_id: 'op-1',
    });
    expect(manager.getSnapshot('A').mode).toBe(MODES.MANUAL);

    await timers.advanceBy(15000, () => manager.drainAll());
    expect(manager.getSnapshot('A').mode).toBe(MODES.AUTOMATIC);
    expect(
      repo.queryAuditHistory('A', { type: AUDIT_TYPES.MANUAL_EXPIRED }).items,
    ).toHaveLength(1);

    await manager.shutdown();
    db.close();
  });

  it('supports idempotent command_id, RETURN_TO_AUTOMATIC no-op, and DEGRADED recovery rules', async () => {
    const { db, repo, timers, manager } = await setupToGreenNS();

    // RETURN_TO_AUTOMATIC in AUTOMATIC is a no-op
    const noop = await manager.submitCommand('A', {
      type: 'RETURN_TO_AUTOMATIC',
      operator_id: 'op-1',
    });
    expect(noop.outcome.status).toBe('NO_OP');

    // Idempotent command_id: first call grants lock to op-1
    const first = await manager.submitCommand('A', {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'NORTH',
      operator_id: 'op-1',
      command_id: 'cmd-idemp-1',
    });
    expect(first.outcome.accepted).toBe(true);

    // Retry with same command_id returns same outcome with idempotent_replay: true
    const replay = await manager.submitCommand('A', {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'NORTH',
      operator_id: 'op-1',
      command_id: 'cmd-idemp-1',
    });
    expect(replay.outcome.idempotent_replay).toBe(true);
    expect(replay.outcome.expires_at).toBe(first.outcome.expires_at);

    // Rejected command with command_id also replays same 409 without duplicating audit rows
    await expect(
      manager.submitCommand('A', {
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'op-2',
        command_id: 'cmd-reject-1',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'MANUAL_LOCKED_BY_OTHER' });

    const rejectCountBefore = repo.queryAuditHistory('A', {
      type: AUDIT_TYPES.MANUAL_REJECTED,
    }).items.length;

    await expect(
      manager.submitCommand('A', {
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'op-2',
        command_id: 'cmd-reject-1',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'MANUAL_LOCKED_BY_OTHER' });

    expect(
      repo.queryAuditHistory('A', { type: AUDIT_TYPES.MANUAL_REJECTED }).items.length,
    ).toBe(rejectCountBefore);

    // Release manual lock, then force DEGRADED(OFFLINE) -> recovery rejected while OFFLINE
    await manager.submitCommand('A', {
      type: 'RETURN_TO_AUTOMATIC',
      operator_id: 'op-1',
    });
    await manager.dispatchEvent('A', {
      type: 'CONTROLLER_REPORT',
      commandId: 'any',
      result: CONTROLLER_RESULTS.OFFLINE,
    });
    expect(manager.getSnapshot('A').mode).toBe(MODES.DEGRADED);

    await expect(
      manager.submitCommand('A', {
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'NORTH',
        operator_id: 'op-1',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'DEGRADED' });

    await expect(
      manager.submitCommand('A', {
        type: 'RETURN_TO_AUTOMATIC',
        operator_id: 'op-1',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONTROLLER_OFFLINE' });

    // Force DEGRADED(NACK) where controller is still ONLINE -> RETURN_TO_AUTOMATIC recovers via ALL_RED!
    await manager.dispatchEvent('A', {
      type: 'CONTROLLER_REPORT',
      commandId: manager.getSnapshot('A').controller.pending_command_id,
      result: CONTROLLER_RESULTS.ACK,
    });
    expect(manager.getSnapshot('A').controller.status).toBe('ONLINE');

    const rec = await manager.submitCommand('A', {
      type: 'RETURN_TO_AUTOMATIC',
      operator_id: 'op-1',
    });
    expect(rec.outcome.status).toBe('RECOVERING');
    expect(rec.snapshot.stage).toBe(STAGES.ALL_RED);

    await timers.advanceBy(2400, () => manager.drainAll());
    expect(manager.getSnapshot('A').mode).toBe(MODES.AUTOMATIC);
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);

    await manager.shutdown();
    db.close();
  });
});
