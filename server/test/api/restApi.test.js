import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerRuntime } from '../../src/bootstrap/runtime.js';
import { AUDIT_TYPES, MODES, STAGES, VEHICLE_TYPE } from '../../src/domain/constants.js';
import { FakeClock } from '../../src/infrastructure/clock.js';
import { FakeTimerScheduler } from '../../src/infrastructure/timers.js';

const runtimes = [];

function createTestRuntime() {
  const clock = new FakeClock(10000);
  const timers = new FakeTimerScheduler(clock);
  const rt = createServerRuntime({
    dbPath: ':memory:',
    clock,
    timers,
    autoLatencyMs: 150,
    seedDefault: true,
    throwOnInvariantViolation: true,
  });
  runtimes.push(rt);
  return rt;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop();
    await rt.close();
  }
});

describe('REST API integration (Section 7)', () => {
  it('GET /api/health returns 200 and server_time; unknown route & malformed JSON use error envelope without stack', async () => {
    const { app } = createTestRuntime();

    const health = await request(app).get('/api/health').expect(200);
    expect(health.body.status).toBe('ok');
    expect(typeof health.body.server_time).toBe('string');

    const missing = await request(app).get('/api/does-not-exist').expect(404);
    expect(missing.body.error.code).toBe('ROUTE_NOT_FOUND');
    expect(missing.body.stack).toBeUndefined();

    const badJson = await request(app)
      .post('/api/telemetry/events')
      .set('Content-Type', 'application/json')
      .send('{bad-json')
      .expect(400);
    expect(badJson.body.error.code).toBe('INVALID_JSON');
  });

  it('GET /api/junctions, POST /api/junctions, GET /api/junctions/:id handle happy and error paths', async () => {
    const { app } = createTestRuntime();

    const listRes = await request(app).get('/api/junctions').expect(200);
    expect(listRes.body.items).toHaveLength(1);
    expect(listRes.body.items[0].id).toBe('A');

    // Create Junction B (3-arm custom phases)
    const createRes = await request(app)
      .post('/api/junctions')
      .send({
        id: 'B',
        name: 'Bay B',
        phases: [
          { id: 'NS', directions: ['NORTH', 'SOUTH'] },
          { id: 'E', directions: ['EAST'] },
        ],
      })
      .expect(201);
    expect(createRes.body.id).toBe('B');
    expect(createRes.body.phases).toHaveLength(2);

    // Duplicate Junction B -> 409 JUNCTION_EXISTS
    const dupRes = await request(app)
      .post('/api/junctions')
      .send({ id: 'B', name: 'Duplicate B' })
      .expect(409);
    expect(dupRes.body.error.code).toBe('JUNCTION_EXISTS');

    // Invalid config (yellowMs < 5000) -> 400
    const badCfg = await request(app)
      .post('/api/junctions')
      .send({ id: 'C', name: 'Unsafe', timings: { yellowMs: 1000 } })
      .expect(400);
    expect(badCfg.body.error.code).toBe('INVALID_JUNCTION_CONFIG');

    // Snapshot happy & 404
    const snapRes = await request(app).get('/api/junctions/B').expect(200);
    expect(snapRes.body.id).toBe('B');
    expect(snapRes.body.queue_counts).toEqual({ NORTH: 0, SOUTH: 0, EAST: 0 });

    const missingSnap = await request(app).get('/api/junctions/NOPE').expect(404);
    expect(missingSnap.body.error.code).toBe('NOT_FOUND');
  });

  it('POST /api/telemetry/events returns 202 APPLIED, 200 DUPLICATE/STALE_IGNORED, 400/404 errors', async () => {
    const { app } = createTestRuntime();

    const event = {
      event_id: 'evt-http-1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'TRK-50',
      vehicle_type: VEHICLE_TYPE.TRUCK,
      sequence_no: 2,
      timestamp: '2026-12-07T10:00:00.000Z',
    };

    const applied = await request(app).post('/api/telemetry/events').send(event).expect(202);
    expect(applied.body).toEqual({ status: 'APPLIED', event_id: 'evt-http-1' });

    const dup = await request(app).post('/api/telemetry/events').send(event).expect(200);
    expect(dup.body.status).toBe('DUPLICATE');

    const stale = await request(app)
      .post('/api/telemetry/events')
      .send({ ...event, event_id: 'evt-http-stale', sequence_no: 1 })
      .expect(200);
    expect(stale.body.status).toBe('STALE_IGNORED');

    const invalid = await request(app)
      .post('/api/telemetry/events')
      .send({ event_id: 'bad' })
      .expect(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');

    const unknownJunction = await request(app)
      .post('/api/telemetry/events')
      .send({ ...event, event_id: 'evt-unknown-j', junction_id: 'ZZZ' })
      .expect(404);
    expect(unknownJunction.body.error.code).toBe('NOT_FOUND');
  });

  it('POST /api/junctions/:id/commands and /api/controller/* handle policy conflicts and ACK/NACK simulation', async () => {
    const { app, timers, manager } = createTestRuntime();

    // Advance Junction A to GREEN(NS)
    await timers.advanceBy(2400, () => manager.drainAll());
    expect(manager.getSnapshot('A').stage).toBe(STAGES.GREEN);

    // Manual override by op-1 -> 202
    const cmd1 = await request(app)
      .post('/api/junctions/A/commands')
      .send({
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'NORTH',
        duration_sec: 30,
        operator_id: 'op-1',
      })
      .expect(202);
    expect(cmd1.body.outcome.accepted).toBe(true);
    expect(cmd1.body.snapshot.mode).toBe(MODES.MANUAL);

    // Conflicting operator op-2 -> 409 MANUAL_LOCKED_BY_OTHER
    const conflict = await request(app)
      .post('/api/junctions/A/commands')
      .send({
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'op-2',
      })
      .expect(409);
    expect(conflict.body.error.code).toBe('MANUAL_LOCKED_BY_OTHER');

    // Invalid command payload -> 400
    await request(app)
      .post('/api/junctions/A/commands')
      .send({ type: 'UNKNOWN_CMD' })
      .expect(400);

    // Return to automatic -> 202
    await request(app)
      .post('/api/junctions/A/commands')
      .send({ type: 'RETURN_TO_AUTOMATIC', operator_id: 'op-1' })
      .expect(202);

    // Controller behavior -> MANUAL_ACK (200) and error paths
    const beh = await request(app)
      .post('/api/controller/behavior')
      .send({ junction_id: 'A', behavior: 'MANUAL_ACK' })
      .expect(200);
    expect(beh.body.behavior).toBe('MANUAL_ACK');

    await request(app)
      .post('/api/controller/behavior')
      .send({ junction_id: 'NOPE', behavior: 'AUTO' })
      .expect(404);

    await request(app)
      .post('/api/controller/behavior')
      .send({ junction_id: 'A', behavior: 'INVALID' })
      .expect(400);

    // Controller ack -> OFFLINE (202) triggers DEGRADED
    const ackRes = await request(app)
      .post('/api/controller/ack')
      .send({ junction_id: 'A', result: 'OFFLINE' })
      .expect(202);
    expect(ackRes.body.status).toBe('ARMED');

    // Trigger a command (manual green to EAST) so armed OFFLINE fires
    await request(app)
      .post('/api/junctions/A/commands')
      .send({ type: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operator_id: 'op-1' })
      .expect(202);
    await manager.drainAll();
    expect(manager.getSnapshot('A').mode).toBe(MODES.DEGRADED);

    await request(app)
      .post('/api/controller/ack')
      .send({ junction_id: 'A', result: 'BAD_RESULT' })
      .expect(400);
  });

  it('GET /api/junctions/:id/history filters by type, direction, mode, limit and cursor', async () => {
    const { app, timers, manager } = createTestRuntime();
    await timers.advanceBy(2400, () => manager.drainAll());

    await request(app)
      .post('/api/telemetry/events')
      .send({
        event_id: 'h-1',
        event_type: 'VEHICLE_ARRIVED',
        junction_id: 'A',
        direction: 'NORTH',
        vehicle_id: 'FK-1',
        vehicle_type: VEHICLE_TYPE.FORKLIFT,
        sequence_no: 1,
        timestamp: '2026-12-07T10:00:00.000Z',
      })
      .expect(202);

    await request(app)
      .post('/api/telemetry/events')
      .send({
        event_id: 'h-2',
        event_type: 'VEHICLE_ARRIVED',
        junction_id: 'A',
        direction: 'EAST',
        vehicle_id: 'TRK-2',
        vehicle_type: VEHICLE_TYPE.TRUCK,
        sequence_no: 1,
        timestamp: '2026-12-07T10:00:01.000Z',
      })
      .expect(202);

    const byDir = await request(app)
      .get('/api/junctions/A/history')
      .query({ type: AUDIT_TYPES.VEHICLE_ARRIVED, direction: 'EAST', mode: MODES.AUTOMATIC })
      .expect(200);
    expect(byDir.body.items).toHaveLength(1);
    expect(byDir.body.items[0].details.vehicle_id).toBe('TRK-2');

    const page1 = await request(app)
      .get('/api/junctions/A/history')
      .query({ limit: 2 })
      .expect(200);
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.next_cursor).toBeTypeOf('number');

    const page2 = await request(app)
      .get('/api/junctions/A/history')
      .query({ limit: 2, cursor: page1.body.next_cursor })
      .expect(200);
    expect(page2.body.items.length).toBeGreaterThan(0);
    expect(page2.body.items[0].id).toBeLessThan(page1.body.items[1].id);

    await request(app).get('/api/junctions/NOPE/history').expect(404);
    await request(app).get('/api/junctions/A/history').query({ limit: 9999 }).expect(400);
  });
});
