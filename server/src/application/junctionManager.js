import { EFFECTS, EVENTS, MODES, STAGES, STAGE_STATUS, TIMER_KINDS } from '../domain/constants.js';
import { validateJunctionConfig } from '../domain/junctionConfig.js';
import { bootstrapJunctionState } from '../domain/stateMachine.js';
import { JunctionExistsError } from '../infrastructure/sqliteRepository.js';
import { parseJunctionCommand } from '../transport/http/schemas/commandSchema.js';
import { recoverJunctionOnBoot } from './bootRecovery.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import { JunctionActor } from './junctionActor.js';

export class JunctionManager {
  /**
   * @param {Object} deps
   * @param {import('../infrastructure/sqliteRepository.js').SqliteRepository} deps.repo
   * @param {{ now: () => number }} deps.clock
   * @param {any} [deps.timers]
   * @param {any} [deps.controllerPort]
   * @param {boolean} [deps.throwOnInvariantViolation]
   */
  constructor({
    repo,
    clock,
    timers = null,
    controllerPort = null,
    throwOnInvariantViolation = false,
  }) {
    this.repo = repo;
    this.clock = clock;
    this.timers = timers;
    this.controllerPort = controllerPort;
    this.throwOnInvariantViolation = throwOnInvariantViolation;

    /** @type {Map<string, JunctionActor>} */
    this.actors = new Map();
  }

  /**
   * Hydrate all persisted junctions from SQLite into in-memory actors.
   * By default (`recover: true`), executes the Section 5.12 boot recovery protocol
   * forcing ALL_RED + ACK gate before resuming.
   *
   * @param {{ recover?: boolean }} [options]
   * @returns {string[]} hydrated junction IDs
   */
  hydrateFromRepo({ recover = true } = {}) {
    this.actors.clear();
    const bundles = this.repo.loadAllJunctionBundles();
    const now = this.clock.now();

    for (const bundle of bundles) {
      const actor = new JunctionActor({
        config: bundle.config,
        state: bundle.state,
        queues: bundle.queues,
        tracks: bundle.tracks,
        repo: this.repo,
        clock: this.clock,
        timers: this.timers,
        controllerPort: this.controllerPort,
        throwOnInvariantViolation: this.throwOnInvariantViolation,
      });
      this.actors.set(bundle.config.id, actor);
      if (recover) {
        const effects = recoverJunctionOnBoot({
          repo: this.repo,
          clock: this.clock,
          actor,
        });
        actor.runEffects(effects);
      } else {
        this._rearmTimersForState(actor, now);
      }
    }

    return Array.from(this.actors.keys());
  }

  _rearmTimersForState(actor, now) {
    const s = actor.state;
    const cfg = actor.config;
    const effects = [];

    if (s.controller?.pendingCommandId) {
      effects.push({
        type: EFFECTS.SET_TIMER,
        junctionId: cfg.id,
        kind: TIMER_KINDS.ACK_TIMEOUT,
        at: now + cfg.timings.ackTimeoutMs,
        commandId: s.controller.pendingCommandId,
      });
    }

    if (s.mode !== MODES.DEGRADED) {
      if (
        (s.stage === STAGES.YELLOW || s.stage === STAGES.ALL_RED) &&
        s.stageStatus === STAGE_STATUS.CONFIRMED &&
        s.stageDeadlineAt != null
      ) {
        effects.push({
          type: EFFECTS.SET_TIMER,
          junctionId: cfg.id,
          kind: TIMER_KINDS.STAGE,
          at: s.stageDeadlineAt,
        });
      } else if (s.stage === STAGES.GREEN) {
        effects.push({
          type: EFFECTS.SET_TIMER,
          junctionId: cfg.id,
          kind: TIMER_KINDS.TICK,
          at: now + cfg.timings.tickMs,
        });
      }
    }

    if (s.manual?.expiresAt) {
      effects.push({
        type: EFFECTS.SET_TIMER,
        junctionId: cfg.id,
        kind: TIMER_KINDS.MANUAL_EXPIRY,
        at: s.manual.expiresAt,
      });
    }

    if (s.emergency?.since) {
      effects.push({
        type: EFFECTS.SET_TIMER,
        junctionId: cfg.id,
        kind: TIMER_KINDS.EMERGENCY_MAX_HOLD,
        at: s.emergency.since + cfg.timings.emergencyMaxHoldMs,
      });
    }

    actor.runEffects(effects);
  }

