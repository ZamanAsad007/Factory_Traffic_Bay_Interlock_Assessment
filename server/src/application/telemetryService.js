import { AUDIT_TYPES, EVENTS } from '../domain/constants.js';
import { getConfiguredDirections } from '../domain/junctionConfig.js';
import { reduce } from '../domain/stateMachine.js';
import {
  applyTelemetryToQueue,
  classifyTelemetry,
  TELEMETRY_ACTIONS,
} from '../domain/telemetryOrdering.js';
import { VehicleQueue } from '../domain/vehicleQueue.js';
import { parseTelemetryEvent } from '../transport/http/schemas/telemetrySchema.js';
import { NotFoundError, ValidationError } from './errors.js';

/**
 * Process a validated telemetry event for an already-loaded junction state/queue/tracks.
 * Designed to run inside the junction actor (or directly in standalone tests).
 *
 * @param {Object} params
 * @param {import('../infrastructure/sqliteRepository.js').SqliteRepository} params.repo
 * @param {import('../domain/junctionConfig.js').JunctionConfig} params.config
 * @param {import('../domain/stateMachine.js').JunctionState} params.state
 * @param {VehicleQueue} params.queue
 * @param {Map<string, number>} params.tracks
 * @param {Object} params.event
 * @param {number} params.now
 * @param {boolean} [params.throwOnInvariantViolation]
 */
export function processTelemetryForJunction({
  repo,
  config,
  state,
  queue,
  tracks,
  event,
  now,
  throwOnInvariantViolation = false,
}) {
  const configuredDirs = getConfiguredDirections(config);
  if (!configuredDirs.includes(event.direction)) {
    throw new ValidationError(
      `Direction "${event.direction}" is not configured on junction "${config.id}"`,
      { junction_id: config.id, direction: event.direction },
    );
  }

  // Step 2: Idempotent deduplication by event_id
  const existing = repo.getProcessedEvent(event.event_id);
  if (existing) {
    repo.saveTransition({
      junctionId: config.id,
      expectedVersion: state.version,
      nextState: null,
      auditEntries: [
        {
          ts: now,
          junctionId: config.id,
          type: AUDIT_TYPES.TELEMETRY_DUPLICATE,
          direction: event.direction,
          mode: state.mode,
          actor: 'telemetry',
          details: {
            event_id: event.event_id,
            vehicle_id: event.vehicle_id,
            sequence_no: event.sequence_no,
            original_outcome: existing.outcome,
          },
        },
      ],
      now,
    });

    return {
      status: 'DUPLICATE',
      event_id: event.event_id,
      original_outcome: existing.outcome,
      state,
      effects: [],
    };
  }

  // Step 3: Per-vehicle sequence ordering
  const lastSeq = tracks.get(event.vehicle_id) ?? null;
  const classification = classifyTelemetry(lastSeq, event);

  if (classification === TELEMETRY_ACTIONS.STALE) {
    const outcome = { status: 'STALE_IGNORED' };
    repo.saveTransition({
      junctionId: config.id,
      expectedVersion: state.version,
      nextState: null,
      processedEvent: { eventId: event.event_id, outcome },
      auditEntries: [
        {
          ts: now,
          junctionId: config.id,
          type: AUDIT_TYPES.TELEMETRY_STALE,
          direction: event.direction,
          mode: state.mode,
          actor: 'telemetry',
          details: {
            event_id: event.event_id,
            event_type: event.event_type,
            vehicle_id: event.vehicle_id,
            vehicle_type: event.vehicle_type,
            sequence_no: event.sequence_no,
            last_seq: lastSeq,
            client_timestamp: event.timestamp,
          },
        },
      ],
      now,
    });

    return {
      status: 'STALE_IGNORED',
      event_id: event.event_id,
      state,
      effects: [],
    };
  }

  // Step 4: Apply to queue-as-set & update lastSeq
  const delta = applyTelemetryToQueue(queue, event, now, config);
  tracks.set(event.vehicle_id, delta.newLastSeq);

  const reduced = reduce(
    state,
    { type: EVENTS.TELEMETRY_APPLIED, telemetry: event },
    { now, config, queues: queue, throwOnInvariantViolation },
  );

  const stateChanged = reduced.state.version !== state.version;
  const newPendingCmd = reduced.state.controller?.pendingCommandId;
  const prevPendingCmd = state.controller?.pendingCommandId;
  const newCommand =
    newPendingCmd && newPendingCmd !== prevPendingCmd
      ? {
          commandId: newPendingCmd,
          desiredSignals: reduced.state.desiredSignals,
        }
      : null;

  const telemetryAuditType =
    event.event_type === 'VEHICLE_ARRIVED'
      ? AUDIT_TYPES.VEHICLE_ARRIVED
      : AUDIT_TYPES.VEHICLE_CLEARED;

  const auditEntries = [
    {
      ts: now,
      junctionId: config.id,
      type: telemetryAuditType,
      direction: event.direction,
      mode: reduced.state.mode,
      actor: 'telemetry',
      details: {
        event_id: event.event_id,
        vehicle_id: event.vehicle_id,
        vehicle_type: event.vehicle_type,
        sequence_no: event.sequence_no,
        client_timestamp: event.timestamp,
      },
    },
    ...reduced.audit,
  ];

  const outcome = { status: 'APPLIED' };

  repo.saveTransition({
    junctionId: config.id,
    expectedVersion: state.version,
    nextState: stateChanged ? reduced.state : null,
    queueUpserts: delta.queueUpserts,
    queueDeletes: delta.queueDeletes,
    trackUpdates: [{ vehicleId: event.vehicle_id, lastSeq: delta.newLastSeq }],
    processedEvent: { eventId: event.event_id, outcome },
    newCommand,
    auditEntries,
    now,
  });

  return {
    status: 'APPLIED',
    event_id: event.event_id,
    state: reduced.state,
    effects: reduced.effects,
  };
}

export class TelemetryService {
  /**
   * @param {{ repo: import('../infrastructure/sqliteRepository.js').SqliteRepository, clock?: { now: () => number }, junctionManager?: any }} deps
   */
  constructor({ repo, clock = { now: () => Date.now() }, junctionManager = null }) {
    this.repo = repo;
    this.clock = clock;
    this.junctionManager = junctionManager;
  }

  /**
   * Validate and ingest a telemetry payload.
   * Delegates to junctionManager (serialized actor) when wired, otherwise executes directly against repo.
   *
   * @param {unknown} rawPayload
   */
  async ingest(rawPayload) {
    const parsed = parseTelemetryEvent(rawPayload);
    if (!parsed.success) {
      throw new ValidationError('Invalid telemetry payload', {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const event = parsed.data;
    if (this.junctionManager) {
      return this.junctionManager.ingestTelemetry(event);
    }

    const bundle = this.repo.loadJunctionBundle(event.junction_id);
    if (!bundle) {
      throw new NotFoundError(`Junction "${event.junction_id}" not found`, {
        junction_id: event.junction_id,
      });
    }

    const queue = new VehicleQueue(bundle.queues);
    const result = processTelemetryForJunction({
      repo: this.repo,
      config: bundle.config,
      state: bundle.state,
      queue,
      tracks: bundle.tracks,
      event,
      now: this.clock.now(),
    });

    return {
      status: result.status,
      event_id: result.event_id,
      ...(result.original_outcome ? { original_outcome: result.original_outcome } : {}),
    };
  }
}
