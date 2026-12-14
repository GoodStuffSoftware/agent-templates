// The slow-run record of the hook dispatcher (hooks/lib/dispatch-probe.mjs): the three kinds of record (probe, cutoff, end), nothing
// written on a fast run, the dispatcher's reply byte for byte the same with and without the record, a failing write or read never
// blocking a call, and what a fast run pays for it (timed in this process, under 1 ms).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { startProbe, SLOW_FILE, SLOW_MS } from '../hooks/lib/dispatch-probe.mjs';

const DISPATCH = join(PLUGIN_ROOT, 'hooks', 'dispatch.mjs');
const root = mkdtempSync(join(realTmpdir(), `ac-probe-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

const OUT = "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'fixed reply' } }));\n";
const FILES = {
  'fast.mjs': `${OUT}process.exit(0);\n`,
  'slow.mjs': `await new Promise((r) => setTimeout(r, 2400));\n${OUT}process.exit(0);\n`,
  'hang.mjs': 'await new Promise((r) => setTimeout(r, 6000));\nprocess.exit(0);\n',
};
function fixture(name, rows) {
  const dir = join(root, name, 'hooks');
  mkdirSync(dir, { recursive: true });
  for (const [f, src] of Object.entries(FILES)) writeFileSync(join(dir, f), src);
  const registry = join(dir, 'handlers.json');
  writeFileSync(registry, JSON.stringify(rows));
  const state = join(root, name, 'state');
  mkdirSync(state, { recursive: true });
  return { registry, state };
}
const row = (id, script, timeout = 10) => ({ id, event: 'PreToolUse', matcher: '', args: [script], timeout });
const PAYLOAD = { session_id: 'real-probe-test', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command: 'echo hi' } };

function runDispatcher({ registry, state }, env = {}) {
  return new Promise((resolve) => {
    const e = childEnv({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'threads', AGENT_COMPANION_STATE_DIR: state, ...env });
    e.AC_DISPATCH_REGISTRY = registry;
    const c = spawn(process.execPath, [DISPATCH, '--event', 'PreToolUse'], { windowsHide: true, env: e, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    c.stdout.on('data', (d) => chunks.push(d));
    c.stderr.resume();
    const killer = setTimeout(() => c.kill(), 60000);
    c.on('close', (status) => { clearTimeout(killer); resolve({ status, stdout: Buffer.concat(chunks).toString('utf8') }); });
    c.stdin.end(JSON.stringify(PAYLOAD));
  });
}
const slowRows = (state) => {
  try { return readFileSync(join(state, 'telemetry', SLOW_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};

test('a fast run writes no slow-run record', async () => {
  const fx = fixture('fast', [row('p.fast', 'fast.mjs')]);
  const r = await runDispatcher(fx);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /fixed reply/);
  assert.equal(existsSync(join(fx.state, 'telemetry', SLOW_FILE)), false, 'nothing is written for a run under 2 s');
});

test('a run over 2 s writes a probe and an end record; the reply is the same with the record switched off', async () => {
  const on = fixture('slow-on', [row('p.fast', 'fast.mjs'), row('p.slow', 'slow.mjs')]);
  const off = fixture('slow-off', [row('p.fast', 'fast.mjs'), row('p.slow', 'slow.mjs')]);
  const [a, b] = await Promise.all([runDispatcher(on), runDispatcher(off, { AC_SLOW_HOOK_RECORD: '0' })]);
  assert.equal(a.status, 0);
  assert.equal(b.status, 0);
  assert.equal(a.stdout, b.stdout, 'the dispatcher reply is byte for byte the same with and without the record');
  assert.match(a.stdout, /fixed reply/);
  const rows = slowRows(on.state);
  const probe = rows.find((r) => r.kind === 'probe');
  const end = rows.find((r) => r.kind === 'end');
  assert.ok(probe, 'a probe record');
  assert.ok(end, 'an end record');
  assert.equal(probe.id, end.id, 'both name the same run');
  assert.equal(probe.event, 'PreToolUse');
  assert.deepEqual(probe.running, ['p.slow'], 'the handler still running at 2 s');
  for (const k of ['timer_late_ms', 'file_ms', 'cpu_ms', 'free_mb', 'total_mb', 'wall_ms']) assert.equal(typeof probe[k], 'number', k);
  assert.ok(probe.wall_ms >= SLOW_MS - 50 && probe.wall_ms < SLOW_MS + 1500, `probe at about 2 s: ${probe.wall_ms}`);
  assert.equal(typeof probe.version, 'string', 'the plugin version is on the record');
  assert.equal(end.slowest.handler, 'p.slow');
  assert.ok(end.slowest.ms >= 2300);
  assert.deepEqual(end.cutoff, [], 'nothing was cut off');
  assert.equal(slowRows(off.state).length, 0, 'AC_SLOW_HOOK_RECORD=0 writes nothing');
});

test('a handler ended at its time-out is named in the end record, even if the run is under 2 s', async () => {
  const fx = fixture('timeout', [row('p.fast', 'fast.mjs'), row('p.hang', 'hang.mjs', 1)]);
  const r = await runDispatcher(fx);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /fixed reply/, 'the other handler still answers');
  const end = slowRows(fx.state).find((x) => x.kind === 'end');
  assert.ok(end, 'an end record');
  assert.deepEqual(end.cutoff, ['p.hang']);
  assert.equal(end.slowest.handler, 'p.hang');
});

test('a cutoff record names the handlers still running shortly before the hook limit', async () => {
  const state = join(root, 'cutoff-unit');
  const env = { AGENT_COMPANION_STATE_DIR: state };
  const p = startProbe({ event: 'PreToolUse', env, status: () => [{ id: 'h.stuck', started: 0, ms: null, outcome: null }], slowMs: 0, entryTimeout: () => 1.2, t0: performance.now() });
  await new Promise((r) => setTimeout(r, 1100));
  p.stop();
  const rows = slowRows(state);
  assert.deepEqual(rows.map((r) => r.kind), ['probe', 'cutoff']);
  assert.deepEqual(rows[1].running, ['h.stuck']);
  assert.equal(rows[1].limit_s, 1.2);
});

test('a write that fails never blocks a call: the reply and the exit are unchanged', async () => {
  const fx = fixture('write-fails', [row('p.slow', 'slow.mjs')]);
  // The record's path is a directory, so appending to it fails.
  mkdirSync(join(fx.state, 'telemetry', SLOW_FILE), { recursive: true });
  const ok = fixture('write-ok', [row('p.slow', 'slow.mjs')]);
  const [a, b] = await Promise.all([runDispatcher(fx), runDispatcher(ok)]);
  assert.equal(a.status, 0);
  assert.equal(a.stdout, b.stdout);
  assert.match(a.stdout, /fixed reply/);
});

test('a read that fails never blocks: a status that throws, a payload that does not parse, a missing hooks file', () => {
  const state = join(root, 'read-fails');
  const p = startProbe({
    event: 'PreToolUse', env: { AGENT_COMPANION_STATE_DIR: state }, slowMs: 0,
    status: () => { throw new Error('boom'); }, payload: () => { throw new Error('bad json'); }, entryTimeout: () => { throw new Error('no hooks.json'); },
  });
  assert.doesNotThrow(() => p.fire());
  assert.doesNotThrow(() => p.end({ results: [{ id: 'x', outcome: 'timeout', ms: 5 }] }));
  const rows = slowRows(state);
  assert.ok(rows.some((r) => r.kind === 'probe'), 'the probe is still written');
  assert.ok(rows.some((r) => r.kind === 'end'), 'so is the end record');
  assert.equal(rows[0].session_id, '');
});

test('start, stop and end are safe on garbage', () => {
  assert.doesNotThrow(() => startProbe({ env: null, status: null, slowMs: 'x', t0: performance.now() }).end(null));
  assert.doesNotThrow(() => startProbe({ env: { AC_SLOW_HOOK_RECORD: '0' } }).end({ results: [{ outcome: 'timeout', id: 'a' }] }));
});

test('cost of a fast run, timed in this process: under 1 ms', () => {
  const state = join(root, 'cost');
  const env = { AGENT_COMPANION_STATE_DIR: state };
  const run = { results: [{ id: 'a', outcome: 'ok', ms: 12 }, { id: 'b', outcome: 'ok', ms: 30 }] };
  const once = () => { const p = startProbe({ event: 'PreToolUse', group: '', env, status: () => [], payload: () => null, t0: performance.now() }); p.end(run); };
  for (let i = 0; i < 200; i++) once(); // warm up
  let best = Infinity;
  for (let rep = 0; rep < 5; rep++) {
    const N = 2000;
    const t = performance.now();
    for (let i = 0; i < N; i++) once();
    best = Math.min(best, (performance.now() - t) / N);
  }
  process.stderr.write(`# fast run cost: ${best.toFixed(4)} ms per run (start + end, best of 5 x 2000)\n`);
  assert.ok(best < 1, `a fast run costs ${best} ms`);
  assert.equal(existsSync(join(state, 'telemetry', SLOW_FILE)), false, 'and writes nothing');
});
