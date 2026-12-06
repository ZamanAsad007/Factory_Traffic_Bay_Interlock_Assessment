import { DEGRADED_REASONS, MODES, SIGNALS, STAGES, STAGE_STATUS } from './constants.js';
import { getConfiguredDirections } from './junctionConfig.js';

export class InvariantViolationError extends Error {
  /**
   * @param {string} message
   * @param {string} invariant
   * @param {Record<string, unknown>} [details]
   */
  constructor(message, invariant, details = {}) {
    super(message);
    this.name = 'InvariantViolationError';
    this.code = DEGRADED_REASONS.INVARIANT_VIOLATION;
    this.invariant = invariant;
    this.details = details;
  }
}

/**
 * Invariant 1: No two different phases are GREEN simultaneously (desired or actual).
 *
 * @param {Record<string, string> | null | undefined} signals
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @param {string} label
 */
export function assertNoConflictingGreens(signals, config, label = 'signals') {
  if (!signals) return;
  const greenPhases = [];
  for (const phase of config.phases) {
    const hasGreen = phase.directions.some((dir) => signals[dir] === SIGNALS.GREEN);
    if (hasGreen) {
      greenPhases.push(phase.id);
    }
  }
  if (greenPhases.length > 1) {
    throw new InvariantViolationError(
      `Conflicting greens detected in ${label}: phases [${greenPhases.join(', ')}] are GREEN simultaneously`,
      'NO_CONFLICTING_GREENS',
      { label, greenPhases, signals },
    );
  }
}

/**
 * Invariant 7: DEGRADED implies all desired signals are RED.
 * @param {import('./stateMachine.js').JunctionState} state
 * @param {import('./junctionConfig.js').JunctionConfig} config
 */
export function assertDegradedAllRed(state, config) {
  if (state.mode !== MODES.DEGRADED) return;
  for (const dir of getConfiguredDirections(config)) {
    if (state.desiredSignals[dir] !== SIGNALS.RED) {
      throw new InvariantViolationError(
        `DEGRADED mode requires all desired signals RED, found ${dir}=${state.desiredSignals[dir]}`,
        'DEGRADED_ALL_RED',
        { direction: dir, signal: state.desiredSignals[dir] },
      );
    }
  }
}

/**
 * Invariant 5: No queue size may be negative.
 * Supports plain count maps, direction->array/Set maps, or VehicleQueue instances.
 *
 * @param {any} queues
 * @param {import('./junctionConfig.js').JunctionConfig} config
 */
export function assertNonNegativeQueues(queues, config) {
  if (!queues) return;
  const dirs = getConfiguredDirections(config);
  for (const dir of dirs) {
    let count = 0;
    if (typeof queues.countDirection === 'function') {
      count = queues.countDirection(dir);
    } else if (queues[dir] instanceof Set) {
      count = queues[dir].size;
    } else if (Array.isArray(queues[dir])) {
      count = queues[dir].length;
    } else if (typeof queues[dir] === 'number') {
      count = queues[dir];
    }
    if (count < 0 || !Number.isFinite(count)) {
      throw new InvariantViolationError(
        `Queue count for ${dir} cannot be negative (${count})`,
        'NON_NEGATIVE_QUEUES',
        { direction: dir, count },
      );
    }
  }
}

/**
 * Invariants 2, 3, 4: Legal stage transitions, non-shortened YELLOW/ALL_RED durations,
 * and GREEN only following a confirmed ALL_RED.
 *
 * @param {import('./stateMachine.js').JunctionState | null} prevState
 * @param {import('./stateMachine.js').JunctionState} nextState
 * @param {{ now: number, config: import('./junctionConfig.js').JunctionConfig }} ctx
 */
