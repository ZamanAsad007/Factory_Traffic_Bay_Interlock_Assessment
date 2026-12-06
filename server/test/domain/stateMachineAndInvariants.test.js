import { describe, expect, it } from 'vitest';
import {
  CONTROLLER_RESULTS,
  DEGRADED_REASONS,
  EVENTS,
  MODES,
  SIGNALS,
  STAGES,
  STAGE_STATUS,
} from '../../src/domain/constants.js';
import {
  assertNoConflictingGreens,
  assertSafeTransition,
  InvariantViolationError,
} from '../../src/domain/invariants.js';
import { DomainValidationError, validateJunctionConfig } from '../../src/domain/junctionConfig.js';
import {
  bootstrapJunctionState,
  reduce,
  requestPhaseSwitch,
} from '../../src/domain/stateMachine.js';

function makeConfig(overrides = {}) {
  return validateJunctionConfig({
    id: 'A',
    name: 'Junction A',
    ...overrides,
  });
}

function ackPending(state, now, config, reportedSignals) {
  return reduce(
    state,
    {
      type: EVENTS.CONTROLLER_REPORT,
      commandId: state.controller.pendingCommandId,
      result: CONTROLLER_RESULTS.ACK,
      reportedSignals,
    },
    { now, config, throwOnInvariantViolation: true },
  );
}

describe('junctionConfig validation', () => {
  it('accepts default 4-way config and custom 3-arm junction config', () => {
    const def = makeConfig();
    expect(def.phases).toHaveLength(2);
    expect(def.timings.yellowMs).toBe(5000);
    expect(def.timings.allRedMs).toBe(2000);

    const threeArm = validateJunctionConfig({
      id: 'B',
      name: 'Three-Arm Bay',
      phases: [
        { id: 'NS', directions: ['NORTH', 'SOUTH'] },
        { id: 'E', directions: ['EAST'] },
      ],
    });
    expect(threeArm.phases[1].directions).toEqual(['EAST']);
  });

  it('rejects bad configs: <2 phases, duplicate direction, unknown direction, unsafe timings', () => {
    expect(() =>
      validateJunctionConfig({
        id: 'X',
        name: 'Bad',
        phases: [{ id: 'NS', directions: ['NORTH', 'SOUTH'] }],
      }),
    ).toThrow(DomainValidationError);

    expect(() =>
      validateJunctionConfig({
        id: 'X',
        name: 'Bad',
        phases: [
          { id: 'P1', directions: ['NORTH', 'SOUTH'] },
          { id: 'P2', directions: ['SOUTH', 'EAST'] },
        ],
      }),
    ).toThrow(DomainValidationError);

    expect(() =>
      validateJunctionConfig({
        id: 'X',
        name: 'Bad',
        phases: [
          { id: 'P1', directions: ['NORTH'] },
          { id: 'P2', directions: ['NORTHEAST'] },
        ],
      }),
    ).toThrow(DomainValidationError);

    expect(() => makeConfig({ timings: { yellowMs: 4999 } })).toThrow(DomainValidationError);
    expect(() => makeConfig({ timings: { allRedMs: 1999 } })).toThrow(DomainValidationError);
    expect(() => makeConfig({ timings: { yellowMs: 5000, ackTimeoutMs: 5000 } })).toThrow(DomainValidationError);
    expect(() => makeConfig({ timings: { minGreenMs: 15000, maxGreenMs: 10000 } })).toThrow(DomainValidationError);
  });
});

