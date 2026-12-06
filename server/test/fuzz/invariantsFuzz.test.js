import { describe, expect, it } from 'vitest';
import {
  CONTROLLER_RESULTS,
  DIRECTIONS,
  EVENTS,
  VEHICLE_TYPES,
} from '../../src/domain/constants.js';
import { assertSafeTransition } from '../../src/domain/invariants.js';
import { validateJunctionConfig } from '../../src/domain/junctionConfig.js';
import { bootstrapJunctionState, reduce } from '../../src/domain/stateMachine.js';
import { applyTelemetryToQueue, classifyTelemetry, TELEMETRY_ACTIONS } from '../../src/domain/telemetryOrdering.js';
import { VehicleQueue } from '../../src/domain/vehicleQueue.js';

/**
 * Deterministic Mulberry32 PRNG for reproducible fuzz testing.
 * @param {number} seed
 */
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Seeded random-event safety invariant fuzzing (10,000 events)', () => {
  it('never violates any safety invariant across 10,000 reproducible random events', () => {
    const SEED = 20261207;
    const TOTAL_EVENTS = 10000;
    const rng = createRng(SEED);

    const config = validateJunctionConfig({ id: 'FUZZ', name: 'Fuzz Junction' });
    let now = 10000;
    let state = bootstrapJunctionState(config, now).state;
    const queue = new VehicleQueue();
    const tracks = new Map();

    const vehiclePool = Array.from({ length: 12 }, (_, i) => `VEH-${i}`);
    const operators = ['op-1', 'op-2', 'op-3'];

    for (let step = 0; step < TOTAL_EVENTS; step += 1) {
      // Advance simulated clock deterministically
      const deltaMs = Math.floor(rng() * 3500);
      now += deltaMs;

      const roll = rng();
      let event = null;
      let prevState = state;

      if (roll < 0.36) {
        // Telemetry arrival or clearance (including out-of-order sequences)
        const vId = vehiclePool[Math.floor(rng() * vehiclePool.length)];
        const dir = DIRECTIONS[Math.floor(rng() * DIRECTIONS.length)];
        const vType = VEHICLE_TYPES[Math.floor(rng() * VEHICLE_TYPES.length)];
        const eventType = rng() < 0.62 ? 'VEHICLE_ARRIVED' : 'VEHICLE_CLEARED';
        const lastSeq = tracks.get(vId) ?? 0;
        // 80% increasing seq, 20% stale/out-of-order seq
        const seq = rng() < 0.8 ? lastSeq + 1 : Math.max(0, lastSeq - 1);

        const telemetry = {
          event_id: `fuzz-evt-${step}`,
          event_type: eventType,
          junction_id: config.id,
          direction: dir,
          vehicle_id: vId,
          vehicle_type: vType,
          sequence_no: seq,
          timestamp: new Date(now).toISOString(),
        };

        if (classifyTelemetry(tracks.get(vId), telemetry) === TELEMETRY_ACTIONS.APPLY) {
          applyTelemetryToQueue(queue, telemetry, now, config);
          tracks.set(vId, seq);
          event = { type: EVENTS.TELEMETRY_APPLIED, telemetry };
        }
      } else if (roll < 0.54) {
        // Controller report (valid ACK, NACK, OFFLINE, late ACK, divergence, or rogue conflicting green)
        const pending = state.controller.pendingCommandId;
        const cmdId = pending && rng() < 0.85 ? pending : `cmd-stale-${step}`;
        const rRoll = rng();
        let result = CONTROLLER_RESULTS.ACK;
        let reportedSignals;

        if (rRoll < 0.72) {
          result = CONTROLLER_RESULTS.ACK;
          if (rng() < 0.04) {
            // Divergent signals
            reportedSignals = { NORTH: 'GREEN', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' };
          } else if (rng() < 0.02) {
            // Rogue conflicting greens from hardware fault
            reportedSignals = { NORTH: 'GREEN', SOUTH: 'RED', EAST: 'GREEN', WEST: 'RED' };
          }
        } else if (rRoll < 0.86) {
          result = CONTROLLER_RESULTS.NACK;
        } else {
          result = CONTROLLER_RESULTS.OFFLINE;
        }

        event = {
          type: EVENTS.CONTROLLER_REPORT,
          commandId: cmdId,
          result,
          reportedSignals,
        };
      } else if (roll < 0.68) {
        event = { type: EVENTS.TIMER_STAGE };
      } else if (roll < 0.78) {
        event = { type: EVENTS.TIMER_TICK };
      } else if (roll < 0.83) {
        event = { type: EVENTS.TIMER_ACK_TIMEOUT };
      } else if (roll < 0.87) {
        event = { type: EVENTS.TIMER_MANUAL_EXPIRY };
      } else if (roll < 0.90) {
        event = { type: EVENTS.TIMER_EMERGENCY_MAX_HOLD };
      } else if (roll < 0.95) {
        event = {
          type: EVENTS.COMMAND_MANUAL_GREEN,
          direction: DIRECTIONS[Math.floor(rng() * DIRECTIONS.length)],
          duration_sec: 10 + Math.floor(rng() * 120),
          operator_id: operators[Math.floor(rng() * operators.length)],
        };
      } else if (roll < 0.985) {
        event = {
          type: EVENTS.COMMAND_RETURN_TO_AUTOMATIC,
          operator_id: operators[Math.floor(rng() * operators.length)],
        };
      } else {
        // Periodic crash & boot recovery
        event = { type: EVENTS.BOOT_RECOVERY };
      }

      if (event) {
        const res = reduce(prevState, event, {
          now,
          config,
          queues: queue,
          throwOnInvariantViolation: true,
        });
        assertSafeTransition(prevState, res.state, {
          now,
          config,
          queues: queue,
          isBootRecovery: event.type === EVENTS.BOOT_RECOVERY,
        });
        state = res.state;
      }
    }

    expect(state.version).toBeGreaterThan(1);
  });
});
