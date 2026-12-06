import {
  AUDIT_TYPES,
  CONTROLLER_RESULTS,
  CONTROLLER_STATUS,
  DEGRADED_REASONS,
  EFFECTS,
  EVENTS,
  MODES,
  SIGNALS,
  STAGES,
  STAGE_STATUS,
  TIMER_KINDS,
} from './constants.js';
import {
  assertNoConflictingGreens,
  assertSafeTransition,
  InvariantViolationError,
} from './invariants.js';
import { findPhaseById, getConfiguredDirections } from './junctionConfig.js';
import {
  findActiveEmergency,
  handleEmergencyMaxHold,
  handleManualExpiry,
  handleManualGreenRequest,
  handleReturnToAutomatic,
  reconcileEmergencyState,
} from './policies.js';
import { decideNext, pickBestPhaseOverall } from './scheduler.js';

/**
 * @typedef {Object} JunctionState
 * @property {string} junctionId
 * @property {number} version
 * @property {string} mode
 * @property {string} stage
 * @property {string | null} activePhase
 * @property {string | null} nextPhase
 * @property {string} stageStatus
 * @property {number | null} stageConfirmedAt
 * @property {number | null} stageDeadlineAt
 * @property {Record<string, string>} desiredSignals
 * @property {Record<string, string> | null} actualSignals
 * @property {{ status: string, pendingCommandId: string | null, lastAckAt: number | null }} controller
 * @property {{ holder: string, targetPhase: string, expiresAt: number } | null} manual
 * @property {{ phase: string, since: number } | null} emergency
 * @property {string | null} degradedReason
 */

/**
 * Build an ALL_RED signal map for all configured directions on a junction.
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @returns {Record<string, string>}
 */
export function buildAllRedSignals(config) {
  const out = {};
  for (const dir of getConfiguredDirections(config)) {
    out[dir] = SIGNALS.RED;
  }
  return out;
}

/**
 * Derive desired signals strictly from stage and activePhase.
 * Clients can never supply raw signals directly.
 *
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @param {string} stage
 * @param {string | null} activePhaseId
 * @returns {Record<string, string>}
 */
export function buildSignalsForStage(config, stage, activePhaseId) {
  const signals = buildAllRedSignals(config);
  if (stage === STAGES.ALL_RED || !activePhaseId) {
    return signals;
  }
  const phase = findPhaseById(config, activePhaseId);
  if (!phase) {
    return signals;
  }
  const color = stage === STAGES.GREEN ? SIGNALS.GREEN : SIGNALS.YELLOW;
  for (const dir of phase.directions) {
    signals[dir] = color;
  }
  return signals;
}

/**
 * Check whether reported controller signals match desired signals across all configured directions.
 * @param {Record<string, string>} desired
 * @param {Record<string, string> | null | undefined} reported
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @returns {boolean}
 */
export function signalsMatchDesired(desired, reported, config) {
  if (!reported || typeof reported !== 'object') return true;
  const dirs = getConfiguredDirections(config);
  for (const dir of dirs) {
    if (reported[dir] !== desired[dir]) {
      return false;
    }
  }
  return true;
}

/**
 * Return true if actualSignals are known and every configured direction is RED.
 * @param {Record<string, string> | null | undefined} actualSignals
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @returns {boolean}
 */
export function isActualAllRed(actualSignals, config) {
  if (!actualSignals) return false;
  for (const dir of getConfiguredDirections(config)) {
    if (actualSignals[dir] !== SIGNALS.RED) return false;
  }
  return true;
}

/**
 * Deterministic command ID derived from junction id and state version.
 * @param {string} junctionId
 * @param {number} version
 * @returns {string}
 */
export function makeCommandId(junctionId, version) {
  return `cmd-${junctionId}-v${version}`;
}

/**
 * Create the initial state and boot effects for a newly created junction.
 * Starts in ALL_RED targeting the first configured phase (Section 5.5 rule 6).
 *
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @param {number} now
 * @returns {{ state: JunctionState, effects: Array<Object>, audit: Array<Object> }}
 */
