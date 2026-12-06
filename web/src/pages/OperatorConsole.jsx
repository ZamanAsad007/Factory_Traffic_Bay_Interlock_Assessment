import { AuditHistoryTable } from '../components/AuditHistoryTable.jsx';
import { ErrorBanner } from '../components/ErrorBanner.jsx';
import { IntersectionSvg } from '../components/IntersectionSvg.jsx';
import { QueuePanel } from '../components/QueuePanel.jsx';
import { SimulationPanel } from '../components/SimulationPanel.jsx';
import { StatusBar } from '../components/StatusBar.jsx';
import { useJunctionPolling } from '../hooks/useJunctionPolling.js';
import { useUi } from '../state/UiContext.jsx';

export function OperatorConsole() {
  const { actionError, clearActionError } = useUi();
  const {
    snapshot,
    isLoading,
    isBackendOffline,
    pollError,
    clockOffsetMs,
  } = useJunctionPolling();

  return (
    <div className="console-shell">
      <header className="console-header">
        <div className="console-title-group">
          <h1>Factory Traffic &amp; Bay Interlock</h1>
          <p className="console-subtitle">
            {snapshot ? `${snapshot.name} (${snapshot.id}) · v${snapshot.version}` : 'Operator Console'}
          </p>
        </div>

        <div className="header-meta">
          <span className={`pill ${isBackendOffline ? 'pill-offline' : 'pill-live'}`}>
            <span className="dot" />
            {isBackendOffline ? 'Backend Offline' : 'Live 1s Polling'}
          </span>
        </div>
      </header>

      <ErrorBanner
        isBackendOffline={isBackendOffline}
        pollError={pollError}
        actionError={actionError}
        onDismissActionError={clearActionError}
      />

      {isLoading && !snapshot ? (
        <div className="panel">
          <p className="empty-note">Connecting to interlock controller state…</p>
        </div>
      ) : !snapshot ? (
        <div className="panel">
          <p className="empty-note">No junction data available yet.</p>
        </div>
      ) : (
        <>
          <StatusBar snapshot={snapshot} clockOffsetMs={clockOffsetMs} />
          <div className="main-grid">
            <IntersectionSvg snapshot={snapshot} />
            <div className="sim-stack">
              <SimulationPanel snapshot={snapshot} isBackendOffline={isBackendOffline} />
              <QueuePanel snapshot={snapshot} />
            </div>
          </div>
          <AuditHistoryTable junctionId={snapshot.id} />
        </>
      )}
    </div>
  );
}
