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
            <strong>Command Rejected ({actionError.code || 'ERROR'}):</strong> {actionError.message}
          </div>
          <button type="button" className="btn-ghost" onClick={onDismissActionError}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}