export function bootstrapJunctionState(config, now) {
  const firstPhaseId = config.phases[0].id;
  const version = 1;
  const commandId = makeCommandId(config.id, version);
  const desiredSignals = buildAllRedSignals(config);

  /** @type {JunctionState} */
  const state = {
    junctionId: config.id,
    version,
    mode: MODES.AUTOMATIC,
    stage: STAGES.ALL_RED,
    activePhase: null,
    nextPhase: firstPhaseId,
    stageStatus: STAGE_STATUS.AWAITING_ACK,
    stageConfirmedAt: null,
    stageDeadlineAt: null,
    desiredSignals,
    actualSignals: null,
    controller: {
      status: CONTROLLER_STATUS.UNKNOWN,
      pendingCommandId: commandId,
      lastAckAt: null,
    },
    manual: null,
    emergency: null,
    suppressedEmergencyIds: [],
    degradedReason: null,
  };

  const effects = [
    {
      type: EFFECTS.SEND_CONTROLLER_COMMAND,
      junctionId: config.id,
      commandId,
      desiredSignals,
    },
    {
      type: EFFECTS.SET_TIMER,
      junctionId: config.id,
      kind: TIMER_KINDS.ACK_TIMEOUT,
      at: now + config.timings.ackTimeoutMs,
      commandId,
    },
  ];

  const audit = [
    {
      ts: now,
      junctionId: config.id,
      type: AUDIT_TYPES.JUNCTION_CREATED,
      direction: null,
      mode: state.mode,
      actor: 'system',
      details: { name: config.name, phases: config.phases },
    },
    {
      ts: now,
      junctionId: config.id,
      type: AUDIT_TYPES.COMMAND_SENT,
      direction: null,
      mode: state.mode,
      actor: 'system',
      details: { commandId, stage: state.stage, desiredSignals },
    },
  ];

  return { state, effects, audit };
}

/**
 * Issue a stage entry transition, building desiredSignals and emitting
 * SEND_CONTROLLER_COMMAND + ACK_TIMEOUT timer + audit logs.
 */
function enterStage(prevState, { stage, activePhase, nextPhase, mode, manual, emergency, degradedReason }, ctx) {
  const { now, config } = ctx;
  const version = prevState.version + 1;
  const commandId = makeCommandId(prevState.junctionId, version);
  const desiredSignals = buildSignalsForStage(config, stage, activePhase);

  /** @type {JunctionState} */
  const nextState = {
    ...prevState,
    version,
    mode: mode ?? prevState.mode,
    stage,
    activePhase,
    nextPhase,
    stageStatus: STAGE_STATUS.AWAITING_ACK,
    stageConfirmedAt: null,
    stageDeadlineAt: null,
    desiredSignals,
    controller: {
      ...prevState.controller,
      pendingCommandId: commandId,
    },
    manual: manual !== undefined ? manual : prevState.manual,
    emergency: emergency !== undefined ? emergency : prevState.emergency,
    degradedReason: degradedReason !== undefined ? degradedReason : prevState.degradedReason,
  };

  const effects = [
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.STAGE },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.TICK },
    {
      type: EFFECTS.SEND_CONTROLLER_COMMAND,
      junctionId: prevState.junctionId,
      commandId,
      desiredSignals,
    },
    {
      type: EFFECTS.SET_TIMER,
      junctionId: prevState.junctionId,
      kind: TIMER_KINDS.ACK_TIMEOUT,
      at: now + config.timings.ackTimeoutMs,
      commandId,
    },
  ];

  const audit = [
    {
      ts: now,
      junctionId: prevState.junctionId,
      type: AUDIT_TYPES.STAGE_CHANGED,
      direction: null,
      mode: nextState.mode,
      actor: 'system',
      details: {
        fromStage: prevState.stage,
        toStage: stage,
        fromPhase: prevState.activePhase,
        toPhase: stage === STAGES.GREEN ? activePhase : nextPhase,
      },
    },
    {
      ts: now,
      junctionId: prevState.junctionId,
      type: AUDIT_TYPES.COMMAND_SENT,
      direction: null,
      mode: nextState.mode,
      actor: 'system',
      details: { commandId, stage, desiredSignals },
    },
  ];

  return { state: nextState, effects, audit };
}

