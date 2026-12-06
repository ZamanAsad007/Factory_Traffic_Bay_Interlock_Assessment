import { EVENTS } from '../domain/constants.js';
import { reduce } from '../domain/stateMachine.js';

/**
 * Execute the Section 5.12 Crash Recovery Boot Protocol for a hydrated junction actor:
 * 1. Abandon any PENDING controller commands from the crashed run.
 * 2. Do not trust previous actual_signals; set controller status UNKNOWN.
 * 3. Audit CRASH_RECOVERY_STARTED (and MANUAL_CLEARED_ON_RECOVERY if applicable).
 * 4. Force ALL_RED command + ACK_TIMEOUT gate before allowing any GREEN.
 *
 * @param {Object} params
 * @param {import('../infrastructure/sqliteRepository.js').SqliteRepository} params.repo
 * @param {{ now: () => number }} params.clock
 * @param {import('./junctionActor.js').JunctionActor} params.actor
 * @returns {Array<Object>} effects to execute after persistence
 */
export function recoverJunctionOnBoot({ repo, clock, actor }) {
  const now = clock.now();
  const prevState = actor.state;

  const reduced = reduce(
    prevState,
    { type: EVENTS.BOOT_RECOVERY },
    {
      now,
      config: actor.config,
      queues: actor.queue,
      throwOnInvariantViolation: actor.throwOnInvariantViolation,
    },
  );

  const pendingCmd = reduced.state.controller?.pendingCommandId;
  repo.saveTransition({
    junctionId: actor.config.id,
    expectedVersion: prevState.version,
    nextState: reduced.state,
    abandonPendingCommands: true,
    newCommand: pendingCmd
      ? { commandId: pendingCmd, desiredSignals: reduced.state.desiredSignals }
      : null,
    auditEntries: reduced.audit,
    now,
  });

  actor.state = reduced.state;
  return reduced.effects;
}
