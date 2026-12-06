import {
  AUDIT_TYPES,
  EFFECTS,
  MODES,
  STAGES,
  STAGE_STATUS,
  TIMER_KINDS,
  VEHICLE_TYPE,
} from './constants.js';
import { findPhaseByDirection } from './junctionConfig.js';
import { VehicleQueue } from './vehicleQueue.js';

/**
 * Find the oldest non-suppressed waiting EMERGENCY vehicle and its phase.
 * Deterministic tie-break by vehicleId.
 *
 * @param {VehicleQueue | Array<import('./vehicleQueue.js').QueueEntry>} queues
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @param {string[]} [suppressedEmergencyIds]
 */
export function findActiveEmergency(queues, config, suppressedEmergencyIds = []) {
  const q = queues instanceof VehicleQueue ? queues : new VehicleQueue(queues || []);
  const suppressed = new Set(suppressedEmergencyIds);
  let oldest = null;

  for (const entry of q.entries.values()) {
    if (entry.vehicleType !== VEHICLE_TYPE.EMERGENCY) continue;
    if (suppressed.has(entry.vehicleId)) continue;
    const phase = findPhaseByDirection(config, entry.direction);
    if (!phase) continue;

    if (
      !oldest ||
      entry.arrivedAt < oldest.entry.arrivedAt ||
      (entry.arrivedAt === oldest.entry.arrivedAt && entry.vehicleId < oldest.entry.vehicleId)
    ) {
      oldest = { entry, phase };
    }
  }
  return oldest;
}

/**
 * Find all waiting EMERGENCY vehicle IDs on a specific phase.
 * @param {VehicleQueue | Array<import('./vehicleQueue.js').QueueEntry>} queues
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @param {string} phaseId
 * @returns {string[]}
 */
export function listEmergencyVehicleIdsInPhase(queues, config, phaseId) {
  const q = queues instanceof VehicleQueue ? queues : new VehicleQueue(queues || []);
  const ids = [];
  for (const entry of q.entries.values()) {
    if (entry.vehicleType !== VEHICLE_TYPE.EMERGENCY) continue;
    const phase = findPhaseByDirection(config, entry.direction);
    if (phase && phase.id === phaseId) {
      ids.push(entry.vehicleId);
    }
  }
  return ids;
}

/**
 * Reconcile emergency mode and preemption against current waiting queues.
 * Returns null if no emergency state change or preemption is needed.
 *
 * @param {import('./stateMachine.js').JunctionState} state
 * @param {Object} ctx
 * @param {Function} enterStageFn
 * @param {Function} requestSwitchFn
 * @returns {{ state: Object, effects: Array<Object>, audit: Array<Object> } | null}
 */