/**
 * Request a switch to `targetPhaseId`.
 * - While GREEN on a different phase: enters YELLOW(active -> targetPhaseId).
 * - While GREEN on the same phase: no-op (stays green).
 * - While YELLOW or ALL_RED: never cuts clearance short; only retargets nextPhase.
 * - While DEGRADED: no-op.
 */
export function requestPhaseSwitch(prevState, targetPhaseId, ctx) {
  if (prevState.mode === MODES.DEGRADED) {
    return { state: prevState, effects: [], audit: [] };
  }
  if (!findPhaseById(ctx.config, targetPhaseId)) {
    return { state: prevState, effects: [], audit: [] };
  }

  if (prevState.stage === STAGES.GREEN) {
    if (prevState.activePhase === targetPhaseId) {
      return { state: prevState, effects: [], audit: [] };
    }
    return enterStage(
      prevState,
      {
        stage: STAGES.YELLOW,
        activePhase: prevState.activePhase,
        nextPhase: targetPhaseId,
      },
      ctx,
    );
  }

  // During YELLOW or ALL_RED, clearance durations cannot be shortened; only retarget nextPhase.
  if (prevState.nextPhase === targetPhaseId) {
    return { state: prevState, effects: [], audit: [] };
  }
  const nextState = {
    ...prevState,
    version: prevState.version + 1,
    nextPhase: targetPhaseId,
  };
  return { state: nextState, effects: [], audit: [] };
}

function enterDegraded(prevState, { reason, controllerStatus, actualSignals, lastAckAt, extraAudit = [] }, ctx) {
  const { now, config } = ctx;
  const version = prevState.version + 1;
  const alreadyDegraded = prevState.mode === MODES.DEGRADED;

  const cancelEffects = [
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.STAGE },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.TICK },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.ACK_TIMEOUT },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.MANUAL_EXPIRY },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.EMERGENCY_MAX_HOLD },
  ];

  // If already DEGRADED, do not loop sending best-effort fail-safe commands.
  if (alreadyDegraded) {
    const nextState = {
      ...prevState,
      version,
      stageStatus: STAGE_STATUS.AWAITING_ACK,
      stageDeadlineAt: null,
      actualSignals: actualSignals !== undefined ? actualSignals : prevState.actualSignals,
      controller: {
        status: controllerStatus ?? prevState.controller.status,
        pendingCommandId: null,
        lastAckAt: lastAckAt !== undefined ? lastAckAt : prevState.controller.lastAckAt,
      },
    };
    return { state: nextState, effects: cancelEffects, audit: extraAudit };
  }

  const desiredSignals = buildAllRedSignals(config);
  const commandId = makeCommandId(prevState.junctionId, version);
  const nextState = {
    ...prevState,
    version,
    mode: MODES.DEGRADED,
    stage: STAGES.ALL_RED,
    activePhase: null,
    nextPhase: null,
    stageStatus: STAGE_STATUS.AWAITING_ACK,
    stageConfirmedAt: null,
    stageDeadlineAt: null,
    desiredSignals,
    actualSignals: actualSignals !== undefined ? actualSignals : prevState.actualSignals,
    controller: {
      status: controllerStatus ?? prevState.controller.status,
      pendingCommandId: commandId,
      lastAckAt: lastAckAt !== undefined ? lastAckAt : prevState.controller.lastAckAt,
    },
    manual: null,
    emergency: null,
    degradedReason: reason,
  };

  const effects = [
    ...cancelEffects,
    {
      type: EFFECTS.SEND_CONTROLLER_COMMAND,
      junctionId: prevState.junctionId,
      commandId,
      desiredSignals,
    },
    {
      type: EFFECTS.SET_TIMER,
      junctionId: prevState.junctionId,
      kind: TIMER_KINDS.ACK_TIMEOUT,
      at: now + config.timings.ackTimeoutMs,
      commandId,
    },
  ];

  const audit = [
    ...extraAudit,
    {
      ts: now,
      junctionId: prevState.junctionId,
      type: AUDIT_TYPES.DEGRADED_ENTERED,
      direction: null,
      mode: MODES.DEGRADED,
      actor: 'system',
      details: {
        reason,
        previous_mode: prevState.mode,
        previous_stage: prevState.stage,
      },
    },
    {
      ts: now,
      junctionId: prevState.junctionId,
      type: AUDIT_TYPES.COMMAND_SENT,
      direction: null,
      mode: MODES.DEGRADED,
      actor: 'system',
      details: { commandId, stage: STAGES.ALL_RED, desiredSignals, failSafe: true },
    },
  ];

  return { state: nextState, effects, audit };
}

