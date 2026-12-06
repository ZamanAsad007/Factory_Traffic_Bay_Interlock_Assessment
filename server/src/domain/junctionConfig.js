import { DIRECTIONS } from './constants.js';

/**
 * @typedef {Object} PhaseConfig
 * @property {string} id
 * @property {string[]} directions
 */

/**
 * @typedef {Object} TimingsConfig
 * @property {number} yellowMs
 * @property {number} allRedMs
 * @property {number} minGreenMs
 * @property {number} maxGreenMs
 * @property {number} tickMs
 * @property {number} ackTimeoutMs
 * @property {number} manualDefaultTtlMs
 * @property {number} manualMaxTtlMs
 * @property {number} emergencyMaxHoldMs
 */

/**
 * @typedef {Object} ScoringConfig
 * @property {number} wQueue
 * @property {number} wPriority
 * @property {number} wWaitPerSec
 * @property {number} waitCapSec
 * @property {number} switchMargin
 * @property {number} starvationAfterSec
 * @property {number} starvationBonus
 */

/**
 * @typedef {Object} JunctionConfig
 * @property {string} id
 * @property {string} name
 * @property {PhaseConfig[]} phases
 * @property {TimingsConfig} timings
 * @property {ScoringConfig} scoring
 */

export const MIN_YELLOW_MS = 5000;
export const MIN_ALL_RED_MS = 2000;

export const DEFAULT_PHASES = Object.freeze([
  Object.freeze({ id: 'NS', directions: Object.freeze(['NORTH', 'SOUTH']) }),
  Object.freeze({ id: 'EW', directions: Object.freeze(['EAST', 'WEST']) }),
]);

export const DEFAULT_TIMINGS = Object.freeze({
  yellowMs: 5000,
  allRedMs: 2000,
  minGreenMs: 10000,
  maxGreenMs: 30000,
  tickMs: 1000,
  ackTimeoutMs: 3000,
  manualDefaultTtlMs: 60000,
  manualMaxTtlMs: 300000,
  emergencyMaxHoldMs: 90000,
});

export const DEFAULT_SCORING = Object.freeze({
  wQueue: 1,
  wPriority: 1,
  wWaitPerSec: 0.5,
  waitCapSec: 120,
  switchMargin: 3,
  starvationAfterSec: 45,
  starvationBonus: 500,
});

export class DomainValidationError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {Record<string, unknown>} [details]
   */
  constructor(message, code = 'INVALID_JUNCTION_CONFIG', details = {}) {
    super(message);
    this.name = 'DomainValidationError';
    this.code = code;
    this.details = details;
  }
}

