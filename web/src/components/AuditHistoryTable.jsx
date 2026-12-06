import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiClient } from '../api/client.js';

const AUDIT_TYPES = [
  'VEHICLE_ARRIVED',
  'VEHICLE_CLEARED',
  'TELEMETRY_DUPLICATE',
  'TELEMETRY_STALE',
  'STAGE_CHANGED',
  'COMMAND_SENT',
  'CONTROLLER_ACK',
  'CONTROLLER_NACK',
  'CONTROLLER_OFFLINE',
  'LATE_ACK',
  'ACK_TIMEOUT',
  'MODE_CHANGED',
  'MANUAL_GRANTED',
  'MANUAL_REJECTED',
  'MANUAL_EXPIRED',
  'MANUAL_PREEMPTED_BY_EMERGENCY',
  'EMERGENCY_STARTED',
  'EMERGENCY_CLEARED',
  'EMERGENCY_HOLD_EXPIRED',
  'EMERGENCY_WHILE_DEGRADED',
  'DEGRADED_ENTERED',
  'DEGRADED_RECOVERED',
  'JUNCTION_CREATED',
  'CRASH_RECOVERY_STARTED',
  'INVARIANT_VIOLATION',
];

const DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];
const LIMITS = [25, 50, 100, 200];

export function AuditHistoryTable({ junctionId }) {
  const [typeFilter, setTypeFilter] = useState('');
  const [directionFilter, setDirectionFilter] = useState('');
  const [modeFilter, setModeFilter] = useState('');
  const [limit, setLimit] = useState(50);
  const [cursor, setCursor] = useState(undefined);

  useEffect(() => {
    setCursor(undefined);
  }, [junctionId, typeFilter, directionFilter, modeFilter, limit]);

  const queryParams = {
    type: typeFilter || undefined,
    direction: directionFilter || undefined,
    mode: modeFilter || undefined,
    limit,
    cursor,
  };

  const historyQuery = useQuery({
    queryKey: ['history', junctionId, queryParams],
    queryFn: () => apiClient.getHistory(junctionId, queryParams),
    enabled: Boolean(junctionId),
    refetchInterval: cursor ? false : 2000,
    refetchIntervalInBackground: true,
  });

  const items = historyQuery.data?.items ?? [];
  const nextCursor = historyQuery.data?.next_cursor ?? null;

  return (
    <section className="panel history-panel" aria-label="Filterable audit history">
      <div className="panel-header">
        <h2 className="panel-title">Immutable Audit History</h2>
        <div className="btn-row">
          {cursor !== undefined && (
            <button type="button" className="btn" onClick={() => setCursor(undefined)}>
              Back to Latest
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => historyQuery.refetch()}
            disabled={historyQuery.isFetching}
          >
            {historyQuery.isFetching ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="form-row">
        <div className="field">
          <label htmlFor="filter-type">Event Type</label>
          <select
            id="filter-type"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
          >
            <option value="">All types</option>
            {AUDIT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="filter-dir">Direction</label>
          <select
            id="filter-dir"
            value={directionFilter}
            onChange={(e) => setDirectionFilter(e.target.value)}
          >
            <option value="">All directions</option>
            {DIRECTIONS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="filter-mode">Mode</label>
          <select
            id="filter-mode"
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value)}
          >
            <option value="">All modes</option>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="filter-limit">Limit</label>
          <select
            id="filter-limit"
            value={limit}
            onChange={(e) => setLimit(Number(e.target.value))}
          >
            {LIMITS.map((l) => (
              <option key={l} value={l}>
                {l} rows
              </option>
            ))}
          </select>
        </div>
      </div>

      {historyQuery.isError ? (
        <div className="error-banner" role="alert">
          <div>
            <strong>History Load Failed:</strong> {historyQuery.error?.message}
          </div>
        </div>
      ) : historyQuery.isLoading ? (
        <div className="sim-stack" aria-label="Loading audit history">
          <div className="skeleton" style={{ height: '28px' }} />
          <div className="skeleton" style={{ height: '28px' }} />
          <div className="skeleton" style={{ height: '28px' }} />
        </div>
      ) : items.length === 0 ? (
        <p className="empty-note">No audit events match the selected filters.</p>
      ) : (
        <>
          <div className="table-scroll">
            <table className="audit-table" data-testid="audit-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Timestamp</th>
                  <th>Type</th>
                  <th>Direction</th>
                  <th>Mode</th>
                  <th>Actor</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <tr key={row.id}>
                    <td className="mono">{row.id}</td>
                    <td className="mono">{new Date(row.ts).toLocaleTimeString()}</td>
                    <td>
                      <span className="pill">{row.type}</span>
                    </td>
                    <td className="mono">{row.direction || '—'}</td>
                    <td>
                      {row.mode ? (
                        <span className={`mode-badge mode-${row.mode}`}>{row.mode}</span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="mono">{row.actor || '—'}</td>
                    <td className="audit-details">
                      {row.details ? JSON.stringify(row.details) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {nextCursor !== null && (
            <div className="btn-row" style={{ marginTop: '12px' }}>
              <button
                type="button"
                className="btn"
                onClick={() => setCursor(nextCursor)}
              >
                Load Older Events (cursor &lt; {nextCursor})
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
