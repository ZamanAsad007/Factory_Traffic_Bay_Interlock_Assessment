import {
  AUDIT_TYPES,
  CONTROLLER_STATUS,
  EFFECTS,
  MODES,
  STAGES,
  STAGE_STATUS,
  TIMER_KINDS,
  VEHICLE_TYPE,
} from './constants.js';
import { findPhaseByDirection } from './junctionConfig.js';
import { decideNext, pickBestPhaseOverall } from './scheduler.js';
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

  const deadlineAt = state.stageConfirmedAt + config.timings.emergencyMaxHoldMs;
  if (now < deadlineAt) {
    return {
      state,
      effects: [
        {
          type: EFFECTS.SET_TIMER,
          junctionId: state.junctionId,
          kind: TIMER_KINDS.EMERGENCY_MAX_HOLD,
          at: deadlineAt,
        },
      ],
      audit: [],
    };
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

/**
 * Handle COMMAND_MANUAL_GREEN { direction, duration_sec?, operator_id, command_id? }.
 * Enforces single-holder lock, mode precedence (DEGRADED/EMERGENCY reject with 409),
 * TTL clamping, and safe clearance transitions.
 */
export function handleManualGreenRequest(state, event, ctx, enterStageFn, requestSwitchFn) {
  const { now, config } = ctx;
  const { direction, duration_sec: durationSec, operator_id: operatorId } = event;

  const targetPhase = findPhaseByDirection(config, direction);
  if (!targetPhase) {
    return {
      state,
      effects: [],
      audit: [],
      outcome: {
        accepted: false,
        status: 'REJECTED',
        code: 'VALIDATION_ERROR',
        message: `Direction "${direction}" is not configured on junction "${config.id}"`,
      },
    };
  }

  if (state.mode === MODES.DEGRADED) {
    return {
      state,
      effects: [],
      audit: [
        {
          ts: now,
          junctionId: state.junctionId,
          type: AUDIT_TYPES.MANUAL_REJECTED,
          direction,
          mode: state.mode,
          actor: operatorId,
          details: { reason: 'DEGRADED', degraded_reason: state.degradedReason },
        },
      ],
      outcome: {
        accepted: false,
        status: 'REJECTED',
        code: 'DEGRADED',
        message: 'Manual override rejected while junction is in DEGRADED mode',
      },
    };
  }

  if (state.mode === MODES.EMERGENCY) {
    return {
      state,
      effects: [],
      audit: [
        {
          ts: now,
          junctionId: state.junctionId,
          type: AUDIT_TYPES.MANUAL_REJECTED,
          direction,
          mode: state.mode,
          actor: operatorId,
          details: { reason: 'EMERGENCY_ACTIVE', emergency_phase: state.emergency?.phase ?? null },
        },
      ],
      outcome: {
        accepted: false,
        status: 'REJECTED',
        code: 'EMERGENCY_ACTIVE',
        message: 'Manual override rejected while EMERGENCY preemption is active',
      },
    };
  }

  if (state.mode === MODES.MANUAL && state.manual && state.manual.holder !== operatorId) {
    return {
      state,
      effects: [],
      audit: [
        {
          ts: now,
          junctionId: state.junctionId,
          type: AUDIT_TYPES.MANUAL_REJECTED,
          direction,
          mode: state.mode,
          actor: operatorId,
          details: {
            reason: 'MANUAL_LOCKED_BY_OTHER',
            holder: state.manual.holder,
          },
        },
      ],
      outcome: {
        accepted: false,
        status: 'REJECTED',
        code: 'MANUAL_LOCKED_BY_OTHER',
        message: `Manual lock is currently held by "${state.manual.holder}"`,
        details: { holder: state.manual.holder },
      },
    };
  }

  const requestedMs =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec * 1000
      : config.timings.manualDefaultTtlMs;
  const ttlMs = Math.min(requestedMs, config.timings.manualMaxTtlMs);
  const expiresAt = now + ttlMs;

  const manualMeta = {
    holder: operatorId,
    targetPhase: targetPhase.id,
    expiresAt,
  };

  const baseAudit = [
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MANUAL_GRANTED,
      direction,
      mode: MODES.MANUAL,
      actor: operatorId,
      details: { target_phase: targetPhase.id, ttl_ms: ttlMs, expires_at: expiresAt },
    },
  ];
  if (state.mode !== MODES.MANUAL) {
    baseAudit.push({
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MODE_CHANGED,
      direction: null,
      mode: MODES.MANUAL,
      actor: operatorId,
      details: { from: state.mode, to: MODES.MANUAL, reason: 'MANUAL_GREEN_REQUEST' },
    });
  }

  const timerEffect = {
    type: EFFECTS.SET_TIMER,
    junctionId: state.junctionId,
    kind: TIMER_KINDS.MANUAL_EXPIRY,
    at: expiresAt,
  };

  const outcome = {
    accepted: true,
    status: 'APPLIED',
    mode: MODES.MANUAL,
    holder: operatorId,
    target_phase: targetPhase.id,
    expires_at: new Date(expiresAt).toISOString(),
  };

  // Already GREEN on target phase -> take/renew lock without transition
  if (state.stage === STAGES.GREEN && state.activePhase === targetPhase.id) {
    const nextState = {
      ...state,
      version: state.version + 1,
      mode: MODES.MANUAL,
      manual: manualMeta,
    };
    return { state: nextState, effects: [timerEffect], audit: baseAudit, outcome };
  }

  // GREEN on another phase -> mandatory YELLOW -> ALL_RED -> GREEN(target)
  if (state.stage === STAGES.GREEN && state.activePhase !== targetPhase.id) {
    const switched = enterStageFn(
      state,
      {
        stage: STAGES.YELLOW,
        activePhase: state.activePhase,
        nextPhase: targetPhase.id,
        mode: MODES.MANUAL,
        manual: manualMeta,
      },
      ctx,
    );
    return {
      state: switched.state,
      effects: [timerEffect, ...switched.effects],
      audit: [...baseAudit, ...switched.audit],
      outcome,
    };
  }

  // Already in YELLOW or ALL_RED -> retarget nextPhase without cutting clearance short
  const updated = {
    ...state,
    mode: MODES.MANUAL,
    manual: manualMeta,
  };
  const retargeted = requestSwitchFn(updated, targetPhase.id, ctx);
  const finalState =
    retargeted.state === updated ? { ...updated, version: state.version + 1 } : retargeted.state;
  return {
    state: finalState,
    effects: [timerEffect, ...retargeted.effects],
    audit: [...baseAudit, ...retargeted.audit],
    outcome,
  };
}