  /**
   * Create and register a new junction dynamically.
   * @param {Object} rawConfig
   */
  createJunction(rawConfig) {
    const config = validateJunctionConfig(rawConfig);
    if (this.actors.has(config.id)) {
      throw new ConflictError(`Junction "${config.id}" already exists`, 'JUNCTION_EXISTS', {
        junction_id: config.id,
      });
    }

    const now = this.clock.now();
    const boot = bootstrapJunctionState(config, now);

    try {
      this.repo.createJunction({
        config,
        state: boot.state,
        auditEntries: boot.audit,
        now,
      });
    } catch (err) {
      if (err instanceof JunctionExistsError) {
        throw new ConflictError(`Junction "${config.id}" already exists`, 'JUNCTION_EXISTS', {
          junction_id: config.id,
        });
      }
      throw err;
    }

    const actor = new JunctionActor({
      config,
      state: boot.state,
      queues: [],
      tracks: new Map(),
      repo: this.repo,
      clock: this.clock,
      timers: this.timers,
      controllerPort: this.controllerPort,
      throwOnInvariantViolation: this.throwOnInvariantViolation,
    });
    this.actors.set(config.id, actor);
    actor.runEffects(boot.effects);

    return actor.getSnapshot();
  }

  /**
   * @param {string} junctionId
   * @returns {JunctionActor}
   */
  getActor(junctionId) {
    const actor = this.actors.get(junctionId);
    if (!actor) {
      throw new NotFoundError(`Junction "${junctionId}" not found`, { junction_id: junctionId });
    }
    return actor;
  }

  hasJunction(junctionId) {
    return this.actors.has(junctionId);
  }

  /**
   * @param {Object} validatedEvent
   */
  ingestTelemetry(validatedEvent) {
    const actor = this.getActor(validatedEvent.junction_id);
    return actor.enqueueTelemetry(validatedEvent);
  }

  /**
   * @param {string} junctionId
   * @param {{ commandId: string, result: string, reportedSignals?: Record<string, string> }} report
   */
  handleControllerReport(junctionId, report) {
    const actor = this.getActor(junctionId);
    return actor.enqueueEvent({
      type: EVENTS.CONTROLLER_REPORT,
      commandId: report.commandId,
      result: report.result,
      reportedSignals: report.reportedSignals,
    });
  }

  /**
   * Validate and dispatch an operator command (MANUAL_GREEN_REQUEST | RETURN_TO_AUTOMATIC).
   * @param {string} junctionId
   * @param {unknown} rawPayload
   */
  submitCommand(junctionId, rawPayload) {
    const parsed = parseJunctionCommand(rawPayload);
    if (!parsed.success) {
      throw new ValidationError('Invalid operator command payload', {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    const actor = this.getActor(junctionId);
    return actor.enqueueCommand(parsed.data);
  }

  /**
   * @param {string} junctionId
   * @param {Object} event
   */
  dispatchEvent(junctionId, event) {
    const actor = this.getActor(junctionId);
    return actor.enqueueEvent(event);
  }

  getSnapshot(junctionId) {
    return this.getActor(junctionId).getSnapshot();
  }

  listSnapshots() {
    return Array.from(this.actors.values()).map((actor) => actor.getSnapshot());
  }

  async drainAll() {
    await Promise.all(Array.from(this.actors.values()).map((a) => a.drain()));
  }

  async shutdown() {
    for (const actor of this.actors.values()) {
      actor.cancelAllTimers();
    }
    await this.drainAll();
  }
}
