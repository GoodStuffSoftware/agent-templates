// 0.36.10: the hourly state sweep of hooks/subagent-context.mjs runs in a detached child, never on the handler's own path.
// Reason: a sweep that outlasts the dispatcher's handler timeout makes the dispatcher drop the handler's output, and a deny with it.
// Covers: the unit seams (schedulePruneContextState), the real child, and the dispatcher end to end with a prune slower than the timeout.

import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeFixture, childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { schedulePruneContextState, pruneContextState } from '../hooks/lib/subagent-context.mjs';
import { runHandlers } from '../hooks/lib/dispatch-run.mjs';
import { stateDir } from '../hooks/lib/context.mjs';

const OLD = (Date.now() - 8 * 86400000) / 1000;
const stampPath = (fx) => join(fx.stateDir, 'state', 'subagent-context-prune.stamp');
function seedOld(fx) {
  const claims = join(fx.stateDir, 'state', 'subagent-context-claims');
  const events = join(fx.stateDir, 'state', 'subagent-context');
  mkdirSync(claims, { recursive: true });
  mkdirSync(events, { recursive: true });
  const a = join(claims, 'old.seen');
  const b = join(events, 'old.jsonl');
  const keep = join(claims, 'new.seen');
  for (const f of [a, b, keep]) writeFileSync(f, '');
  utimesSync(a, OLD, OLD);
  utimesSync(b, OLD, OLD);
  return { a, b, keep };
}

test('schedule: a stale stamp is written first, then one detached, windowless, unref-ed child starts; a fresh stamp starts nothing', () => {
  const fx = makeFixture();
  try {
    const calls = [];
    let unrefed = false;
    const spawnFn = (cmd, args, opts) => {
      calls.push({ cmd, args, opts, stampAtSpawn: existsSync(stampPath(fx)) });
      return { on() {}, unref() { unrefed = true; } };
    };
    assert.equal(schedulePruneContextState(Date.now(), { spawnFn }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].stampAtSpawn, true, 'the stamp is written before the sweep starts');
    assert.equal(calls[0].cmd, process.execPath);
    assert.match(calls[0].args[0].replace(/\\/g, '/'), /hooks\/lib\/subagent-context-prune-run\.mjs$/);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(calls[0].opts.stdio, 'ignore');
    assert.ok(unrefed, 'the child must not hold the hook open');
    assert.equal(schedulePruneContextState(Date.now(), { spawnFn }), false, 'inside the hour: skipped');
    assert.equal(calls.length, 1);
  } finally { fx.cleanup(); }
});

// A failed child start (a throw, or an 'error' event) leaves a back-dated stamp: the next try is 5 minutes out, not an hour and not on
// every call. Both failure shapes are checked against the same expectations.
const MIN = 60000;
function assertBackedOff(fx, t0) {
  assert.ok(existsSync(stampPath(fx)), 'a stamp stays, so a permanent failure is not retried on every call');
  const calls = [];
  const okSpawn = () => { calls.push(1); return { on() {}, unref() {} }; };
  assert.equal(schedulePruneContextState(t0 + 1 * MIN, { spawnFn: okSpawn }), false, 'one minute later: still backed off');
  assert.equal(schedulePruneContextState(t0 + 4 * MIN, { spawnFn: okSpawn }), false, 'four minutes later: still backed off');
  assert.equal(calls.length, 0);
  assert.equal(schedulePruneContextState(t0 + 6 * MIN, { spawnFn: okSpawn }), true, 'six minutes later: retried');
  assert.equal(calls.length, 1);
  assert.equal(schedulePruneContextState(t0 + 7 * MIN, { spawnFn: okSpawn }), false, 'a started child holds the full hour again');
}

test('schedule: a child that cannot be started (sync throw) backs off for about 5 minutes', () => {
  const fx = makeFixture();
  try {
    const t0 = Date.now();
    assert.equal(schedulePruneContextState(t0, { spawnFn: () => { throw new Error('EAGAIN'); } }), true);
    assertBackedOff(fx, t0);
  } finally { fx.cleanup(); }
});

test('schedule: a child that fails to start asynchronously (error event) backs off for about 5 minutes', () => {
  const fx = makeFixture();
  try {
    const t0 = Date.now();
    let onError = null;
    assert.equal(schedulePruneContextState(t0, { spawnFn: () => ({ on(ev, fn) { if (ev === 'error') onError = fn; }, unref() {} }) }), true);
    assert.ok(onError, 'an error listener is attached');
    // Before the event the stamp is fresh (a full hour); the event back-dates it.
    assert.equal(schedulePruneContextState(t0 + 4 * MIN, { spawnFn: () => { throw new Error('must not start'); } }), false);
    onError(new Error('ENOENT'));
    assertBackedOff(fx, t0);
  } finally { fx.cleanup(); }
});