export function reconcileEmergencyState(state, ctx, enterStageFn, requestSwitchFn) {
  const { now, config, queues, telemetry } = ctx;

  // Clear suppressed marker when a previously timed-out emergency finally sends CLEARED
  let baseState = state;
  let suppressedIds = state.suppressedEmergencyIds ?? [];
  if (
    telemetry?.event_type === 'VEHICLE_CLEARED' &&
    suppressedIds.includes(telemetry.vehicle_id)
  ) {
    suppressedIds = suppressedIds.filter((id) => id !== telemetry.vehicle_id);
    baseState = { ...state, suppressedEmergencyIds: suppressedIds };
  }

  // While DEGRADED: emergencies are queued and audited, never alter signals
  if (baseState.mode === MODES.DEGRADED) {
    if (
      telemetry?.event_type === 'VEHICLE_ARRIVED' &&
      telemetry?.vehicle_type === VEHICLE_TYPE.EMERGENCY
    ) {
      return {
        state: { ...baseState, version: baseState.version + 1 },
        effects: [],
        audit: [
          {
            ts: now,
            junctionId: baseState.junctionId,
            type: AUDIT_TYPES.EMERGENCY_WHILE_DEGRADED,
            direction: telemetry.direction,
            mode: MODES.DEGRADED,
            actor: 'system',
            details: {
              vehicle_id: telemetry.vehicle_id,
              degraded_reason: baseState.degradedReason,
            },
          },
        ],
      };
    }
    return null;
  }

  const activeEmergency = findActiveEmergency(queues, config, suppressedIds);

  // Case 1: Active emergency exists
  if (activeEmergency) {
    const targetPhase = activeEmergency.phase.id;
    const wasEmergency = baseState.mode === MODES.EMERGENCY;
    const wasManual = baseState.mode === MODES.MANUAL;
    const phaseChanged = baseState.emergency?.phase !== targetPhase;

    if (wasEmergency && !phaseChanged) {
      // Already handling this emergency phase; if GREEN and not on it, keep moving; otherwise hold.
      if (baseState.stage === STAGES.GREEN && baseState.activePhase === targetPhase) {
        return baseState !== state ? { state: baseState, effects: [], audit: [] } : null;
      }
      if (
        (baseState.stage === STAGES.YELLOW || baseState.stage === STAGES.ALL_RED) &&
        baseState.nextPhase === targetPhase
      ) {
        return baseState !== state ? { state: baseState, effects: [], audit: [] } : null;
      }
    }

    const audit = [];
    const effects = [];

    if (wasManual && baseState.manual) {
      effects.push({
        type: EFFECTS.CANCEL_TIMER,
        junctionId: baseState.junctionId,
        kind: TIMER_KINDS.MANUAL_EXPIRY,
      });
      audit.push({
        ts: now,
        junctionId: baseState.junctionId,
        type: AUDIT_TYPES.MANUAL_PREEMPTED_BY_EMERGENCY,
        direction: activeEmergency.entry.direction,
        mode: MODES.EMERGENCY,
        actor: 'system',
        details: {
          preempted_holder: baseState.manual.holder,
          manual_target_phase: baseState.manual.targetPhase,
          emergency_vehicle_id: activeEmergency.entry.vehicleId,
          emergency_phase: targetPhase,
        },
      });
    }

    if (!wasEmergency) {
      audit.push({
        ts: now,
        junctionId: baseState.junctionId,
        type: AUDIT_TYPES.EMERGENCY_STARTED,
        direction: activeEmergency.entry.direction,
        mode: MODES.EMERGENCY,
        actor: 'system',
        details: {
          vehicle_id: activeEmergency.entry.vehicleId,
          target_phase: targetPhase,
        },
      });
      audit.push({
        ts: now,
        junctionId: baseState.junctionId,
        type: AUDIT_TYPES.MODE_CHANGED,
        direction: null,
        mode: MODES.EMERGENCY,
        actor: 'system',
        details: { from: baseState.mode, to: MODES.EMERGENCY, reason: 'EMERGENCY_ARRIVED' },
      });
    }

    const emergencyMeta = {
      phase: targetPhase,
      since: phaseChanged || !baseState.emergency ? now : baseState.emergency.since,
    };

    const updatedState = {
      ...baseState,
      mode: MODES.EMERGENCY,
      manual: null,
      emergency: emergencyMeta,
    };

    // Target phase already GREEN -> hold green, extend, arm max-hold if confirmed
    if (updatedState.stage === STAGES.GREEN && updatedState.activePhase === targetPhase) {
      const nextState = {
        ...updatedState,
        version: baseState.version + 1,
      };
      if (updatedState.stageStatus === STAGE_STATUS.CONFIRMED) {
        effects.push({
          type: EFFECTS.SET_TIMER,
          junctionId: baseState.junctionId,
          kind: TIMER_KINDS.EMERGENCY_MAX_HOLD,
          at: now + config.timings.emergencyMaxHoldMs,
        });
      }
      return { state: nextState, effects, audit };
    }

    // Other phase GREEN -> immediately start YELLOW(active -> targetPhase), skipping minGreenMs
    if (updatedState.stage === STAGES.GREEN && updatedState.activePhase !== targetPhase) {
      const switched = enterStageFn(
        updatedState,
        {
          stage: STAGES.YELLOW,
          activePhase: updatedState.activePhase,
          nextPhase: targetPhase,
          mode: MODES.EMERGENCY,
          manual: null,
          emergency: emergencyMeta,
        },
        ctx,
      );
      return {
        state: switched.state,
        effects: [...effects, ...switched.effects],
        audit: [...audit, ...switched.audit],
      };
    }

    // Already in YELLOW or ALL_RED -> continue sequence unchanged, retarget nextPhase
    const retargeted = requestSwitchFn(updatedState, targetPhase, ctx);
    const finalState =
      retargeted.state === updatedState
        ? { ...updatedState, version: baseState.version + 1 }
        : retargeted.state;
    return {
      state: finalState,
      effects: [...effects, ...retargeted.effects],
      audit: [...audit, ...retargeted.audit],
    };
  }

  // Case 2: No active emergency waiting, but currently in EMERGENCY mode -> return to AUTOMATIC
  if (baseState.mode === MODES.EMERGENCY) {
    const nextState = {
      ...baseState,
      version: baseState.version + 1,
      mode: MODES.AUTOMATIC,
      emergency: null,
    };
    const effects = [
      {
        type: EFFECTS.CANCEL_TIMER,
        junctionId: baseState.junctionId,
        kind: TIMER_KINDS.EMERGENCY_MAX_HOLD,
      },
    ];
    if (nextState.stage === STAGES.GREEN && nextState.stageStatus === STAGE_STATUS.CONFIRMED) {
      effects.push({
        type: EFFECTS.SET_TIMER,
        junctionId: baseState.junctionId,
        kind: TIMER_KINDS.TICK,
        at: now + config.timings.tickMs,
      });
    }
    const audit = [
      {
        ts: now,
        junctionId: baseState.junctionId,
        type: AUDIT_TYPES.EMERGENCY_CLEARED,
        direction: null,
        mode: MODES.AUTOMATIC,
        actor: 'system',
        details: { previous_phase: baseState.emergency?.phase ?? null },
      },
      {
        ts: now,
        junctionId: baseState.junctionId,
        type: AUDIT_TYPES.MODE_CHANGED,
        direction: null,
        mode: MODES.AUTOMATIC,
        actor: 'system',
        details: { from: MODES.EMERGENCY, to: MODES.AUTOMATIC, reason: 'EMERGENCY_CLEARED' },
      },
    ];
    return { state: nextState, effects, audit };
  }

  if (baseState !== state) {
    return {
      state: { ...baseState, version: baseState.version + 1 },
      effects: [],
      audit: [],
    };
  }
  return null;
}

