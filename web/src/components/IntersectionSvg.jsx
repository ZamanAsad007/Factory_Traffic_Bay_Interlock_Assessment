const SIGNAL_COLORS = {
  GREEN: '#22c55e',
  YELLOW: '#f59e0b',
  RED: '#ef4444',
  UNKNOWN: '#64748b',
};

function signalColor(sig) {
  return SIGNAL_COLORS[sig] || SIGNAL_COLORS.UNKNOWN;
}

const ARM_LAYOUT = {
  NORTH: {
    road: { x: 175, y: 15, width: 110, height: 145 },
    box: { x: 182, y: 26, width: 96, height: 58 },
    queuePos: { x: 230, y: 108 },
    label: 'N',
  },
  SOUTH: {
    road: { x: 175, y: 260, width: 110, height: 145 },
    box: { x: 182, y: 336, width: 96, height: 58 },
    queuePos: { x: 230, y: 316 },
    label: 'S',
  },
  WEST: {
    road: { x: 15, y: 155, width: 145, height: 110 },
    box: { x: 24, y: 181, width: 96, height: 58 },
    queuePos: { x: 140, y: 214 },
    label: 'W',
  },
  EAST: {
    road: { x: 300, y: 155, width: 145, height: 110 },
    box: { x: 340, y: 181, width: 96, height: 58 },
    queuePos: { x: 320, y: 214 },
    label: 'E',
  },
};

