export function JunctionSwitcher({
  junctions,
  activeJunctionId,
  onSelect,
  onToggleCreate,
  isCreating,
  disabled,
}) {
  return (
    <div className="switcher-group">
      <select
        aria-label="Select junction"
        className="switcher-select"
        data-testid="junction-switcher"
        value={activeJunctionId || ''}
        onChange={(e) => onSelect(e.target.value)}
        disabled={junctions.length === 0}
      >
        {junctions.length === 0 ? (
          <option value="">No junctions</option>
        ) : (
          junctions.map((j) => (
            <option key={j.id} value={j.id}>
              {j.name} ({j.id})
            </option>
          ))
        )}
      </select>

      <button
        type="button"
        className="btn btn-primary"
        data-testid="toggle-create-junction"
        onClick={onToggleCreate}
        disabled={disabled}
      >
        {isCreating ? 'Close Form' : '+ New Junction'}
      </button>
    </div>
  );
}
