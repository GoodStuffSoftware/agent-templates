// The ledger and a graphics-card job's side file `lease-<id>.gpu` (scripts/lib/gpu-side.mjs, scripts/lib/gpu-thaw.mjs):
// paused time is not running time in any limit or estimate, a pause shows in status, and processes a dead wrapper left frozen
// are resumed. Temporary ledger folder, fake clock, pretend resume; the one live Windows case freezes a counter this file starts.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, utimesSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  resourceStatus, formatResourceStatus, sweepLedger, readState, makeCtx, headShadow,
} from '../scripts/ci-budget.mjs';
import { stuckOf, appendUsage, usageFile, readUse } from '../scripts/lib/live-capacity.mjs';
import { runningMs, gpuView, gpuOf, gpuEntries } from '../scripts/lib/gpu-side.mjs';
import { thawPass, resumeSync, THAW_GIVE_UP_MS } from '../scripts/lib/gpu-thaw.mjs';
import { ensureHelper, snapOnce, suspendProcessesOnce, resetHelperState } from '../scripts/lib/win-proc.mjs';
import { makeWorld, baseRules, T0 } from './resource-queue-world.mjs';

const MIN = 60_000;
const HOUR = 3600_000;
const id16 = (n) => (0x1000 + n).toString(16); // lease ids are hex; built at run time
const world = (over = {}) => makeWorld({ live: true, ...over });
const sideFile = (w, id) => join(w.dir, `lease-${id}.gpu`);
/** Write a side file as the run command would, "written now" unless `at` says otherwise. */
const writeSide = (w, id, o = {}) => writeFileSync(sideFile(w, id), JSON.stringify({
  v: 1, at: w.t, pid: 7001, phase: 'running', program: 'testgame', pausedMs: 0, memMb: 100, entries: [], ...o,
}));
const holder = (w, label, res = 'box') => resourceStatus({ ...w.opts }).resources.find((r) => r.name === res).holders.find((h) => h.label === label);

/** A pretend resume that records its calls and whether the admit lock was held at the time. */
function fakeResume(w, result = 'resumed') {
  const f = { calls: [], underLock: [] };
  f.resume = (entries) => {
    f.calls.push(entries.map((e) => e.pid));
    f.underLock.push(existsSync(join(w.dir, 'admit.lock')));
    return entries.map((e) => ({ pid: e.pid, result: typeof result === 'function' ? result(e) : result }));
  };
  return f;
}

// ---------------------------------------------------------------- the helper and the side file

test('runningMs: a job never paused gets exactly held; paused time is taken off; never negative', () => {
  const now = T0 + 100_000;
  assert.equal(runningMs({ startedAt: T0 }, now), 100_000);
  assert.equal(runningMs({ startedAt: T0, pausedMs: 0 }, now), 100_000);
  assert.equal(runningMs({ startedAt: T0, pausedMs: 30_000 }, now), 70_000);
  assert.equal(runningMs({ startedAt: T0, pausedMs: 900_000 }, now), 0);
  assert.equal(runningMs({ startedAt: T0, pausedMs: 'x' }, now), 100_000);
});

