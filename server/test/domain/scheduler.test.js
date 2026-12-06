import { describe, expect, it } from 'vitest';
import {
  CONTROLLER_RESULTS,
  EVENTS,
  STAGES,
  VEHICLE_TYPE,
} from '../../src/domain/constants.js';
import { validateJunctionConfig } from '../../src/domain/junctionConfig.js';
import { decideNext, scoreAllPhases } from '../../src/domain/scheduler.js';
import { bootstrapJunctionState, reduce } from '../../src/domain/stateMachine.js';
import { VehicleQueue } from '../../src/domain/vehicleQueue.js';

function makeGreenState(config, activePhase = 'NS', confirmedAt = 10000) {
  let state = bootstrapJunctionState(config, 1000).state;
  state = reduce(
    state,
    {
      type: EVENTS.CONTROLLER_REPORT,
      commandId: state.controller.pendingCommandId,
      result: CONTROLLER_RESULTS.ACK,
    },
    { now: 1100, config },
  ).state;
  state = reduce(state, { type: EVENTS.TIMER_STAGE }, { now: 3100, config }).state;
  state = reduce(
    state,
    {
      type: EVENTS.CONTROLLER_REPORT,
      commandId: state.controller.pendingCommandId,
      result: CONTROLLER_RESULTS.ACK,
    },
    { now: confirmedAt, config },
  ).state;
  return { ...state, activePhase };
}

describe('VehicleQueue', () => {
  it('behaves as a set and never produces negative counts', () => {
    const q = new VehicleQueue();
    expect(q.remove('MISSING')).toBe(false);
    expect(q.countDirection('NORTH')).toBe(0);

    expect(
      q.add({
        vehicleId: 'TRK-1',
        direction: 'NORTH',
        vehicleType: VEHICLE_TYPE.TRUCK,
        arrivedAt: 1000,
      }),
    ).toBe(true);
    // Duplicate add preserves arrival time and keeps count = 1
    expect(
      q.add({
        vehicleId: 'TRK-1',
        direction: 'NORTH',
        vehicleType: VEHICLE_TYPE.TRUCK,
        arrivedAt: 5000,
      }),
    ).toBe(false);
    expect(q.countDirection('NORTH')).toBe(1);
    expect(q.get('TRK-1').arrivedAt).toBe(1000);

    expect(q.remove('TRK-1')).toBe(true);
    expect(q.remove('TRK-1')).toBe(false);
    expect(q.countDirection('NORTH')).toBe(0);
  });
});