function handleControllerReport(state, event, ctx) {
  const { now, config } = ctx;
  const { commandId, result, reportedSignals } = event;

  // Critical invariant check: if controller ever reports conflicting greens in actual signals
  if (reportedSignals) {
    try {
      assertNoConflictingGreens(reportedSignals, config, 'reportedSignals');
    } catch (err) {
      if (err instanceof InvariantViolationError) {
        return enterDegraded(
          state,
          {
            reason: DEGRADED_REASONS.INVARIANT_VIOLATION,
            controllerStatus: CONTROLLER_STATUS.ONLINE,
            extraAudit: [
              {
                ts: now,
                junctionId: state.junctionId,
                type: AUDIT_TYPES.INVARIANT_VIOLATION,
                direction: null,
                mode: MODES.DEGRADED,
                actor: 'controller',
                details: {
                  critical: true,
                  commandId,
                  invariant: err.invariant,
                  message: err.message,
                  reportedSignals,
                },
              },
            ],
          },
          ctx,
        );
      }
      throw err;
    }
  }

  // Unmatched or late report
  if (!state.controller.pendingCommandId || commandId !== state.controller.pendingCommandId) {
    if (result === CONTROLLER_RESULTS.OFFLINE) {
      return enterDegraded(
        state,
        {
          reason: DEGRADED_REASONS.OFFLINE,
          controllerStatus: CONTROLLER_STATUS.OFFLINE,
          extraAudit: [
            {
              ts: now,
              junctionId: state.junctionId,
              type: AUDIT_TYPES.CONTROLLER_OFFLINE,
              direction: null,
              mode: MODES.DEGRADED,
              actor: 'controller',
              details: { commandId },
            },
          ],
        },
        ctx,
      );
    }

    if (result === CONTROLLER_RESULTS.ACK) {
      return {
        state: { ...state, version: state.version + 1 },
        effects: [],
        audit: [
          {
            ts: now,
            junctionId: state.junctionId,
            type: AUDIT_TYPES.LATE_ACK,
            direction: null,
            mode: state.mode,
            actor: 'controller',
            details: { commandId, pendingCommandId: state.controller.pendingCommandId },
          },
        ],
      };
    }

    return {
      state: { ...state, version: state.version + 1 },
      effects: [],
      audit: [
        {
          ts: now,
          junctionId: state.junctionId,
          type: AUDIT_TYPES.CONTROLLER_NACK,
          direction: null,
          mode: state.mode,
          actor: 'controller',
          details: { commandId, stale: true },
        },
      ],
    };
  }

  // Matches pendingCommandId
  if (result === CONTROLLER_RESULTS.NACK) {
    return enterDegraded(
      state,
      {
        reason: DEGRADED_REASONS.NACK,
        controllerStatus: CONTROLLER_STATUS.ONLINE,
        extraAudit: [
          {
            ts: now,
            junctionId: state.junctionId,
            type: AUDIT_TYPES.CONTROLLER_NACK,
            direction: null,
            mode: MODES.DEGRADED,
            actor: 'controller',
            details: { commandId },
          },
        ],
      },
      ctx,
    );
  }

  if (result === CONTROLLER_RESULTS.OFFLINE) {
    return enterDegraded(
      state,
      {
        reason: DEGRADED_REASONS.OFFLINE,
        controllerStatus: CONTROLLER_STATUS.OFFLINE,
        extraAudit: [
          {
            ts: now,
            junctionId: state.junctionId,
            type: AUDIT_TYPES.CONTROLLER_OFFLINE,
            direction: null,
            mode: MODES.DEGRADED,
            actor: 'controller',
            details: { commandId },
          },
        ],
      },
      ctx,
    );
  }

  if (result !== CONTROLLER_RESULTS.ACK) {
    return { state, effects: [], audit: [] };
  }

  // ACK with divergent reportedSignals -> DEGRADED(DIVERGENCE)
  if (reportedSignals && !signalsMatchDesired(state.desiredSignals, reportedSignals, config)) {
    return enterDegraded(
      state,
      {
        reason: DEGRADED_REASONS.DIVERGENCE,
        controllerStatus: CONTROLLER_STATUS.ONLINE,
        actualSignals: { ...reportedSignals },
        lastAckAt: now,
        extraAudit: [
          {
            ts: now,
            junctionId: state.junctionId,
            type: AUDIT_TYPES.CONTROLLER_ACK,
            direction: null,
            mode: MODES.DEGRADED,
            actor: 'controller',
            details: {
              commandId,
              diverged: true,
              expected: state.desiredSignals,
              reported: reportedSignals,
            },
          },
        ],
      },
      ctx,
    );
  }

  const actualSignals = reportedSignals ? { ...reportedSignals } : { ...state.desiredSignals };
  const effects = [
    { type: EFFECTS.CANCEL_TIMER, junctionId: state.junctionId, kind: TIMER_KINDS.ACK_TIMEOUT },
  ];

  let stageDeadlineAt = null;
  if (state.stage === STAGES.YELLOW) {
    stageDeadlineAt = now + config.timings.yellowMs;
    effects.push({
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.STAGE,
      at: stageDeadlineAt,
    });
  } else if (state.stage === STAGES.ALL_RED && state.mode !== MODES.DEGRADED) {
    stageDeadlineAt = now + config.timings.allRedMs;
    effects.push({
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.STAGE,
      at: stageDeadlineAt,
    });
  } else if (state.stage === STAGES.GREEN && state.mode !== MODES.DEGRADED) {
    effects.push({
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.TICK,
      at: now + config.timings.tickMs,
    });
    if (state.mode === MODES.EMERGENCY && state.emergency?.phase === state.activePhase) {
      effects.push({
        type: EFFECTS.SET_TIMER,
        junctionId: state.junctionId,
        kind: TIMER_KINDS.EMERGENCY_MAX_HOLD,
        at: now + config.timings.emergencyMaxHoldMs,
      });
    }
  }

  const nextState = {
    ...state,
    version: state.version + 1,
    stageStatus: STAGE_STATUS.CONFIRMED,
    stageConfirmedAt: now,
    stageDeadlineAt,
    actualSignals,
    controller: {
      status: CONTROLLER_STATUS.ONLINE,
      pendingCommandId: null,
      lastAckAt: now,
    },
  };

  const audit = [
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.CONTROLLER_ACK,
      direction: null,
      mode: nextState.mode,
      actor: 'controller',
      details: { commandId, stage: nextState.stage, actualSignals },
    },
  ];

  return { state: nextState, effects, audit };
}

