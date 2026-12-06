export class ConcurrencyConflictError extends Error {
  constructor(junctionId, expectedVersion) {
    super(`Version conflict saving junction ${junctionId} (expected v${expectedVersion})`);
    this.name = 'ConcurrencyConflictError';
    this.code = 'CONCURRENCY_CONFLICT';
  }
}

export class JunctionExistsError extends Error {
  constructor(junctionId) {
    super(`Junction "${junctionId}" already exists`);
    this.name = 'JunctionExistsError';
    this.code = 'JUNCTION_EXISTS';
  }
}

export class SqliteRepository {
  /**
   * @param {import('better-sqlite3').Database} db
   */
  constructor(db) {
    this.db = db;

    this.stmts = {
      insertJunction: db.prepare(
        'INSERT INTO junctions (id, name, config_json, created_at) VALUES (?, ?, ?, ?)',
      ),
      getJunction: db.prepare('SELECT id, name, config_json, created_at FROM junctions WHERE id = ?'),
      listJunctions: db.prepare(
        `SELECT j.id, j.name, j.config_json, j.created_at, s.version, s.state_json, s.updated_at
         FROM junctions j
         JOIN junction_state s ON s.junction_id = j.id
         ORDER BY j.created_at ASC, j.id ASC`,
      ),
      insertState: db.prepare(
        'INSERT INTO junction_state (junction_id, version, state_json, updated_at) VALUES (?, ?, ?, ?)',
      ),
      updateStateChecked: db.prepare(
        'UPDATE junction_state SET version = ?, state_json = ?, updated_at = ? WHERE junction_id = ? AND version = ?',
      ),
      getState: db.prepare(
        'SELECT junction_id, version, state_json, updated_at FROM junction_state WHERE junction_id = ?',
      ),
      listQueueEntries: db.prepare(
        `SELECT junction_id, vehicle_id, direction, vehicle_type, arrived_at
         FROM queue_entries WHERE junction_id = ? ORDER BY arrived_at ASC, vehicle_id ASC`,
      ),
      upsertQueueEntry: db.prepare(
        `INSERT INTO queue_entries (junction_id, vehicle_id, direction, vehicle_type, arrived_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(junction_id, vehicle_id) DO UPDATE SET
           direction = excluded.direction,
           vehicle_type = excluded.vehicle_type,
           arrived_at = CASE
             WHEN queue_entries.direction = excluded.direction THEN queue_entries.arrived_at
             ELSE excluded.arrived_at
           END`,
      ),
      deleteQueueEntry: db.prepare(
        'DELETE FROM queue_entries WHERE junction_id = ? AND vehicle_id = ?',
      ),
      listTracks: db.prepare(
        'SELECT vehicle_id, last_seq FROM vehicle_tracks WHERE junction_id = ?',
      ),
      upsertTrack: db.prepare(
        `INSERT INTO vehicle_tracks (junction_id, vehicle_id, last_seq)
         VALUES (?, ?, ?)
         ON CONFLICT(junction_id, vehicle_id) DO UPDATE SET
           last_seq = MAX(vehicle_tracks.last_seq, excluded.last_seq)`,
      ),
      getProcessedEvent: db.prepare(
        'SELECT event_id, junction_id, outcome, received_at FROM processed_events WHERE event_id = ?',
      ),
      insertProcessedEvent: db.prepare(
        'INSERT INTO processed_events (event_id, junction_id, outcome, received_at) VALUES (?, ?, ?, ?)',
      ),
      getProcessedCommand: db.prepare(
        'SELECT command_id, junction_id, outcome_json, created_at FROM processed_commands WHERE command_id = ?',
      ),
      insertProcessedCommand: db.prepare(
        'INSERT INTO processed_commands (command_id, junction_id, outcome_json, created_at) VALUES (?, ?, ?, ?)',
      ),
      insertControllerCommand: db.prepare(
        `INSERT INTO controller_commands (command_id, junction_id, desired_json, status, sent_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      ),
      resolveControllerCommand: db.prepare(
        `UPDATE controller_commands SET status = ?, resolved_at = ?
         WHERE command_id = ? AND status = 'PENDING'`,
      ),
      markCommandLateAcked: db.prepare(
        `UPDATE controller_commands SET status = 'LATE_ACKED', resolved_at = ?
         WHERE command_id = ? AND status = 'TIMED_OUT'`,
      ),
      abandonPendingCommands: db.prepare(
        `UPDATE controller_commands SET status = 'ABANDONED', resolved_at = ?
         WHERE junction_id = ? AND status = 'PENDING'`,
      ),
      getControllerCommand: db.prepare(
        'SELECT command_id, junction_id, desired_json, status, sent_at, resolved_at FROM controller_commands WHERE command_id = ?',
      ),
      insertAudit: db.prepare(
        `INSERT INTO audit_log (ts, junction_id, type, direction, mode, actor, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ),
    };
  }

  /**
   * Persist a newly created junction with its initial state, pending command, and audit entries.
   *
   * @param {{ config: Object, state: Object, auditEntries?: Object[], now: number }} params
   */
  createJunction({ config, state, auditEntries = [], now }) {
    const tx = this.db.transaction(() => {
      const existing = this.stmts.getJunction.get(config.id);
      if (existing) {
        throw new JunctionExistsError(config.id);
      }

      this.stmts.insertJunction.run(config.id, config.name, JSON.stringify(config), now);
      this.stmts.insertState.run(config.id, state.version, JSON.stringify(state), now);

      if (state.controller?.pendingCommandId) {
        this.stmts.insertControllerCommand.run(
          state.controller.pendingCommandId,
          config.id,
          JSON.stringify(state.desiredSignals),
          'PENDING',
          now,
        );
      }

      for (const entry of auditEntries) {
        this._insertAuditEntry(entry);
      }
    });

    tx();
  }

  /**
   * Load full junction bundle (config, state, queue entries, vehicle tracks).
   * Returns null if the junction does not exist.
   *
   * @param {string} junctionId
   */
  loadJunctionBundle(junctionId) {
    const jRow = this.stmts.getJunction.get(junctionId);
    if (!jRow) return null;

    const sRow = this.stmts.getState.get(junctionId);
    const qRows = this.stmts.listQueueEntries.all(junctionId);
    const tRows = this.stmts.listTracks.all(junctionId);

    const tracks = new Map();
    for (const row of tRows) {
      tracks.set(row.vehicle_id, row.last_seq);
    }

    const queues = qRows.map((r) => ({
      vehicleId: r.vehicle_id,
      direction: r.direction,
      vehicleType: r.vehicle_type,
      arrivedAt: r.arrived_at,
      lastSeq: tracks.get(r.vehicle_id) ?? null,
    }));

    return {
      config: JSON.parse(jRow.config_json),
      state: JSON.parse(sRow.state_json),
      queues,
      tracks,
    };
  }

  /**
   * Load all junctions for startup hydration / listing.
   */
  loadAllJunctionBundles() {
    const rows = this.stmts.listJunctions.all();
    return rows.map((row) => {
      const qRows = this.stmts.listQueueEntries.all(row.id);
      const tRows = this.stmts.listTracks.all(row.id);
      const tracks = new Map();
      for (const t of tRows) {
        tracks.set(t.vehicle_id, t.last_seq);
      }
      const queues = qRows.map((r) => ({
        vehicleId: r.vehicle_id,
        direction: r.direction,
        vehicleType: r.vehicle_type,
        arrivedAt: r.arrived_at,
        lastSeq: tracks.get(r.vehicle_id) ?? null,
      }));
      return {
        config: JSON.parse(row.config_json),
        state: JSON.parse(row.state_json),
        queues,
        tracks,
      };
    });
  }

  /**
   * Atomically save state transition, queue mutations, vehicle track updates,
   * processed event deduplication record, controller command lifecycle, and audit entries.
   *
   * @param {Object} params
   */
  saveTransition({
    junctionId,
    expectedVersion,
    nextState,
    queueUpserts = [],
    queueDeletes = [],
    trackUpdates = [],
    processedEvent = null,
    processedCommand = null,
    abandonPendingCommands = false,
    resolveCommand = null,
    newCommand = null,
    auditEntries = [],
    now,
    beforeCommitHook = null,
  }) {
    const tx = this.db.transaction(() => {
      if (nextState) {
        const res = this.stmts.updateStateChecked.run(
          nextState.version,
          JSON.stringify(nextState),
          now,
          junctionId,
          expectedVersion,
        );
        if (res.changes !== 1) {
          throw new ConcurrencyConflictError(junctionId, expectedVersion);
        }
      }

      for (const item of queueUpserts) {
        this.stmts.upsertQueueEntry.run(
          junctionId,
          item.vehicleId,
          item.direction,
          item.vehicleType,
          item.arrivedAt,
        );
      }

      for (const vehicleId of queueDeletes) {
        this.stmts.deleteQueueEntry.run(junctionId, vehicleId);
      }

      for (const tr of trackUpdates) {
        this.stmts.upsertTrack.run(junctionId, tr.vehicleId, tr.lastSeq);
      }

      if (processedEvent) {
        this.stmts.insertProcessedEvent.run(
          processedEvent.eventId,
          junctionId,
          JSON.stringify(processedEvent.outcome),
          now,
        );
      }

      if (processedCommand) {
        this.stmts.insertProcessedCommand.run(
          processedCommand.commandId,
          junctionId,
          JSON.stringify(processedCommand.outcome),
          now,
        );
      }

      if (abandonPendingCommands) {
        this.stmts.abandonPendingCommands.run(now, junctionId);
      }

      if (resolveCommand) {
        if (resolveCommand.status === 'LATE_ACKED') {
          this.stmts.markCommandLateAcked.run(now, resolveCommand.commandId);
        } else {
          this.stmts.resolveControllerCommand.run(
            resolveCommand.status,
            now,
            resolveCommand.commandId,
          );
        }
      }

      if (newCommand) {
        this.stmts.insertControllerCommand.run(
          newCommand.commandId,
          junctionId,
          JSON.stringify(newCommand.desiredSignals),
          'PENDING',
          now,
        );
      }

      const insertedAuditIds = [];
      for (const entry of auditEntries) {
        const info = this._insertAuditEntry(entry);
        insertedAuditIds.push(Number(info.lastInsertRowid));
      }

      if (typeof beforeCommitHook === 'function') {
        beforeCommitHook();
      }

      return insertedAuditIds;
    });

    return tx();
  }

  /**
   * Look up an already-processed operator command by client command_id.
   * @param {string} commandId
   */
  getProcessedCommand(commandId) {
    const row = this.stmts.getProcessedCommand.get(commandId);
    if (!row) return null;
    return {
      commandId: row.command_id,
      junctionId: row.junction_id,
      outcome: JSON.parse(row.outcome_json),
      createdAt: row.created_at,
    };
  }

  /**
   * Look up an already-processed telemetry event by event_id.
   * @param {string} eventId
   */
  getProcessedEvent(eventId) {
    const row = this.stmts.getProcessedEvent.get(eventId);
    if (!row) return null;
    return {
      eventId: row.event_id,
      junctionId: row.junction_id,
      outcome: JSON.parse(row.outcome),
      receivedAt: row.received_at,
    };
  }

  /**
   * Fetch a controller command row by command_id.
   * @param {string} commandId
   */
  getControllerCommand(commandId) {
    const row = this.stmts.getControllerCommand.get(commandId);
    if (!row) return null;
    return {
      commandId: row.command_id,
      junctionId: row.junction_id,
      desiredSignals: JSON.parse(row.desired_json),
      status: row.status,
      sentAt: row.sent_at,
      resolvedAt: row.resolved_at,
    };
  }

  /**
   * Query immutable audit log with optional filters and cursor pagination.
   *
   * @param {string} junctionId
   * @param {{ type?: string, direction?: string, mode?: string, from?: number, to?: number, limit?: number, cursor?: number }} [filters]
   */
  queryAuditHistory(junctionId, filters = {}) {
    const clauses = ['junction_id = ?'];
    const params = [junctionId];

    if (filters.type) {
      clauses.push('type = ?');
      params.push(filters.type);
    }
    if (filters.direction) {
      clauses.push('direction = ?');
      params.push(filters.direction);
    }
    if (filters.mode) {
      clauses.push('mode = ?');
      params.push(filters.mode);
    }
    if (typeof filters.from === 'number') {
      clauses.push('ts >= ?');
      params.push(filters.from);
    }
    if (typeof filters.to === 'number') {
      clauses.push('ts <= ?');
      params.push(filters.to);
    }
    if (typeof filters.cursor === 'number') {
      clauses.push('id < ?');
      params.push(filters.cursor);
    }

    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
    params.push(limit + 1);

    const sql = `
      SELECT id, ts, junction_id, type, direction, mode, actor, details_json
      FROM audit_log
      WHERE ${clauses.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params);
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;

    const items = sliced.map((r) => ({
      id: r.id,
      ts: r.ts,
      junction_id: r.junction_id,
      type: r.type,
      direction: r.direction,
      mode: r.mode,
      actor: r.actor,
      details: r.details_json ? JSON.parse(r.details_json) : null,
    }));

    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].id : null;
    return { items, next_cursor: nextCursor };
  }

  _insertAuditEntry(entry) {
    return this.stmts.insertAudit.run(
      entry.ts,
      entry.junctionId,
      entry.type,
      entry.direction ?? null,
      entry.mode ?? null,
      entry.actor ?? null,
      entry.details ? JSON.stringify(entry.details) : null,
    );
  }
}