describe('clearance-cycle state machine', () => {
  it('progresses safely through ALL_RED -> GREEN(NS) -> YELLOW(NS->EW) -> ALL_RED(EW) -> GREEN(EW)', () => {
    const config = makeConfig();
    let now = 1000;
    const boot = bootstrapJunctionState(config, now);
    let state = boot.state;

    expect(state.stage).toBe(STAGES.ALL_RED);
    expect(state.nextPhase).toBe('NS');
    expect(state.desiredSignals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });

    // Controller confirms ALL_RED at t=1150
    now = 1150;
    state = ackPending(state, now, config).state;
    expect(state.stageStatus).toBe(STAGE_STATUS.CONFIRMED);
    expect(state.stageDeadlineAt).toBe(1150 + 2000);

    // Stage timer before allRedMs elapsed does not advance, and re-arms STAGE timer for deadline
    const earlyAllRed = reduce(
      state,
      { type: EVENTS.TIMER_STAGE },
      { now: 3149, config, throwOnInvariantViolation: true },
    );
    state = earlyAllRed.state;
    expect(state.stage).toBe(STAGES.ALL_RED);
    expect(earlyAllRed.effects).toEqual([
      { type: 'SET_TIMER', junctionId: 'A', kind: 'STAGE', at: 3150 },
    ]);

    // At t=3150, allRedMs elapsed -> enters GREEN(NS)
    now = 3150;
    state = reduce(state, { type: EVENTS.TIMER_STAGE }, { now, config, throwOnInvariantViolation: true }).state;
    expect(state.stage).toBe(STAGES.GREEN);
    expect(state.activePhase).toBe('NS');
    expect(state.stageStatus).toBe(STAGE_STATUS.AWAITING_ACK);
    expect(state.desiredSignals).toEqual({
      NORTH: SIGNALS.GREEN,
      SOUTH: SIGNALS.GREEN,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });

    // Controller ACKs GREEN(NS) at t=3300
    now = 3300;
    state = ackPending(state, now, config).state;
    expect(state.stageStatus).toBe(STAGE_STATUS.CONFIRMED);

    // Request switch to EW -> must enter YELLOW(NS->EW), never GREEN(EW)
    now = 15000;
    state = reduce(
      state,
      { type: EVENTS.TIMER_TICK },
      { now, config, decidePhaseSwitch: () => 'EW', throwOnInvariantViolation: true },
    ).state;
    expect(state.stage).toBe(STAGES.YELLOW);
    expect(state.activePhase).toBe('NS');
    expect(state.nextPhase).toBe('EW');
    expect(state.desiredSignals).toEqual({
      NORTH: SIGNALS.YELLOW,
      SOUTH: SIGNALS.YELLOW,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });

    // TIMER_STAGE while YELLOW is AWAITING_ACK does nothing
    state = reduce(state, { type: EVENTS.TIMER_STAGE }, { now: 25000, config, throwOnInvariantViolation: true }).state;
    expect(state.stage).toBe(STAGES.YELLOW);

    // ACK YELLOW at t=15200 -> yellowMs counts from 15200 (deadline 20200)
    now = 15200;
    state = ackPending(state, now, config).state;
    expect(state.stageDeadlineAt).toBe(20200);

    // At t=20199 (1ms early), still YELLOW
    state = reduce(state, { type: EVENTS.TIMER_STAGE }, { now: 20199, config, throwOnInvariantViolation: true }).state;
    expect(state.stage).toBe(STAGES.YELLOW);

    // At t=20200 -> ALL_RED(EW)
    now = 20200;
    state = reduce(state, { type: EVENTS.TIMER_STAGE }, { now, config, throwOnInvariantViolation: true }).state;
    expect(state.stage).toBe(STAGES.ALL_RED);
    expect(state.activePhase).toBeNull();
    expect(state.nextPhase).toBe('EW');

    // ACK ALL_RED at t=20350 -> ALL_RED lasts 2000ms -> t=22350 -> GREEN(EW)
    now = 20350;
    state = ackPending(state, now, config).state;
    now = 22350;
    state = reduce(state, { type: EVENTS.TIMER_STAGE }, { now, config, throwOnInvariantViolation: true }).state;
    expect(state.stage).toBe(STAGES.GREEN);
    expect(state.activePhase).toBe('EW');
    expect(state.desiredSignals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.GREEN,
      WEST: SIGNALS.GREEN,
    });
  });

  it('same-phase switch request keeps green without transition and retargets during YELLOW without shortening clearance', () => {
    const threePhaseConfig = validateJunctionConfig({
      id: 'T',
      name: 'Three Phase',
      phases: [
        { id: 'P1', directions: ['NORTH'] },
        { id: 'P2', directions: ['EAST'] },
        { id: 'P3', directions: ['WEST'] },
      ],
    });
    let state = bootstrapJunctionState(threePhaseConfig, 1000).state;
    state = ackPending(state, 1100, threePhaseConfig).state;
    state = reduce(state, { type: EVENTS.TIMER_STAGE }, { now: 3100, config: threePhaseConfig }).state;
    state = ackPending(state, 3200, threePhaseConfig).state;
    expect(state.stage).toBe(STAGES.GREEN);
    expect(state.activePhase).toBe('P1');

    // Same phase -> no transition
    const stay = requestPhaseSwitch(state, 'P1', { now: 4000, config: threePhaseConfig });
    expect(stay.state).toBe(state);
    expect(stay.effects).toHaveLength(0);

    // Switch to P2 -> enters YELLOW(P1 -> P2)
    let yellow = requestPhaseSwitch(state, 'P2', { now: 5000, config: threePhaseConfig }).state;
    yellow = ackPending(yellow, 5100, threePhaseConfig).state;
    expect(yellow.stageDeadlineAt).toBe(10100);

    // Retarget to P3 mid-YELLOW -> deadline & stageConfirmedAt remain unchanged!
    const retargeted = requestPhaseSwitch(yellow, 'P3', { now: 8000, config: threePhaseConfig }).state;
    expect(retargeted.stage).toBe(STAGES.YELLOW);
    expect(retargeted.nextPhase).toBe('P3');
    expect(retargeted.stageConfirmedAt).toBe(5100);
    expect(retargeted.stageDeadlineAt).toBe(10100);
  });
});

