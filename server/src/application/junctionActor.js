import { EFFECTS, EVENTS, STAGES } from '../domain/constants.js';
import { getConfiguredDirections } from '../domain/junctionConfig.js';
import { reduce } from '../domain/stateMachine.js';
import { VehicleQueue } from '../domain/vehicleQueue.js';
import { processTelemetryForJunction } from './telemetryService.js';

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

  _applyDomainEvent(event) {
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

    if (stateChanged || hasAudit) {
      const prevPending = prevState.controller?.pendingCommandId ?? null;
      const nextPending = reduced.state.controller?.pendingCommandId ?? null;

      let resolveCommand = null;
      if (
        event.type === EVENTS.CONTROLLER_REPORT &&
        prevPending &&
        event.commandId === prevPending
      ) {
        const statusMap = { ACK: 'ACKED', NACK: 'NACKED', OFFLINE: 'OFFLINE' };
        resolveCommand = {
          commandId: prevPending,
          status: statusMap[event.result] ?? 'ACKED',
        };
      } else if (event.type === EVENTS.TIMER_ACK_TIMEOUT && prevPending && !nextPending) {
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
      }
      // Timer effects are wired in Commit 3 once the timer port is added.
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
