import { useEffect, useState } from 'react';
import { useConsoleMutations } from '../hooks/useConsoleMutations.js';

const VEHICLE_TYPES = ['FORKLIFT', 'TRUCK', 'EMPLOYEE_VEHICLE', 'EMERGENCY'];

function makeEventId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function SimulationPanel({ snapshot, isBackendOffline }) {
  const configuredDirs = (snapshot.phases || []).flatMap((p) => p.directions);
  const [direction, setDirection] = useState(configuredDirs[0] || 'NORTH');
  const [vehicleType, setVehicleType] = useState('FORKLIFT');
  const [vehicleId, setVehicleId] = useState('FK-101');

  useEffect(() => {
    if (configuredDirs.length > 0 && !configuredDirs.includes(direction)) {
      setDirection(configuredDirs[0]);
    }
  }, [configuredDirs, direction]);

  const { nextSeq, telemetryMutation } = useConsoleMutations(snapshot.id);

  // Build list of currently waiting vehicles for quick clear selection
  const waitingVehicles = [];
  for (const dir of configuredDirs) {
    for (const v of snapshot.queues?.[dir] || []) {
      waitingVehicles.push({ ...v, direction: dir });
    }
  }
  const waitingEmergencies = waitingVehicles.filter((v) => v.vehicle_type === 'EMERGENCY');

  function sendTelemetry(eventType, dir, vId, vType) {
    const seq = nextSeq(vId);
    return telemetryMutation.mutateAsync({
      event_id: makeEventId(eventType === 'VEHICLE_ARRIVED' ? 'arr' : 'clr'),
      event_type: eventType,
      junction_id: snapshot.id,
      direction: dir,
      vehicle_id: vId,
      vehicle_type: vType,
      sequence_no: Math.max(seq, (waitingVehicles.find((w) => w.vehicle_id === vId)?.last_seq ?? 0) + 1),
      timestamp: new Date().toISOString(),
    });
  }

  function handleArrive(e) {
    e.preventDefault();
    const id = vehicleId.trim() || `VEH-${Date.now().toString().slice(-4)}`;
    sendTelemetry('VEHICLE_ARRIVED', direction, id, vehicleType);
  }

  function handleClear() {
    const match = waitingVehicles.find((v) => v.vehicle_id === vehicleId.trim()) || waitingVehicles[0];
    const targetId = vehicleId.trim() || match?.vehicle_id || 'FK-101';
    const targetDir = match?.direction || direction;
    const targetType = match?.vehicle_type || vehicleType;
    sendTelemetry('VEHICLE_CLEARED', targetDir, targetId, targetType);
  }

  function handleDispatchEmergency() {
    const id = `AMB-${Date.now().toString().slice(-4)}`;
    setVehicleId(id);
    sendTelemetry('VEHICLE_ARRIVED', direction, id, 'EMERGENCY');
  }

  async function handleClearEmergencies() {
    for (const em of waitingEmergencies) {
      await sendTelemetry('VEHICLE_CLEARED', em.direction, em.vehicle_id, 'EMERGENCY');
    }
  }

  const telemetryBusy = telemetryMutation.isPending || isBackendOffline;

  return (
    <section className="panel" aria-label="Operator control and simulation panel">
      <div className="panel-header">
        <h2 className="panel-title">Operator Control &amp; Simulation</h2>
        <span className="empty-note mono">Junction: {snapshot.id}</span>
      </div>

      <div className="sim-stack">
        <form className="sim-section" onSubmit={handleArrive}>
          <h3 className="sim-section-title">Vehicle Telemetry &amp; Emergency</h3>
          <div className="form-row">
            <div className="field">
              <label htmlFor="sim-dir">Direction</label>
              <select
                id="sim-dir"
                value={direction}
                onChange={(e) => setDirection(e.target.value)}
              >
                {configuredDirs.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="sim-vtype">Vehicle Type</label>
              <select
                id="sim-vtype"
                value={vehicleType}
                onChange={(e) => setVehicleType(e.target.value)}
              >
                {VEHICLE_TYPES.map((vt) => (
                  <option key={vt} value={vt}>
                    {vt}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="sim-vid">Vehicle ID</label>
              <input
                id="sim-vid"
                type="text"
                value={vehicleId}
                onChange={(e) => setVehicleId(e.target.value)}
                placeholder="FK-101"
              />
            </div>
          </div>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={telemetryBusy}>
              Vehicle Arrived
            </button>
            <button
              type="button"
              className="btn"
              disabled={telemetryBusy}
              onClick={handleClear}
            >
              Vehicle Cleared
            </button>
            <button
              type="button"
              className="btn btn-emergency"
              disabled={telemetryBusy}
              onClick={handleDispatchEmergency}
            >
              Dispatch Emergency ({direction})
            </button>
            {waitingEmergencies.length > 0 && (
              <button
                type="button"
                className="btn btn-success"
                disabled={telemetryBusy}
                onClick={handleClearEmergencies}
              >
                Clear Emergency ({waitingEmergencies.length})
              </button>
            )}
          </div>
        </form>
      </div>
    </section>
  );
}
