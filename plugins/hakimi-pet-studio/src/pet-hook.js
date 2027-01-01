#!/usr/bin/env node
/**
 * Antigravity lifecycle hook -> 3D pet posture sync (think / type / done / idle)
 * Ultra-fast, fail-open, prints `{"decision":"allow"}` to stdout for protojson compatibility.
 *
 * Smart done gating:
 * - Only triggers `done` (bubble + yay audio) when the turn actually performed work
 *   (`edit_file` / `write_file` / `run_command` -> `type`).
 * - Pure chat turns settle quietly back to `idle` without playing the "干完啦" voice/bubble.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const THEME_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'custom_theme');
const BRIDGE_FILE = path.join(THEME_DIR, 'pet_bridge.json');
const TURN_STATE_FILE = path.join(THEME_DIR, 'pet_turn_state.json');
const VALID_STATES = new Set(['idle', 'think', 'type', 'done']);
const rawArg = VALID_STATES.has(process.argv[2]) ? process.argv[2] : 'think';

function finish() {
  process.stdout.write('{"decision":"allow"}\n');
  process.exit(0);
}

function readTurnState() {
  try {
    if (!fs.existsSync(TURN_STATE_FILE)) return { didWork: false, ts: 0 };
    const raw = JSON.parse(fs.readFileSync(TURN_STATE_FILE, 'utf8'));
    return {
      didWork: Boolean(raw && raw.didWork),
      ts: Number(raw && raw.ts) || 0,
    };
  } catch {
    return { didWork: false, ts: 0 };
  }
}

function writeTurnState(didWork) {
  try {
    fs.mkdirSync(THEME_DIR, { recursive: true });
    fs.writeFileSync(TURN_STATE_FILE, JSON.stringify({ didWork: Boolean(didWork), ts: Date.now() }), 'utf8');
  } catch {
    // ignore
  }
}

function resolveTargetState(arg) {
  if (arg === 'think') {
    const prev = readTurnState();
    if (!prev.didWork || Date.now() - prev.ts > 10 * 60 * 1000) {
      writeTurnState(false);
    }
    return 'think';
  }
  if (arg === 'type') {
    writeTurnState(true);
    return 'type';
  }
  if (arg === 'done') {
    const prev = readTurnState();
    const isRecentWork = prev.didWork && Date.now() - prev.ts < 15 * 60 * 1000;
    writeTurnState(false);
    return isRecentWork ? 'done' : 'idle';
  }
  return arg;
}

try {
  const targetState = resolveTargetState(rawArg);

  if (!fs.existsSync(BRIDGE_FILE)) {
    finish();
  }
  const info = JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8'));
  if (!info || !info.port || !info.token) {
    finish();
  }

  const body = JSON.stringify({ state: targetState });
  const req = http.request(
    {
      hostname: '127.0.0.1',
      port: info.port,
      path: '/api/sync',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
        'X-Hakimi-Token': info.token,
      },
      timeout: 350,
    },
    (res) => {
      res.resume();
      res.on('end', finish);
    },
  );

  req.on('timeout', () => {
    req.destroy();
    finish();
  });
  req.on('error', finish);
  req.write(body);
  req.end();
} catch {
  finish();
}
