// A log the release watch cannot read is carried into the check row and the status, and the check cannot be judged (inconclusive, never clean or a flag).
// The failure is injected by making open() fail for one file name, as in unread-files.test.mjs.
import './isolate.mjs';
import test, { mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOUR = 3600e3;
const T = Date.parse('2026-12-09T07:30:00Z');
const NOW = Date.parse('2026-12-10T07:30:00Z');
const FROM = NOW - 4 * HOUR;
const iso = (t) => new Date(t).toISOString();

let tmp; let telDir; let projDir;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwu-'));
  telDir = join(tmp, 'tel'); projDir = join(tmp, 'projects');
  mkdirSync(join(tmp, 'ac', 'state'), { recursive: true }); mkdirSync(telDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  process.env.AGENT_COMPANION_STATE_DIR = join(tmp, 'ac'); process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
});

const W = await import('../scripts/release-watch.mjs');

function failOpenFor(name) {
  const real = fs.openSync;
  const m = mock.method(fs, 'openSync', (p, ...rest) => {
    if (typeof p === 'string' && p.endsWith(name)) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
    return real(p, ...rest);
  });
  syncBuiltinESMExports();
  return () => { m.mock.restore(); syncBuiltinESMExports(); };
}

// Enough data for a clean check when every log is readable.
const M = () => ({ spawns: { since: 100, base: 700, perHour: { since: 10, base: 10 } }, span: { since: 10, base: 168 }, telemetry: {}, bash: { since: { n: 300, realFails: 12, realFailPct: 4, refusals: 0, refusalPer100: 0 }, base: { n: 500, realFails: 20, realFailPct: 4, refusals: 0, refusalPer100: 0 } }, bashExit: {}, activeHours: { since: 10, base: 100 }, queueClears: { since: 0, base: 5, perHour: { since: 0, base: 0.03 } }, workers: { since: { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 1, p90: 2 }, over150kPct: 0 }, base: { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 1, p90: 2 }, over150kPct: 0 } }, hookSignatures: { since: {}, base: {} } });

test('an unread log: the check is inconclusive, and the row and the status name the log', () => {
  assert.equal(W.evaluate(M()).verdict, 'clean');
  const m = { ...M(), unreadLogs: { n: 1, note: '1 file not read: spawns.jsonl', files: ['spawns.jsonl'] } };
  const e = W.evaluate(m);
  assert.equal(e.verdict, 'inconclusive');
  assert.deepEqual(e.flags, []);
  const at = NOW + HOUR;
  const installed = { plugins: { 'agent-companion@x': [{ version: '1.2.3', lastUpdated: iso(T) }] } };
  W.tick({ at, installed, run: () => m, holdMinutes: 30 });
  assert.match(W.status(at, { installed }), /1 log could not be read, so this check cannot be judged: spawns\.jsonl/);
});

test('telemetryTimes: a log that cannot be read is named, a missing one is not', () => {
  const t = (i) => JSON.stringify({ at: iso(FROM + i * 60e3), session_id: 's' });
  writeFileSync(join(telDir, 'bash-exit.jsonl'), [t(1), t(2)].join('\n') + '\n');
  const missing = [];
  assert.ok(W.telemetryTimes(telDir, FROM, missing).length > 0);
  assert.deepEqual(missing, [], 'spawns.jsonl and subagent-starts.jsonl do not exist: nothing');
  const restore = failOpenFor('bash-exit.jsonl');
  try {
    const unread = [];
    assert.deepEqual(W.telemetryTimes(telDir, FROM, unread), []);
    assert.equal(unread.length, 1);
    assert.match(unread[0].file, /bash-exit\.jsonl$/);
  } finally { restore(); }
});

test('unread worker transcripts: never clean, the row says how many were unread', () => {
  assert.equal(W.evaluate(M()).verdict, 'clean');
  const m = { ...M(), unreadableWorkers: { n: 3, files: ['a.jsonl', 'b.jsonl', 'c.jsonl'] } };
  assert.equal(W.evaluate(m).verdict, 'inconclusive');
  const at = NOW + HOUR;
  const installed = { plugins: { 'agent-companion@x': [{ version: '1.2.3', lastUpdated: iso(T) }] } };
  W.tick({ at, installed, run: () => m, holdMinutes: 30 });
  assert.match(W.status(at, { installed }), /3 worker transcripts could not be read/);
});