function isPositiveFinite(n) {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

function isNonNegativeFinite(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

/**
 * Validate and normalize a junction configuration object.
 * Throws DomainValidationError if any safety or structural constraint is violated.
 *
 * @param {Partial<JunctionConfig>} raw
 * @returns {JunctionConfig}
 */
export function validateJunctionConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainValidationError('Junction config must be an object');
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new DomainValidationError(
      'Junction id must be a non-empty alphanumeric/hyphen/underscore string (max 64 chars)',
      'INVALID_JUNCTION_CONFIG',
      { field: 'id' },
    );
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    throw new DomainValidationError('Junction name must be a non-empty string', 'INVALID_JUNCTION_CONFIG', {
      field: 'name',
    });
  }

  const phasesInput = raw.phases ?? DEFAULT_PHASES;
  if (!Array.isArray(phasesInput) || phasesInput.length < 2) {
    throw new DomainValidationError('Junction must define at least 2 phases', 'INVALID_JUNCTION_CONFIG', {
      field: 'phases',
    });
  }

  const seenPhaseIds = new Set();
  const seenDirections = new Set();
  const phases = phasesInput.map((phase, idx) => {
    if (!phase || typeof phase !== 'object') {
      throw new DomainValidationError(`Phase at index ${idx} must be an object`, 'INVALID_JUNCTION_CONFIG', {
        field: `phases[${idx}]`,
      });
    }
    const phaseId = typeof phase.id === 'string' ? phase.id.trim() : '';
    if (!phaseId) {
      throw new DomainValidationError(`Phase at index ${idx} must have a non-empty id`, 'INVALID_JUNCTION_CONFIG', {
        field: `phases[${idx}].id`,
      });
    }
    if (seenPhaseIds.has(phaseId)) {
      throw new DomainValidationError(`Duplicate phase id "${phaseId}"`, 'INVALID_JUNCTION_CONFIG', {
        field: 'phases',
        phaseId,
      });
    }
    seenPhaseIds.add(phaseId);

    if (!Array.isArray(phase.directions) || phase.directions.length === 0) {
      throw new DomainValidationError(
        `Phase "${phaseId}" must contain at least one direction`,
        'INVALID_JUNCTION_CONFIG',
        { field: `phases[${idx}].directions` },
      );
    }

    const dirs = phase.directions.map((dir) => {
      if (!DIRECTIONS.includes(dir)) {
        throw new DomainValidationError(`Unknown direction "${String(dir)}"`, 'INVALID_JUNCTION_CONFIG', {
          field: `phases[${idx}].directions`,
          direction: dir,
        });
      }
      if (seenDirections.has(dir)) {
        throw new DomainValidationError(
          `Direction "${dir}" cannot belong to multiple phases or repeat`,
          'INVALID_JUNCTION_CONFIG',
          { field: 'phases', direction: dir },
        );
      }
      seenDirections.add(dir);
      return dir;
    });

    return { id: phaseId, directions: dirs };
  });

  const timings = { ...DEFAULT_TIMINGS, ...(raw.timings || {}) };
  const timingFields = Object.keys(DEFAULT_TIMINGS);
  for (const key of timingFields) {
    if (typeof timings[key] !== 'number' || !Number.isFinite(timings[key])) {
      throw new DomainValidationError(`Timing "${key}" must be a finite number`, 'INVALID_JUNCTION_CONFIG', {
        field: `timings.${key}`,
      });
    }
  }

  if (timings.yellowMs < MIN_YELLOW_MS) {
    throw new DomainValidationError(
      `yellowMs (${timings.yellowMs}) must be at least ${MIN_YELLOW_MS}ms`,
      'INVALID_JUNCTION_CONFIG',
      { field: 'timings.yellowMs', min: MIN_YELLOW_MS },
    );
  }
  if (timings.allRedMs < MIN_ALL_RED_MS) {
    throw new DomainValidationError(
      `allRedMs (${timings.allRedMs}) must be at least ${MIN_ALL_RED_MS}ms`,
      'INVALID_JUNCTION_CONFIG',
      { field: 'timings.allRedMs', min: MIN_ALL_RED_MS },
    );
  }
  if (!isPositiveFinite(timings.ackTimeoutMs) || timings.ackTimeoutMs >= timings.yellowMs) {
    throw new DomainValidationError(
      `ackTimeoutMs (${timings.ackTimeoutMs}) must be > 0 and strictly < yellowMs (${timings.yellowMs})`,
      'INVALID_JUNCTION_CONFIG',
      { field: 'timings.ackTimeoutMs' },
    );
  }
  if (!isNonNegativeFinite(timings.minGreenMs) || !isPositiveFinite(timings.maxGreenMs) || timings.minGreenMs > timings.maxGreenMs) {
    throw new DomainValidationError(
      `minGreenMs (${timings.minGreenMs}) must be >= 0 and <= maxGreenMs (${timings.maxGreenMs})`,
      'INVALID_JUNCTION_CONFIG',
      { field: 'timings.minGreenMs' },
    );
  }
  if (!isPositiveFinite(timings.tickMs)) {
    throw new DomainValidationError('tickMs must be > 0', 'INVALID_JUNCTION_CONFIG', { field: 'timings.tickMs' });
  }
  if (!isPositiveFinite(timings.manualDefaultTtlMs) || timings.manualMaxTtlMs < timings.manualDefaultTtlMs) {
    throw new DomainValidationError(
      'manualMaxTtlMs must be >= manualDefaultTtlMs > 0',
      'INVALID_JUNCTION_CONFIG',
      { field: 'timings.manualDefaultTtlMs' },
    );
  }
  if (!isPositiveFinite(timings.emergencyMaxHoldMs)) {
    throw new DomainValidationError('emergencyMaxHoldMs must be > 0', 'INVALID_JUNCTION_CONFIG', {
      field: 'timings.emergencyMaxHoldMs',
    });
  }

  const scoring = { ...DEFAULT_SCORING, ...(raw.scoring || {}) };
  for (const key of Object.keys(DEFAULT_SCORING)) {
    if (!isNonNegativeFinite(scoring[key])) {
      throw new DomainValidationError(`Scoring "${key}" must be a non-negative finite number`, 'INVALID_JUNCTION_CONFIG', {
        field: `scoring.${key}`,
      });
    }
  }
  if (scoring.waitCapSec <= 0) {
    throw new DomainValidationError('scoring.waitCapSec must be > 0', 'INVALID_JUNCTION_CONFIG', {
      field: 'scoring.waitCapSec',
    });
  }

  return { id, name, phases, timings, scoring };
}

/**
 * Return all directions configured on a junction.
 * @param {JunctionConfig} config
 * @returns {string[]}
 */
export function getConfiguredDirections(config) {
  return config.phases.flatMap((p) => p.directions);
}

/**
 * Find the phase containing a given direction, or null if not configured.
 * @param {JunctionConfig} config
 * @param {string} direction
 * @returns {PhaseConfig | null}
 */
export function findPhaseByDirection(config, direction) {
  return config.phases.find((p) => p.directions.includes(direction)) ?? null;
}

/**
 * Find a phase by its id, or null if not configured.
 * @param {JunctionConfig} config
 * @param {string} phaseId
 * @returns {PhaseConfig | null}
 */
export function findPhaseById(config, phaseId) {
  return config.phases.find((p) => p.id === phaseId) ?? null;
}
