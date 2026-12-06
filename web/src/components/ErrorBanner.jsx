function renderErrorDetails(details) {
  if (!details || typeof details !== 'object') return null;
  if (Array.isArray(details.issues) && details.issues.length > 0) {
    return (
      <ul className="error-details-list">
        {details.issues.map((issue, idx) => (
          <li key={idx}>
            {issue.path ? <span className="mono">{issue.path}: </span> : null}
            {issue.message}
          </li>
        ))}
      </ul>
    );
  }
  if (details.holder) {
    return (
      <div className="empty-note" style={{ marginTop: '4px', color: '#fecaca' }}>
        Active manual lock holder: <span className="mono">{details.holder}</span>
      </div>
    );
  }
  return null;
}

export function ErrorBanner({ isBackendOffline, pollError, actionError, onDismissActionError }) {
  return (
    <>
      {isBackendOffline && (
        <div className="error-banner" role="alert" data-testid="offline-banner">
          <div>
            <strong>Backend Offline:</strong>{' '}
            {pollError?.message || 'Unable to reach interlock backend service'}. Retrying automatically every second…
          </div>
          <span className="mono">OFFLINE</span>
        </div>
      )}

      {!isBackendOffline && pollError && (
        <div className="error-banner" role="alert">
          <div>
            <strong>Sync Error ({pollError.code || 'ERROR'}):</strong> {pollError.message}
          </div>
        </div>
      )}

      {actionError && (
        <div className="error-banner" role="alert" data-testid="action-error-banner">
          <div>
            <strong>Action Rejected ({actionError.code || 'ERROR'}):</strong> {actionError.message}
            {renderErrorDetails(actionError.details)}
          </div>
          <button type="button" className="btn-ghost" onClick={onDismissActionError}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}
