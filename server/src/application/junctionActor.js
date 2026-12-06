import { EFFECTS, EVENTS, STAGES, TIMER_KINDS } from '../domain/constants.js';
import { getConfiguredDirections } from '../domain/junctionConfig.js';
import { reduce } from '../domain/stateMachine.js';
import { VehicleQueue } from '../domain/vehicleQueue.js';
import { ConflictError, ValidationError } from './errors.js';
import { processTelemetryForJunction } from './telemetryService.js';

const TIMER_KIND_TO_EVENT = Object.freeze({
  [TIMER_KINDS.STAGE]: EVENTS.TIMER_STAGE,
  [TIMER_KINDS.TICK]: EVENTS.TIMER_TICK,
  [TIMER_KINDS.ACK_TIMEOUT]: EVENTS.TIMER_ACK_TIMEOUT,
  [TIMER_KINDS.MANUAL_EXPIRY]: EVENTS.TIMER_MANUAL_EXPIRY,
  [TIMER_KINDS.EMERGENCY_MAX_HOLD]: EVENTS.TIMER_EMERGENCY_MAX_HOLD,
});

function timerKey(junctionId, kind) {
  return `${junctionId}:${kind}`;
}

/**
 * Per-junction serialized actor.
 * Every input (telemetry, commands, controller reports, and timer callbacks) is
 * enqueued onto a FIFO mailbox and processed strictly one at a time:
 *   dequeue -> reduce(pure) -> persist in one SQLite transaction -> run effects -> resolve
 */
export class JunctionActor {
  /**
   * @param {Object} params
   * @param {import('../domain/junctionConfig.js').JunctionConfig} params.config
   * @param {import('../domain/stateMachine.js').JunctionState} params.state
   * @param {import('../domain/vehicleQueue.js').QueueEntry[]} [params.queues]
   * @param {Map<string, number>} [params.tracks]
   * @param {import('../infrastructure/sqliteRepository.js').SqliteRepository} params.repo
   * @param {{ now: () => number }} params.clock
   * @param {any} [params.timers]
   * @param {any} [params.controllerPort]
   * @param {boolean} [params.throwOnInvariantViolation]
   */
  constructor({
    config,
    state,
    queues = [],
    tracks = new Map(),
    repo,
    clock,
    timers = null,
    controllerPort = null,
    throwOnInvariantViolation = false,
  }) {
    this.config = config;
    this.state = state;
    this.queue = new VehicleQueue(queues);
    this.tracks = new Map(tracks);
    this.repo = repo;
    this.clock = clock;
    this.timers = timers;
    this.controllerPort = controllerPort;
    this.throwOnInvariantViolation = throwOnInvariantViolation;

    /** @type {Array<{ fn: () => Promise<any> | any, resolve: Function, reject: Function }>} */
    this._mailbox = [];
    this._draining = false;
    this._idleWaiters = [];
  }

  /**
   * Enqueue work on this junction's serialized FIFO loop.
   * @template T
   * @param {() => Promise<T> | T} fn
   * @returns {Promise<T>}
   */
  enqueue(fn) {
    return new Promise((resolve, reject) => {
      this._mailbox.push({ fn, resolve, reject });
      this._kick();
    });
  }

