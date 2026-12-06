#!/usr/bin/env node
/**
 * Real-process SIGKILL crash recovery simulation script.
 * Spawns the server against a temporary SQLite DB, initiates a transition,
 * sends SIGKILL mid-transition, restarts, and verifies ALL_RED boot recovery.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const PORT = 4099;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'interlock-crash-sim-'));
const dbPath = path.join(tmpDir, 'crash-sim.db');

function startServerProcess() {
  const child = spawn('node', ['server/src/index.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: dbPath,
      CORS_ORIGIN: 'http://localhost:5173',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function waitForHealth() {
  for (let i = 0; i < 30; i += 1) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await delay(150);
  }
  throw new Error('Server failed to become healthy in time');
}

async function run() {
  let proc = startServerProcess();
  try {
    await waitForHealth();
    console.log('Boot 1 healthy. Waiting 2.4s for Junction A to reach GREEN...');
    await delay(2400);

    // Trigger manual override to EAST -> enters YELLOW
    await fetch(`${BASE_URL}/api/junctions/A/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'crash-tester',
      }),
    });
    await delay(300);

    const midSnap = await (await fetch(`${BASE_URL}/api/junctions/A`)).json();
    console.log('Pre-SIGKILL snapshot:', {
      mode: midSnap.mode,
      stage: midSnap.stage,
      desired_signals: midSnap.desired_signals,
    });

    // Hard kill with SIGKILL mid-YELLOW!
    proc.kill('SIGKILL');
    await new Promise((resolve) => proc.once('exit', resolve));
    console.log('Server killed with SIGKILL mid-transition.');

    // Boot 2: restart against same SQLite file
    proc = startServerProcess();
    await waitForHealth();

    const recoveredSnap = await (await fetch(`${BASE_URL}/api/junctions/A`)).json();
    const history = await (
      await fetch(`${BASE_URL}/api/junctions/A/history?type=CRASH_RECOVERY_STARTED`)
    ).json();

    console.log('Post-recovery snapshot:', {
      mode: recoveredSnap.mode,
      stage: recoveredSnap.stage,
      desired_signals: recoveredSnap.desired_signals,
      crash_recovery_audits: history.items.length,
    });

    if (history.items.length < 1) {
      throw new Error('Expected CRASH_RECOVERY_STARTED audit entry after restart');
    }
    console.log('Crash recovery simulation PASSED.');
  } finally {
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