describe('safety invariants', () => {
  it('rejects conflicting greens in desired or actual signals', () => {
    const config = makeConfig();
    expect(() =>
      assertNoConflictingGreens(
        { NORTH: SIGNALS.GREEN, SOUTH: SIGNALS.RED, EAST: SIGNALS.GREEN, WEST: SIGNALS.RED },
        config,
        'desiredSignals',
      ),
    ).toThrow(InvariantViolationError);
  });

  it('rejects forbidden direct GREEN->GREEN, GREEN->ALL_RED, YELLOW->GREEN, and unconfirmed ALL_RED->GREEN', () => {
    const config = makeConfig();
    const base = bootstrapJunctionState(config, 1000).state;

    const greenNS = {
      ...base,
      stage: STAGES.GREEN,
      activePhase: 'NS',
      nextPhase: null,
      stageStatus: STAGE_STATUS.CONFIRMED,
      stageConfirmedAt: 5000,
      desiredSignals: { NORTH: SIGNALS.GREEN, SOUTH: SIGNALS.GREEN, EAST: SIGNALS.RED, WEST: SIGNALS.RED },
    };
    const greenEW = {
      ...greenNS,
      activePhase: 'EW',
      desiredSignals: { NORTH: SIGNALS.RED, SOUTH: SIGNALS.RED, EAST: SIGNALS.GREEN, WEST: SIGNALS.GREEN },
    };

    // Direct GREEN(NS) -> GREEN(EW)
    expect(() => assertSafeTransition(greenNS, greenEW, { now: 20000, config })).toThrow(InvariantViolationError);

    // Direct GREEN -> ALL_RED (non-degraded)
    expect(() =>
      assertSafeTransition(
        greenNS,
        { ...base, stage: STAGES.ALL_RED, activePhase: null, nextPhase: 'EW' },
        { now: 20000, config },
      ),
    ).toThrow(InvariantViolationError);

    // Direct YELLOW -> GREEN
    const yellowNS = {
      ...base,
      stage: STAGES.YELLOW,
      activePhase: 'NS',
      nextPhase: 'EW',
      stageStatus: STAGE_STATUS.CONFIRMED,
      stageConfirmedAt: 5000,
      desiredSignals: { NORTH: SIGNALS.YELLOW, SOUTH: SIGNALS.YELLOW, EAST: SIGNALS.RED, WEST: SIGNALS.RED },
    };
    expect(() => assertSafeTransition(yellowNS, greenEW, { now: 20000, config })).toThrow(InvariantViolationError);

    // Unconfirmed ALL_RED -> GREEN
    expect(() =>
      assertSafeTransition(
        { ...base, stage: STAGES.ALL_RED, stageStatus: STAGE_STATUS.AWAITING_ACK, nextPhase: 'NS' },
        greenNS,
        { now: 20000, config },
      ),
    ).toThrow(InvariantViolationError);
  });

  it('rejects negative queues and non-all-red DEGRADED state', () => {
    const config = makeConfig();
    const base = bootstrapJunctionState(config, 1000).state;

    expect(() =>
      assertSafeTransition(base, base, { now: 1000, config, queues: { NORTH: -1, SOUTH: 0, EAST: 0, WEST: 0 } }),
    ).toThrow(InvariantViolationError);

    expect(() =>
      assertSafeTransition(
        base,
        {
          ...base,
          mode: MODES.DEGRADED,
          desiredSignals: { NORTH: SIGNALS.GREEN, SOUTH: SIGNALS.RED, EAST: SIGNALS.RED, WEST: SIGNALS.RED },
        },
        { now: 1000, config },
      ),
    ).toThrow(InvariantViolationError);
  });

  it('forces DEGRADED(INVARIANT_VIOLATION) in non-strict mode when an invariant fails', () => {
    const config = makeConfig();
    const base = bootstrapJunctionState(config, 1000).state;
    const res = reduce(
      base,
      { type: EVENTS.TIMER_TICK },
      { now: 2000, config, queues: { NORTH: -2, SOUTH: 0, EAST: 0, WEST: 0 } },
    );
    expect(res.state.mode).toBe(MODES.DEGRADED);
    expect(res.state.degradedReason).toBe(DEGRADED_REASONS.INVARIANT_VIOLATION);
    expect(res.state.stage).toBe(STAGES.ALL_RED);
    expect(res.state.desiredSignals).toEqual({
      NORTH: SIGNALS.RED,
      SOUTH: SIGNALS.RED,
      EAST: SIGNALS.RED,
      WEST: SIGNALS.RED,
    });
  });
});
