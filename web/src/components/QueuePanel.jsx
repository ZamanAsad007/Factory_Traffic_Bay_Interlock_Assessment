import { useConsoleMutations } from '../hooks/useConsoleMutations.js';

export function QueuePanel({ snapshot, isBackendOffline }) {
  const configuredDirs = (snapshot.phases || []).flatMap((p) => p.directions);
  const counts = snapshot.queue_counts || {};
  const queues = snapshot.queues || {};
  const { telemetryMutation } = useConsoleMutations(snapshot.id);

  function handleQuickClear(dir, vehicle) {
    telemetryMutation.mutate({
      event_id: `clr-${vehicle.vehicle_id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      event_type: 'VEHICLE_CLEARED',
      junction_id: snapshot.id,
      direction: dir,
      vehicle_id: vehicle.vehicle_id,
      vehicle_type: vehicle.vehicle_type,
      sequence_no: (vehicle.last_seq ?? 0) + 1,
      timestamp: new Date().toISOString(),
    });
  }

  return (
    <div className="panel">
      <div className="panel-header">
        <h2 className="panel-title">Approach Queues</h2>
        <span className="empty-note">{configuredDirs.length} configured bays</span>
      </div>

      <div className="queue-grid">
        {configuredDirs.map((dir) => {
          const list = queues[dir] || [];
          const count = counts[dir] ?? list.length;

          return (
            <div className="queue-card" key={dir} data-testid={`queue-card-${dir}`}>
              <div className="queue-card-head">
                <span className="queue-dir">{dir}</span>
                <span className="queue-count">{count}</span>
              </div>

              {list.length === 0 ? (
                <div className="empty-note">No vehicles waiting</div>
              ) : (
                <ul className="vehicle-list">
                  {list.map((v) => (
                    <li className="vehicle-row" key={v.vehicle_id}>
                      <span>
                        <span className={`vtype vtype-${v.vehicle_type}`}>{v.vehicle_type}</span>{' '}
                        <span className="mono">{v.vehicle_id}</span>
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <span className="mono empty-note">
                          {(v.waiting_ms / 1000).toFixed(0)}s
                        </span>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ padding: '1px 6px', fontSize: '0.7rem' }}
                          disabled={telemetryMutation.isPending || isBackendOffline}
                          onClick={() => handleQuickClear(dir, v)}
                          title={`Clear ${v.vehicle_id} from ${dir}`}
                        >
                          Clear
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
