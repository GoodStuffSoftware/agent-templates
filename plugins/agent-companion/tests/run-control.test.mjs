// scripts/lib/run-control.mjs: cancel and slow down of a running queue job. Fake processes and a fake clock for the
// tables; one real test starts small Node processes of its own that only wait (and ends only those).

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  planCancel, chunkEntries, createRunControl, CANCEL_WAIT_MAX_MS, cancelFile, slowFile, ctlFile, cancelMessage, whySentence, WHY, CANCEL_EXIT, isNameableSpared,
} from '../scripts/lib/run-control.mjs';
import { processSnapshot } from '../scripts/lib/reaper.mjs';

const T0 = 1_700_000_000_000;
const row = (pid, ppid, name, ct, extra = {}) => ({ pid, ppid, name, exe: extra.exe ?? '', cmd: extra.cmd ?? name, creationTime: ct });
const WRAPPER = 100; const HELPER = 110;
const tmp = () => mkdtempSync(join(tmpdir(), 'run-control-test-'));
const flush = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };
const ctl = (dir, id) => JSON.parse(readFileSync(ctlFile(dir, id), 'utf8'));

// ---------------------------------------------------------------- planCancel (tables only)

const machine = () => [
  row(10, 0, 'explorer.exe', T0),
  row(50, 10, 'claude.exe', T0 + 1),
  row(WRAPPER, 50, 'node.exe', T0 + 2, { cmd: 'node resource-queue.mjs run' }),
  row(HELPER, WRAPPER, 'ac-proc.exe', T0 + 3),
  row(111, HELPER, 'conhost.exe', T0 + 3),
  row(300, WRAPPER, 'cmd.exe', T0 + 10),
  row(310, 300, 'node.exe', T0 + 12),
  row(320, 310, 'node.exe', T0 + 14),
  row(305, 300, 'node.exe', T0 + 11),
];

test('planCancel: oldest first; the wrapper, the helper and its console are never targets, the walk up stops at the wrapper', () => {
  const p = planCancel({ rows: machine(), memberPids: [320, 305, WRAPPER, HELPER, 111, 310, 300], wrapperPid: WRAPPER, helperPid: HELPER });
  assert.deepEqual(p.targets.map((t) => t.pid), [300, 305, 310, 320]);
  assert.deepEqual(p.targets[0], { pid: 300, start: T0 + 10, name: 'cmd.exe' });
  assert.deepEqual(p.spared, []); // claude above the wrapper does not spare the job's own processes
});

test('planCancel: protected and database members are spared, and so is everything below them', () => {
  const rows = [
    ...machine(),
    row(400, 300, 'postgres.exe', T0 + 20),
    row(401, 400, 'node.exe', T0 + 21),
    row(410, 300, 'claude.exe', T0 + 22),
    row(411, 410, 'node.exe', T0 + 23),
    row(420, 300, 'keepme.exe', T0 + 24),
  ];
  const never = [{ src: 'keepme', test: (r) => /keepme/.test(r.name) }];
  const p = planCancel({ rows, memberPids: [300, 400, 401, 410, 411, 420], wrapperPid: WRAPPER, helperPid: HELPER, never });
  assert.deepEqual(p.targets.map((t) => t.pid), [300]);
  const why = Object.fromEntries(p.spared.map((s) => [s.pid, s.why]));
  assert.equal(why[400], 'database');
  assert.equal(why[401], 'below:database');
  assert.equal(why[410], 'claude');
  assert.equal(why[411], 'below:claude');
  assert.equal(why[420], 'reap_never:keepme');
  assert.equal(p.spared.find((s) => s.pid === 400).name, 'postgres.exe');
});

test('planCancel: a member that is not in the table is gone; one without a start time is spared; a reused pid is no parent', () => {
  const rows = [row(300, WRAPPER, 'cmd.exe', T0 + 10), { pid: 301, ppid: 300, name: 'node.exe', exe: '', cmd: 'node', creationTime: null }];
  const p = planCancel({ rows, memberPids: [300, 301, 999], wrapperPid: WRAPPER, helperPid: HELPER });
  assert.deepEqual(p.targets.map((t) => t.pid), [300]);
  assert.deepEqual(p.spared, [{ pid: 301, name: 'node.exe', why: 'start-unknown', start: null }]);
  // pid 7 is a claude that started AFTER the node row: it cannot be that row's parent, so no "below"
  const odd = [row(7, 0, 'claude.exe', T0 + 99), row(8, 7, 'node.exe', T0 + 5)];
  assert.deepEqual(planCancel({ rows: odd, memberPids: [8], wrapperPid: WRAPPER, helperPid: HELPER }).targets.map((t) => t.pid), [8]);
});

