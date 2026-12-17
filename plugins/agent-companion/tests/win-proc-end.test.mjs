// The native `end` verb of the helper and its Node wrapper (endProcessesOnce). Live cases (Windows only) end only small
// node processes this file starts itself; nothing else is ever named. Seam cases need no Windows.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  AC_PROC_SOURCE, ensureHelper, helperPath, resetHelperState, snapOnce, startHelper, endProcessesOnce,
} from '../scripts/lib/win-proc.mjs';

const WIN = process.platform === 'win32';
const kids = [];
const startKid = () => {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  kids.push(c);
  return c;
};
test.after(() => { for (const c of kids) { try { c.kill(); } catch { /* gone */ } } });
const exited = (c) => new Promise((r) => { if (c.exitCode !== null || c.signalCode) r(); else c.once('exit', () => r()); });
const stateEnv = () => ({ ...process.env, AGENT_COMPANION_STATE_DIR: mkdtempSync(join(tmpdir(), 'wp-end-')) });
const startsOf = (pids, env) => {
  const rows = snapOnce({ env });
  return pids.map((p) => rows.find((r) => r.pid === p)?.creationTime);
};

test('the helper source has the end verb: one handle per process, start time and job read on it, C# 5 only', () => {
  assert.match(AC_PROC_SOURCE, /static string End\(string\[\] a\)/);
  assert.match(AC_PROC_SOURCE, /if \(a\[0\] == "end"\) return End\(a\);/);
  assert.match(AC_PROC_SOURCE, /GetProcessTimes\(h,/);
  assert.match(AC_PROC_SOURCE, /IsProcessInJob\(h, jh,/);
  assert.match(AC_PROC_SOURCE, /TerminateProcess\(h, 1\)/);
  assert.equal((AC_PROC_SOURCE.match(/OpenProcess\(PROCESS_QUERY_LIMITED_INFORMATION \| PROCESS_TERMINATE/g) ?? []).length, 1);
  assert.doesNotMatch(AC_PROC_SOURCE, /\?\.|\$"/);
});

test('endProcessesOnce: bad input and other platforms never spawn anything', async () => {
  let spawned = 0;
  const spawnSpy = () => { spawned += 1; throw new Error('must not spawn'); };
  const run = (entries, platform) => endProcessesOnce(entries, { platform, spawn: spawnSpy, exists: () => true, env: { AGENT_COMPANION_STATE_DIR: 'X' } });
  resetHelperState();
  assert.equal(await run([{ pid: 10, start: 1 }], 'linux'), null);
  assert.equal(await run([], 'win32'), null);
  assert.equal(await run([{ pid: -1, start: 1 }], 'win32'), null);
  assert.equal(await run([{ pid: 10, start: 'x' }], 'win32'), null);
  assert.equal(await run([{ pid: 10, start: 1, job: 'bad name' }], 'win32'), null);
  assert.equal(spawned, 0, 'every refusal happens before a process is started');
  // positive control: a valid entry does reach the spawn, so the zero above is not a broken counter
  assert.equal(await run([{ pid: 10, start: 1 }], 'win32'), null);
  assert.equal(spawned, 1, 'a valid entry reaches the spawn');
  resetHelperState();
});

test('endProcessesOnce: arguments in the given order, window hidden, rows mapped back to the entries', async () => {
  resetHelperState();
  const calls = [];
  const spawnFake = (exe, args, opts) => {
    calls.push({ args, opts });
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.kill = () => {};
    setImmediate(() => { c.stdout.end('[{"p":7,"r":"ended"},{"p":5,"r":"other_start","s":42},{"p":9,"r":"no_rights","err":5}]'); setImmediate(() => c.emit('close', 0)); });
    return c;
  };
  const env = { AGENT_COMPANION_STATE_DIR: 'X' };
  const out = await endProcessesOnce([{ pid: 7, start: 100 }, { pid: 5, start: 200 }, { pid: 9, start: 300.4, job: 'Local\\j1' }], { env, platform: 'win32', spawn: spawnFake, exists: () => true });
  assert.deepEqual(calls[0].args, ['end', '7:100', '5:200', '9:300:Local\\j1']);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.deepEqual(out, [{ pid: 7, result: 'ended' }, { pid: 5, result: 'other_start', seen: 42 }, { pid: 9, result: 'no_rights', err: 5 }]);
  resetHelperState();
});

test('endProcessesOnce: a crash, a bad reply or a wrong row count gives null (the caller falls back)', async () => {
  for (const [code, text] of [[1, ''], [0, 'not json'], [0, '[{"p":1,"r":"ended"}]']]) {
    resetHelperState();
    const spawnFake = () => {
      const c = new EventEmitter(); c.stdout = new PassThrough(); c.kill = () => {};
      setImmediate(() => { c.stdout.end(text); setImmediate(() => c.emit('close', code)); });
      return c;
    };
    const r = await endProcessesOnce([{ pid: 7, start: 1 }, { pid: 8, start: 2 }], { env: { AGENT_COMPANION_STATE_DIR: 'X' }, platform: 'win32', spawn: spawnFake, exists: () => true });
    assert.equal(r, null);
  }
  resetHelperState();
});

test('live: 25 waiting processes end in one call, in order, and the time is reported', { skip: !WIN }, async (t) => {
  resetHelperState();
  const env = stateEnv();
  if (!ensureHelper({ env })) { resetHelperState(); t.skip('no csc here'); return; }
  const list = Array.from({ length: 25 }, startKid);
  await new Promise((r) => setTimeout(r, 1500)); // let them start (a test wait, not a shell loop)
  const starts = startsOf(list.map((c) => c.pid), env);
  assert.ok(starts.every(Number.isFinite), 'every start time was read');
  const t0 = Date.now();
  const out = await endProcessesOnce(list.map((c, i) => ({ pid: c.pid, start: starts[i] })), { env });
  const ms = Date.now() - t0;
  console.log(`end verb: 25 processes in ${ms} ms`);
  assert.ok(out, 'the helper answered');
  assert.deepEqual(out.map((r) => r.pid), list.map((c) => c.pid));
  assert.ok(out.every((r) => r.result === 'ended'), JSON.stringify(out.filter((r) => r.result !== 'ended')));
  await Promise.all(list.map(exited));
  assert.ok(list.every((c) => c.exitCode !== null || c.signalCode));
  resetHelperState();
});

test('live: a wrong start time is left alone, a gone one is gone, and one failure does not stop the rest', { skip: !WIN }, async (t) => {
  resetHelperState();
  const env = stateEnv();
  if (!ensureHelper({ env })) { resetHelperState(); t.skip('no csc here'); return; }
  const [a, b, c, gone] = [startKid(), startKid(), startKid(), startKid()];
  await new Promise((r) => setTimeout(r, 1500));
  const [sa, sb, sc, sg] = startsOf([a.pid, b.pid, c.pid, gone.pid], env);
  gone.kill(); await exited(gone);
  const out = await endProcessesOnce([
    { pid: a.pid, start: sa }, { pid: b.pid, start: sb + 60_000 }, { pid: gone.pid, start: sg }, { pid: 4, start: 1 }, { pid: c.pid, start: sc },
  ], { env });
  assert.deepEqual(out.map((r) => r.result), ['ended', 'other_start', 'gone', 'refused', 'ended']);
  assert.equal(out[1].seen, sb);
  await Promise.all([exited(a), exited(c)]);
  assert.equal(b.exitCode, null, 'the one with the wrong start time still runs');
  resetHelperState();
});

test('live: job membership true ends the process, false leaves it running, a missing job is not-in-job', { skip: !WIN }, async (t) => {
  resetHelperState();
  const env = stateEnv();
  if (!ensureHelper({ env })) { resetHelperState(); t.skip('no csc here'); return; }
  const member = startKid(); const outsider = startKid();
  await new Promise((r) => setTimeout(r, 1500));
  const [sm, so] = startsOf([member.pid, outsider.pid], env);
  const owner = startHelper({ env });
  const name = `Local\\ac-test-end-${process.pid}-${Date.now()}`;
  try {
    const made = await owner.jobCreate({ name, pid: member.pid });
    assert.equal(made?.ok, true, JSON.stringify(made));
    const out = await endProcessesOnce([
      { pid: outsider.pid, start: so, job: name },
      { pid: outsider.pid, start: so, job: `Local\\ac-test-nosuch-${process.pid}` },
      { pid: member.pid, start: sm, job: name },
    ], { env });
    assert.deepEqual(out.map((r) => r.result), ['not_in_job', 'not_in_job', 'ended']);
    await exited(member);
    assert.equal(outsider.exitCode, null, 'the process outside the job still runs');
  } finally { owner.close(); resetHelperState(); }
});

test('helper path is by source hash, so an old binary is never asked for the new verb', () => {
  assert.notEqual(helperPath({ AGENT_COMPANION_STATE_DIR: 'X' }), helperPath({ AGENT_COMPANION_STATE_DIR: 'X' }, `${AC_PROC_SOURCE}\n// old`));
});
