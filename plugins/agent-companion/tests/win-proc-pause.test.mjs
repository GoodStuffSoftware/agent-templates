// The native `suspend` and `resume` verbs of the helper and their Node wrappers. Live cases (Windows only) pause only small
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
  AC_PROC_SOURCE, ensureHelper, resetHelperState, snapOnce, startHelper, suspendProcessesOnce, resumeProcessesOnce,
} from '../scripts/lib/win-proc.mjs';

const WIN = process.platform === 'win32';
const kids = [];
// A child that writes one character every 50 ms: the count of what arrived says whether it runs.
const startKid = () => {
  const c = spawn(process.execPath, ['-e', "setInterval(() => process.stdout.write('.'), 50)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  c.ticks = 0;
  c.stdout.on('data', (d) => { c.ticks += d.length; });
  kids.push(c);
  return c;
};
test.after(() => { for (const c of kids) { try { c.kill(); } catch { /* gone */ } } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const stateEnv = () => ({ ...process.env, AGENT_COMPANION_STATE_DIR: mkdtempSync(join(tmpdir(), 'wp-pause-')) });
const startsOf = (pids, env) => {
  const rows = snapOnce({ env });
  return pids.map((p) => rows.find((r) => r.pid === p)?.creationTime);
};
// Ticks gained over `ms` of waiting: 0 when the child is frozen.
const gained = async (c, ms = 700) => { const before = c.ticks; await wait(ms); return c.ticks - before; };

test('the helper source has suspend and resume: one handle, start time checked on it, no self, parent or pid 4, the all-suspended guard', () => {
  assert.match(AC_PROC_SOURCE, /if \(a\[0\] == "suspend"\) return Pause\(a, true\);/);
  assert.match(AC_PROC_SOURCE, /if \(a\[0\] == "resume"\) return Pause\(a, false\);/);
  assert.match(AC_PROC_SOURCE, /pid <= 4 \|\| pid > int\.MaxValue \|\| pid == self \|\| pid == parent/);
  assert.match(AC_PROC_SOURCE, /if \(suspend && AllSuspended\(pid\)\) return EndRow\(pid, "refused", 0, 0\);/);
  assert.equal((AC_PROC_SOURCE.match(/OpenProcess\(PROCESS_QUERY_LIMITED_INFORMATION \| PROCESS_SUSPEND_RESUME/g) ?? []).length, 1);
  assert.doesNotMatch(AC_PROC_SOURCE, /\$"/, 'C# 5 only');
});

test('suspendProcessesOnce / resumeProcessesOnce: bad input and other platforms never spawn anything', async () => {
  let spawned = 0;
  const spawnSpy = () => { spawned += 1; throw new Error('must not spawn'); };
  for (const fn of [suspendProcessesOnce, resumeProcessesOnce]) {
    const run = (entries, platform) => fn(entries, { platform, spawn: spawnSpy, exists: () => true, env: { AGENT_COMPANION_STATE_DIR: 'X' } });
    resetHelperState();
    assert.equal(await run([{ pid: 10, start: 1 }], 'linux'), null);
    assert.equal(await run([], 'win32'), null);
    assert.equal(await run([{ pid: -1, start: 1 }], 'win32'), null);
    assert.equal(await run([{ pid: 10, start: 'x' }], 'win32'), null);
    assert.equal(await run([{ pid: 10, start: 1, job: 'Local\\j1' }], 'win32'), null, 'a pause takes no job name');
  }
  assert.equal(spawned, 0, 'every refusal happens before a process is started');
  // positive control: a valid entry does reach the spawn, so the zero above is not a broken counter
  await suspendProcessesOnce([{ pid: 10, start: 1 }], { platform: 'win32', spawn: spawnSpy, exists: () => true, env: { AGENT_COMPANION_STATE_DIR: 'X' } });
  assert.equal(spawned, 1);
  resetHelperState();
});

test('the request words and reply rows: verb first, pid:start entries in order, window hidden, unknown result words become failed', async () => {
  for (const [fn, verb] of [[suspendProcessesOnce, 'suspend'], [resumeProcessesOnce, 'resume']]) {
    resetHelperState();
    const calls = [];
    const spawnFake = (exe, args, opts) => {
      calls.push({ args, opts });
      const c = new EventEmitter(); c.stdout = new PassThrough(); c.kill = () => {};
      setImmediate(() => { c.stdout.end('[{"p":7,"r":"suspended"},{"p":5,"r":"other_start","s":42},{"p":9,"r":"no_rights","err":5},{"p":3,"r":"odd"}]'); setImmediate(() => c.emit('close', 0)); });
      return c;
    };
    const out = await fn([{ pid: 7, start: 100 }, { pid: 5, start: 200 }, { pid: 9, start: 300.4 }, { pid: 3, start: 1 }], { env: { AGENT_COMPANION_STATE_DIR: 'X' }, platform: 'win32', spawn: spawnFake, exists: () => true });
    assert.deepEqual(calls[0].args, [verb, '7:100', '5:200', '9:300', '3:1']);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.deepEqual(out, [{ pid: 7, result: 'suspended' }, { pid: 5, result: 'other_start', seen: 42 }, { pid: 9, result: 'no_rights', err: 5 }, { pid: 3, result: 'failed' }]);
  }
  resetHelperState();
});

test('a crash, a bad reply or a wrong row count gives null', async () => {
  for (const [code, text] of [[1, ''], [0, 'not json'], [0, '[{"p":1,"r":"suspended"}]']]) {
    resetHelperState();
    const spawnFake = () => {
      const c = new EventEmitter(); c.stdout = new PassThrough(); c.kill = () => {};
      setImmediate(() => { c.stdout.end(text); setImmediate(() => c.emit('close', code)); });
      return c;
    };
    const r = await suspendProcessesOnce([{ pid: 7, start: 1 }, { pid: 8, start: 2 }], { env: { AGENT_COMPANION_STATE_DIR: 'X' }, platform: 'win32', spawn: spawnFake, exists: () => true });
    assert.equal(r, null);
  }
  resetHelperState();
});

test('serve mode: the helper object sends "suspend pid:start ..." and maps the rows; bad entries send nothing', async () => {
  resetHelperState();
  const written = [];
  const spawnFake = () => {
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.stdin = new PassThrough(); c.pid = 1; c.kill = () => {};
    c.stdin.on('data', (d) => {
      written.push(String(d).trim());
      c.stdout.write('[{"p":7,"r":"resumed"},{"p":5,"r":"refused"}]\n');
    });
    return c;
  };
  const h = startHelper({ env: { AGENT_COMPANION_STATE_DIR: 'X' }, spawn: spawnFake, ensure: () => 'fake.exe' });
  try {
    assert.deepEqual(await h.resume([{ pid: 7, start: 100 }, { pid: 5, start: 200 }]), [{ pid: 7, result: 'resumed' }, { pid: 5, result: 'refused' }]);
    assert.deepEqual(written, ['resume 7:100 5:200']);
    assert.equal(await h.suspend([]), null);
    assert.equal(await h.suspend([{ pid: 0, start: 1 }]), null);
    assert.equal(await h.suspend('x'), null);
    assert.deepEqual(written, ['resume 7:100 5:200'], 'nothing was sent for bad input');
  } finally { h.close(); resetHelperState(); }
});

test('live: a child is frozen by suspend, a second suspend is refused so it does not stack, and ONE resume brings it back', { skip: !WIN }, async (t) => {
  resetHelperState();
  const env = stateEnv();
  if (!ensureHelper({ env })) { resetHelperState(); t.skip('no csc here'); return; }
  const kid = startKid();
  await wait(1500);
  const [start] = startsOf([kid.pid], env);
  assert.ok(Number.isFinite(start), 'the start time was read');
  const entry = [{ pid: kid.pid, start }];
  assert.ok(await gained(kid) > 3, 'positive control: the child ticks while running');
  try {
    const s1 = await suspendProcessesOnce(entry, { env });
    assert.deepEqual(s1, [{ pid: kid.pid, result: 'suspended' }]);
    await wait(300);
    assert.equal(await gained(kid), 0, 'a suspended child writes nothing');
    const s2 = await suspendProcessesOnce(entry, { env });
    assert.deepEqual(s2, [{ pid: kid.pid, result: 'refused' }], 'a second suspend of a frozen process is refused');
    const r1 = await resumeProcessesOnce(entry, { env });
    assert.deepEqual(r1, [{ pid: kid.pid, result: 'resumed' }]);
    assert.ok(await gained(kid, 1000) > 3, 'one resume is enough: the pause did not stack');
    // after the resume the child can be paused again, once
    assert.equal((await suspendProcessesOnce(entry, { env }))[0].result, 'suspended');
    assert.equal((await resumeProcessesOnce(entry, { env }))[0].result, 'resumed');
    assert.ok(await gained(kid, 1000) > 3);
  } finally {
    await resumeProcessesOnce(entry, { env });
    try { kid.kill(); } catch { /* gone */ }
    resetHelperState();
  }
});

test('live: a wrong start time, a gone process and pid 4 are left alone, and one failure does not stop the rest', { skip: !WIN }, async (t) => {
  resetHelperState();
  const env = stateEnv();
  if (!ensureHelper({ env })) { resetHelperState(); t.skip('no csc here'); return; }
  const [a, b, gone] = [startKid(), startKid(), startKid()];
  await wait(1500);
  const [sa, sb, sg] = startsOf([a.pid, b.pid, gone.pid], env);
  gone.kill(); await new Promise((r) => { if (gone.exitCode !== null || gone.signalCode) r(); else gone.once('exit', () => r()); });
  try {
    const out = await suspendProcessesOnce([
      { pid: a.pid, start: sa }, { pid: b.pid, start: sb + 60_000 }, { pid: gone.pid, start: sg }, { pid: 4, start: 1 }, { pid: 3, start: 1 },
    ], { env });
    assert.deepEqual(out.map((r) => r.result), ['suspended', 'other_start', 'gone', 'refused', 'refused']);
    assert.equal(out[1].seen, sb);
    assert.equal(await gained(a), 0, 'the right one is frozen');
    assert.ok(await gained(b) > 3, 'the one with the wrong start time still runs');
  } finally {
    await resumeProcessesOnce([{ pid: a.pid, start: sa }], { env });
    resetHelperState();
  }
});

test('live: the helper itself and its parent are refused', { skip: !WIN }, async (t) => {
  resetHelperState();
  const env = stateEnv();
  if (!ensureHelper({ env })) { resetHelperState(); t.skip('no csc here'); return; }
  const h = startHelper({ env });
  try {
    await wait(500);
    const [mine, helper] = startsOf([process.pid, h.pid], env);
    assert.ok(Number.isFinite(mine) && Number.isFinite(helper), 'both start times were read');
    // the helper's parent is this test process; the helper is the process that gets the request
    const out = await h.suspend([{ pid: h.pid, start: helper }, { pid: process.pid, start: mine }]);
    assert.deepEqual(out.map((r) => r.result), ['refused', 'refused']);
    const back = await h.resume([{ pid: h.pid, start: helper }, { pid: process.pid, start: mine }]);
    assert.deepEqual(back.map((r) => r.result), ['refused', 'refused']);
    assert.ok(await h.self(), 'the helper still answers');
    // positive control through the same serve helper: an ordinary child is paused and continued
    const kid = startKid();
    await wait(1500);
    const [ks] = startsOf([kid.pid], env);
    assert.equal((await h.suspend([{ pid: kid.pid, start: ks }]))[0].result, 'suspended');
    assert.equal(await gained(kid), 0);
    assert.equal((await h.resume([{ pid: kid.pid, start: ks }]))[0].result, 'resumed');
    assert.ok(await gained(kid, 1000) > 3);
  } finally { h.close(); resetHelperState(); }
});

test('request limit counts from the front of the line: a short request behind a slow one is not timed out by it; an over-limit front ends the helper', async (t) => {
  const mkHelper = () => {
    resetHelperState();
    const c = new EventEmitter(); c.stdout = new PassThrough(); c.stdin = new PassThrough(); c.pid = 1; c.killed = false;
    c.kill = () => { c.killed = true; };
    const h = startHelper({ env: { AGENT_COMPANION_STATE_DIR: 'X' }, spawn: () => c, ensure: () => 'fake.exe' });
    return { c, h };
  };
  const tick = () => new Promise((r) => setImmediate(r));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // Slow card reading (15 s) asked first, a 5 s request behind it.
    {
      const { c, h } = mkHelper();
      const slow = h.gpu(); const quick = h.self();
      let quickDone = false; quick.then(() => { quickDone = true; });
      t.mock.timers.tick(10_000);
      await tick();
      assert.equal(quickDone, false, 'the quick request is still waiting, not timed out by the slow one');
      assert.equal(c.killed, false, 'the helper is still alive');
      c.stdout.write('{"card":false,"why":"x"}\n');
      assert.deepEqual(await slow, { card: false, why: 'x' });
      t.mock.timers.tick(4_000);
      await tick();
      assert.equal(quickDone, false, 'its own 5 s has not run out yet');
      assert.equal(c.killed, false);
      c.stdout.write('{"pid":1}\n');
      assert.deepEqual(await quick, { pid: 1 });
      h.close();
    }
    // A front request over its own limit ends the helper and answers everything waiting with null.
    {
      const { c, h } = mkHelper();
      const slow = h.gpu(); const quick = h.self(); const third = h.snap();
      t.mock.timers.tick(15_000);
      assert.equal(await slow, null);
      assert.equal(await quick, null);
      assert.equal(await third, null);
      assert.equal(c.killed, true, 'the helper was ended');
      h.close();
    }
  } finally { t.mock.timers.reset(); resetHelperState(); }
});