test('chunkEntries keeps the order and stays under the argument limit', () => {
  const list = Array.from({ length: 50 }, (_, i) => ({ pid: 1000 + i, start: T0 + i, job: 'Local\\ac-job' }));
  const chunks = chunkEntries(list, 200);
  assert.ok(chunks.length > 1);
  assert.deepEqual(chunks.flat().map((e) => e.pid), list.map((e) => e.pid));
  for (const c of chunks) assert.ok(c.map((e) => `${e.pid}:${e.start}:${e.job}`).join(' ').length <= 200);
  assert.deepEqual(chunkEntries([]), []);
});

// ---------------------------------------------------------------- cancel and slow with fakes

function harness(opts = {}) {
  const dir = tmp();
  const world = { rows: opts.rows ?? machine(), members: new Set(opts.members ?? [300, 305, 310, 320]), deny: new Set(), calls: [], reads: 0, jobQueries: 0 };
  const timers = [];
  const logs = [];
  const helper = opts.noHelper ? null : { pid: HELPER, dead: false, jobQuery: async () => { world.jobQueries += 1; if (opts.queryFails) return null; return { ok: true, pids: [...world.members].filter((p) => world.rows.some((r) => r.pid === p)) }; } };
  const slowCalls = [];
  const rc = createRunControl({
    dir, id: 'a1', slowCores: 1, startedAt: T0, helper, job: opts.noJob ? null : { name: 'Local\\ac-test-job' }, platform: opts.platform ?? 'win32',
    snapshot: async () => { world.reads += 1; if (world.gate) await world.gate; return opts.noTable ? null : world.rows.map((r) => ({ ...r })); },
    endProcesses: async (list) => {
      world.calls.push(list.map((e) => e.pid));
      world.onEnd?.();
      if (opts.endNull) return null;
      return list.map((e) => {
        const r = world.rows.find((x) => x.pid === e.pid);
        if (!r) return { pid: e.pid, result: 'gone' };
        if (r.creationTime !== e.start) return { pid: e.pid, result: 'other_start' };
        if (world.deny.has(e.pid)) return { pid: e.pid, result: 'no_rights' };
        world.rows = world.rows.filter((x) => x.pid !== e.pid);
        return { pid: e.pid, result: 'ended' };
      });
    },
    setSlow: opts.noSetSlow ? null : async (on) => { slowCalls.push(on); if (opts.slowFails?.length) return opts.slowFails.shift() ? false : true; return true; },
    wrapperPid: WRAPPER, never: [], now: opts.now ?? (() => T0 + 5000), ...(opts.waitMaxMs != null ? { waitMaxMs: opts.waitMaxMs } : {}), setTimer: (fn, ms, o) => { const t = { fn, ms, ref: o?.ref === true }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); }, log: (m) => logs.push(m),
  });
  const fire = async () => { const t = timers.shift(); assert.ok(t, 'a timer is armed'); t.fn(); await flush(); };
  const ask = (at = T0 + 1000) => writeFileSync(cancelFile(dir, 'a1'), JSON.stringify({ at, by: 'operator' }));
  return { dir, world, timers, rc, fire, ask, slowCalls, logs, done: () => { rc.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

test('start writes .ctl with what can be done; the 2 s check is one timer', () => {
  const h = harness();
  try {
    h.rc.start();
    const c = ctl(h.dir, 'a1');
    assert.equal(c.v, 1); assert.equal(c.pid, WRAPPER); assert.equal(c.state, 'running');
    assert.deepEqual(c.can, { cancel: true, slow: true }); assert.deepEqual(c.why, { cancel: null, slow: null });
    assert.equal(c.slow, false); assert.deepEqual(c.left, []);
    assert.equal(h.timers.length, 1); assert.equal(h.timers[0].ms, 2000);
    assert.equal(h.rc.quiet, false);
  } finally { h.done(); }
});

test('cancel: the shell ends before its children, the lease settles only on a fresh reading with no target', async () => {
  const h = harness();
  try {
    h.rc.start();
    h.ask();
    let settled = false;
    h.rc.settled().then(() => { settled = true; });
    await flush(); assert.equal(settled, true, 'nothing cancelled yet: settled at once');
    h.world.deny.add(320); // the grandchild cannot be ended on the first passes
    await h.fire();
    assert.equal(h.rc.cancelled, true); assert.equal(h.rc.quiet, true);
    assert.deepEqual(h.world.calls[0], [300, 305, 310, 320], 'oldest first: the shell first');
    let s2 = false;
    h.rc.settled().then(() => { s2 = true; });
    await flush();
    assert.equal(s2, false, 'a grandchild is alive');
    assert.equal(h.world.calls.length, 3, 'three passes in a row, then the 2 s timer');
    const c = ctl(h.dir, 'a1');
    assert.equal(c.state, 'cancelling'); assert.equal(c.req, T0 + 1000); assert.deepEqual(c.left, [{ pid: 320, name: 'node.exe' }]); assert.equal(c.ended, 3);
    assert.equal(h.timers.length, 1); assert.equal(h.timers[0].ms, 2000);
    h.world.deny.clear();
    const readsBefore = h.world.reads;
    await h.fire();
    assert.ok(h.world.reads - readsBefore >= 2, 'the pass that ends it is not the proof: a fresh reading follows');
    assert.deepEqual(ctl(h.dir, 'a1').left, []);
    assert.equal(h.world.rows.some((r) => r.pid === 320), false);
    assert.equal(s2, true);
    assert.equal(ctl(h.dir, 'a1').ended, 4);
  } finally { h.done(); }
});

test('cancel: a member that appears between two passes is ended too; settled waits for the pass after it', async () => {
  const h = harness({ members: [300] });
  try {
    h.rc.start(); h.ask();
    h.world.onEnd = () => { // the shell had started one more step before it was ended
      if (h.world.calls.length === 1) { h.world.rows.push(row(330, 300, 'node.exe', T0 + 40)); h.world.members.add(330); }
    };
    let settled = false;
    h.rc.settled().then(() => { settled = true; });
    h.world.members.add(999); h.world.rows.push(row(999, 1, 'other.exe', T0 + 50)); h.world.members.delete(999); // not a member: never touched
    await h.fire();
    assert.deepEqual(h.world.calls, [[300], [330]]);
    assert.equal(settled, true);
    assert.ok(h.world.rows.some((r) => r.pid === 999));
  } finally { h.done(); }
});

test('cancel: a spared member stays and is named in .ctl; settled does not wait for it', async () => {
  const rows = [...machine(), row(400, 300, 'postgres.exe', T0 + 20)];
  const h = harness({ rows, members: [300, 400] });
  try {
    h.rc.start(); h.ask();
    await h.fire();
    await h.fire().catch(() => {});
    const c = ctl(h.dir, 'a1');
    assert.deepEqual(c.spared, [{ pid: 400, name: 'postgres.exe', why: 'database', start: T0 + 20 }]);
    assert.ok(h.world.rows.some((r) => r.pid === 400));
    assert.deepEqual(h.world.calls.flat(), [300]);
    // registered only after the cancel was accepted: a settled() that never resolves while the spared member runs fails here
    let settled = false;
    h.rc.settled().then(() => { settled = true; });
    await flush();
    assert.equal(settled, true, 'settled does not wait for a spared member');
  } finally { h.done(); }
});

test('cancel before the command starts: nothing starts, nothing to wait for, answered cancelling', async () => {
  const h = harness();
  try {
    h.rc.start();
    assert.equal(h.rc.checkBeforeSpawn(), false);
    h.ask();
    assert.equal(h.rc.checkBeforeSpawn(), true);
    assert.equal(h.rc.cancelled, true); assert.equal(h.rc.quiet, true);
    assert.equal(ctl(h.dir, 'a1').state, 'cancelling'); assert.equal(ctl(h.dir, 'a1').req, T0 + 1000);
    await h.rc.settled();
    assert.equal(h.world.calls.length, 0); assert.equal(h.world.reads, 0);
    assert.equal(h.timers.length, 0);
    assert.equal(CANCEL_EXIT, 79);
  } finally { h.done(); }
});

test('cancel twice and stale requests: an answered `at` and a request older than the lease are ignored', async () => {
  const h = harness();
  try {
    h.rc.start();
    writeFileSync(cancelFile(h.dir, 'a1'), JSON.stringify({ at: T0 - 5000, by: 'operator' }));
    await h.fire();
    assert.equal(h.rc.cancelled, false, 'older than the lease start');
    writeFileSync(cancelFile(h.dir, 'a1'), '{broken');
    await h.fire();
    assert.equal(h.rc.cancelled, false, 'a broken file counts as absent');
    h.ask();
    await h.fire();
    assert.equal(h.rc.cancelled, true);
    const n = h.world.calls.length;
    h.ask(); h.ask(T0 + 2000); // the same request again, and a newer one
    assert.equal(h.rc.checkBeforeSpawn(), true);
    assert.equal(h.timers.length, 0);
    assert.equal(ctl(h.dir, 'a1').req, T0 + 1000);
    assert.equal(h.world.calls.length, n, 'no second cancel run');
  } finally { h.done(); }
});

test('cancel refused: no job object, other OS, no reading of the processes; nothing is ended', async () => {
  for (const [name, opts, code] of [
    ['no helper', { noHelper: true }, WHY.noJob],
    ['no job name', { noJob: true }, WHY.noJob],
    ['not windows', { platform: 'linux' }, WHY.notWindows],
    ['no member list and no helper reading', { queryFails: true }, WHY.noReading],
    ['no table', { noTable: true }, null],
  ]) {
    const h = harness(opts);
    try {
      h.rc.start(); h.ask();
      await h.fire();
      const c = ctl(h.dir, 'a1');
      if (code) {
        assert.equal(c.state, 'refused', name); assert.equal(c.req, T0 + 1000, name);
        assert.equal(h.rc.cancelled, false, name);
        if (code !== WHY.noReading) assert.equal(c.why.cancel, code, name);
        assert.ok(whySentence(code), name);
      }
      assert.equal(h.world.calls.length, 0, name);
    } finally { h.done(); }
  }
});

test('cancel: a helper that cannot end anything leaves the lease held and keeps trying every 2 s', async () => {
  const h = harness({ endNull: true });
  try {
    h.rc.start(); h.ask();
    let settled = false;
    await h.fire();
    h.rc.settled().then(() => { settled = true; });
    await flush();
    assert.equal(settled, false);
    assert.equal(h.timers[0].ms, 2000);
    assert.deepEqual(ctl(h.dir, 'a1').left.map((l) => l.pid), [300, 305, 310, 320]);
  } finally { h.done(); }
});

test('cancel without the helper (it died during the cancel): the last known members and their children are used, no job check', async () => {
  const dir = tmp();
  try {
    const calls = [];
    let reads = 0;
    const timers = [];
    const rc = createRunControl({
      dir, id: 'b2', startedAt: T0, helper: { pid: HELPER, jobQuery: async () => { reads += 1; return reads <= 2 ? { ok: true, pids: [300] } : null; } },
      job: { name: 'Local\\ac-x' }, platform: 'win32', wrapperPid: WRAPPER,
      snapshot: async () => machine(),
      endProcesses: async (list) => { calls.push(list); return list.map((e) => ({ pid: e.pid, result: 'failed' })); },
      now: () => T0 + 5000, setTimer: (fn) => { const t = { fn }; timers.push(t); return t; }, clearTimer: () => {}, log: () => {},
    });
    rc.start();
    writeFileSync(cancelFile(dir, 'b2'), JSON.stringify({ at: T0 + 1, by: 'operator' }));
    timers.shift().fn(); await flush();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].map((e) => [e.pid, e.job]), [[300, 'Local\\ac-x']], 'the job reading names only the shell');
    for (const later of calls.slice(1)) {
      assert.deepEqual(later.map((e) => e.pid), [300, 305, 310, 320], 'its children are found in the table');
      assert.ok(later.every((e) => e.job === undefined), 'no job name without the helper');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('slow: setSlow once per change, written into .ctl; goes back to normal before a cancel is carried out', async () => {
  const h = harness();
  try {
    h.rc.start();
    await h.fire(); assert.deepEqual(h.slowCalls, []);
    writeFileSync(slowFile(h.dir, 'a1'), JSON.stringify({ at: T0 + 1, by: 'operator' }));
    await h.fire(); await h.fire(); await h.fire();
    assert.deepEqual(h.slowCalls, [true]); assert.equal(ctl(h.dir, 'a1').slow, true);
    rmSync(slowFile(h.dir, 'a1'));
    await h.fire(); await h.fire();
    assert.deepEqual(h.slowCalls, [true, false]); assert.equal(ctl(h.dir, 'a1').slow, false);
    writeFileSync(slowFile(h.dir, 'a1'), '{}');
    await h.fire();
    assert.equal(ctl(h.dir, 'a1').slow, true);
    h.ask();
    await h.fire();
    assert.deepEqual(h.slowCalls, [true, false, true, false], 'normal speed first');
    assert.equal(ctl(h.dir, 'a1').slow, false);
    assert.equal(h.world.calls.length > 0, true);
  } finally { h.done(); }
});

test('slow: a refusal shows can.slow false with a sentence and is asked again only after the request is withdrawn; no setSlow means can.slow false', async () => {
  const h = harness({ slowFails: [true, true] });
  try {
    h.rc.start();
    writeFileSync(slowFile(h.dir, 'a1'), '{}');
    await h.fire();
    assert.equal(ctl(h.dir, 'a1').slow, false);
    assert.deepEqual(ctl(h.dir, 'a1').can, { cancel: true, slow: false }, 'a refusal: can.slow false');
    assert.equal(ctl(h.dir, 'a1').why.slow, WHY.slowRefused);
    await h.fire();
    assert.deepEqual(h.slowCalls, [true], 'not asked again while the request stands');
    rmSync(slowFile(h.dir, 'a1'));
    await h.fire();
    assert.deepEqual(ctl(h.dir, 'a1').can, { cancel: true, slow: true }, 'withdrawn: it can be asked again');
    writeFileSync(slowFile(h.dir, 'a1'), '{}');
    await h.fire(); assert.equal(ctl(h.dir, 'a1').slow, false, 'second refusal');
    rmSync(slowFile(h.dir, 'a1'));
    await h.fire();
    writeFileSync(slowFile(h.dir, 'a1'), '{}');
    await h.fire(); assert.equal(ctl(h.dir, 'a1').slow, true, 'accepted');
    assert.equal(ctl(h.dir, 'a1').slowCores, 1);
    assert.deepEqual(h.slowCalls, [true, true, true]);
  } finally { h.done(); }
  const g = harness({ noSetSlow: true });
  try { g.rc.start(); assert.deepEqual(ctl(g.dir, 'a1').can, { cancel: true, slow: false }); assert.equal(ctl(g.dir, 'a1').why.slow, WHY.noSlow); } finally { g.done(); }
});

test('childGone without a cancel stops the check; stop frees a waiting settled; the message names the time', async () => {
  const h = harness();
  try {
    h.rc.start();
    h.rc.childGone();
    assert.equal(h.timers.length, 0);
    await h.rc.settled();
  } finally { h.done(); }
  const g = harness();
  try {
    g.rc.start(); g.ask(); g.world.deny.add(300);
    await g.fire();
    let s = false;
    g.rc.settled().then(() => { s = true; });
    await flush(); assert.equal(s, false);
    g.rc.stop(); await flush(); assert.equal(s, true);
  } finally { g.done(); }
  assert.match(cancelMessage(T0), /cancelled by the operator at 20\d\d-/);
  assert.match(cancelMessage('nonsense'), /unknown time/);
});

// ---------------------------------------------------------------- real processes (their own, nothing else)

test('real processes: a shell with a child and a grandchild; the shell ends first, its next step never starts', async () => {
  const dir = tmp();
  const marker = join(dir, 'next-step.txt');
  const grand = join(dir, 'grand.cjs'); const kid = join(dir, 'kid.cjs'); const shell = join(dir, 'shell.cjs');
  writeFileSync(grand, 'setInterval(() => {}, 1000);');
  writeFileSync(kid, `const { spawn } = require('child_process');
const g = spawn(process.execPath, [${JSON.stringify(grand)}], { stdio: 'ignore', windowsHide: true });
g.on('spawn', () => console.log('up'));
setInterval(() => {}, 1000);`);
  writeFileSync(shell, `const { spawn } = require('child_process'); const fs = require('fs');
const c = spawn(process.execPath, [${JSON.stringify(kid)}], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
c.stdout.on('data', () => console.log('ready'));
c.on('exit', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'the next step started'); process.exit(0); });
setInterval(() => {}, 1000);`);
  const sh = spawn(process.execPath, [shell], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const ours = new Set([sh.pid]); // pids this test may end: the ones it started, found below it
  try {
    await new Promise((resolve, reject) => { sh.stdout.once('data', resolve); sh.on('error', reject); sh.on('exit', () => reject(new Error('shell exited early'))); });
    const members = new Set();
    const snap = async () => processSnapshot();
    const below = (rows) => {
      const out = new Set([sh.pid]);
      for (let grew = true; grew;) { grew = false; for (const r of rows) if (!out.has(r.pid) && out.has(r.ppid) && r.creationTime >= (rows.find((p) => p.pid === r.ppid)?.creationTime ?? 0)) { out.add(r.pid); grew = true; } }
      return out;
    };
    const timers = [];
    const calls = [];
    const rc = createRunControl({
      dir, id: 'r1', startedAt: 0, helper: { pid: 0, jobQuery: async () => {
        const rows = await snap();
        for (const p of below(rows)) { members.add(p); ours.add(p); }
        return { ok: true, pids: [...members].filter((p) => rows.some((r) => r.pid === p)) };
      } },
      job: { name: 'Local\\ac-real' }, platform: 'win32', wrapperPid: process.pid, snapshot: snap,
      endProcesses: async (list) => list.map((e) => {
        calls.push(e.pid);
        if (!ours.has(e.pid)) return { pid: e.pid, result: 'refused' };
        try { process.kill(e.pid); return { pid: e.pid, result: 'ended' }; } catch { return { pid: e.pid, result: 'gone' }; }
      }),
      now: () => Date.now(), setTimer: (fn) => { const t = { fn }; timers.push(t); return t; }, clearTimer: () => {}, log: () => {},
    });
    rc.start();
    writeFileSync(cancelFile(dir, 'r1'), JSON.stringify({ at: Date.now(), by: 'operator' }));
    timers.shift().fn();
    await rc.settled();
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(existsSync(marker), false, 'the shell was ended before it could start its next step');
    assert.equal(calls[0], sh.pid, 'the shell is the first target');
    assert.ok(members.size >= 3, 'shell, child and grandchild were all members');
    const after = await snap();
    for (const p of members) assert.equal(after.some((r) => r.pid === p), false, `process ${p} is gone`);
    assert.equal(ctl(dir, 'r1').state, 'cancelling');
  } finally {
    for (const p of ours) { try { process.kill(p); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- finding 1: nothing to end, and a wait that always resolves

test('cancel with nothing it may end (only shared services, or no start time) is refused with a sentence; the job stays controllable', async () => {
  const cases = [
    ['a database server only', [...machine(), row(400, 300, 'postgres.exe', T0 + 20)], [400]],
    ['a member without a start time', [...machine(), { pid: 401, ppid: 300, name: 'node.exe', exe: '', cmd: 'node', creationTime: null }], [401]],
  ];
  for (const [name, rows, members] of cases) {
    const h = harness({ rows, members });
    try {
      h.rc.start(); h.ask();
      await h.fire();
      assert.equal(h.rc.cancelled, false, name);
      assert.equal(h.rc.quiet, false, name);
      const c = ctl(h.dir, 'a1');
      assert.equal(c.state, 'refused', name); assert.equal(c.req, T0 + 1000, name);
      assert.equal(c.refusal, WHY.nothingToEnd, name);
      assert.ok(whySentence(WHY.nothingToEnd), name);
      assert.deepEqual(c.can, { cancel: true, slow: true }, name);
      assert.equal(h.world.calls.length, 0, name);
      assert.equal(h.timers.length, 1, `${name}: the check goes on`);
      let s = false; h.rc.settled().then(() => { s = true; }); await flush();
      assert.equal(s, true, `${name}: nothing to wait for`);
    } finally { h.done(); }
  }
});

test('cancel: settled() resolves also when the last process went before the command exit was reported, and the wait timer keeps the process alive', async () => {
  const h = harness();
  try {
    h.rc.start(); h.ask();
    await h.fire(); // ends everything; the pass after it finds nothing
    h.rc.childGone(); // the exit event comes only now
    let s = false; h.rc.settled().then(() => { s = true; }); await flush();
    assert.equal(s, true);
  } finally { h.done(); }
  const g = harness();
  try {
    g.rc.start(); g.ask(); g.world.deny.add(300);
    await g.fire();
    assert.equal(g.timers.length, 1);
    assert.equal(g.timers[0].ref, true, 'a cancelling wrapper has no other work: its timer must not be unref-ed');
  } finally { g.done(); }
});

// ---------------------------------------------------------------- finding 2: a refusal removes the request

test('a refused cancel removes its request file, so the next click is a new request that is tried again', async () => {
  const h = harness({ queryFails: true });
  try {
    h.rc.start(); h.ask();
    await h.fire();
    assert.equal(ctl(h.dir, 'a1').state, 'refused');
    assert.equal(existsSync(cancelFile(h.dir, 'a1')), false);
  } finally { h.done(); }
  const g = harness({ rows: [...machine(), row(400, 300, 'postgres.exe', T0 + 20)], members: [400] });
  try {
    g.rc.start(); g.ask();
    await g.fire();
    assert.equal(ctl(g.dir, 'a1').state, 'refused');
    assert.equal(existsSync(cancelFile(g.dir, 'a1')), false, 'also the refusal after the first reading');
    g.ask(T0 + 2000); // the operator clicks again
    await g.fire();
    assert.equal(ctl(g.dir, 'a1').req, T0 + 2000, 'answered again');
  } finally { g.done(); }
});

// ---------------------------------------------------------------- finding 3: .ctl catches up after a failed write

test('a failed .ctl write is made good at the next check; a limited job shows its slow state', async () => {
  const h = harness();
  try {
    mkdirSync(ctlFile(h.dir, 'a1')); // the target cannot be replaced: every write fails
    h.rc.start();
    writeFileSync(slowFile(h.dir, 'a1'), '{}');
    await h.fire(); // the cap is applied, its answer cannot be written
    assert.deepEqual(h.slowCalls, [true]);
    rmSync(ctlFile(h.dir, 'a1'), { recursive: true, force: true }); // the reader lets go
    await h.fire(); // nothing changed in the control itself: the next check still writes what was missed
    const c = ctl(h.dir, 'a1');
    assert.equal(c.slow, true, 'the page can offer normal speed');
    assert.deepEqual(h.slowCalls, [true], 'the cap was not applied twice');
  } finally { h.done(); }
});

// ---------------------------------------------------------------- finding 4: the wait has an upper bound

test('cancel: processes it cannot end are waited for at most the limit (10 minutes), then settled() resolves and .ctl reports what is left', async () => {
  assert.equal(CANCEL_WAIT_MAX_MS, 10 * 60_000);
  let t = T0 + 5000;
  const h = harness({ now: () => t });
  try {
    h.rc.start(); h.ask();
    h.world.deny.add(320);
    await h.fire();
    let s = false; h.rc.settled().then(() => { s = true; });
    await flush(); assert.equal(s, false, 'inside the limit it keeps waiting');
    t += CANCEL_WAIT_MAX_MS - 10_000;
    await h.fire(); await flush(); assert.equal(s, false);
    t += 20_000;
    await h.fire(); await flush();
    assert.equal(s, true, 'past the limit it resolves');
    assert.equal(h.rc.gaveUp, true);
    assert.deepEqual(ctl(h.dir, 'a1').left, [{ pid: 320, name: 'node.exe' }]);
    assert.equal(h.timers.length, 0, 'no more passes');
    let again = false; h.rc.settled().then(() => { again = true; }); await flush();
    assert.equal(again, true, 'a later settled() resolves at once');
  } finally { h.done(); }
  // a table that cannot be read counts the same
  let u = T0 + 5000;
  const g = harness({ now: () => u, endNull: true });
  try {
    g.rc.start(); g.ask();
    await g.fire();
    u += CANCEL_WAIT_MAX_MS + 1;
    let s = false; g.rc.settled().then(() => { s = true; });
    await g.fire(); await flush();
    assert.equal(s, true);
  } finally { g.done(); }
});

// ---------------------------------------------------------------- finding 6: a remembered pid counts only with the start time it had

test('cancel without the helper: a remembered pid that was reused (another start time) is left alone, with everything below it', async () => {
  const dir = tmp();
  try {
    const calls = [];
    let reads = 0;
    let rows = machine();
    const timers = [];
    const rc = createRunControl({
      dir, id: 'c3', startedAt: T0, helper: { pid: HELPER, jobQuery: async () => { reads += 1; return reads <= 2 ? { ok: true, pids: [300] } : null; } },
      job: { name: 'Local\\ac-x' }, platform: 'win32', wrapperPid: WRAPPER,
      snapshot: async () => rows.map((r) => ({ ...r })),
      endProcesses: async (list) => { calls.push(list); return list.map((e) => ({ pid: e.pid, result: 'failed' })); },
      now: () => T0 + 5000, setTimer: (fn) => { const t = { fn }; timers.push(t); return t; }, clearTimer: () => {}, log: () => {},
    });
    rc.start();
    writeFileSync(cancelFile(dir, 'c3'), JSON.stringify({ at: T0 + 1, by: 'operator' }));
    timers.shift().fn(); await flush();
    const before = calls.length;
    assert.ok(before >= 1);
    // the helper is gone; the shell ended and its number went to a stranger that has a child of its own
    rows = [...machine().filter((r) => ![300, 305, 310, 320].includes(r.pid)), row(300, WRAPPER, 'stranger.exe', T0 + 999), row(301, 300, 'child.exe', T0 + 1000)];
    timers.shift().fn(); await flush();
    for (const list of calls.slice(before)) assert.deepEqual(list.filter((e) => e.pid === 300 || e.pid === 301), [], 'the stranger and its child are not touched');
    assert.equal(calls.slice(before).flat().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cancel without the helper and no remembered start times (the helper was already gone at the first reading): the cancel is not carried out on a guess', async () => {
  const dir = tmp();
  try {
    const calls = [];
    const timers = [];
    let reads = 0;
    const rc = createRunControl({
      dir, id: 'd4', startedAt: T0, helper: { pid: HELPER, jobQuery: async () => { reads += 1; return reads === 1 ? { ok: true, pids: [300] } : null; } },
      job: { name: 'Local\\ac-x' }, platform: 'win32', wrapperPid: WRAPPER,
      snapshot: async () => machine(),
      endProcesses: async (list) => { calls.push(list); return list.map((e) => ({ pid: e.pid, result: 'ended' })); },
      now: () => T0 + 5000, setTimer: (fn) => { const t = { fn }; timers.push(t); return t; }, clearTimer: () => {}, log: () => {},
    });
    rc.start();
    writeFileSync(cancelFile(dir, 'd4'), JSON.stringify({ at: T0 + 1, by: 'operator' })); // the probe read (reads 1) is the only good one
    timers.shift().fn(); await flush();
    assert.equal(calls.length, 0, 'no start time was ever seen for the remembered pid');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- a slow pass: one ref-ed timer at all times

test('cancel: while a slow pass runs there is always exactly one timer and it keeps the process alive', async () => {
  const h = harness();
  try {
    h.rc.start(); h.ask();
    let open; h.world.gate = new Promise((r) => { open = r; });
    const first = h.fire(); // accepts the cancel; the first pass hangs in the table read
    await flush();
    assert.equal(h.rc.cancelled, true);
    assert.equal(h.timers.length, 1, 'one timer during the first pass');
    assert.equal(h.timers[0].ref, true, 'ref-ed: the helper handles are not');
    await h.fire(); // the 2 s timer fires while the pass is still going
    assert.equal(h.timers.length, 1, 'still exactly one');
    assert.equal(h.timers[0].ref, true);
    open(); h.world.gate = null;
    await first; await flush();
    assert.ok(h.timers.length <= 1);
  } finally { h.done(); }
});

// ---------------------------------------------------------------- the spared programs, read again right before the record

test('sparedStillRunning: one fresh reading keeps only spared programs with the same pid and start time', async () => {
  const rows = [...machine(), row(400, 300, 'postgres.exe', T0 + 20), row(401, 300, 'redis-server.exe', T0 + 21), row(402, 300, 'mysqld.exe', T0 + 22)];
  const h = harness({ rows, members: [300, 400, 401, 402] });
  try {
    h.rc.start(); h.ask();
    await h.fire(); await h.fire().catch(() => {});
    assert.deepEqual(ctl(h.dir, 'a1').spared.map((x) => x.pid), [400, 401, 402]);
    h.world.rows = h.world.rows.filter((r) => r.pid !== 400); // ended by itself after the last pass
    h.world.rows = h.world.rows.map((r) => (r.pid === 401 ? { ...r, creationTime: T0 + 999 } : r)); // the pid was reused
    const before = h.world.reads;
    const still = await h.rc.sparedStillRunning();
    assert.deepEqual(still.map((x) => x.pid), [402]);
    assert.equal(h.world.reads, before + 1, 'exactly one reading, no cache, no retry');
  } finally { h.done(); }
});

test('sparedStillRunning: a failed or missing reading gives null and never throws; nothing spared reads nothing', async () => {
  const h = harness({ rows: [...machine(), row(400, 300, 'postgres.exe', T0 + 20)], members: [300, 400] });
  try {
    h.rc.start(); h.ask();
    await h.fire(); await h.fire().catch(() => {});
    h.world.rows = null; // the fake table now fails
    h.world.gate = Promise.reject(new Error('table broke')); h.world.gate.catch(() => {});
    assert.equal(await h.rc.sparedStillRunning(), null);
    h.world.gate = null; h.world.rows = h.world.rows ?? [];
  } finally { h.done(); }
  const h2 = harness({ noTable: true, rows: [...machine(), row(400, 300, 'postgres.exe', T0 + 20)], members: [300, 400] });
  try {
    h2.rc.start();
    const before = h2.world.reads;
    assert.deepEqual(await h2.rc.sparedStillRunning(), [], 'before any cancel nothing is spared');
    assert.equal(h2.world.reads, before, 'and no reading is taken');
  } finally { h2.done(); }
});

test('isNameableSpared: the Windows console helper is never named; other names are', () => {
  for (const n of ['conhost.exe', 'ConHost.EXE', ' conhost ']) assert.equal(isNameableSpared(n), false, n);
  for (const n of ['postgres.exe', 'node.exe', 'conhost-helper.exe']) assert.equal(isNameableSpared(n), true, n);
  assert.equal(isNameableSpared(''), false); assert.equal(isNameableSpared(7), false);
});
