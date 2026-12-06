import { describe, expect, it } from 'vitest';
import { NotFoundError, ValidationError } from '../../src/application/errors.js';
import { TelemetryService } from '../../src/application/telemetryService.js';
import { AUDIT_TYPES, VEHICLE_TYPE } from '../../src/domain/constants.js';
import { validateJunctionConfig } from '../../src/domain/junctionConfig.js';
import { bootstrapJunctionState } from '../../src/domain/stateMachine.js';
import { openDatabase } from '../../src/infrastructure/db.js';
import { SqliteRepository } from '../../src/infrastructure/sqliteRepository.js';

function setup() {
  const db = openDatabase(':memory:');
  const repo = new SqliteRepository(db);
  const config = validateJunctionConfig({ id: 'A', name: 'Junction A' });
  const boot = bootstrapJunctionState(config, 1000);
  repo.createJunction({ config, state: boot.state, auditEntries: boot.audit, now: 1000 });

  let now = 5000;
  const clock = { now: () => now };
  const service = new TelemetryService({ repo, clock });

  return {
    db,
    repo,
    service,
    setNow: (t) => {
      now = t;
    },
  };
}

describe('TelemetryService ingestion', () => {
  it('rejects malformed payloads and unknown junctions', async () => {
    const { db, service } = setup();

    await expect(service.ingest({ event_id: 'e1' })).rejects.toThrow(ValidationError);
    await expect(
      service.ingest({
        event_id: 'e1',
        event_type: 'VEHICLE_ARRIVED',
        junction_id: 'A',
        direction: 'NORTH',
        vehicle_id: 'FK-1',
        vehicle_type: VEHICLE_TYPE.FORKLIFT,
        sequence_no: -1,
        timestamp: '2026-12-07T10:00:00.000Z',
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      service.ingest({
        event_id: 'e2',
        event_type: 'VEHICLE_ARRIVED',
        junction_id: 'UNKNOWN',
        direction: 'NORTH',
        vehicle_id: 'FK-1',
        vehicle_type: VEHICLE_TYPE.FORKLIFT,
        sequence_no: 1,
        timestamp: '2026-12-07T10:00:00.000Z',
      }),
    ).rejects.toThrow(NotFoundError);

    db.close();
  });

  it('deduplicates by event_id without altering queue or sequence state', async () => {
    const { db, repo, service, setNow } = setup();
    const payload = {
      event_id: 'evt-100',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'NORTH',
      vehicle_id: 'TRK-1',
      vehicle_type: VEHICLE_TYPE.TRUCK,
      sequence_no: 1,
      timestamp: '2026-12-07T00:00:00.000Z', // skewed client timestamp
    };

    setNow(10000);
    const first = await service.ingest(payload);
    expect(first).toEqual({ status: 'APPLIED', event_id: 'evt-100' });

    setNow(12000);
    const dup = await service.ingest(payload);
    expect(dup).toEqual({
      status: 'DUPLICATE',
      event_id: 'evt-100',
      original_outcome: { status: 'APPLIED' },
    });

    const bundle = repo.loadJunctionBundle('A');
    expect(bundle.queues).toHaveLength(1);
    // Server time was used for arrivedAt, not skewed client timestamp
    expect(bundle.queues[0].arrivedAt).toBe(10000);

    const dupAudit = repo.queryAuditHistory('A', { type: AUDIT_TYPES.TELEMETRY_DUPLICATE });
    expect(dupAudit.items).toHaveLength(1);

    const arrivedAudit = repo.queryAuditHistory('A', { type: AUDIT_TYPES.VEHICLE_ARRIVED });
    expect(arrivedAudit.items[0].details.client_timestamp).toBe('2026-12-07T00:00:00.000Z');

    db.close();
  });

  it('converges safely when CLEARED(seq 2) arrives before ARRIVED(seq 1) and never drops below 0', async () => {
    const { db, repo, service } = setup();

    // Unknown vehicle clear (seq 2) -> queue stays 0, last_seq becomes 2
    const cleared = await service.ingest({
      event_id: 'evt-clear-2',
      event_type: 'VEHICLE_CLEARED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'FK-77',
      vehicle_type: VEHICLE_TYPE.FORKLIFT,
      sequence_no: 2,
      timestamp: '2026-12-07T10:00:02.000Z',
    });
    expect(cleared).toEqual({ status: 'APPLIED', event_id: 'evt-clear-2' });
    expect(repo.loadJunctionBundle('A').queues).toHaveLength(0);

    // Late ARRIVED(seq 1) -> dropped as STALE_IGNORED
    const staleArrived = await service.ingest({
      event_id: 'evt-arrive-1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'FK-77',
      vehicle_type: VEHICLE_TYPE.FORKLIFT,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:01.000Z',
    });
    expect(staleArrived).toEqual({ status: 'STALE_IGNORED', event_id: 'evt-arrive-1' });
    expect(repo.loadJunctionBundle('A').queues).toHaveLength(0);

    // Duplicate of stale event returns DUPLICATE with original STALE_IGNORED outcome
    const dupStale = await service.ingest({
      event_id: 'evt-arrive-1',
      event_type: 'VEHICLE_ARRIVED',
      junction_id: 'A',
      direction: 'EAST',
      vehicle_id: 'FK-77',
      vehicle_type: VEHICLE_TYPE.FORKLIFT,
      sequence_no: 1,
      timestamp: '2026-12-07T10:00:01.000Z',
    });
    expect(dupStale).toEqual({
      status: 'DUPLICATE',
      event_id: 'evt-arrive-1',
      original_outcome: { status: 'STALE_IGNORED' },
    });

    const staleAudit = repo.queryAuditHistory('A', { type: AUDIT_TYPES.TELEMETRY_STALE });
    expect(staleAudit.items).toHaveLength(1);

    db.close();
  });

  it('rejects direction not configured on a 3-arm junction', async () => {
    const db = openDatabase(':memory:');
    const repo = new SqliteRepository(db);
    const threeArm = validateJunctionConfig({
      id: 'B',
      name: 'Three-Arm Bay',
      phases: [
        { id: 'NS', directions: ['NORTH', 'SOUTH'] },
        { id: 'E', directions: ['EAST'] },
      ],
    });
    const boot = bootstrapJunctionState(threeArm, 1000);
    repo.createJunction({ config: threeArm, state: boot.state, auditEntries: boot.audit, now: 1000 });

    const service = new TelemetryService({ repo, clock: { now: () => 2000 } });
    await expect(
      service.ingest({
        event_id: 'evt-west',
        event_type: 'VEHICLE_ARRIVED',
        junction_id: 'B',
        direction: 'WEST',
        vehicle_id: 'FK-9',
        vehicle_type: VEHICLE_TYPE.FORKLIFT,
        sequence_no: 1,
        timestamp: '2026-12-07T10:00:00.000Z',
      }),
    ).rejects.toThrow(ValidationError);

    db.close();
  });
});