  /**
   * Wait until all currently queued work on this actor has finished.
   * @returns {Promise<void>}
   */
  drain() {
    if (!this._draining && this._mailbox.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._idleWaiters.push(resolve);
    });
  }

  _kick() {
    if (this._draining) return;
    this._draining = true;
    queueMicrotask(() => this._drainLoop());
  }

  async _drainLoop() {
    try {
      while (this._mailbox.length > 0) {
        const item = this._mailbox.shift();
        try {
          const result = await item.fn();
          item.resolve(result);
        } catch (err) {
          item.reject(err);
        }
      }
    } finally {
      this._draining = false;
      if (this._mailbox.length > 0) {
        this._kick();
      } else {
        while (this._idleWaiters.length > 0) {
          const w = this._idleWaiters.shift();
          w();
        }
      }
    }
  }

  /**
   * Enqueue a validated telemetry event for serialized processing.
   * @param {Object} event
   */
  enqueueTelemetry(event) {
    return this.enqueue(() => {
      const now = this.clock.now();
      const workingQueue = this.queue.clone();
      const workingTracks = new Map(this.tracks);

      const res = processTelemetryForJunction({
        repo: this.repo,
        config: this.config,
        state: this.state,
        queue: workingQueue,
        tracks: workingTracks,
        event,
        now,
        throwOnInvariantViolation: this.throwOnInvariantViolation,
      });

      this.state = res.state;
      this.queue = workingQueue;
      this.tracks = workingTracks;

      this.runEffects(res.effects);

      return {
        status: res.status,
        event_id: res.event_id,
        ...(res.original_outcome ? { original_outcome: res.original_outcome } : {}),
      };
    });
  }

  /**
   * Enqueue a domain event (controller report, operator command, timer, recovery).
   * @param {Object} event
   */
  enqueueEvent(event) {
    return this.enqueue(() => this._applyDomainEvent(event));
  }

  /**
   * Enqueue an operator command (MANUAL_GREEN_REQUEST | RETURN_TO_AUTOMATIC)
   * with optional client-supplied `command_id` idempotency.
   *
   * @param {Object} commandPayload
   */
  enqueueCommand(commandPayload) {
    return this.enqueue(() => {
      if (commandPayload.command_id) {
        const existing = this.repo.getProcessedCommand(commandPayload.command_id);
        if (existing) {
          if (existing.junctionId !== this.config.id) {
            throw new ConflictError(
              `command_id "${commandPayload.command_id}" was already used on another junction`,
              'COMMAND_ID_CONFLICT',
            );
          }
          const outcome = { ...existing.outcome, idempotent_replay: true };
          if (outcome.accepted === false) {
            if (outcome.code === 'VALIDATION_ERROR') {
              throw new ValidationError(outcome.message, outcome.details || {});
            }
            throw new ConflictError(outcome.message, outcome.code, outcome.details || {});
          }
          return { outcome, snapshot: this.getSnapshot() };
        }
      }

      const eventType =
        commandPayload.type === 'MANUAL_GREEN_REQUEST'
          ? EVENTS.COMMAND_MANUAL_GREEN
          : EVENTS.COMMAND_RETURN_TO_AUTOMATIC;

      const res = this._applyDomainEvent(
        { ...commandPayload, type: eventType },
        { processedCommandId: commandPayload.command_id ?? null },
      );

      const outcome = res.outcome ?? { accepted: true, status: 'APPLIED' };
      if (outcome.accepted === false) {
        if (outcome.code === 'VALIDATION_ERROR') {
          throw new ValidationError(outcome.message, outcome.details || {});
        }
        throw new ConflictError(outcome.message, outcome.code, outcome.details || {});
      }

      return { outcome, snapshot: this.getSnapshot() };
    });
  }

  _applyDomainEvent(event, { processedCommandId = null } = {}) {
    const now = this.clock.now();
    const prevState = this.state;

    const reduced = reduce(prevState, event, {
      now,
      config: this.config,
      queues: this.queue,
      throwOnInvariantViolation: this.throwOnInvariantViolation,
    });

    const stateChanged = reduced.state.version !== prevState.version;
    const hasAudit = reduced.audit.length > 0;
    const shouldSaveCommand = Boolean(processedCommandId && reduced.outcome);

    if (stateChanged || hasAudit || shouldSaveCommand) {
      const prevPending = prevState.controller?.pendingCommandId ?? null;
      const nextPending = reduced.state.controller?.pendingCommandId ?? null;

      let resolveCommand = null;
      if (event.type === EVENTS.CONTROLLER_REPORT) {
        if (prevPending && event.commandId === prevPending) {
          const statusMap = { ACK: 'ACKED', NACK: 'NACKED', OFFLINE: 'OFFLINE' };
          resolveCommand = {
            commandId: prevPending,
            status: statusMap[event.result] ?? 'ACKED',
          };
        } else if (event.result === 'ACK' && event.commandId) {
          resolveCommand = {
            commandId: event.commandId,
            status: 'LATE_ACKED',
          };
        }
      } else if (event.type === EVENTS.TIMER_ACK_TIMEOUT && prevPending && !nextPending) {
        resolveCommand = { commandId: prevPending, status: 'TIMED_OUT' };
      } else if (event.type === EVENTS.TIMER_ACK_TIMEOUT && prevPending && prevPending !== nextPending) {
        resolveCommand = { commandId: prevPending, status: 'TIMED_OUT' };
      }

      const newCommand =
        nextPending && nextPending !== prevPending
          ? { commandId: nextPending, desiredSignals: reduced.state.desiredSignals }
          : null;

      this.repo.saveTransition({
        junctionId: this.config.id,
        expectedVersion: prevState.version,
        nextState: stateChanged ? reduced.state : null,
        processedCommand: shouldSaveCommand
          ? { commandId: processedCommandId, outcome: reduced.outcome }
          : null,
        resolveCommand,
        newCommand,
        auditEntries: reduced.audit,
        now,
      });

      this.state = reduced.state;
    }

    this.runEffects(reduced.effects);
    return {
      state: this.state,
      effects: reduced.effects,
      audit: reduced.audit,
      outcome: reduced.outcome ?? null,
    };
  }

  /**
   * Execute side-effects AFTER DB persistence (persist-then-act).
   * Timer callbacks never mutate state directly; they enqueue events onto the actor.
   *
   * @param {Array<Object>} effects
   */
  runEffects(effects) {
    if (!effects || effects.length === 0) return;
    for (const effect of effects) {
      if (effect.type === EFFECTS.SEND_CONTROLLER_COMMAND && this.controllerPort) {
        this.controllerPort.send(this.config.id, {
          commandId: effect.commandId,
          desiredSignals: effect.desiredSignals,
        });
      } else if (effect.type === EFFECTS.SET_TIMER && this.timers) {
        const eventType = TIMER_KIND_TO_EVENT[effect.kind];
        if (!eventType) continue;
        const key = timerKey(this.config.id, effect.kind);
        const payload = effect.commandId ? { commandId: effect.commandId } : {};
        this.timers.set(key, effect.at, () => {
          this.enqueueEvent({ type: eventType, ...payload }).catch(() => {
            // Actor shutdown or post-close timer callback ignored safely
          });
        });
      } else if (effect.type === EFFECTS.CANCEL_TIMER && this.timers) {
        this.timers.cancel(timerKey(this.config.id, effect.kind));
      }
    }
  }

  /**
   * Cancel all scheduled timers belonging to this junction.
   */
  cancelAllTimers() {
    if (!this.timers) return;
    for (const kind of Object.values(TIMER_KINDS)) {
      this.timers.cancel(timerKey(this.config.id, kind));
    }
  }

  /**
   * Return the full Section 7 API snapshot shape for this junction.
   */
  getSnapshot() {
    const now = this.clock.now();
    const s = this.state;
    const dirs = getConfiguredDirections(this.config);

    const queues = {};
    const queue_counts = {};
    for (const dir of dirs) {
      const entries = this.queue.listDirection(dir);
      queue_counts[dir] = entries.length;
      queues[dir] = entries.map((e) => ({
        vehicle_id: e.vehicleId,
        vehicle_type: e.vehicleType,
        waiting_ms: Math.max(0, now - e.arrivedAt),
        last_seq: e.lastSeq ?? this.tracks.get(e.vehicleId) ?? null,
      }));
    }

    return {
      id: this.config.id,
      name: this.config.name,
      version: s.version,
      mode: s.mode,
      stage: s.stage,
      stage_status: s.stageStatus,
      active_phase: s.activePhase,
      next_phase: s.nextPhase,
      phases: this.config.phases,
      desired_signals: { ...s.desiredSignals },
      actual_signals: s.actualSignals ? { ...s.actualSignals } : null,
      controller: {
        status: s.controller.status,
        pending_command_id: s.controller.pendingCommandId,
        last_ack_at: s.controller.lastAckAt ? new Date(s.controller.lastAckAt).toISOString() : null,
      },
      queues,
      queue_counts,
      manual: s.manual
        ? {
            holder: s.manual.holder,
            target_phase: s.manual.targetPhase,
            expires_at: new Date(s.manual.expiresAt).toISOString(),
          }
        : null,
      emergency: s.emergency
        ? {
            phase: s.emergency.phase,
            since: new Date(s.emergency.since).toISOString(),
          }
        : null,
      degraded_reason: s.degradedReason,
      stage_deadline_at: s.stageDeadlineAt ? new Date(s.stageDeadlineAt).toISOString() : null,
      server_time: new Date(now).toISOString(),
      // Helpful metadata for UI countdowns on GREEN/ALL_RED/YELLOW
      stage_confirmed_at: s.stageConfirmedAt ? new Date(s.stageConfirmedAt).toISOString() : null,
      is_green: s.stage === STAGES.GREEN,
    };
  }
}
