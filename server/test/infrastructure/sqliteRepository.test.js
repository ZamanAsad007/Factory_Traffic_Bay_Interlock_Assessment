import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIT_TYPES, VEHICLE_TYPE } from '../../src/domain/constants.js';
import { validateJunctionConfig } from '../../src/domain/junctionConfig.js';
import { bootstrapJunctionState } from '../../src/domain/stateMachine.js';
import { openDatabase } from '../../src/infrastructure/db.js';
import {
  ConcurrencyConflictError,
  SqliteRepository,
} from '../../src/infrastructure/sqliteRepository.js';

const tempDirs = [];

function createTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interlock-db-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'interlock.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteRepository & append-only audit_log', () => {
  it('survives database close and reopen with WAL mode and full state/queues/audit intact', () => {
    const dbPath = createTempDbPath();
    const config = validateJunctionConfig({ id: 'A', name: 'Junction A' });
    const boot = bootstrapJunctionState(config, 1000);

    let db = openDatabase(dbPath);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    let repo = new SqliteRepository(db);
    repo.createJunction({
      config,
      state: boot.state,
      auditEntries: boot.audit,
      now: 1000,
    });

    const nextState = { ...boot.state, version: 2 };
    repo.saveTransition({
      junctionId: 'A',
      expectedVersion: 1,
      nextState,
      queueUpserts: [
        {
          vehicleId: 'FK-10',
          direction: 'NORTH',
          vehicleType: VEHICLE_TYPE.FORKLIFT,
          arrivedAt: 2000,
        },
      ],
      trackUpdates: [{ vehicleId: 'FK-10', lastSeq: 3 }],
      processedEvent: { eventId: 'evt-1', outcome: { status: 'APPLIED' } },
      auditEntries: [
        {
          ts: 2000,
          junctionId: 'A',
          type: AUDIT_TYPES.VEHICLE_ARRIVED,
          direction: 'NORTH',
          mode: nextState.mode,
          actor: 'telemetry',
          details: { vehicle_id: 'FK-10' },
        },
      ],
      now: 2000,
    });

    db.close();

    // Reopen and verify everything persisted
    db = openDatabase(dbPath);
    repo = new SqliteRepository(db);
    const bundle = repo.loadJunctionBundle('A');
    expect(bundle).not.toBeNull();
    expect(bundle.config.name).toBe('Junction A');
    expect(bundle.state.version).toBe(2);
    expect(bundle.queues).toHaveLength(1);
    expect(bundle.queues[0].vehicleId).toBe('FK-10');
    expect(bundle.queues[0].lastSeq).toBe(3);
    expect(bundle.tracks.get('FK-10')).toBe(3);
    expect(repo.getProcessedEvent('evt-1').outcome).toEqual({ status: 'APPLIED' });

    const history = repo.queryAuditHistory('A', { type: AUDIT_TYPES.VEHICLE_ARRIVED });
    expect(history.items).toHaveLength(1);
    expect(history.items[0].direction).toBe('NORTH');

    db.close();
  });

  it('rejects UPDATE and DELETE on audit_log via SQLite triggers', () => {
    const dbPath = createTempDbPath();
    const db = openDatabase(dbPath);
    const repo = new SqliteRepository(db);
    const config = validateJunctionConfig({ id: 'A', name: 'Junction A' });
    const boot = bootstrapJunctionState(config, 1000);
    repo.createJunction({ config, state: boot.state, auditEntries: boot.audit, now: 1000 });

    expect(() => db.prepare("UPDATE audit_log SET type = 'TAMPERED' WHERE id = 1").run()).toThrow(
      /audit_log is append-only/,
    );
    expect(() => db.prepare('DELETE FROM audit_log WHERE id = 1').run()).toThrow(
      /audit_log is append-only/,
    );

    db.close();
  });

  it('rolls back all writes atomically if a failure occurs mid-transaction', () => {
    const dbPath = createTempDbPath();
    const db = openDatabase(dbPath);
    const repo = new SqliteRepository(db);
    const config = validateJunctionConfig({ id: 'A', name: 'Junction A' });
    const boot = bootstrapJunctionState(config, 1000);
    repo.createJunction({ config, state: boot.state, auditEntries: boot.audit, now: 1000 });

    const beforeAuditCount = repo.queryAuditHistory('A').items.length;

    expect(() =>
      repo.saveTransition({
        junctionId: 'A',
        expectedVersion: 1,
        nextState: { ...boot.state, version: 2 },
        queueUpserts: [
          {
            vehicleId: 'TRK-99',
            direction: 'EAST',
            vehicleType: VEHICLE_TYPE.TRUCK,
            arrivedAt: 2500,
          },
        ],
        trackUpdates: [{ vehicleId: 'TRK-99', lastSeq: 1 }],
        processedEvent: { eventId: 'evt-fail', outcome: { status: 'APPLIED' } },
        auditEntries: [
          {
            ts: 2500,
            junctionId: 'A',
            type: AUDIT_TYPES.VEHICLE_ARRIVED,
            direction: 'EAST',
            mode: boot.state.mode,
            actor: 'telemetry',
          },
        ],
        now: 2500,
        beforeCommitHook: () => {
          throw new Error('simulated crash mid-transaction');
        },
      }),
    ).toThrow('simulated crash mid-transaction');

    // Zero partial writes allowed
    const bundle = repo.loadJunctionBundle('A');
    expect(bundle.state.version).toBe(1);
    expect(bundle.queues).toHaveLength(0);
    expect(bundle.tracks.size).toBe(0);
    expect(repo.getProcessedEvent('evt-fail')).toBeNull();
    expect(repo.queryAuditHistory('A').items).toHaveLength(beforeAuditCount);

    db.close();
  });

  it('throws ConcurrencyConflictError on stale expectedVersion', () => {
    const dbPath = createTempDbPath();
    const db = openDatabase(dbPath);
    const repo = new SqliteRepository(db);
    const config = validateJunctionConfig({ id: 'A', name: 'Junction A' });
    const boot = bootstrapJunctionState(config, 1000);
    repo.createJunction({ config, state: boot.state, auditEntries: boot.audit, now: 1000 });

    expect(() =>
      repo.saveTransition({
        junctionId: 'A',
        expectedVersion: 99,
        nextState: { ...boot.state, version: 100 },
        now: 2000,
      }),
    ).toThrow(ConcurrencyConflictError);

    db.close();
  });
});