function handleTimerAckTimeout(state, event, ctx) {
  const pending = state.controller.pendingCommandId;
  if (!pending) {
    return { state, effects: [], audit: [] };
  }
  if (event.commandId && event.commandId !== pending) {
    return { state, effects: [], audit: [] };
  }

  return enterDegraded(
    state,
    {
      reason: DEGRADED_REASONS.ACK_TIMEOUT,
      extraAudit: [
        {
          ts: ctx.now,
          junctionId: state.junctionId,
          type: AUDIT_TYPES.ACK_TIMEOUT,
          direction: null,
          mode: MODES.DEGRADED,
          actor: 'system',
          details: { commandId: pending, timeoutMs: ctx.config.timings.ackTimeoutMs },
        },
      ],
    },
    ctx,
  );
}

function handleTimerStage(state, ctx) {
  const { now, config } = ctx;
  if (state.mode === MODES.DEGRADED) {
    return { state, effects: [], audit: [] };
  }
  if (state.stageStatus !== STAGE_STATUS.CONFIRMED || state.stageConfirmedAt == null) {
    return { state, effects: [], audit: [] };
  }

  if (state.stage === STAGES.YELLOW) {
    const deadlineAt = state.stageConfirmedAt + config.timings.yellowMs;
    if (now < deadlineAt) {
      return {
        state,
        effects: [
          {
            type: EFFECTS.SET_TIMER,
            junctionId: state.junctionId,
            kind: TIMER_KINDS.STAGE,
            at: deadlineAt,
          },
        ],
        audit: [],
      };
    }
    return enterStage(
      state,
      {
        stage: STAGES.ALL_RED,
        activePhase: null,
        nextPhase: state.nextPhase,
      },
      ctx,
    );
  }

  if (state.stage === STAGES.ALL_RED) {
    if (!isActualAllRed(state.actualSignals, config)) {
      return { state, effects: [], audit: [] };
    }
    const deadlineAt = state.stageConfirmedAt + config.timings.allRedMs;
    if (now < deadlineAt) {
      return {
        state,
        effects: [
          {
            type: EFFECTS.SET_TIMER,
            junctionId: state.junctionId,
            kind: TIMER_KINDS.STAGE,
            at: deadlineAt,
          },
        ],
        audit: [],
      };
    }
    const targetPhase = state.nextPhase && findPhaseById(config, state.nextPhase)
      ? state.nextPhase
      : config.phases[0].id;
    return enterStage(
      state,
      {
        stage: STAGES.GREEN,
        activePhase: targetPhase,
        nextPhase: null,
      },
      ctx,
    );
  }

  return { state, effects: [], audit: [] };
}

