import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerRuntime } from '../../src/bootstrap/runtime.js';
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
import { FakeTimerScheduler } from '../../src/infrastructure/timers.js';

const tempDirs = [];

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interlock-crash-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'interlock.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('Crash Recovery Boot Protocol (Section 5.12)', () => {
  it('simulates kill mid-YELLOW with MANUAL active: abandons pending cmd, clears manual, forces ALL_RED, then resumes safely', async () => {
    const dbPath = createTempDbPath();
    const clock = new FakeClock(1000);
    let timers = new FakeTimerScheduler(clock);

    // Boot 1: bring Junction A to GREEN(NS), queue truck on EAST, start manual override to EW (enters YELLOW)
    let rt = createServerRuntime({
      dbPath,
      clock,
      timers,
      autoLatencyMs: 150,
      throwOnInvariantViolation: true,
    });
    await timers.advanceBy(2400, () => rt.manager.drainAll());
    expect(rt.manager.getSnapshot('A').stage).toBe(STAGES.GREEN);

    await rt.telemetryService.ingest({
      event_id: 'cr-trk-1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'TRK-CR-1',
      vehicle_type: VEHICLE_TYPE.TRUCK,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:00.000Z',
    });

    // Switch controller to MANUAL_ACK so YELLOW command stays PENDING when killed
    rt.controller.setBehavior('A', 'MANUAL_ACK');
    await rt.manager.submitCommand('A', {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'EAST',
      operator_id: 'op-1',
    });

    const preCrashSnap = rt.manager.getSnapshot('A');
    expect(preCrashSnap.stage).toBe(STAGES.YELLOW);
    expect(preCrashSnap.mode).toBe(MODES.MANUAL);
    const abandonedCmdId = preCrashSnap.controller.pending_command_id;
    expect(abandonedCmdId).toBeTruthy();

    // Simulate abrupt process kill (close without waiting for ACK)
    await rt.close();

    // Boot 2: restart from same SQLite DB -> boot recovery runs automatically
    clock.advanceBy(500);
    timers = new FakeTimerScheduler(clock);
    rt = createServerRuntime({
      dbPath,
      clock,
      timers,
      autoLatencyMs: 150,
      throwOnInvariantViolation: true,
    });

    // Must force ALL_RED, distrust actual_signals, set controller UNKNOWN, clear manual, abandon pending cmd
    let snap = rt.manager.getSnapshot('A');
    expect(snap.stage).toBe(STAGES.ALL_RED);
    expect(snap.desired_signals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });
    expect(snap.actual_signals).toBeNull();
    expect(snap.controller.status).toBe(CONTROLLER_STATUS.UNKNOWN);
    expect(snap.mode).toBe(MODES.AUTOMATIC);
    expect(snap.manual).toBeNull();
    expect(snap.queue_counts.EAST).toBe(1);
    expect(snap.next_phase).toBe('EW');

    expect(rt.repo.getControllerCommand(abandonedCmdId).status).toBe('ABANDONED');
    expect(
      rt.repo.queryAuditHistory('A', { type: AUDIT_TYPES.CRASH_RECOVERY_STARTED }).items,
    ).toHaveLength(1);
    expect(
      rt.repo.queryAuditHistory('A', { type: AUDIT_TYPES.MANUAL_CLEARED_ON_RECOVERY }).items,
    ).toHaveLength(1);

    // Wait for AUTO ACK (150ms) + allRedMs (2000ms) + GREEN ACK (150ms) -> GREEN(EW)
    await timers.advanceBy(2400, () => rt.manager.drainAll());
    snap = rt.manager.getSnapshot('A');
    expect(snap.stage).toBe(STAGES.GREEN);
    expect(snap.active_phase).toBe('EW');
    expect(snap.controller.status).toBe(CONTROLLER_STATUS.ONLINE);

    await rt.close();
  });

  it('simulates kill mid-ALL_RED with EMERGENCY queued: recomputes EMERGENCY mode and resumes safely', async () => {
    const dbPath = createTempDbPath();
    const clock = new FakeClock(1000);
    let timers = new FakeTimerScheduler(clock);

    let rt = createServerRuntime({
      dbPath,
      clock,
      timers,
      autoLatencyMs: 150,
      throwOnInvariantViolation: true,
    });
    // Pause in initial ALL_RED after queuing an EMERGENCY on EAST
    await rt.telemetryService.ingest({
      event_id: 'cr-em-1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'AMB-CR',
      vehicle_type: VEHICLE_TYPE.EMERGENCY,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:00.000Z',
    });
    expect(rt.manager.getSnapshot('A').stage).toBe(STAGES.ALL_RED);
    expect(rt.manager.getSnapshot('A').mode).toBe(MODES.EMERGENCY);
    await rt.close();

    // Restart -> stays EMERGENCY, forces fresh ALL_RED gate, then goes GREEN(EW)
    clock.advanceBy(1000);
    timers = new FakeTimerScheduler(clock);
    rt = createServerRuntime({
      dbPath,
      clock,
      timers,
      autoLatencyMs: 150,
      throwOnInvariantViolation: true,
    });
    expect(rt.manager.getSnapshot('A').stage).toBe(STAGES.ALL_RED);
    expect(rt.manager.getSnapshot('A').mode).toBe(MODES.EMERGENCY);
    expect(rt.manager.getSnapshot('A').next_phase).toBe('EW');

    await timers.advanceBy(2400, () => rt.manager.drainAll());
    expect(rt.manager.getSnapshot('A').stage).toBe(STAGES.GREEN);
    expect(rt.manager.getSnapshot('A').active_phase).toBe('EW');
    expect(rt.manager.getSnapshot('A').mode).toBe(MODES.EMERGENCY);

    await rt.close();
  });

  it('keeps DEGRADED across crash recovery and enters DEGRADED(ACK_TIMEOUT) if recovery gets no ACK', async () => {
    const dbPath = createTempDbPath();
    const clock = new FakeClock(1000);
    let timers = new FakeTimerScheduler(clock);

    let rt = createServerRuntime({
      dbPath,
      clock,
      timers,
      autoLatencyMs: 150,
      throwOnInvariantViolation: true,
    });
    await rt.manager.dispatchEvent('A', {
      type: 'CONTROLLER_REPORT',
      commandId: 'cmd-A-v1',
      result: CONTROLLER_RESULTS.NACK,
    });
    expect(rt.manager.getSnapshot('A').mode).toBe(MODES.DEGRADED);
    await rt.close();

    // Restart -> remains DEGRADED even after controller ACKs ALL_RED
    clock.advanceBy(500);
    timers = new FakeTimerScheduler(clock);
    rt = createServerRuntime({
      dbPath,
      clock,
      timers,
      autoLatencyMs: 150,
      throwOnInvariantViolation: true,
    });
    await timers.advanceBy(5000, () => rt.manager.drainAll());
    expect(rt.manager.getSnapshot('A').mode).toBe(MODES.DEGRADED);
    expect(rt.manager.getSnapshot('A').stage).toBe(STAGES.ALL_RED);

    // Recover manually, then crash and reboot with silent controller -> ACK_TIMEOUT -> DEGRADED
    await rt.manager.submitCommand('A', {
      type: 'RETURN_TO_AUTOMATIC',
      operator_id: 'op-1',
    });
    await rt.close();

    // New runtime where controller never responds (MANUAL_ACK on boot)
    // Simulating silent controller by replacing controllerPort with no-op after hydration?
    // Even simpler: verify with normal runtime + armed timeout via controller.setBehavior before boot?
    // We can use JunctionManager directly with a silent controllerPort to test Section 5.12 bullet 6.
    const silentTimers = new FakeTimerScheduler(clock);
    const rt2 = createServerRuntime({
      dbPath,
      clock,
      timers: silentTimers,
      autoLatencyMs: 999999, // never ACKs before 3000ms ackTimeoutMs
      throwOnInvariantViolation: true,
    });
    await silentTimers.advanceBy(3100, () => rt2.manager.drainAll());
    expect(rt2.manager.getSnapshot('A').mode).toBe(MODES.DEGRADED);
    expect(rt2.manager.getSnapshot('A').degraded_reason).toBe(DEGRADED_REASONS.ACK_TIMEOUT);

    await rt2.close();
  });
});
