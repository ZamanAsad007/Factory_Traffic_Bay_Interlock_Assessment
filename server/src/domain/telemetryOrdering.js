import { getConfiguredDirections } from './junctionConfig.js';

export const TELEMETRY_ACTIONS = Object.freeze({
  APPLY: 'APPLY',
  STALE: 'STALE',
});

/**
 * Determine whether an incoming telemetry event should be applied or ignored as stale
 * based on the last accepted sequence_no for (junction_id, vehicle_id).
 *
 * Why last-sequence-wins converges: if CLEARED(seq 2) arrives before ARRIVED(seq 1),
 * CLEARED records lastSeq = 2 and the late ARRIVED(seq 1) is dropped as STALE.
 *
 * @param {number | null | undefined} lastSeq
 * @param {{ sequence_no: number }} event
 * @returns {'APPLY' | 'STALE'}
 */
export function classifyTelemetry(lastSeq, event) {
  if (typeof lastSeq === 'number' && Number.isFinite(lastSeq) && event.sequence_no <= lastSeq) {
    return TELEMETRY_ACTIONS.STALE;
  }
  return TELEMETRY_ACTIONS.APPLY;
}

/**
 * Apply a validated telemetry event to a VehicleQueue and compute persistence deltas.
 * Never allows queue counts to drop below zero.
 *
 * @param {import('./vehicleQueue.js').VehicleQueue} queue
 * @param {Object} event
 * @param {number} serverNow
 * @param {import('./junctionConfig.js').JunctionConfig} config
 * @returns {{ queueUpserts: Array<Object>, queueDeletes: string[], newLastSeq: number, directionConfigured: boolean }}
 */
export function applyTelemetryToQueue(queue, event, serverNow, config) {
  const configured = getConfiguredDirections(config);
  if (!configured.includes(event.direction)) {
    return {
      queueUpserts: [],
      queueDeletes: [],
      newLastSeq: event.sequence_no,
      directionConfigured: false,
    };
  }

  const queueUpserts = [];
  const queueDeletes = [];

  if (event.event_type === 'VEHICLE_ARRIVED') {
    queue.add({
      vehicleId: event.vehicle_id,
      direction: event.direction,
      vehicleType: event.vehicle_type,
      arrivedAt: serverNow,
      lastSeq: event.sequence_no,
    });
    const entry = queue.get(event.vehicle_id);
    if (entry) {
      queueUpserts.push(entry);
    }
  } else if (event.event_type === 'VEHICLE_CLEARED') {
    const removed = queue.remove(event.vehicle_id);
    if (removed) {
      queueDeletes.push(event.vehicle_id);
    }
  }

  return {
    queueUpserts,
    queueDeletes,
    newLastSeq: event.sequence_no,
    directionConfigured: true,
  };
}