function evaluateSwitchTarget(state, ctx) {
  if (typeof ctx.decidePhaseSwitch === 'function') {
    return ctx.decidePhaseSwitch(state, ctx);
  }
  if (ctx.queues && state.mode === MODES.AUTOMATIC) {
    const decision = decideNext(state, ctx.queues, ctx.now, ctx.config);
    return decision.action === 'SWITCH' ? decision.targetPhase : null;
  }
  return null;
}

function handleTimerTick(state, ctx) {
  const { now, config } = ctx;
  if (state.mode === MODES.DEGRADED || state.stage !== STAGES.GREEN) {
    return { state, effects: [], audit: [] };
  }

  // Reconcile emergency first in case a new emergency wasn't acted on yet
  if (ctx.queues) {
    const emergencyRes = reconcileEmergencyState(state, ctx, enterStage, requestPhaseSwitch);
    if (emergencyRes) {
      return emergencyRes;
    }
  }

  const nextEffects = [
    {
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.TICK,
      at: now + config.timings.tickMs,
    },
  ];

  const targetPhase = evaluateSwitchTarget(state, ctx);
  if (targetPhase && targetPhase !== state.activePhase) {
    return requestPhaseSwitch(state, targetPhase, ctx);
  }

  return { state, effects: nextEffects, audit: [] };
}