describe('deterministic scheduler & starvation guard', () => {
  const config = validateJunctionConfig({ id: 'A', name: 'Junction A' });

  it('produces identical decisions for identical inputs and tie-breaks deterministically', () => {
    const threePhase = validateJunctionConfig({
      id: 'B',
      name: 'Three-Phase',
      phases: [
        { id: 'Z_PHASE', directions: ['NORTH'] },
        { id: 'A_PHASE', directions: ['EAST'] },
        { id: 'M_PHASE', directions: ['WEST'] },
      ],
    });
    const state = makeGreenState(threePhase, 'Z_PHASE', 10000);
    const q = new VehicleQueue([
      { vehicleId: 'V1', direction: 'WEST', vehicleType: VEHICLE_TYPE.FORKLIFT, arrivedAt: 15000 },
      { vehicleId: 'V2', direction: 'EAST', vehicleType: VEHICLE_TYPE.FORKLIFT, arrivedAt: 15000 },
    ]);

    const d1 = decideNext(state, q, 25000, threePhase);
    const d2 = decideNext(state, q, 25000, threePhase);
    expect(d1).toEqual(d2);
    expect(d1.action).toBe('SWITCH');
    // Equal score and equal Wmax -> lexicographically smaller phase id wins ('A_PHASE' < 'M_PHASE')
    expect(d1.targetPhase).toBe('A_PHASE');
  });

  it('does not flap when other phases are empty (idle junction)', () => {
    const state = makeGreenState(config, 'NS', 10000);
    const q = new VehicleQueue([
      { vehicleId: 'FK-1', direction: 'NORTH', vehicleType: VEHICLE_TYPE.FORKLIFT, arrivedAt: 12000 },
    ]);
    // Even long past maxGreenMs, nobody waits on EW -> STAY
    const decision = decideNext(state, q, 100000, config);
    expect(decision.action).toBe('STAY');
    expect(decision.reason).toBe('NO_OTHER_DEMAND');
  });

  it('respects minGreenMs for normal traffic and enforces hysteresis switchMargin', () => {
    const state = makeGreenState(config, 'NS', 10000);
    const q = new VehicleQueue([
      { vehicleId: 'EMP-N', direction: 'NORTH', vehicleType: VEHICLE_TYPE.EMPLOYEE_VEHICLE, arrivedAt: 11000 },
      { vehicleId: 'FK-E', direction: 'EAST', vehicleType: VEHICLE_TYPE.FORKLIFT, arrivedAt: 11000 },
    ]);

    // Before minGreenMs (10s): STAY
    const early = decideNext(state, q, 19999, config);
    expect(early.action).toBe('STAY');
    expect(early.reason).toBe('MIN_GREEN');

    // After minGreenMs (at 20000): NS score = 1+1+4.5=6.5, EW score = 1+3+4.5=8.5, diff=2 <= switchMargin(3) -> HOLD
    const hold = decideNext(state, q, 20000, config);
    expect(hold.action).toBe('STAY');
    expect(hold.reason).toBe('HYSTERESIS_HOLD');

    // Add another truck on EW -> diff > switchMargin -> SWITCH
    q.add({ vehicleId: 'TRK-E', direction: 'WEST', vehicleType: VEHICLE_TYPE.TRUCK, arrivedAt: 19000 });
    const sw = decideNext(state, q, 20500, config);
    expect(sw.action).toBe('SWITCH');
    expect(sw.reason).toBe('HIGHER_SCORE');
    expect(sw.targetPhase).toBe('EW');
  });

  it('switches at maxGreenMs when another phase has waiting traffic', () => {
    const state = makeGreenState(config, 'NS', 10000);
    const q = new VehicleQueue([
      { vehicleId: 'TRK-N1', direction: 'NORTH', vehicleType: VEHICLE_TYPE.TRUCK, arrivedAt: 11000 },
      { vehicleId: 'TRK-N2', direction: 'SOUTH', vehicleType: VEHICLE_TYPE.TRUCK, arrivedAt: 11000 },
      { vehicleId: 'EMP-E', direction: 'EAST', vehicleType: VEHICLE_TYPE.EMPLOYEE_VEHICLE, arrivedAt: 35000 },
    ]);
    const decision = decideNext(state, q, 40000, config);
    expect(decision.action).toBe('SWITCH');
    expect(decision.reason).toBe('MAX_GREEN');
    expect(decision.targetPhase).toBe('EW');
  });

  it('escalates a small starved queue via starvationBonus even against busy active phase', () => {
    const customConfig = validateJunctionConfig({
      id: 'A',
      name: 'Junction A',
      timings: { maxGreenMs: 120000 },
    });
    const state = makeGreenState(customConfig, 'NS', 50000);
    const q = new VehicleQueue([
      { vehicleId: 'TRK-N1', direction: 'NORTH', vehicleType: VEHICLE_TYPE.TRUCK, arrivedAt: 51000 },
      { vehicleId: 'TRK-N2', direction: 'SOUTH', vehicleType: VEHICLE_TYPE.TRUCK, arrivedAt: 51000 },
      { vehicleId: 'EMP-E', direction: 'EAST', vehicleType: VEHICLE_TYPE.EMPLOYEE_VEHICLE, arrivedAt: 10000 },
    ]);

    // At now=61000: elapsedGreen=11s (>=minGreen), EMP-E waited 51s (>=45s starvationAfterSec)
    const scores = scoreAllPhases(state, q, 61000, customConfig);
    const ewScore = scores.find((s) => s.phaseId === 'EW');
    expect(ewScore.starvationActive).toBe(true);
    expect(ewScore.starvationBonus).toBe(500);

    const decision = decideNext(state, q, 61000, customConfig);
    expect(decision.action).toBe('SWITCH');
    expect(decision.reason).toBe('STARVATION_GUARD');
    expect(decision.targetPhase).toBe('EW');
  });

  it('integrates with reducer TIMER_TICK to transition GREEN -> YELLOW', () => {
    const state = makeGreenState(config, 'NS', 10000);
    const q = new VehicleQueue([
      { vehicleId: 'TRK-E', direction: 'EAST', vehicleType: VEHICLE_TYPE.TRUCK, arrivedAt: 11000 },
    ]);
    const res = reduce(
      state,
      { type: EVENTS.TIMER_TICK },
      { now: 22000, config, queues: q, throwOnInvariantViolation: true },
    );
    expect(res.state.stage).toBe(STAGES.YELLOW);
    expect(res.state.activePhase).toBe('NS');
    expect(res.state.nextPhase).toBe('EW');
  });
});
