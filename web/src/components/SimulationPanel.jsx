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

  const [manualDir, setManualDir] = useState(configuredDirs[0] || 'NORTH');
  const [operatorId, setOperatorId] = useState('operator-1');
  const [durationSec, setDurationSec] = useState('60');
  const [simBehavior, setSimBehavior] = useState('AUTO');

  useEffect(() => {
    if (configuredDirs.length > 0) {
      if (!configuredDirs.includes(direction)) setDirection(configuredDirs[0]);
      if (!configuredDirs.includes(manualDir)) setManualDir(configuredDirs[0]);
    }
  }, [configuredDirs, direction, manualDir]);

  const {
    nextSeq,
    telemetryMutation,
    commandMutation,
    controllerAckMutation,
    controllerBehaviorMutation,
  } = useConsoleMutations(snapshot.id);

  const waitingVehicles = [];
  for (const dir of configuredDirs) {
    for (const v of snapshot.queues?.[dir] || []) {
      waitingVehicles.push({ ...v, direction: dir });
    }
  }
  const waitingEmergencies = waitingVehicles.filter((v) => v.vehicle_type === 'EMERGENCY');

  function sendTelemetry(eventType, dir, vId, vType) {
    const seq = nextSeq(vId);
    const knownSeq = waitingVehicles.find((w) => w.vehicle_id === vId)?.last_seq ?? 0;
    return telemetryMutation.mutateAsync({
      event_id: makeEventId(eventType === 'VEHICLE_ARRIVED' ? 'arr' : 'clr'),
      event_type: eventType,
      junction_id: snapshot.id,
      direction: dir,
      vehicle_id: vId,
      vehicle_type: vType,
      sequence_no: Math.max(seq, knownSeq + 1),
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

  function handleManualRequest(e) {
    e.preventDefault();
    const parsedDur = Number(durationSec);
    commandMutation.mutate({
      type: 'MANUAL_GREEN_REQUEST',
      direction: manualDir,
      operator_id: operatorId.trim() || 'operator-1',
      ...(Number.isFinite(parsedDur) && parsedDur > 0 ? { duration_sec: parsedDur } : {}),
    });
  }

  function handleReturnToAuto() {
    commandMutation.mutate({
      type: 'RETURN_TO_AUTOMATIC',
      operator_id: operatorId.trim() || 'operator-1',
    });
  }

  function handleBehaviorChange(behavior) {
    controllerBehaviorMutation.mutate(
      { junction_id: snapshot.id, behavior },
      { onSuccess: () => setSimBehavior(behavior) },
    );
  }

  function handleControllerReport(result, extra = {}) {
    controllerAckMutation.mutate({
      junction_id: snapshot.id,
      result,
      ...extra,
    });
  }

  function handleSimulateDivergence() {
    const divergentSignals = {};
    for (const dir of configuredDirs) {
      divergentSignals[dir] = snapshot.desired_signals?.[dir] === 'GREEN' ? 'RED' : 'GREEN';
    }
    // Keep only one direction GREEN if flipping all would create conflicting greens
    const firstDir = configuredDirs[0];
    for (const dir of configuredDirs) {
      divergentSignals[dir] = dir === firstDir
        ? (snapshot.desired_signals?.[dir] === 'GREEN' ? 'RED' : 'GREEN')
        : 'RED';
    }
    handleControllerReport('ACK', { reported_signals: divergentSignals });
  }

  const telemetryBusy = telemetryMutation.isPending || isBackendOffline;
  const commandBusy = commandMutation.isPending || isBackendOffline;
  const controllerBusy =
    controllerAckMutation.isPending || controllerBehaviorMutation.isPending || isBackendOffline;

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
            <button type="button" className="btn" disabled={telemetryBusy} onClick={handleClear}>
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

        <form className="sim-section" onSubmit={handleManualRequest}>
          <h3 className="sim-section-title">Manual Override</h3>
          <div className="form-row">
            <div className="field">
              <label htmlFor="man-dir">Target Direction</label>
              <select
                id="man-dir"
                value={manualDir}
                onChange={(e) => setManualDir(e.target.value)}
              >
                {configuredDirs.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="man-op">Operator ID</label>
              <input
                id="man-op"
                type="text"
                value={operatorId}
                onChange={(e) => setOperatorId(e.target.value)}
                placeholder="operator-1"
              />
            </div>

            <div className="field">
              <label htmlFor="man-ttl">Duration (sec)</label>
              <input
                id="man-ttl"
                type="number"
                min="1"
                max="300"
                value={durationSec}
                onChange={(e) => setDurationSec(e.target.value)}
              />
            </div>
          </div>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={commandBusy}>
              Request Manual Green
            </button>
            <button
              type="button"
              className="btn btn-success"
              disabled={commandBusy}
              onClick={handleReturnToAuto}
            >
              Return to Automatic
            </button>
          </div>
        </form>

        <div className="sim-section">
          <div className="panel-header" style={{ marginBottom: '10px' }}>
            <h3 className="sim-section-title" style={{ margin: 0 }}>
              Controller Simulator ({simBehavior})
            </h3>
            <div className="btn-row">
              <button
                type="button"
                className={`btn ${simBehavior === 'AUTO' ? 'btn-primary' : ''}`}
                disabled={controllerBusy}
                onClick={() => handleBehaviorChange('AUTO')}
              >
                AUTO
              </button>
              <button
                type="button"
                className={`btn ${simBehavior === 'MANUAL_ACK' ? 'btn-primary' : ''}`}
                disabled={controllerBusy}
                onClick={() => handleBehaviorChange('MANUAL_ACK')}
              >
                MANUAL_ACK
              </button>
            </div>
          </div>

          <div className="btn-row">
            <button
              type="button"
              className="btn btn-success"
              disabled={controllerBusy}
              onClick={() => handleControllerReport('ACK')}
            >
              Send ACK
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={controllerBusy}
              onClick={() => handleControllerReport('NACK')}
            >
              Send NACK
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={controllerBusy}
              onClick={() => handleControllerReport('OFFLINE')}
            >
              Send OFFLINE
            </button>
            <button
              type="button"
              className="btn btn-warn"
              disabled={controllerBusy}
              onClick={() => handleControllerReport('ACK', { delay_ms: 4000 })}
            >
              Delayed ACK (4s)
            </button>
            <button
              type="button"
              className="btn btn-warn"
              disabled={controllerBusy}
              onClick={handleSimulateDivergence}
            >
              Simulate Divergence
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