test('gpuView: a fresh paused file adds the running pause; an old file counts as not paused; broken input is null', () => {
  const now = T0;
  assert.equal(gpuView(null, now), null);
  const fresh = gpuView({ at: now - 10_000, phase: 'paused', pausedMs: 50_000, pausedSince: now - 60_000, program: 'testgame' }, now);
  assert.equal(fresh.phase, 'paused'); assert.equal(fresh.pausedMs, 60_000);
  const old = gpuView({ at: now - 6 * MIN, phase: 'paused', pausedMs: 50_000 }, now);
  assert.equal(old.phase, 'running'); assert.equal(old.pausedMs, 50_000);
  assert.deepEqual(gpuEntries({ entries: [{ pid: 5, start: 1 }, { pid: 'x', start: 1 }, { pid: 6 }, null] }), [{ pid: 5, start: 1 }]);
  const w = world();
  try {
    assert.equal(gpuOf(w.dir, id16(1), now), null, 'missing');
    writeFileSync(join(w.dir, `lease-${id16(2)}.gpu`), '{not json');
    assert.equal(gpuOf(w.dir, id16(2), now), null, 'broken');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- time limits

test('hold limit: paused time is not counted; a never-paused job gets the same flag as before', async () => {
  const w = world();
  try {
    const a = await w.acq({ box: 2, label: 'paused job', limits: { maxHoldMs: 60 * MIN }, pid: process.pid });
    const b = await w.acq({ box: 2, label: 'plain job', limits: { maxHoldMs: 60 * MIN }, pid: process.pid });
    const c = await w.acq({ box: 2, label: 'zero job', limits: { maxHoldMs: 60 * MIN }, pid: process.pid });
    w.t += 90 * MIN;
    writeSide(w, a.id, { pausedMs: 40 * MIN });
    writeSide(w, c.id, { pausedMs: 0 });
    assert.equal(holder(w, 'paused job').overTime, null, '90 min held, 40 paused: 50 min running');
    assert.equal(holder(w, 'plain job').overTime.heldMs, 90 * MIN);
    assert.deepEqual(holder(w, 'zero job').overTime, holder(w, 'plain job').overTime, 'a zero pause changes nothing');
    w.t += 20 * MIN;
    writeSide(w, a.id, { pausedMs: 40 * MIN });
    assert.equal(holder(w, 'paused job').overTime.heldMs, 70 * MIN, 'the figure is running time');
    for (const l of [a, b, c]) l.release();
  } finally { w.done(); }
});

test('hold limit derived from history: the figure compared with it is running time', async () => {
  const w = world();
  try {
    const first = await w.acq({ box: 2, label: 'server job', cls: 'node-test-full', limits: { maxHoldMs: 12 * MIN }, pid: process.pid });
    const rec = w.leases().find((l) => l.id === first.id);
    [46, 50, 52, 55, 57, 57, 57, 57, 57, 57].forEach((d, i) => appendUsage(w.dir, { ts: 1000 + i, key: rec.ukey, key2: rec.key2, cls: rec.cls, cpuP90: 0.1, ramMaxMb: 100, n: 5, durMs: d * MIN }));
    first.release();
    const a = await w.acq({ box: 2, label: 'server job', cls: 'node-test-full', limits: { maxHoldMs: 12 * MIN }, pid: process.pid });
    w.t += 100 * MIN; // limit from history is 85.5 min
    assert.equal(holder(w, 'server job').overTime.limitSource, 'history', 'unpaused: over');
    writeSide(w, a.id, { pausedMs: 30 * MIN });
    assert.equal(holder(w, 'server job').overTime, null, '70 min running: inside the limit');
    a.release();
  } finally { w.done(); }
});

test('live-holder ceiling: a pause does not bring the 4 h ceiling closer', async () => {
  const w = world();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000, idleMs: 30_000 }, monitored: true, label: 'A', pid: 811 });
    w.t += 4 * HOUR + 1000;
    a.recordActivity(w.t, w.t);
    writeSide(w, a.id, { pausedMs: 2 * HOUR });
    assert.equal(sweepLedger({ ...w.opts }).length, 0, '2 h paused: only 2 h running, kept');
    assert.equal(w.clears().length, 0);
    rmSync(sideFile(w, a.id));
    a.recordActivity(w.t, w.t);
    assert.equal(sweepLedger({ ...w.opts }).length, 1, 'the same job never paused: released');
    assert.equal(w.clears()[0].rule, 'live-holder-ceiling');
    a.release();
  } finally { w.done(); }
});

test('idle: a job paused now is never idle (idleMs 0); the same job unpaused is flagged idle', async () => {
  const w = world();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { idleMs: 30_000, minHoldMs: 0 }, monitored: true, label: 'A' });
    w.t += 5 * MIN;
    a.recordActivity(w.t, T0, { n: 14, size: 7, shells: 2, links: 3, cpuMs: 12, dtMs: 30_000, pct: 0.04, kids: 0, ports: [], why: null });
    const h = () => holder(w, 'A', 'app-e2e');
    assert.ok(h().idleFlag, 'positive control: idle without a pause');
    writeSide(w, a.id, { phase: 'paused', pausedSince: w.t - MIN, pausedMs: 0 });
    assert.equal(h().idleFlag, null);
    assert.equal(h().idleMs, 0);
    a.release();
  } finally { w.done(); }
});