/**
 * Handle TIMER_EMERGENCY_MAX_HOLD: if an emergency stays waiting longer than
 * emergencyMaxHoldMs after getting GREEN (lost CLEARED event), suppress the stuck
 * emergency vehicles, log EMERGENCY_HOLD_EXPIRED, and return to AUTOMATIC.
 */
export function handleEmergencyMaxHold(state, ctx) {
  const { now, config, queues } = ctx;
  if (
    state.mode !== MODES.EMERGENCY ||
    state.stage !== STAGES.GREEN ||
    state.stageStatus !== STAGE_STATUS.CONFIRMED ||
    state.stageConfirmedAt == null
  ) {
    return { state, effects: [], audit: [] };
  }

  if (now - state.stageConfirmedAt < config.timings.emergencyMaxHoldMs) {
    return { state, effects: [], audit: [] };
  }

  const stuckIds = listEmergencyVehicleIdsInPhase(queues, config, state.activePhase);
  const mergedSuppressed = Array.from(
    new Set([...(state.suppressedEmergencyIds ?? []), ...stuckIds]),
  );

  const nextState = {
    ...state,
    version: state.version + 1,
    mode: MODES.AUTOMATIC,
    emergency: null,
    suppressedEmergencyIds: mergedSuppressed,
  };

  const effects = [
    {
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.TICK,
      at: now + config.timings.tickMs,
    },
  ];

  const audit = [
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.EMERGENCY_HOLD_EXPIRED,
      direction: null,
      mode: MODES.AUTOMATIC,
      actor: 'system',
      details: {
        phase: state.activePhase,
        suppressed_vehicle_ids: stuckIds,
        held_ms: now - state.stageConfirmedAt,
      },
    },
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MODE_CHANGED,
      direction: null,
      mode: MODES.AUTOMATIC,
      actor: 'system',
      details: { from: MODES.EMERGENCY, to: MODES.AUTOMATIC, reason: 'EMERGENCY_HOLD_EXPIRED' },
    },
  ];

  return { state: nextState, effects, audit };
}