/**
 * Handle COMMAND_RETURN_TO_AUTOMATIC { operator_id, command_id? }.
 */
export function handleReturnToAutomatic(state, event, ctx, enterStageFn, requestSwitchFn) {
  const { now, config, queues } = ctx;
  const operatorId = event.operator_id;

  if (state.mode === MODES.AUTOMATIC) {
    return {
      state,
      effects: [],
      audit: [],
      outcome: { accepted: true, status: 'NO_OP', mode: MODES.AUTOMATIC },
    };
  }

  if (state.mode === MODES.EMERGENCY) {
    return {
      state,
      effects: [],
      audit: [
        {
          ts: now,
          junctionId: state.junctionId,
          type: AUDIT_TYPES.MANUAL_REJECTED,
          direction: null,
          mode: state.mode,
          actor: operatorId,
          details: { action: 'RETURN_TO_AUTOMATIC', reason: 'EMERGENCY_ACTIVE' },
        },
      ],
      outcome: {
        accepted: false,
        status: 'REJECTED',
        code: 'EMERGENCY_ACTIVE',
        message: 'Cannot return to AUTOMATIC while EMERGENCY preemption is active',
      },
    };
  }

  if (state.mode === MODES.DEGRADED) {
    if (state.controller.status === CONTROLLER_STATUS.OFFLINE) {
      return {
        state,
        effects: [],
        audit: [
          {
            ts: now,
            junctionId: state.junctionId,
            type: AUDIT_TYPES.MANUAL_REJECTED,
            direction: null,
            mode: state.mode,
            actor: operatorId,
            details: { action: 'RETURN_TO_AUTOMATIC', reason: 'CONTROLLER_OFFLINE' },
          },
        ],
        outcome: {
          accepted: false,
          status: 'REJECTED',
          code: 'CONTROLLER_OFFLINE',
          message: 'Cannot recover from DEGRADED while controller status is OFFLINE',
        },
      };
    }

    const activeEmergency = findActiveEmergency(queues, config, state.suppressedEmergencyIds ?? []);
    const targetMode = activeEmergency ? MODES.EMERGENCY : MODES.AUTOMATIC;
    const nextPhase = activeEmergency
      ? activeEmergency.phase.id
      : pickBestPhaseOverall(queues, now, config);

    const recovered = enterStageFn(
      state,
      {
        stage: STAGES.ALL_RED,
        activePhase: null,
        nextPhase,
        mode: targetMode,
        manual: null,
        emergency: activeEmergency ? { phase: activeEmergency.phase.id, since: now } : null,
        degradedReason: null,
      },
      ctx,
    );

    const audit = [
      {
        ts: now,
        junctionId: state.junctionId,
        type: AUDIT_TYPES.DEGRADED_RECOVERED,
        direction: null,
        mode: targetMode,
        actor: operatorId,
        details: { previous_reason: state.degradedReason, next_phase: nextPhase },
      },
      {
        ts: now,
        junctionId: state.junctionId,
        type: AUDIT_TYPES.MODE_CHANGED,
        direction: null,
        mode: targetMode,
        actor: operatorId,
        details: { from: MODES.DEGRADED, to: targetMode, reason: 'DEGRADED_RECOVERED' },
      },
      ...recovered.audit,
    ];

    return {
      state: recovered.state,
      effects: recovered.effects,
      audit,
      outcome: {
        accepted: true,
        status: 'RECOVERING',
        mode: targetMode,
        next_phase: nextPhase,
      },
    };
  }

  // MANUAL mode
  if (state.manual && state.manual.holder !== operatorId) {
    return {
      state,
      effects: [],
      audit: [
        {
          ts: now,
          junctionId: state.junctionId,
          type: AUDIT_TYPES.MANUAL_REJECTED,
          direction: null,
          mode: state.mode,
          actor: operatorId,
          details: {
            action: 'RETURN_TO_AUTOMATIC',
            reason: 'MANUAL_LOCKED_BY_OTHER',
            holder: state.manual.holder,
          },
        },
      ],
      outcome: {
        accepted: false,
        status: 'REJECTED',
        code: 'MANUAL_LOCKED_BY_OTHER',
        message: `Manual lock is currently held by "${state.manual.holder}"`,
        details: { holder: state.manual.holder },
      },
    };
  }

  const nextState = {
    ...state,
    version: state.version + 1,
    mode: MODES.AUTOMATIC,
    manual: null,
  };

  const effects = [
    { type: EFFECTS.CANCEL_TIMER, junctionId: state.junctionId, kind: TIMER_KINDS.MANUAL_EXPIRY },
  ];
  const audit = [
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MODE_CHANGED,
      direction: null,
      mode: MODES.AUTOMATIC,
      actor: operatorId,
      details: { from: MODES.MANUAL, to: MODES.AUTOMATIC, reason: 'RETURN_TO_AUTOMATIC' },
    },
  ];

  const outcome = { accepted: true, status: 'RETURNED_TO_AUTOMATIC', mode: MODES.AUTOMATIC };

  if (nextState.stage === STAGES.GREEN && nextState.stageStatus === STAGE_STATUS.CONFIRMED) {
    if (queues) {
      const decision = decideNext(nextState, queues, now, config);
      if (decision.action === 'SWITCH' && decision.targetPhase) {
        const switched = requestSwitchFn(nextState, decision.targetPhase, ctx);
        return {
          state: switched.state,
          effects: [...effects, ...switched.effects],
          audit: [...audit, ...switched.audit],
          outcome,
        };
      }
    }
    effects.push({
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.TICK,
      at: now + config.timings.tickMs,
    });
  }

  return { state: nextState, effects, audit, outcome };
}