function forceDegradedOnInvariantViolation(prevState, error, ctx) {
  const { now, config } = ctx;
  const version = prevState.version + 1;
  const commandId = makeCommandId(prevState.junctionId, version);
  const desiredSignals = buildAllRedSignals(config);

  const nextState = {
    ...prevState,
    version,
    mode: MODES.DEGRADED,
    stage: STAGES.ALL_RED,
    activePhase: null,
    nextPhase: null,
    stageStatus: STAGE_STATUS.AWAITING_ACK,
    stageConfirmedAt: null,
    stageDeadlineAt: null,
    desiredSignals,
    controller: {
      ...prevState.controller,
      pendingCommandId: commandId,
    },
    manual: null,
    emergency: null,
    degradedReason: DEGRADED_REASONS.INVARIANT_VIOLATION,
  };

  const effects = [
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.STAGE },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.TICK },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.MANUAL_EXPIRY },
    { type: EFFECTS.CANCEL_TIMER, junctionId: prevState.junctionId, kind: TIMER_KINDS.EMERGENCY_MAX_HOLD },
    {
      type: EFFECTS.SEND_CONTROLLER_COMMAND,
      junctionId: prevState.junctionId,
      commandId,
      desiredSignals,
    },
    {
      type: EFFECTS.SET_TIMER,
      junctionId: prevState.junctionId,
      kind: TIMER_KINDS.ACK_TIMEOUT,
      at: now + config.timings.ackTimeoutMs,
      commandId,
    },
  ];

  const audit = [
    {
      ts: now,
      junctionId: prevState.junctionId,
      type: AUDIT_TYPES.INVARIANT_VIOLATION,
      direction: null,
      mode: MODES.DEGRADED,
      actor: 'system',
      details: {
        invariant: error.invariant ?? 'UNKNOWN',
        message: error.message,
      },
    },
    {
      ts: now,
      junctionId: prevState.junctionId,
      type: AUDIT_TYPES.DEGRADED_ENTERED,
      direction: null,
      mode: MODES.DEGRADED,
      actor: 'system',
      details: { reason: DEGRADED_REASONS.INVARIANT_VIOLATION },
    },
  ];

  return { state: nextState, effects, audit };
}

function handleBootRecovery(state, ctx) {
  const { now, config, queues } = ctx;
  const lastStage = state.stage;
  const lastMode = state.mode;
  const version = state.version + 1;
  const commandId = makeCommandId(state.junctionId, version);
  const desiredSignals = buildAllRedSignals(config);

  let nextMode = lastMode;
  let nextPhase = null;
  let emergency = null;
  let degradedReason = null;

  if (lastMode === MODES.DEGRADED) {
    nextMode = MODES.DEGRADED;
    degradedReason = state.degradedReason;
    nextPhase = null;
  } else {
    const activeEmergency = queues
      ? findActiveEmergency(queues, config, state.suppressedEmergencyIds ?? [])
      : null;
    if (activeEmergency) {
      nextMode = MODES.EMERGENCY;
      emergency = { phase: activeEmergency.phase.id, since: now };
      nextPhase = activeEmergency.phase.id;
    } else {
      nextMode = MODES.AUTOMATIC;
      nextPhase = queues ? pickBestPhaseOverall(queues, now, config) : config.phases[0].id;
    }
  }

  const nextState = {
    ...state,
    version,
    mode: nextMode,
    stage: STAGES.ALL_RED,
    activePhase: null,
    nextPhase,
    stageStatus: STAGE_STATUS.AWAITING_ACK,
    stageConfirmedAt: null,
    stageDeadlineAt: null,
    desiredSignals,
    actualSignals: null,
    controller: {
      status: CONTROLLER_STATUS.UNKNOWN,
      pendingCommandId: commandId,
      lastAckAt: state.controller?.lastAckAt ?? null,
    },
    manual: null,
    emergency,
    degradedReason,
  };

  const effects = [
    { type: EFFECTS.CANCEL_TIMER, junctionId: state.junctionId, kind: TIMER_KINDS.STAGE },
    { type: EFFECTS.CANCEL_TIMER, junctionId: state.junctionId, kind: TIMER_KINDS.TICK },
    { type: EFFECTS.CANCEL_TIMER, junctionId: state.junctionId, kind: TIMER_KINDS.ACK_TIMEOUT },
    { type: EFFECTS.CANCEL_TIMER, junctionId: state.junctionId, kind: TIMER_KINDS.MANUAL_EXPIRY },
    { type: EFFECTS.CANCEL_TIMER, junctionId: state.junctionId, kind: TIMER_KINDS.EMERGENCY_MAX_HOLD },
    {
      type: EFFECTS.SEND_CONTROLLER_COMMAND,
      junctionId: state.junctionId,
      commandId,
      desiredSignals,
    },
    {
      type: EFFECTS.SET_TIMER,
      junctionId: state.junctionId,
      kind: TIMER_KINDS.ACK_TIMEOUT,
      at: now + config.timings.ackTimeoutMs,
      commandId,
    },
  ];

  const audit = [
    {
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.CRASH_RECOVERY_STARTED,
      direction: null,
      mode: nextMode,
      actor: 'system',
      details: { lastStage, lastMode, nextMode, nextPhase },
    },
  ];

  if (lastMode === MODES.MANUAL) {
    audit.push({
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MANUAL_CLEARED_ON_RECOVERY,
      direction: null,
      mode: nextMode,
      actor: 'system',
      details: { previous_holder: state.manual?.holder ?? null },
    });
  }

  if (lastMode !== nextMode) {
    audit.push({
      ts: now,
      junctionId: state.junctionId,
      type: AUDIT_TYPES.MODE_CHANGED,
      direction: null,
      mode: nextMode,
      actor: 'system',
      details: { from: lastMode, to: nextMode, reason: 'CRASH_RECOVERY' },
    });
  }

  audit.push({
    ts: now,
    junctionId: state.junctionId,
    type: AUDIT_TYPES.COMMAND_SENT,
    direction: null,
    mode: nextMode,
    actor: 'system',
    details: { commandId, stage: STAGES.ALL_RED, desiredSignals, bootRecovery: true },
  });

  return { state: nextState, effects, audit };
}

