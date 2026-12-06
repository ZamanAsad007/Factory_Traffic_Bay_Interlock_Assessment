import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiClient } from '../api/client.js';

const ALL_DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

const INITIAL_PHASES = [
  { id: 'NS', directions: ['NORTH', 'SOUTH'] },
  { id: 'EW', directions: ['EAST', 'WEST'] },
];

export function CreateJunctionModal({ onCreated, onCancel }) {
  const queryClient = useQueryClient();
  const [id, setId] = useState('B');
  const [name, setName] = useState('Junction B');
  const [phases, setPhases] = useState(INITIAL_PHASES);
  const [yellowMs, setYellowMs] = useState('5000');
  const [allRedMs, setAllRedMs] = useState('2000');
  const [minGreenMs, setMinGreenMs] = useState('10000');
  const [maxGreenMs, setMaxGreenMs] = useState('30000');
  const [formError, setFormError] = useState(null);

  const createMutation = useMutation({
    mutationFn: (payload) => apiClient.createJunction(payload),
    onSuccess: (created) => {
      queryClient.invalidateQueries({ queryKey: ['junctions'] });
      setFormError(null);
      onCreated(created);
    },
    onError: (err) => {
      setFormError(err);
    },
  });

  function updatePhaseId(index, nextId) {
    setFormError(null);
    setPhases((prev) => prev.map((p, i) => (i === index ? { ...p, id: nextId } : p)));
  }

  function toggleDirection(index, dir) {
    setFormError(null);
    setPhases((prev) =>
      prev.map((p, i) => {
        if (i !== index) return p;
        const exists = p.directions.includes(dir);
        return {
          ...p,
          directions: exists ? p.directions.filter((d) => d !== dir) : [...p.directions, dir],
        };
      }),
    );
  }

  function addPhase() {
    setPhases((prev) => [...prev, { id: `P${prev.length + 1}`, directions: [] }]);
  }

  function removePhase(index) {
    if (phases.length <= 2) return;
    setPhases((prev) => prev.filter((_, i) => i !== index));
  }

  function applyThreeArmPreset() {
    setFormError(null);
    setPhases([
      { id: 'NS', directions: ['NORTH', 'SOUTH'] },
      { id: 'E', directions: ['EAST'] },
    ]);
  }

  function handleSubmit(e) {
    e.preventDefault();
    setFormError(null);

    const trimmedId = id.trim();
    const trimmedName = name.trim();
    if (!trimmedId || !trimmedName) {
      setFormError({ code: 'VALIDATION_ERROR', message: 'Junction ID and Name are required.' });
      return;
    }

    const seenDirs = new Set();
    for (const p of phases) {
      if (!p.id.trim()) {
        setFormError({ code: 'VALIDATION_ERROR', message: 'Every phase must have a non-empty ID.' });
        return;
      }
      if (p.directions.length === 0) {
        setFormError({
          code: 'VALIDATION_ERROR',
          message: `Phase "${p.id.trim()}" must include at least one direction.`,
        });
        return;
      }
      for (const dir of p.directions) {
        if (seenDirs.has(dir)) {
          setFormError({
            code: 'VALIDATION_ERROR',
            message: `Direction "${dir}" cannot appear in multiple phases.`,
          });
          return;
        }
        seenDirs.add(dir);
      }
    }

    createMutation.mutate({
      id: trimmedId,
      name: trimmedName,
      phases: phases.map((p) => ({
        id: p.id.trim(),
        directions: p.directions,
      })),
      timings: {
        yellowMs: Number(yellowMs),
        allRedMs: Number(allRedMs),
        minGreenMs: Number(minGreenMs),
        maxGreenMs: Number(maxGreenMs),
      },
    });
  }

  return (
    <section className="modal-panel" aria-label="Create new junction form">
      <div className="panel-header">
        <h2 className="panel-title">Create New Junction</h2>
        <div className="btn-row">
          <button type="button" className="btn" onClick={applyThreeArmPreset}>
            3-Arm Preset
          </button>
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>

      {formError && (
        <div className="error-banner" role="alert" data-testid="create-junction-error">
          <div>
            <strong>{formError.code || 'VALIDATION_ERROR'}:</strong> {formError.message}
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit}>
        <div className="form-row">
          <div className="field">
            <label htmlFor="new-j-id">Junction ID</label>
            <input
              id="new-j-id"
              type="text"
              value={id}
              onChange={(e) => {
                setFormError(null);
                setId(e.target.value);
              }}
              placeholder="B"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="new-j-name">Junction Name</label>
            <input
              id="new-j-name"
              type="text"
              value={name}
              onChange={(e) => {
                setFormError(null);
                setName(e.target.value);
              }}
              placeholder="Junction B"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="new-j-yellow">Yellow (ms ≥ 5000)</label>
            <input
              id="new-j-yellow"
              type="number"
              value={yellowMs}
              onChange={(e) => setYellowMs(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="new-j-allred">All-Red (ms ≥ 2000)</label>
            <input
              id="new-j-allred"
              type="number"
              value={allRedMs}
              onChange={(e) => setAllRedMs(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="new-j-mingreen">Min Green (ms)</label>
            <input
              id="new-j-mingreen"
              type="number"
              value={minGreenMs}
              onChange={(e) => setMinGreenMs(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="new-j-maxgreen">Max Green (ms)</label>
            <input
              id="new-j-maxgreen"
              type="number"
              value={maxGreenMs}
              onChange={(e) => setMaxGreenMs(e.target.value)}
            />
          </div>
        </div>

        <div className="phase-builder">
          <div className="panel-header" style={{ marginBottom: '4px' }}>
            <span className="status-label" style={{ margin: 0 }}>
              Configured Phases (min 2, disjoint directions)
            </span>
            <button type="button" className="btn" onClick={addPhase}>
              + Add Phase
            </button>
          </div>

          {phases.map((phase, idx) => (
            <div className="phase-row" key={idx}>
              <div className="field" style={{ maxWidth: '130px' }}>
                <label htmlFor={`phase-id-${idx}`}>Phase ID</label>
                <input
                  id={`phase-id-${idx}`}
                  type="text"
                  value={phase.id}
                  onChange={(e) => updatePhaseId(idx, e.target.value)}
                  required
                />
              </div>

              <div className="dir-checks">
                {ALL_DIRECTIONS.map((dir) => (
                  <label className="dir-check" key={dir}>
                    <input
                      type="checkbox"
                      checked={phase.directions.includes(dir)}
                      onChange={() => toggleDirection(idx, dir)}
                    />
                    {dir}
                  </label>
                ))}
              </div>

              {phases.length > 2 && (
                <button type="button" className="btn btn-danger" onClick={() => removePhase(idx)}>
                  Remove
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="btn-row">
          <button
            type="submit"
            className="btn btn-primary"
            data-testid="create-junction-submit"
            disabled={createMutation.isPending}
          >
            {createMutation.isPending ? 'Creating Junction…' : 'Create Junction'}
          </button>
        </div>
      </form>
    </section>
  );
}