export function IntersectionSvg({ snapshot }) {
  const configuredDirs = new Set(
    (snapshot.phases || []).flatMap((p) => p.directions),
  );
  const desired = snapshot.desired_signals || {};
  const actual = snapshot.actual_signals || null;
  const counts = snapshot.queue_counts || {};

  const mismatches = [];
  for (const dir of configuredDirs) {
    const dSig = desired[dir] || 'UNKNOWN';
    const aSig = actual ? (actual[dir] || 'UNKNOWN') : 'UNKNOWN';
    if (dSig !== aSig) {
      mismatches.push({ dir, desired: dSig, actual: aSig });
    }
  }

  return (
    <div className="panel">
      <div className="panel-header">
        <h2 className="panel-title">Live Intersection — Desired vs. Actual Signals</h2>
        <span className="mono empty-note">
          Stage: {snapshot.stage} ({snapshot.stage_status})
        </span>
      </div>

      <div className="svg-wrapper">
        {mismatches.length > 0 && (
          <div className="mismatch-alert" role="status" data-testid="signal-mismatch-alert">
            DESIRED ≠ ACTUAL:{' '}
            {mismatches.map((m) => `${m.dir} (${m.desired} vs ${m.actual})`).join(' · ')}
          </div>
        )}

        <svg
          viewBox="0 0 460 420"
          className="intersection-svg"
          role="img"
          aria-label={`Intersection diagram for ${snapshot.name}`}
        >
          {/* Center junction box */}
          <rect
            x="160"
            y="140"
            width="140"
            height="140"
            rx="10"
            fill="#141e30"
            stroke={snapshot.mode === 'DEGRADED' ? '#ef4444' : '#334155'}
            strokeWidth="2.5"
          />

          {/* Approach arms */}
          {Object.entries(ARM_LAYOUT).map(([dir, layout]) => {
            const active = configuredDirs.has(dir);
            if (!active) {
              return (
                <g key={dir} opacity="0.25">
                  <rect
                    x={layout.road.x}
                    y={layout.road.y}
                    width={layout.road.width}
                    height={layout.road.height}
                    rx="6"
                    fill="#111827"
                    stroke="#1e293b"
                    strokeDasharray="5 5"
                  />
                  <text
                    x={layout.box.x + layout.box.width / 2}
                    y={layout.box.y + 34}
                    textAnchor="middle"
                    fill="#64748b"
                    fontSize="11"
                    fontWeight="600"
                  >
                    {dir} (N/A)
                  </text>
                </g>
              );
            }

            const dSig = desired[dir] || 'UNKNOWN';
            const aSig = actual ? (actual[dir] || 'UNKNOWN') : 'UNKNOWN';
            const diverged = dSig !== aSig;
            const count = counts[dir] ?? 0;

            return (
              <g key={dir}>
                {/* Roadway */}
                <rect
                  x={layout.road.x}
                  y={layout.road.y}
                  width={layout.road.width}
                  height={layout.road.height}
                  rx="6"
                  fill="#172033"
                  stroke="#28354d"
                  strokeWidth="1.5"
                />

                {/* Signal pod showing Desired (D) and Actual (A) */}
                <rect
                  x={layout.box.x}
                  y={layout.box.y}
                  width={layout.box.width}
                  height={layout.box.height}
                  rx="8"
                  fill="#0b111b"
                  stroke={diverged ? '#f59e0b' : '#334155'}
                  strokeWidth={diverged ? '2.5' : '1.5'}
                  strokeDasharray={diverged ? '4 2' : undefined}
                  className={diverged ? 'pulse-mismatch' : undefined}
                />

                {/* Direction header */}
                <text
                  x={layout.box.x + 8}
                  y={layout.box.y + 15}
                  fill="#94a3b8"
                  fontSize="10"
                  fontWeight="700"
                >
                  {dir}
                </text>

                {diverged && (
                  <text
                    x={layout.box.x + layout.box.width - 7}
                    y={layout.box.y + 15}
                    textAnchor="end"
                    fill="#fbbf24"
                    fontSize="10"
                    fontWeight="700"
                  >
                    ≠
                  </text>
                )}

                {/* Desired lamp */}
                <text x={layout.box.x + 12} y={layout.box.y + 35} fill="#94a3b8" fontSize="10">
                  D
                </text>
                <circle
                  cx={layout.box.x + 32}
                  cy={layout.box.y + 31}
                  r="8"
                  fill={signalColor(dSig)}
                  stroke="#020617"
                  strokeWidth="1.5"
                />

                {/* Actual lamp */}
                <text x={layout.box.x + 52} y={layout.box.y + 35} fill="#94a3b8" fontSize="10">
                  A
                </text>
                <circle
                  cx={layout.box.x + 73}
                  cy={layout.box.y + 31}
                  r="8"
                  fill={signalColor(aSig)}
                  stroke={diverged ? '#fbbf24' : '#020617'}
                  strokeWidth={diverged ? '2' : '1.5'}
                />

                {/* Labels under lamps */}
                <text
                  x={layout.box.x + 32}
                  y={layout.box.y + 51}
                  textAnchor="middle"
                  fill="#cbd5e1"
                  fontSize="8.5"
                >
                  {dSig.slice(0, 3)}
                </text>
                <text
                  x={layout.box.x + 73}
                  y={layout.box.y + 51}
                  textAnchor="middle"
                  fill={diverged ? '#fde68a' : '#cbd5e1'}
                  fontSize="8.5"
                >
                  {aSig === 'UNKNOWN' ? 'UNK' : aSig.slice(0, 3)}
                </text>

                {/* Queue badge on road approach */}
                <rect
                  x={layout.queuePos.x - 22}
                  y={layout.queuePos.y - 11}
                  width="44"
                  height="20"
                  rx="10"
                  fill={count > 0 ? '#0ea5e9' : '#1e293b'}
                />
                <text
                  x={layout.queuePos.x}
                  y={layout.queuePos.y + 3}
                  textAnchor="middle"
                  fill="#f8fafc"
                  fontSize="10.5"
                  fontWeight="700"
                >
                  Q:{count}
                </text>
              </g>
            );
          })}

          {/* Center intersection summary */}
          <text
            x="230"
            y="196"
            textAnchor="middle"
            fill="#94a3b8"
            fontSize="11"
            fontWeight="700"
          >
            {snapshot.id}
          </text>
          <text
            x="230"
            y="216"
            textAnchor="middle"
            fill="#f8fafc"
            fontSize="14"
            fontWeight="700"
          >
            {snapshot.stage}
          </text>
          <text
            x="230"
            y="235"
            textAnchor="middle"
            fill="#7dd3fc"
            fontSize="11"
            fontWeight="600"
          >
            {snapshot.active_phase
              ? `Phase: ${snapshot.active_phase}`
              : snapshot.next_phase
                ? `Next: ${snapshot.next_phase}`
                : 'ALL RED'}
          </text>
        </svg>

        <div className="legend-row">
          <span className="legend-item">
            <span className="dot" style={{ background: SIGNAL_COLORS.GREEN }} /> GREEN
          </span>
          <span className="legend-item">
            <span className="dot" style={{ background: SIGNAL_COLORS.YELLOW }} /> YELLOW
          </span>
          <span className="legend-item">
            <span className="dot" style={{ background: SIGNAL_COLORS.RED }} /> RED
          </span>
          <span className="legend-item">
            <span className="dot" style={{ background: SIGNAL_COLORS.UNKNOWN }} /> UNKNOWN
          </span>
          <span className="legend-item">D = Desired · A = Actual</span>
        </div>
      </div>
    </div>
  );
}