/**
 * Pure state machine reducer for a single junction.
 *
 * @param {JunctionState} state
 * @param {Object} event
 * @param {{ now: number, config: import('./junctionConfig.js').JunctionConfig, queues?: any, decidePhaseSwitch?: Function, throwOnInvariantViolation?: boolean }} ctx
 * @returns {{ state: JunctionState, effects: Array<Object>, audit: Array<Object> }}
 */
export function reduce(state, event, ctx) {
  let result;
  switch (event.type) {
    case EVENTS.CONTROLLER_REPORT:
      result = handleControllerReport(state, event, ctx);
      break;
    case EVENTS.TIMER_STAGE:
      result = handleTimerStage(state, ctx);
      break;
    case EVENTS.TIMER_TICK:
      result = handleTimerTick(state, ctx);
      break;
    case EVENTS.TIMER_ACK_TIMEOUT:
      result = handleTimerAckTimeout(state, event, ctx);
      break;
    case EVENTS.COMMAND_MANUAL_GREEN:
      result = handleManualGreenRequest(state, event, ctx, enterStage, requestPhaseSwitch);
      break;
    case EVENTS.COMMAND_RETURN_TO_AUTOMATIC:
      result = handleReturnToAutomatic(state, event, ctx, enterStage, requestPhaseSwitch);
      break;
    case EVENTS.TIMER_MANUAL_EXPIRY:
      result = handleManualExpiry(state, ctx, requestPhaseSwitch);
      break;
    case EVENTS.TIMER_EMERGENCY_MAX_HOLD:
      result = handleEmergencyMaxHold(state, ctx);
      break;
    case EVENTS.BOOT_RECOVERY:
      result = handleBootRecovery(state, ctx);
      break;
    case EVENTS.TELEMETRY_APPLIED: {
      const emergencyRes = ctx.queues
        ? reconcileEmergencyState(
            state,
            { ...ctx, telemetry: event.telemetry },
            enterStage,
            requestPhaseSwitch,
          )
        : null;
      if (emergencyRes) {
        result = emergencyRes;
        break;
      }
      if (state.stage === STAGES.GREEN) {
        const targetPhase = evaluateSwitchTarget(state, ctx);
        if (targetPhase && targetPhase !== state.activePhase) {
          result = requestPhaseSwitch(state, targetPhase, ctx);
          break;
        }
      }
      result = { state, effects: [], audit: [] };
      break;
    }
    default:
      result = { state, effects: [], audit: [] };
  }

  try {
    assertSafeTransition(state, result.state, {
      now: ctx.now,
      config: ctx.config,
      queues: ctx.queues,
      isBootRecovery: event.type === EVENTS.BOOT_RECOVERY,
    });
  } catch (err) {
    if (err instanceof InvariantViolationError && !ctx.throwOnInvariantViolation) {
      return forceDegradedOnInvariantViolation(state, err, ctx);
    }
    throw err;
  }

  return result;
}
