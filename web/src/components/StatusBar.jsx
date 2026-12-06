import { useEffect, useState } from 'react';

function formatSeconds(ms) {
  const clamped = Math.max(0, ms);
  return `${(clamped / 1000).toFixed(1)}s`;
}

export function StatusBar({ snapshot, clockOffsetMs }) {
  const [tickNow, setTickNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setTickNow(Date.now()), 200);
    return () => clearInterval(id);
  }, []);

  const serverNow = tickNow + clockOffsetMs;
  const deadlineMs = snapshot.stage_deadline_at ? Date.parse(snapshot.stage_deadline_at) : null;
  const confirmedMs = snapshot.stage_confirmed_at ? Date.parse(snapshot.stage_confirmed_at) : null;
  const manualExpiresMs = snapshot.manual?.expires_at ? Date.parse(snapshot.manual.expires_at) : null;

  const totalQueued = Object.values(snapshot.queue_counts || {}).reduce((sum, n) => sum + n, 0);

  let stageTimingLabel = 'Awaiting ACK';
  if (deadlineMs != null && !Number.isNaN(deadlineMs)) {
    stageTimingLabel = `Remaining: ${formatSeconds(deadlineMs - serverNow)}`;
  } else if (snapshot.stage === 'GREEN' && confirmedMs != null && !Number.isNaN(confirmedMs)) {
    stageTimingLabel = `Green elapsed: ${formatSeconds(serverNow - confirmedMs)}`;
  }

  return (
    <section className="status-grid" aria-label="Junction status overview">
      <div className="status-card">
        <div className="status-label">Operating Mode</div>
        <div className="status-value">
          <span className={`mode-badge mode-${snapshot.mode}`} data-testid="mode-badge">
            {snapshot.mode}
          </span>
        </div>
        <div className="status-sub">
          {snapshot.degraded_reason
            ? `Reason: ${snapshot.degraded_reason}`
            : snapshot.manual
              ? `Holder: ${snapshot.manual.holder}${manualExpiresMs ? ` (${formatSeconds(manualExpiresMs - serverNow)})` : ''}`
              : snapshot.emergency
                ? `Emergency phase: ${snapshot.emergency.phase}`
                : 'Deterministic scheduler active'}
        </div>
      </div>

      <div className="status-card">
        <div className="status-label">Stage &amp; Countdown</div>
        <div className="status-value">
          <span>{snapshot.stage}</span>
          <span className="pill">{snapshot.stage_status}</span>
        </div>
        <div className="status-sub" data-testid="stage-countdown">
          {stageTimingLabel}
          {snapshot.next_phase ? ` · Next: ${snapshot.next_phase}` : ''}
        </div>
      </div>

      <div className="status-card">
        <div className="status-label">Controller Status</div>
        <div className="status-value">
          <span
            className={`pill ${
              snapshot.controller?.status === 'ONLINE'
                ? 'pill-live'
                : snapshot.controller?.status === 'OFFLINE'
                  ? 'pill-offline'
                  : ''
            }`}
            data-testid="controller-status"
          >
            <span className="dot" />
            {snapshot.controller?.status || 'UNKNOWN'}
          </span>
        </div>
        <div className="status-sub">
          {snapshot.controller?.pending_command_id
            ? `Pending: ${snapshot.controller.pending_command_id}`
            : snapshot.controller?.last_ack_at
              ? `Last ACK: ${new Date(snapshot.controller.last_ack_at).toLocaleTimeString()}`
              : 'No ACK recorded yet'}
        </div>
      </div>

      <div className="status-card">
        <div className="status-label">Waiting Vehicles</div>
        <div className="status-value" data-testid="total-queued">
          {totalQueued} {totalQueued === 1 ? 'vehicle' : 'vehicles'}
        </div>
        <div className="status-sub">
          {Object.entries(snapshot.queue_counts || {})
            .map(([dir, count]) => `${dir[0]}:${count}`)
            .join(' · ')}
        </div>
      </div>
    </section>
  );
}