test('the hook hands the sweep to the scheduler and never runs it inline', () => {
  const src = readFileSync(join(PLUGIN_ROOT, 'hooks', 'subagent-context.mjs'), 'utf8');
  assert.match(src, /schedulePruneContextState\(\)/);
  assert.doesNotMatch(src, /\bpruneContextState\b/);
  assert.doesNotMatch(src, /\bpruneContextFiles\b/);
});

test('schedule: the real child sweeps expired entries and keeps the rest', async () => {
  const fx = makeFixture();
  try {
    const f = seedOld(fx);
    let child = null;
    assert.equal(schedulePruneContextState(Date.now(), { spawnFn: (...a) => (child = spawn(...a)) }), true);
    assert.ok(Date.now() - statSync(stampPath(fx)).mtimeMs < 60000);
    await new Promise((resolve) => { const t = setTimeout(resolve, 20000); child.once('exit', () => { clearTimeout(t); resolve(); }); });
    assert.ok(!existsSync(f.a));
    assert.ok(!existsSync(f.b));
    assert.ok(existsSync(f.keep));
  } finally { fx.cleanup(); }
});

test('the child script alone sweeps without the throttle (the hook already wrote the stamp), and prints nothing', () => {
  const fx = makeFixture();
  try {
    const f = seedOld(fx);
    writeFileSync(stampPath(fx), String(Date.now())); // fresh stamp: pruneContextState() itself would skip
    assert.equal(pruneContextState(), false);
    const out = execFileSync(process.execPath, [join(PLUGIN_ROOT, 'hooks', 'lib', 'subagent-context-prune-run.mjs')], { env: childEnv(), windowsHide: true, encoding: 'utf8' });
    assert.equal(out, '');
    assert.ok(!existsSync(f.a));
    assert.ok(!existsSync(f.b));
    assert.ok(existsSync(f.keep));
  } finally { fx.cleanup(); }
});

// ---- the dispatcher: a prune slower than the handler timeout must not cost the verdict ------------------------------------------------
const LIB = pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'subagent-context.mjs')).href;
const DENY = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'fixture deny' } });
const root = mkdtempSync(join(realTmpdir(), `ac-prune-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
const SLOW_CHILD = join(root, 'slow-prune.mjs');
writeFileSync(SLOW_CHILD, 'setTimeout(() => {}, 8000);\n'); // a "prune" that takes 8 s, well past the 3 s handler timeout below (a wide margin on both sides for a loaded machine)
const hooksDir = join(root, 'hooks');
mkdirSync(hooksDir, { recursive: true });
// Hands the sweep to a detached child (slow stub), then denies: the shape of hooks/subagent-context.mjs after this change.
writeFileSync(join(hooksDir, 'schedule-then-deny.mjs'),
  `import { schedulePruneContextState } from '${LIB}';\nschedulePruneContextState(Date.now(), { script: ${JSON.stringify(SLOW_CHILD)} });\nprocess.stdout.write(${JSON.stringify(DENY)});\nprocess.exit(0);\n`);
// The old shape, as the control: the 8 s sweep sits on the handler's path, then the deny is written.
writeFileSync(join(hooksDir, 'sweep-then-deny.mjs'),
  `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000);\nprocess.stdout.write(${JSON.stringify(DENY)});\nprocess.exit(0);\n`);
const PAYLOAD = JSON.stringify({ session_id: 'sess-prune', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command: 'ls' } });
const handlerRow = (name) => ({ id: `PreToolUse.${name}`, event: 'PreToolUse', matcher: '', args: [`${name}.mjs`], timeout: 3 });

for (const mode of ['threads', 'processes']) {
  test(`[${mode}] a prune slower than the handler timeout: the deny still arrives in the merged output`, async () => {
    try { rmSync(join(stateDir(), 'subagent-context-prune.stamp'), { force: true }); } catch { /* none */ }
    const res = await runHandlers({ rows: [handlerRow('schedule-then-deny')], stdin: PAYLOAD, event: 'PreToolUse', hooksDir, mode });
    const r = res.results[0];
    assert.equal(r.outcome, 'ok', `${mode}: ${r.outcome} ${r.reason || ''} ${r.stderr}`);
    assert.equal(r.stdout, DENY);
    assert.ok(r.ms < 3000, `handler took ${r.ms} ms`);
    assert.ok(existsSync(join(stateDir(), 'subagent-context-prune.stamp')), 'the stamp was written before the sweep');
  });
}

test('control: the same 8 s sweep on the handler path loses the deny at the 3 s timeout', async () => {
  const res = await runHandlers({ rows: [handlerRow('sweep-then-deny')], stdin: PAYLOAD, event: 'PreToolUse', hooksDir, mode: 'threads' });
  assert.equal(res.results[0].outcome, 'timeout');
  assert.equal(res.results[0].stdout, '');
});
