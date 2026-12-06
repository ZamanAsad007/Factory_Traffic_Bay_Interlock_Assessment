import { useState } from 'react';
import { AuditHistoryTable } from '../components/AuditHistoryTable.jsx';
import { CreateJunctionModal } from '../components/CreateJunctionModal.jsx';
import { ErrorBanner } from '../components/ErrorBanner.jsx';
import { IntersectionSvg } from '../components/IntersectionSvg.jsx';
import { JunctionSwitcher } from '../components/JunctionSwitcher.jsx';
import { QueuePanel } from '../components/QueuePanel.jsx';
import { SimulationPanel } from '../components/SimulationPanel.jsx';
import { StatusBar } from '../components/StatusBar.jsx';
import { useJunctionPolling } from '../hooks/useJunctionPolling.js';
import { useUi } from '../state/UiContext.jsx';

export function OperatorConsole() {
  const { setSelectedJunctionId, actionError, clearActionError } = useUi();
  const [showCreateForm, setShowCreateForm] = useState(false);
  const {
    junctions,
    activeJunctionId,
    snapshot,
    isLoading,
    isBackendOffline,
    pollError,
    clockOffsetMs,
  } = useJunctionPolling();

  function handleSelectJunction(id) {
    clearActionError();
    setSelectedJunctionId(id);
  }

  function handleCreatedJunction(created) {
    clearActionError();
    setSelectedJunctionId(created.id);
    setShowCreateForm(false);
  }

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
          <JunctionSwitcher
            junctions={junctions}
            activeJunctionId={activeJunctionId}
            onSelect={handleSelectJunction}
            onToggleCreate={() => setShowCreateForm((prev) => !prev)}
            isCreating={showCreateForm}
            disabled={isBackendOffline}
          />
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

      {showCreateForm && (
        <CreateJunctionModal
          onCreated={handleCreatedJunction}
          onCancel={() => setShowCreateForm(false)}
        />
      )}

      {isLoading && !snapshot ? (
        <div className="sim-stack" aria-label="Loading junction console">
          <div className="status-grid">
            <div className="skeleton" style={{ height: '84px' }} />
            <div className="skeleton" style={{ height: '84px' }} />
            <div className="skeleton" style={{ height: '84px' }} />
            <div className="skeleton" style={{ height: '84px' }} />
          </div>
          <div className="main-grid">
            <div className="skeleton" style={{ height: '420px' }} />
            <div className="skeleton" style={{ height: '420px' }} />
          </div>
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
              <QueuePanel snapshot={snapshot} isBackendOffline={isBackendOffline} />
            </div>
          </div>
          <AuditHistoryTable junctionId={snapshot.id} />
        </>
      )}
    </div>
  );
}
