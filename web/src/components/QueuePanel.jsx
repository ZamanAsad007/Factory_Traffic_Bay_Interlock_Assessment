export function QueuePanel({ snapshot }) {
  const configuredDirs = (snapshot.phases || []).flatMap((p) => p.directions);
  const counts = snapshot.queue_counts || {};
  const queues = snapshot.queues || {};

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
                      <span className="mono empty-note">
                        {(v.waiting_ms / 1000).toFixed(0)}s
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
