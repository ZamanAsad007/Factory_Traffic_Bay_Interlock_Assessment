import { CONTROLLER_RESULTS } from '../domain/constants.js';

export const CONTROLLER_BEHAVIOR = Object.freeze({
  AUTO: 'AUTO',
  MANUAL_ACK: 'MANUAL_ACK',
});

/**
 * Simulated PLC/signal controller adapter (Section 5.14).
 * Responses arrive asynchronously via `onReport(junctionId, report)` and never synchronously
 * from `send(...)`.
 */
export class SimulatedController {
  /**
   * @param {Object} deps
   * @param {{ now: () => number }} deps.clock
   * @param {any} deps.timers
   * @param {(junctionId: string, report: { commandId: string, result: string, reportedSignals?: Record<string, string> }) => any} deps.onReport
   * @param {number} [deps.autoLatencyMs]
   */
  constructor({ clock, timers, onReport, autoLatencyMs = 150 }) {
    this.clock = clock;
    this.timers = timers;
    this.onReport = onReport;
    this.autoLatencyMs = autoLatencyMs;

    /** @type {Map<string, { behavior: string, pendingCommand: { commandId: string, desiredSignals: Record<string, string> } | null, armedResponse: Object | null }>} */
    this._junctions = new Map();
  }

  _ensure(junctionId) {
    let entry = this._junctions.get(junctionId);
    if (!entry) {
      entry = {
        behavior: CONTROLLER_BEHAVIOR.AUTO,
        pendingCommand: null,
        armedResponse: null,
      };
      this._junctions.set(junctionId, entry);
    }
    return entry;
  }

  /**
   * Configure simulator behavior ('AUTO' | 'MANUAL_ACK') for a junction.
   * @param {string} junctionId
   * @param {'AUTO' | 'MANUAL_ACK'} behavior
   */
  setBehavior(junctionId, behavior) {
    if (behavior !== CONTROLLER_BEHAVIOR.AUTO && behavior !== CONTROLLER_BEHAVIOR.MANUAL_ACK) {
      throw new Error(`Invalid controller behavior: ${behavior}`);
    }
    const entry = this._ensure(junctionId);
    entry.behavior = behavior;
    return { junction_id: junctionId, behavior };
  }

  getBehavior(junctionId) {
    return this._ensure(junctionId).behavior;
  }

  getPendingCommand(junctionId) {
    return this._ensure(junctionId).pendingCommand;
  }

  /**
   * Controller Port: send a command to the simulated PLC.
   * Never returns the ACK synchronously.
   *
   * @param {string} junctionId
   * @param {{ commandId: string, desiredSignals: Record<string, string> }} command
   */
  send(junctionId, { commandId, desiredSignals }) {
    const entry = this._ensure(junctionId);
    entry.pendingCommand = { commandId, desiredSignals };

    // Consume one-shot armed response if operator pre-armed NACK/OFFLINE/delayed ACK
    if (entry.armedResponse) {
      const armed = entry.armedResponse;
      entry.armedResponse = null;
      this._scheduleDelivery(junctionId, entry, commandId, armed);
      return;
    }

    if (entry.behavior === CONTROLLER_BEHAVIOR.AUTO) {
      this._scheduleDelivery(junctionId, entry, commandId, {
        result: CONTROLLER_RESULTS.ACK,
        delay_ms: this.autoLatencyMs,
      });
    }
    // In MANUAL_ACK mode, command stays held until submitReport() is called.
  }

  /**
   * Submit or arm a controller response (POST /api/controller/ack).
   * - If a command is currently pending (or `command_id` is explicitly provided), schedules/delivers it.
   * - If nothing is pending and no explicit `command_id` was supplied, arms a one-shot response
   *   that will apply to the next command sent to this junction.
   *
   * @param {string} junctionId
   * @param {{ result: 'ACK' | 'NACK' | 'OFFLINE', delay_ms?: number, reported_signals?: Record<string, string>, command_id?: string }} payload
   */
  submitReport(junctionId, payload) {
    const entry = this._ensure(junctionId);
    const targetCommandId = payload.command_id ?? entry.pendingCommand?.commandId ?? null;

    if (!targetCommandId) {
      entry.armedResponse = {
        result: payload.result,
        delay_ms: payload.delay_ms,
        reported_signals: payload.reported_signals,
      };
      return { status: 'ARMED', junction_id: junctionId, armed: entry.armedResponse };
    }

    if (entry.pendingCommand && entry.pendingCommand.commandId === targetCommandId) {
      entry.pendingCommand = null;
    }

    this._scheduleDelivery(junctionId, entry, targetCommandId, payload);
    return {
      status: 'DISPATCHED',
      junction_id: junctionId,
      command_id: targetCommandId,
      result: payload.result,
      delay_ms: payload.delay_ms ?? 0,
    };
  }

  _scheduleDelivery(junctionId, entry, commandId, payload) {
    const delayMs = typeof payload.delay_ms === 'number' && payload.delay_ms > 0 ? payload.delay_ms : 0;
    const report = {
      commandId,
      result: payload.result,
      ...(payload.reported_signals ? { reportedSignals: payload.reported_signals } : {}),
    };

    const deliver = () => {
      if (entry.pendingCommand && entry.pendingCommand.commandId === commandId) {
        entry.pendingCommand = null;
      }
      Promise.resolve(this.onReport(junctionId, report)).catch(() => {
        // Ignore post-shutdown errors safely
      });
    };

    if (delayMs > 0 && this.timers) {
      const key = `${junctionId}:CONTROLLER_DELIVERY:${commandId}`;
      this.timers.set(key, this.clock.now() + delayMs, deliver);
    } else {
      queueMicrotask(deliver);
    }
  }
}