test('stuckOf: paused time comes off the held time only; paused now is not stuck and quiet 0', () => {
  const rule = { quietMs: 120_000, defaultHoldMs: 240_000 };
  const now = T0 + 4 * HOUR;
  const prog = (lastAt) => ({ at: now - 10_000, n: 9, lastAt, sig: { cpu: 0, io: 0, spawn: 0, out: 0 }, cpuMs: 5000, ioBytes: 70_000, outBytes: 0 });
  const args = (o = {}) => ({ prog: prog(now - 300_000), startedAt: T0, maxHoldMs: null, rule, now, ...o });
  assert.equal(stuckOf(args()).stuck, true, 'control');
  // paused 3 h early, hangs now: quiet 5 min is seen at once, not 3 h late
  const early = stuckOf(args({ pausedMs: 3 * HOUR }));
  assert.equal(early.quietMs, 300_000);
  assert.equal(early.heldMs, HOUR);
  assert.equal(early.stuck, true);
  // a job whose pause leaves it under the expected hold is not stuck
  assert.equal(stuckOf(args({ pausedMs: 4 * HOUR - 100_000 })).stuck, false);
  // paused now: not stuck, quiet 0
  const now0 = stuckOf(args({ pausedMs: HOUR, pausedNow: true }));
  assert.equal(now0.stuck, false); assert.equal(now0.quietMs, 0);
});

test('the reserve plan: the expected end of a holder moves back by its paused time', async () => {
  const w = world();
  try {
    const a = await w.acq({ box: 4, label: 'planned', limits: { maxHoldMs: 10 * MIN }, pid: process.pid });
    const shadow = () => {
      const ctx = makeCtx({ ...w.opts });
      const st = readState(ctx, { reclaim: false });
      return headShadow(ctx, st, w.t, { box: 0, cpu: null, ram: 0 }, { box: 1, cpu: 1, ram: 0 }, () => 0).shadowAt;
    };
    const plain = shadow();
    writeSide(w, a.id, { pausedMs: 7 * MIN });
    assert.equal(shadow(), plain + 7 * MIN);
    a.release();
  } finally { w.done(); }
});