export function assertLegalStageTransition(prevState, nextState, { now, config, isBootRecovery = false }) {
  if (!prevState) return;

  // Entering or staying DEGRADED forces ALL_RED fail-safe.
  if (nextState.mode === MODES.DEGRADED) {
    if (nextState.stage !== STAGES.ALL_RED) {
      throw new InvariantViolationError(
        `DEGRADED state must be in ALL_RED stage, got ${nextState.stage}`,
        'DEGRADED_STAGE_ALL_RED',
        { stage: nextState.stage },
      );
    }
    return;
  }

  // Boot recovery forces ALL_RED from any stage (Section 5.12).
  if (isBootRecovery || nextState.isBootRecovery) {
    if (nextState.stage !== STAGES.ALL_RED) {
      throw new InvariantViolationError(
        `BOOT_RECOVERY must force ALL_RED, got ${nextState.stage}`,
        'BOOT_RECOVERY_ALL_RED',
      );
    }
    return;
  }

  if (prevState.stage === nextState.stage) {
    if (
      prevState.stage === STAGES.GREEN &&
      prevState.activePhase !== nextState.activePhase
    ) {
      throw new InvariantViolationError(
        `Forbidden direct GREEN->GREEN phase transition (${prevState.activePhase} -> ${nextState.activePhase})`,
        'NO_DIRECT_GREEN_TO_GREEN',
        { fromPhase: prevState.activePhase, toPhase: nextState.activePhase },
      );
    }
    if (
      prevState.stage === STAGES.YELLOW &&
      prevState.activePhase !== nextState.activePhase
    ) {
      throw new InvariantViolationError(
        `YELLOW activePhase cannot change mid-clearance (${prevState.activePhase} -> ${nextState.activePhase})`,
        'LEGAL_STAGE_TRANSITION',
      );
    }
    return;
  }

  if (prevState.stage === STAGES.GREEN && nextState.stage === STAGES.YELLOW) {
    if (nextState.activePhase !== prevState.activePhase) {
      throw new InvariantViolationError(
        `YELLOW must clear the active GREEN phase (${prevState.activePhase}), got ${nextState.activePhase}`,
        'LEGAL_STAGE_TRANSITION',
      );
    }
    if (!nextState.nextPhase || nextState.nextPhase === prevState.activePhase) {
      throw new InvariantViolationError(
        `YELLOW transition requires a different nextPhase (got ${nextState.nextPhase})`,
        'LEGAL_STAGE_TRANSITION',
      );
    }
    return;
  }

  if (prevState.stage === STAGES.YELLOW && nextState.stage === STAGES.ALL_RED) {
    if (prevState.stageStatus !== STAGE_STATUS.CONFIRMED || prevState.stageConfirmedAt == null) {
      throw new InvariantViolationError(
        'Cannot leave YELLOW before controller ACK confirms YELLOW',
        'CLEARANCE_DURATION_PRESERVED',
      );
    }
    const elapsed = now - prevState.stageConfirmedAt;
    if (elapsed < config.timings.yellowMs) {
      throw new InvariantViolationError(
        `YELLOW cut short: elapsed ${elapsed}ms < yellowMs ${config.timings.yellowMs}ms`,
        'CLEARANCE_DURATION_PRESERVED',
        { elapsed, required: config.timings.yellowMs },
      );
    }
    return;
  }

  if (prevState.stage === STAGES.ALL_RED && nextState.stage === STAGES.GREEN) {
    if (prevState.stageStatus !== STAGE_STATUS.CONFIRMED || prevState.stageConfirmedAt == null) {
      throw new InvariantViolationError(
        'GREEN command may only follow a confirmed ALL_RED',
        'GREEN_REQUIRES_CONFIRMED_ALL_RED',
      );
    }
    if (!prevState.actualSignals) {
      throw new InvariantViolationError(
        'GREEN command requires non-null confirmed ALL_RED actualSignals',
        'GREEN_REQUIRES_CONFIRMED_ALL_RED',
      );
    }
    for (const dir of getConfiguredDirections(config)) {
      if (prevState.actualSignals[dir] !== SIGNALS.RED) {
        throw new InvariantViolationError(
          `GREEN command requires ALL_RED actualSignals, found ${dir}=${prevState.actualSignals[dir]}`,
          'GREEN_REQUIRES_CONFIRMED_ALL_RED',
          { direction: dir, actualSignal: prevState.actualSignals[dir] },
        );
      }
    }
    const elapsed = now - prevState.stageConfirmedAt;
    if (elapsed < config.timings.allRedMs) {
      throw new InvariantViolationError(
        `ALL_RED cut short: elapsed ${elapsed}ms < allRedMs ${config.timings.allRedMs}ms`,
        'CLEARANCE_DURATION_PRESERVED',
        { elapsed, required: config.timings.allRedMs },
      );
    }
    return;
  }

  throw new InvariantViolationError(
    `Forbidden stage transition: ${prevState.stage} -> ${nextState.stage}`,
    'LEGAL_STAGE_TRANSITION',
    { fromStage: prevState.stage, toStage: nextState.stage },
  );
}

/**
 * Run all safety invariants on a state transition.
 *
 * @param {import('./stateMachine.js').JunctionState | null} prevState
 * @param {import('./stateMachine.js').JunctionState} nextState
 * @param {{ now: number, config: import('./junctionConfig.js').JunctionConfig, queues?: any }} ctx
 */
export function assertSafeTransition(prevState, nextState, ctx) {
  assertNoConflictingGreens(nextState.desiredSignals, ctx.config, 'desiredSignals');
  assertNoConflictingGreens(nextState.actualSignals, ctx.config, 'actualSignals');
  assertDegradedAllRed(nextState, ctx.config);
  assertNonNegativeQueues(ctx.queues, ctx.config);
  assertLegalStageTransition(prevState, nextState, ctx);
}
