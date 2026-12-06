import { MODES, STAGES, STAGE_STATUS } from './constants.js';
import { VehicleQueue } from './vehicleQueue.js';

/**
 * @typedef {Object} PhaseScore
 * @property {string} phaseId
 * @property {number} queueCount
 * @property {number} prioritySum
 * @property {number} oldestWaitSec
 * @property {boolean} starvationActive
 * @property {number} starvationBonus
 * @property {number} score
 */

/**
 * Normalize queue inputs to a VehicleQueue instance.
 * @param {VehicleQueue | Array<import('./vehicleQueue.js').QueueEntry>} queues
 * @returns {VehicleQueue}
 */
function ensureQueue(queues) {
  if (queues instanceof VehicleQueue) return queues;
  if (Array.isArray(queues)) return new VehicleQueue(queues);
  return new VehicleQueue();
}

/**
 * Score a single phase using:
 * score(P) = wQueue*Q(P) + wPriority*Pri(P) + wWaitPerSec*Wmax(P) + S(P)
 *
 * @param {import('./junctionConfig.js').PhaseConfig} phase
 * @param {VehicleQueue | Array<import('./vehicleQueue.js').QueueEntry>} queues
 * @param {number} now
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @param {boolean} isActivePhase
 * @returns {PhaseScore}
 */
export function scorePhase(phase, queues, now, config, isActivePhase = false) {
  const q = ensureQueue(queues);
  const { scoring } = config;
  const { queueCount, prioritySum, oldestWaitSec } = q.getPhaseStats(phase, now, scoring.waitCapSec);

  const starvationActive =
    !isActivePhase && queueCount > 0 && oldestWaitSec >= scoring.starvationAfterSec;
  const starvationBonus = starvationActive ? scoring.starvationBonus : 0;

  const score =
    scoring.wQueue * queueCount +
    scoring.wPriority * prioritySum +
    scoring.wWaitPerSec * oldestWaitSec +
    starvationBonus;

  return {
    phaseId: phase.id,
    queueCount,
    prioritySum,
    oldestWaitSec,
    starvationActive,
    starvationBonus,
    score,
  };
}

/**
 * Score all configured phases deterministically.
 *
 * @param {import('./stateMachine.js').JunctionState} state
 * @param {VehicleQueue | Array<import('./vehicleQueue.js').QueueEntry>} queues
 * @param {number} now
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @returns {PhaseScore[]}
 */
export function scoreAllPhases(state, queues, now, config) {
  const q = ensureQueue(queues);
  return config.phases.map((phase) =>
    scorePhase(phase, q, now, config, phase.id === state.activePhase),
  );
}

/**
 * Deterministic comparator for candidate phases (descending priority):
 * 1. Higher score
 * 2. Higher oldestWaitSec (Wmax)
 * 3. Lexicographically smaller phaseId
 *
 * @param {PhaseScore} a
 * @param {PhaseScore} b
 * @returns {number}
 */
export function comparePhaseScores(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.oldestWaitSec !== a.oldestWaitSec) return b.oldestWaitSec - a.oldestWaitSec;
  if (a.phaseId < b.phaseId) return -1;
  if (a.phaseId > b.phaseId) return 1;
  return 0;
}

/**
 * Pick the highest-priority non-active phase that has at least one waiting vehicle.
 *
 * @param {PhaseScore[]} scores
 * @param {string | null} activePhaseId
 * @returns {PhaseScore | null}
 */
export function pickBestOtherPhase(scores, activePhaseId) {
  const candidates = scores.filter((s) => s.phaseId !== activePhaseId && s.queueCount > 0);
  if (candidates.length === 0) return null;
  candidates.sort(comparePhaseScores);
  return candidates[0];
}

/**
 * Pick the best phase overall (used on recovery or initial scheduling when all-red).
 * Falls back to the first configured phase if all queues are empty.
 *
 * @param {VehicleQueue | Array<import('./vehicleQueue.js').QueueEntry>} queues
 * @param {number} now
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @returns {string}
 */
export function pickBestPhaseOverall(queues, now, config) {
  const q = ensureQueue(queues);
  const scores = config.phases.map((phase) => scorePhase(phase, q, now, config, false));
  const nonEmpty = scores.filter((s) => s.queueCount > 0);
  if (nonEmpty.length === 0) return config.phases[0].id;
  nonEmpty.sort(comparePhaseScores);
  return nonEmpty[0].phaseId;
}

/**
 * Deterministic scheduler decision while GREEN in AUTOMATIC mode (Section 5.6).
 *
 * 1. Emergency waiting in another phase -> SWITCH immediately (ignores minGreenMs).
 * 2. elapsedGreen < minGreenMs -> STAY.
 * 3. Nobody waiting in other phases -> STAY (prevents idle flapping).
 * 4. elapsedGreen >= maxGreenMs and someone waits elsewhere -> SWITCH to best other phase.
 * 5. Best other phase has starvationActive or score(best) > score(active) + switchMargin -> SWITCH.
 * 6. Otherwise STAY.
 *
 * @param {import('./stateMachine.js').JunctionState} state
 * @param {VehicleQueue | Array<import('./vehicleQueue.js').QueueEntry>} queues
 * @param {number} now
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @returns {{ action: 'STAY' | 'SWITCH', reason: string, targetPhase: string | null, scores: PhaseScore[] }}
 */
export function decideNext(state, queues, now, config) {
  if (
    state.mode !== MODES.AUTOMATIC ||
    state.stage !== STAGES.GREEN ||
    state.stageStatus !== STAGE_STATUS.CONFIRMED ||
    state.stageConfirmedAt == null
  ) {
    return {
      action: 'STAY',
      reason: 'NOT_ELIGIBLE',
      targetPhase: state.activePhase,
      scores: [],
    };
  }

  const q = ensureQueue(queues);
  const scores = scoreAllPhases(state, q, now, config);

  const emergency = q.findOldestEmergency(config, state.suppressedEmergencyIds ?? []);
  if (emergency && emergency.phase.id !== state.activePhase) {
    return {
      action: 'SWITCH',
      reason: 'EMERGENCY_PREEMPT',
      targetPhase: emergency.phase.id,
      scores,
    };
  }

  const elapsedGreen = now - state.stageConfirmedAt;
  if (elapsedGreen < config.timings.minGreenMs) {
    return {
      action: 'STAY',
      reason: 'MIN_GREEN',
      targetPhase: state.activePhase,
      scores,
    };
  }

  const bestOther = pickBestOtherPhase(scores, state.activePhase);
  if (!bestOther) {
    return {
      action: 'STAY',
      reason: 'NO_OTHER_DEMAND',
      targetPhase: state.activePhase,
      scores,
    };
  }

  if (elapsedGreen >= config.timings.maxGreenMs) {
    return {
      action: 'SWITCH',
      reason: 'MAX_GREEN',
      targetPhase: bestOther.phaseId,
      scores,
    };
  }

  const activeScore = scores.find((s) => s.phaseId === state.activePhase);
  if (bestOther.starvationActive) {
    return {
      action: 'SWITCH',
      reason: 'STARVATION_GUARD',
      targetPhase: bestOther.phaseId,
      scores,
    };
  }

  if (bestOther.score > (activeScore?.score ?? 0) + config.scoring.switchMargin) {
    return {
      action: 'SWITCH',
      reason: 'HIGHER_SCORE',
      targetPhase: bestOther.phaseId,
      scores,
    };
  }

  return {
    action: 'STAY',
    reason: 'HYSTERESIS_HOLD',
    targetPhase: state.activePhase,
    scores,
  };
}
