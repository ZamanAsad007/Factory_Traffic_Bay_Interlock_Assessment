#!/usr/bin/env node
/**
 * Concurrent stress test script against a running Factory Interlock server.
 * Usage: BASE_URL=http://localhost:4000 JUNCTION_ID=A node scripts/stress-test.mjs
 */

const BASE_URL = (process.env.BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');
const JUNCTION_ID = process.env.JUNCTION_ID || 'A';

async function postJson(path, body) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function main() {
  const runId = Date.now();
  const ts = new Date().toISOString();

  const truckEvent = {
    event_id: `cli-stress-trk-${runId}`,
    event_type: 'VEHICLE_ARRIVED',
    junction_id: JUNCTION_ID,
    direction: 'NORTH',
    vehicle_id: `TRK-${runId}`,
    vehicle_type: 'TRUCK',
    sequence_no: 1,
    timestamp: ts,
  };

  console.log(`Running concurrent stress burst against ${BASE_URL} (junction ${JUNCTION_ID})...`);

  const burst = [
    postJson('/api/telemetry/events', truckEvent),
    postJson('/api/telemetry/events', {
      event_id: `cli-stress-fk-${runId}`,
      event_type: 'VEHICLE_ARRIVED',
      junction_id: JUNCTION_ID,
      direction: 'EAST',
      vehicle_id: `FK-${runId}`,
      vehicle_type: 'FORKLIFT',
      sequence_no: 1,
      timestamp: ts,
    }),
    postJson(`/api/junctions/${encodeURIComponent(JUNCTION_ID)}/commands`, {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'EAST',
      operator_id: 'operator-1',
    }),
    postJson('/api/telemetry/events', {
      event_id: `cli-stress-em-${runId}`,
      event_type: 'VEHICLE_ARRIVED',
      junction_id: JUNCTION_ID,
      direction: 'SOUTH',
      vehicle_id: `AMB-${runId}`,
      vehicle_type: 'EMERGENCY',
      sequence_no: 1,
      timestamp: ts,
    }),
    postJson('/api/telemetry/events', truckEvent),
  ];

  const results = await Promise.all(burst);
  for (const [idx, r] of results.entries()) {
    console.log(`Request #${idx + 1}: HTTP ${r.status}`, JSON.stringify(r.data));
  }

  const snapRes = await fetch(`${BASE_URL}/api/junctions/${encodeURIComponent(JUNCTION_ID)}`);
  const snap = await snapRes.json();
  console.log('Snapshot after burst:', {
    version: snap.version,
    mode: snap.mode,
    stage: snap.stage,
    desired_signals: snap.desired_signals,
    queue_counts: snap.queue_counts,
  });

  const histRes = await fetch(
    `${BASE_URL}/api/junctions/${encodeURIComponent(JUNCTION_ID)}/history?limit=10`,
  );
  const hist = await histRes.json();
  console.log(
    'Latest audit IDs & types:',
    hist.items.map((item) => `${item.id}:${item.type}`).join(', '),
  );
}

main().catch((err) => {
  console.error('Stress test failed:', err);
  process.exit(1);
});
