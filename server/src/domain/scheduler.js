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