/**
 * Handle TIMER_MANUAL_EXPIRY: release expired manual lock and let scheduler take over.
 */
export function handleManualExpiry(state, ctx, requestSwitchFn) {
  const { now, config, queues } = ctx;
  if (state.mode !== MODES.MANUAL || !state.manual) {
    return { state, effects: [], audit: [] };
  }
  if (now < state.manual.expiresAt) {
    return {
      state,
      effects: [
        {
          type: EFFECTS.SET_TIMER,
          junctionId: state.junctionId,
          kind: TIMER_KINDS.MANUAL_EXPIRY,
          at: state.manual.expiresAt,
        },
      ],
      audit: [],
    };
  }

  const holder = state.manual.holder;
  const nextState = {
    ...state,
    version: state.version + 1,
    mode: MODES.AUTOMATIC,
    manual: null,
  };

  const audit = [
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MANUAL_EXPIRED,
      direction: null,
      mode: MODES.AUTOMATIC,
      actor: 'system',
      details: { holder, target_phase: state.manual.targetPhase },
    },
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MODE_CHANGED,
      direction: null,
      mode: MODES.AUTOMATIC,
      actor: 'system',
      details: { from: MODES.MANUAL, to: MODES.AUTOMATIC, reason: 'MANUAL_EXPIRED' },
    },
  ];

  const effects = [];
  if (nextState.stage === STAGES.GREEN && nextState.stageStatus === STAGE_STATUS.CONFIRMED) {
    if (queues) {
      const decision = decideNext(nextState, queues, now, config);
      if (decision.action === 'SWITCH' && decision.targetPhase) {
        const switched = requestSwitchFn(nextState, decision.targetPhase, ctx);
        return {
          state: switched.state,
          effects: switched.effects,
          audit: [...audit, ...switched.audit],
        };
      }
    }
    effects.push({
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.TICK,
      at: now + config.timings.tickMs,
    });
  }

  return { state: nextState, effects, audit };
}
