import { PRIORITY_WEIGHTS, VEHICLE_TYPE } from './constants.js';
import { findPhaseByDirection } from './junctionConfig.js';

/**
 * @typedef {Object} QueueEntry
 * @property {string} vehicleId
 * @property {string} direction
 * @property {string} vehicleType
 * @property {number} arrivedAt
 * @property {number | null} [lastSeq]
 */

/**
 * Set-backed waiting vehicle queue for a single junction.
 * Keyed by vehicleId so duplicate arrivals never inflate counts and
 * clearing an absent vehicle never produces negative queue lengths.
 */
export class VehicleQueue {
  /**
   * @param {QueueEntry[]} [entries]
   */
  constructor(entries = []) {
    /** @type {Map<string, QueueEntry>} */
    this.entries = new Map();
    for (const entry of entries) {
      this.add(entry);
    }
  }

  /**
   * Add or update a waiting vehicle in the queue.
   * Preserves original arrivedAt if the vehicle is already waiting in the same direction.
   *
   * @param {QueueEntry} entry
   * @returns {boolean} true if a new entry was inserted
   */
  add(entry) {
    const existing = this.entries.get(entry.vehicleId);
    if (existing && existing.direction === entry.direction) {
      this.entries.set(entry.vehicleId, {
        ...existing,
        vehicleType: entry.vehicleType,
        lastSeq: entry.lastSeq ?? existing.lastSeq ?? null,
      });
      return false;
    }
    this.entries.set(entry.vehicleId, {
      vehicleId: entry.vehicleId,
      direction: entry.direction,
      vehicleType: entry.vehicleType,
      arrivedAt: entry.arrivedAt,
      lastSeq: entry.lastSeq ?? null,
    });
    return true;
  }

  /**
   * Remove a vehicle from the queue if present. Safe no-op if absent.
   * @param {string} vehicleId
   * @returns {boolean} true if removed
   */
  remove(vehicleId) {
    return this.entries.delete(vehicleId);
  }

  /**
   * @param {string} vehicleId
   * @returns {boolean}
   */
  has(vehicleId) {
    return this.entries.has(vehicleId);
  }

  /**
   * @param {string} vehicleId
   * @returns {QueueEntry | null}
   */
  get(vehicleId) {
    return this.entries.get(vehicleId) ?? null;
  }

  /**
   * @param {string} direction
   * @returns {number}
   */
  countDirection(direction) {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.direction === direction) count += 1;
    }
    return count;
  }

  /**
   * List waiting vehicles for a direction in deterministic order (oldest arrival first).
   * @param {string} direction
   * @returns {QueueEntry[]}
   */
  listDirection(direction) {
    const out = [];
    for (const entry of this.entries.values()) {
      if (entry.direction === direction) out.push(entry);
    }
    out.sort((a, b) => {
      if (a.arrivedAt !== b.arrivedAt) return a.arrivedAt - b.arrivedAt;
      return a.vehicleId < b.vehicleId ? -1 : a.vehicleId > b.vehicleId ? 1 : 0;
    });
    return out;
  }

  /**
   * Return all waiting entries sorted deterministically.
   * @returns {QueueEntry[]}
   */
  getAllEntries() {
    const out = Array.from(this.entries.values());
    out.sort((a, b) => {
      if (a.arrivedAt !== b.arrivedAt) return a.arrivedAt - b.arrivedAt;
      return a.vehicleId < b.vehicleId ? -1 : a.vehicleId > b.vehicleId ? 1 : 0;
    });
    return out;
  }

  /**
   * Compute queue count, priority weight sum, and capped oldest wait (seconds) for a phase.
   *
   * @param {import('./junctionConfig.js').PhaseConfig} phase
   * @param {number} now
   * @param {number} waitCapSec
   * @returns {{ queueCount: number, prioritySum: number, oldestWaitSec: number }}
   */
  getPhaseStats(phase, now, waitCapSec) {
    const dirSet = new Set(phase.directions);
    let queueCount = 0;
    let prioritySum = 0;
    let earliestArrivedAt = Infinity;

    for (const entry of this.entries.values()) {
      if (!dirSet.has(entry.direction)) continue;
      queueCount += 1;
      prioritySum += PRIORITY_WEIGHTS[entry.vehicleType] ?? 1;
      if (entry.arrivedAt < earliestArrivedAt) {
        earliestArrivedAt = entry.arrivedAt;
      }
    }

    if (queueCount === 0) {
      return { queueCount: 0, prioritySum: 0, oldestWaitSec: 0 };
    }

    const rawWaitSec = Math.max(0, (now - earliestArrivedAt) / 1000);
    const oldestWaitSec = Math.min(waitCapSec, rawWaitSec);
    return { queueCount, prioritySum, oldestWaitSec };
  }

  /**
   * Find the oldest waiting EMERGENCY vehicle and its configured phase, or null.
   * Deterministic tie-break by vehicleId.
   *
   * @param {import('./junctionConfig.js').JunctionConfig} config
   * @param {string[]} [suppressedIds]
   * @returns {{ entry: QueueEntry, phase: import('./junctionConfig.js').PhaseConfig } | null}
   */
  findOldestEmergency(config, suppressedIds = []) {
    const suppressed = new Set(suppressedIds);
    let oldest = null;
    for (const entry of this.entries.values()) {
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
   * @returns {VehicleQueue}
   */
  clone() {
    return new VehicleQueue(this.getAllEntries().map((e) => ({ ...e })));
  }
}