test('ends.jsonl: a release and a sweep clear record running time; a never-paused job records the full time', async () => {
  const w = world();
  try {
    const ends = () => readFileSync(join(w.dir, 'ends.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const a = await w.acq({ box: 1, label: 'rel paused', pid: process.pid });
    const b = await w.acq({ box: 1, label: 'rel plain', pid: process.pid });
    const c = await w.acq({ box: 1, label: 'swept', pid: 7777 });
    w.t += 100_000;
    writeSide(w, a.id, { pausedMs: 30_000 });
    writeSide(w, c.id, { pausedMs: 20_000 });
    a.release(); b.release();
    w.dead.add(7777);
    sweepLedger({ ...w.opts, thaw: { resume: () => [] } });
    const row = (label) => ends().find((r) => r.label === label);
    assert.equal(row('rel paused').durMs, 70_000);
    assert.equal(row('rel plain').durMs, 100_000);
    assert.equal(row('swept').durMs, 80_000);
  } finally { w.done(); }
});

test('usage row: the duration leaves the pause out; a tick while paused adds no reading', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const WRAPPER = 9100; const CHILD = 9101;
    let cpuMs = 0;
    const proc = (pid, ppid, name, ct, extra = {}) => ({ pid, ppid, name, exe: `C:\\fake\\${name}`, cmd: name, creationTime: ct, memMb: 100, ...extra });
    const reapSeams = { table: () => [proc(WRAPPER, 1, 'node.exe', 1000), proc(CHILD, WRAPPER, 'worker.exe', 2000, { memMb: 300, cpuMs })], kill: () => ({ ok: true }) };
    const a = await w.acq({ box: 4, label: 'recorded job 3', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams });
    const pump = () => { w.t += 25_000; cpuMs += 37_500; a.track(); };
    a.track();
    pump(); pump(); pump();
    assert.equal(readUse(w.dir, a.id).n, 3);
    writeSide(w, a.id, { phase: 'paused', pausedSince: w.t, pausedMs: 0 });
    pump();
    assert.equal(readUse(w.dir, a.id).n, 3, 'the paused tick is not a measure');
    writeSide(w, a.id, { phase: 'running', pausedMs: 25_000 });
    pump();
    a.release();
    const rows = readFileSync(usageFile(w.dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].durMs, 100_000 - 25_000 + 25_000, 'five 25 s ticks, minus the 25 s pause, as running time');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- the sweep keeps the side file

/** A lease whose wrapper is dead, with a side file naming one frozen process. */
async function deadWrapper(w, o = {}) {
  const a = await w.acq({ box: 1, label: 'gpu job', pid: 7001 });
  writeSide(w, a.id, { phase: 'paused', pausedSince: w.t, entries: o.entries ?? [{ pid: 7002, start: 55 }] });
  w.dead.add(7001);
  return a;
}

test('a full sweep of a dead wrapper: the frozen process is resumed once, outside the admit lock, and the file goes', async () => {
  const w = world();
  try {
    const f = fakeResume(w);
    const a = await deadWrapper(w);
    const cleared = sweepLedger({ ...w.opts, thaw: { resume: f.resume } });
    assert.equal(cleared.length, 1);
    assert.deepEqual(f.calls, [[7002]]);
    assert.deepEqual(f.underLock, [false]);
    assert.equal(existsSync(sideFile(w, a.id)), false);
    assert.ok(w.lines.some((l) => /resumed 1 frozen process/.test(l)), 'one log line');
    sweepLedger({ ...w.opts, thaw: { resume: f.resume } });
    assert.equal(f.calls.length, 1, 'nothing left: no second call');
  } finally { w.done(); }
});

test('a full sweep keeps the side file while it has entries (resume failed) and drops it when it has none', async () => {
  const w = world();
  try {
    const fail = fakeResume(w, 'failed');
    const a = await deadWrapper(w);
    sweepLedger({ ...w.opts, thaw: { resume: fail.resume } });
    assert.equal(existsSync(sideFile(w, a.id)), true, 'kept for the next pass');
    assert.deepEqual(gpuEntries(JSON.parse(readFileSync(sideFile(w, a.id), 'utf8'))), [{ pid: 7002, start: 55 }]);
    const b = await deadWrapper(w, { entries: [] });
    const none = fakeResume(w);
    sweepLedger({ ...w.opts, thaw: { resume: none.resume } });
    assert.equal(existsSync(sideFile(w, b.id)), false, 'no entries: removed with the lease');
    assert.deepEqual(none.calls, [[7002]], 'only the first job had a process to resume');
  } finally { w.done(); }
});

test('a cheap sweep drops the lease and leaves the file; a later full sweep thaws', async () => {
  const w = world();
  try {
    const f = fakeResume(w);
    const a = await deadWrapper(w);
    const st = readState(makeCtx({ ...w.opts }), { reclaim: true, cheap: true });
    assert.equal(st.reclaimed.length, 1);
    assert.equal(w.leases().length, 0);
    assert.equal(existsSync(sideFile(w, a.id)), true);
    assert.equal(f.calls.length, 0);
    sweepLedger({ ...w.opts, thaw: { resume: f.resume } });
    assert.deepEqual(f.calls, [[7002]]);
    assert.equal(existsSync(sideFile(w, a.id)), false);
  } finally { w.done(); }
});

test('the reaper off or on warn does not stop the thaw', async () => {
  for (const policy of ['off', 'warn']) {
    const w = world();
    try {
      const f = fakeResume(w);
      const a = await deadWrapper(w);
      sweepLedger({ ...w.opts, reap: { policy }, thaw: { resume: f.resume } });
      assert.deepEqual(f.calls, [[7002]], policy);
      assert.equal(existsSync(sideFile(w, a.id)), false, policy);
    } finally { w.done(); }
  }
});

test('a plain status thaws too, outside the lock; sweep:false does not; no side file means no process call', async () => {
  const w = world();
  try {
    const f = fakeResume(w);
    const a = await deadWrapper(w);
    resourceStatus({ ...w.opts, sweep: false, thaw: { resume: f.resume } });
    assert.equal(f.calls.length, 0, 'no sweep, no thaw');
    resourceStatus({ ...w.opts, thaw: { resume: f.resume } });
    assert.deepEqual(f.calls, [[7002]]);
    assert.deepEqual(f.underLock, [false]);
    assert.equal(existsSync(sideFile(w, a.id)), false);
    const idle = fakeResume(w);
    resourceStatus({ ...w.opts, thaw: { resume: idle.resume } });
    sweepLedger({ ...w.opts, thaw: { resume: idle.resume } });
    assert.equal(idle.calls.length, 0, 'nothing frozen: no process call');
  } finally { w.done(); }
});

test('an orphan side file with no entries goes after five minutes; a fresh one stays', async () => {
  const w = world();
  try {
    const old = id16(31); const fresh = id16(32);
    for (const i of [old, fresh]) writeSide(w, i, { entries: [] });
    const t = (Date.now() - 10 * MIN) / 1000;
    utimesSync(sideFile(w, old), t, t);
    sweepLedger({ ...w.opts, thaw: { resume: () => [] } });
    assert.equal(existsSync(sideFile(w, old)), false);
    assert.equal(existsSync(sideFile(w, fresh)), true);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- the thaw pass

function thawWorld(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-thaw-'));
  const t = { now: T0, dead: new Set([7001]), lines: [], dir };
  const id = id16(7);
  const file = join(dir, `lease-${id}.gpu`);
  const put = (o = {}) => writeFileSync(file, JSON.stringify({ v: 1, at: t.now, pid: 7001, phase: 'paused', entries: [{ pid: 7002, start: 5 }, { pid: 7003, start: 6 }], ...o }));
  put();
  const pass = (o = {}) => thawPass({ dir, now: () => t.now, isAlive: (p) => !t.dead.has(p), log: (l) => t.lines.push(l), ...o });
  return { t, id, file, put, pass, done: () => rmSync(dir, { recursive: true, force: true }), ...over };
}
const rowsOf = (entries, result) => entries.map((e) => ({ pid: e.pid, result: typeof result === 'function' ? result(e) : result }));

test('thaw: a dead wrapper pid resumes every entry and removes the file; one log line', () => {
  const x = thawWorld();
  try {
    const calls = [];
    const out = x.pass({ resume: (e) => { calls.push(e.map((v) => v.pid)); return rowsOf(e, 'resumed'); } });
    assert.deepEqual(calls, [[7002, 7003]]);
    assert.deepEqual(out.resumed[0].pids, [7002, 7003]);
    assert.equal(existsSync(x.file), false);
    assert.equal(x.t.lines.length, 1);
  } finally { x.done(); }
});

test('thaw: a stale at with a live pid resumes; a running wrapper and a lease still there are left alone', () => {
  const x = thawWorld();
  try {
    const calls = [];
    const resume = (e) => { calls.push(e.length); return rowsOf(e, 'resumed'); };
    x.t.dead.clear(); // the wrapper pid looks alive
    x.pass({ resume });
    assert.equal(calls.length, 0, 'fresh at, live pid: a running wrapper');
    x.t.now += 6 * MIN;
    writeFileSync(join(x.t.dir, `lease-${x.id}.json`), '{}');
    x.pass({ resume });
    assert.equal(calls.length, 0, 'the lease is still there');
    rmSync(join(x.t.dir, `lease-${x.id}.json`));
    x.pass({ resume });
    assert.equal(calls.length, 1, 'stale at, no lease: resumed');
    assert.equal(existsSync(x.file), false);
  } finally { x.done(); }
});

test('thaw: two passes at once resume once', () => {
  const x = thawWorld();
  try {
    let calls = 0;
    const inner = () => x.pass({ selfPid: 4242, resume: () => { calls += 1; return []; } });
    x.pass({ selfPid: 4141, isAlive: (p) => p === 4141, resume: (e) => { calls += 1; inner(); return rowsOf(e, 'resumed'); } });
    assert.equal(calls, 1, 'the second pass saw the first one claim the file');
  } finally { x.done(); }
});

test('thaw: a partly failed resume keeps the rest, the next pass retries, one done is not resumed again', () => {
  const x = thawWorld();
  try {
    x.pass({ resume: (e) => rowsOf(e, (v) => (v.pid === 7002 ? 'resumed' : 'failed')) });
    assert.deepEqual(gpuEntries(JSON.parse(readFileSync(x.file, 'utf8'))).map((e) => e.pid), [7003]);
    const calls = [];
    x.pass({ resume: (e) => { calls.push(e.map((v) => v.pid)); return rowsOf(e, 'gone'); } });
    assert.deepEqual(calls, [[7003]]);
    assert.equal(existsSync(x.file), false);
  } finally { x.done(); }
});

test('thaw: after 24 h a failing resume is dropped with one line naming the pids', () => {
  const x = thawWorld();
  try {
    x.t.now += THAW_GIVE_UP_MS + MIN;
    const out = x.pass({ resume: (e) => rowsOf(e, 'failed') });
    assert.equal(out.dropped.length, 1);
    assert.equal(existsSync(x.file), false);
    assert.equal(x.t.lines.length, 1);
    assert.match(x.t.lines[0], /7002, 7003/);
  } finally { x.done(); }
});

test('thaw: a broken file or an empty list makes no process call and never throws; a dead claimer is claimed again', () => {
  const x = thawWorld();
  try {
    const resume = () => { throw new Error('must not be called'); };
    writeFileSync(x.file, '{broken');
    assert.doesNotThrow(() => x.pass({ resume }));
    x.put({ entries: [] });
    assert.doesNotThrow(() => x.pass({ resume }));
    x.put({ entries: [{ pid: 7002, start: 5 }] });
    rmSync(x.file);
    const claim = join(x.t.dir, `lease-${x.id}.gpu.claim-8888`);
    writeFileSync(claim, JSON.stringify({ v: 1, at: x.t.now, pid: 7001, entries: [{ pid: 7002, start: 5 }] }));
    x.t.dead.add(8888);
    const calls = [];
    x.pass({ resume: (e) => { calls.push(e.length); return rowsOf(e, 'resumed'); } });
    assert.deepEqual(calls, [1]);
    assert.equal(readdirSync(x.t.dir).length, 1, 'only the empty-list file is left (it is no claim of this pass)');
    assert.equal(x.pass({ readdir: () => { throw new Error('gone'); }, resume }).resumed.length, 0);
  } finally { x.done(); }
});

// ---------------------------------------------------------------- status

test('status: the gpu field and the text line for a paused job; missing, broken and old files mean not paused', async () => {
  const w = world();
  try {
    const a = await w.acq({ box: 1, label: 'paused', pid: process.pid });
    const b = await w.acq({ box: 1, label: 'missing', pid: process.pid });
    const c = await w.acq({ box: 1, label: 'broken', pid: process.pid });
    const d = await w.acq({ box: 1, label: 'old', pid: process.pid });
    w.t += 20 * MIN;
    writeSide(w, a.id, { phase: 'paused', pausedSince: w.t - 12 * MIN, pausedMs: 3 * MIN });
    writeFileSync(sideFile(w, c.id), 'not json at all');
    writeSide(w, d.id, { at: w.t - 6 * MIN, phase: 'paused', pausedMs: 4 * MIN });
    const st = resourceStatus({ ...w.opts });
    const h = (label) => st.resources.find((r) => r.name === 'box').holders.find((x) => x.label === label);
    assert.equal(h('paused').gpu.phase, 'paused');
    assert.equal(h('paused').gpu.program, 'testgame');
    assert.equal(h('paused').gpu.pausedMs, 3 * MIN);
    assert.equal(h('paused').gpu.pausedSince, w.t - 12 * MIN);
    assert.equal(h('missing').gpu, null);
    assert.equal(h('broken').gpu, null);
    assert.equal(h('old').gpu.phase, 'running');
    const lines = formatResourceStatus(st).split('\n');
    assert.ok(lines.some((l) => /paused/.test(l) && /Paused: testgame is using the graphics card \(12 min\)/.test(l)));
    assert.equal(lines.filter((l) => /using the graphics card/.test(l)).length, 1, 'only the paused one');
    for (const l of [a, b, c, d]) l.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- live (Windows)

test('live: a frozen counter whose wrapper is gone counts again after one pass; ended by its pid', { skip: process.platform !== 'win32' }, async (t) => {
  resetHelperState();
  const env = { ...process.env, AGENT_COMPANION_STATE_DIR: mkdtempSync(join(tmpdir(), 'gl-live-')) };
  const exe = ensureHelper({ env });
  if (!exe) { resetHelperState(); t.skip('no csc here'); return; }
  const kid = spawn(process.execPath, ['-e', "setInterval(() => process.stdout.write('.'), 50)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let ticks = 0; kid.stdout.on('data', (d) => { ticks += d.length; });
  const gone = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true }); // a process that has ended: the dead wrapper's pid
  const dir = mkdtempSync(join(tmpdir(), 'gl-dir-'));
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const gained = async (ms) => { const b = ticks; await wait(ms); return ticks - b; };
  try {
    await wait(1500);
    const start = snapOnce({ env }).find((r) => r.pid === kid.pid)?.creationTime;
    assert.ok(Number.isFinite(start));
    assert.ok(await gained(600) > 3, 'positive control: it counts');
    assert.equal((await suspendProcessesOnce([{ pid: kid.pid, start }], { env }))[0].result, 'suspended');
    await wait(300);
    assert.equal(await gained(600), 0, 'frozen');
    writeFileSync(join(dir, `lease-${id16(9)}.gpu`), JSON.stringify({ v: 1, at: Date.now(), pid: gone.pid, phase: 'paused', entries: [{ pid: kid.pid, start }] }));
    const out = thawPass({ dir, resume: (e) => resumeSync(e, { ensure: () => exe }), isAlive: (p) => { try { process.kill(p, 0); return true; } catch { return false; } } });
    assert.equal(out.resumed.length, 1);
    assert.ok(await gained(1000) > 3, 'counts again');
    assert.equal(readdirSync(dir).length, 0);
  } finally {
    try { kid.kill(); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
    resetHelperState();
  }
});
