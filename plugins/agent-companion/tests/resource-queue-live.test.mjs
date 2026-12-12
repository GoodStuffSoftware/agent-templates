// Live capacity of the resource queue (leg 4a): grants follow the machine's real CPU and RAM. Covers the pure helpers
// (scripts/lib/live-capacity.mjs, the cpu-time columns of scripts/lib/reaper.mjs) and their wiring into the ledger
// (scripts/ci-budget.mjs): admission by free CPU and RAM, a holder's charge following its measure after warm-up (floor,
// declared cap), the physical-cores cap, the ramp limit (a warming lease is charged what it is expected to use), the
// option off giving today's behaviour, and the status fields and reasons. Fake clock, fake process table; nothing real
// is sampled or stopped. Spec: docs/resource-queue.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resourceStatus, formatResourceStatus, ourCpu, makeTickSchedule, reapSettings, sweepLedger } from '../scripts/ci-budget.mjs';
import {
  LIVE_DEFAULTS, overDeclared, sustainedPeak, hardCapRate, normalizeLive, percentile, usageKeys, measureOf, sampleUse, makeUseTracker, expectedFor, effectiveBox,
  appendUsage, usageFile, useFile, readUse, PROG_DEFAULTS, procIo, sampleProgress, makeProgressTracker, stuckOf,
} from '../scripts/lib/live-capacity.mjs';
import { parsePsTime, parsePsOutput, parseWinJson, readTree, treeFile } from '../scripts/lib/reaper.mjs';
import { makeWorld, baseRules, settle, GB } from './resource-queue-world.mjs';

const WRAPPER = 9100;
const CHILD = 9101;
const proc = (pid, ppid, name, ct, extra = {}) => ({ pid, ppid, name, exe: `C:\\fake\\${name}`, cmd: name, creationTime: ct, memMb: 100, ...extra });

/** A fake process table: the wrapper and one worker whose cpu time (ms) and memory the test moves. */
function fakeProcs() {
  const rt = { cpuMs: 0, memMb: 300 };
  rt.reapSeams = {
    table: () => [proc(WRAPPER, 1, 'node.exe', 1000), proc(CHILD, WRAPPER, 'worker.exe', 2000, { memMb: rt.memMb, cpuMs: rt.cpuMs })],
    kill: () => ({ ok: true }),
  };
  return rt;
}

/** Advance the fake clock one tick (25 s) with the worker burning `cores` cores, then take the wrapper's tick. */
function pump(w, rt, lease, cores, ticks = 1) {
  for (let i = 0; i < ticks; i += 1) { w.t += 25_000; rt.cpuMs += Math.round(cores * 25_000); lease.track(); }
}

/** Baseline reading plus `ticks` readings: a lease whose measure is warm after 3 of them. */
function warm(w, rt, lease, cores, ticks = 4) {
  lease.track(); // baseline: no interval yet
  pump(w, rt, lease, cores, ticks);
}

const world = (over = {}) => makeWorld({ live: true, rules: { ...baseRules(), rules: [] }, ...over });
const boxHolder = (w, label) => resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box').holders.find((h) => h.label === label);
const reasonOf = (w, label) => resourceStatus({ ...w.opts, sample: true }).queue.find((q) => q.label === label)?.blockedReason ?? '';

/** Seed a job's history: `runs` rows under the key the ledger derives for (cls, label). */
function seedHistory(w, lease, { cpuP90, ramMaxMb, runs = 3 }) {
  const rec = w.leases().find((l) => l.id === lease.id);
  for (let i = 0; i < runs; i += 1) appendUsage(w.dir, { ts: 1000 + i, key: rec.ukey, key2: rec.key2, cls: rec.cls, cpuP90, ramMaxMb, n: 5, durMs: 90_000 });
}

// ---------------------------------------------------------------- pure helpers

test('normalizeLive: only an explicit off, false, 0 or no turns it off', () => {
  for (const v of ['off', 'OFF', 'false', '0', 'no', ' off ']) assert.equal(normalizeLive(v), false, v);
  for (const v of ['on', 'true', '1', '', undefined, 'yes', 'anything']) assert.equal(normalizeLive(v), true, String(v));
});

test('percentile is nearest-rank and ignores non-numbers', () => {
  assert.equal(percentile([], 0.9), 0);
  assert.equal(percentile([5], 0.9), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
  assert.equal(percentile([3, 1, 2, NaN, Infinity], 0.5), 2);
});

test('usageKeys folds digits and long ids, and gives a class key without the label', () => {
  const a = usageKeys('tests', 'orchard', 'unit tests 12 of 40');
  const b = usageKeys('tests', 'orchard', 'unit tests 7 of 9');
  assert.equal(a.exact, b.exact, 'numbers do not split a job into many keys');
  assert.equal(a.coarse, 'tests|orchard');
  assert.equal(usageKeys('', 'orchard', 'x').coarse, '', 'no class: no coarse key');
});

test('measureOf: not warm, stale, warm (floor and declared cap)', () => {
  const use = (o) => ({ at: 1_000_000, n: 5, cpu: 2, ramMb: 400, ramPeakMb: 500, win: [1, 2.2, 1.5, 0.5], ...o });
  const now = 1_010_000;
  assert.equal(measureOf(null, 8, now), null);
  const cold = measureOf(use({ n: 2 }), 8, now);
  assert.equal(cold.warm, false); assert.equal(cold.charge, null);
  const stale = measureOf(use({}), 8, 1_000_000 + LIVE_DEFAULTS.staleMs + 1);
  assert.equal(stale.fresh, false); assert.equal(stale.charge, null, 'a stale measure is not trusted');
  assert.equal(measureOf(use({}), 8, now).charge, 3, 'ceil of the peak of the window');
  assert.equal(measureOf(use({ win: [0.1, 0.2, 0.1, 0.05] }), 8, now).charge, 1, 'never below the floor');
  assert.equal(measureOf(use({ win: [20, 30, 25, 9] }), 8, now).charge, 8, 'never above declared');
  assert.equal(measureOf(use({ win: [9, 0.4, 0.4, 0.4, 0.4] }), 8, now).charge, 1, 'only the last window counts');
});

test('measureOf: the ramped hold and the history cpu keep the charge up; a missing hold (older record) changes nothing', () => {
  const use = (o) => ({ at: 1_000_000, n: 5, cpu: 0.2, ramMb: 400, ramPeakMb: 500, win: [0.2, 0.1, 0.2, 0.1], ...o });
  const now = 1_010_000;
  assert.equal(measureOf(use({}), 8, now).charge, 1, 'no hold field: the window alone');
  assert.equal(measureOf(use({ hold: 5.4 }), 8, now).charge, 6, 'the hold is still falling');
  assert.equal(measureOf(use({ hold: 20 }), 8, now).charge, 8, 'declared caps the hold');
  assert.equal(measureOf(use({}), 8, now, LIVE_DEFAULTS, 3.2).charge, 4, 'never below the history cpu p90');
  assert.equal(measureOf(use({}), 8, now, LIVE_DEFAULTS, 40).charge, 8, 'declared caps the history too');
});

test('makeUseTracker: the hold starts at declared and falls at most one unit per 25 s, rises at once; a quiet phase cannot take 8 to 1 in 100 s', () => {
  const tree = { procs: [{ pid: 7, creationTime: 70 }] };
  const tr = makeUseTracker();
  let cpuMs = 0; let t = 5_000_000;
  const feed = (cores, dt = 25_000) => { t += dt; cpuMs += Math.round(cores * dt); return tr.add(tree, [{ pid: 7, creationTime: 70, memMb: 10, cpuMs }], t, 8); };
  assert.equal(tr.add(tree, [{ pid: 7, creationTime: 70, memMb: 10, cpuMs: 0 }], t, 8), null, 'baseline');
  const holds = [];
  for (let i = 0; i < 4; i += 1) holds.push(feed(0.1).hold); // 100 s of quiet
  assert.ok(holds[0] > 6.5 && holds[0] <= 8, `first reading starts near declared (${holds[0]})`);
  assert.ok(holds[3] >= 4.9, `100 s of quiet only drops it by about 4 units (${holds[3]})`);
  for (let i = 1; i < holds.length; i += 1) assert.ok(holds[i - 1] - holds[i] <= 1.001, 'at most one unit per tick');
  assert.equal(measureOf(feed(0.1), 8, t).charge, 4, 'charged by the hold, not the quiet window');
  assert.equal(feed(7).hold, 7, 'a burst raises it at once');
  assert.equal(feed(9).hold, 8, 'but never above declared');
});

test('effectiveBox: expected cpu rounded up inside [floor, declared]; declared when unknown', () => {
  assert.equal(effectiveBox(8, undefined), 8);
  assert.equal(effectiveBox(8, null), 8);
  assert.equal(effectiveBox(8, 2.2), 3);
  assert.equal(effectiveBox(8, 0.2), 1);
  assert.equal(effectiveBox(8, 40), 8);
  assert.equal(effectiveBox(0, 3), 0);
});

test('sampleUse: interval cpu from deltas; a new pid counts whole, an old pid without baseline counts nothing, an exited pid drops out', () => {
  const tree = { procs: [{ pid: 1, creationTime: 10 }, { pid: 2, creationTime: 20 }] };
  assert.equal(sampleUse(null, tree, [{ pid: 1, creationTime: 10, cpuMs: undefined }], 100_000), null, 'no cpu column: nothing');
  const first = sampleUse(null, tree, [{ pid: 1, creationTime: 10, memMb: 50, cpuMs: 1000 }, { pid: 2, creationTime: 20, memMb: 70, cpuMs: 500 }], 100_000);
  assert.equal(first.cores, null, 'the first reading has no baseline');
  assert.equal(first.ramMb, 120);
  const tree3 = { procs: [...tree.procs, { pid: 3, creationTime: 105_000 }, { pid: 4, creationTime: 5 }] };
  const second = sampleUse(first, tree3, [
    { pid: 1, creationTime: 10, memMb: 50, cpuMs: 11_000 }, // +10 s over 20 s
    { pid: 3, creationTime: 105_000, memMb: 10, cpuMs: 4000 }, // born after the last reading: whole 4 s
    { pid: 4, creationTime: 5, memMb: 10, cpuMs: 90_000 }, // old, no baseline: 0
    // pid 2 exited
  ], 120_000);
  assert.ok(Math.abs(second.cores - (10_000 + 4000) / 20_000) < 1e-9);
  assert.equal(second.ramMb, 70);
  const reused = sampleUse(first, tree, [{ pid: 1, creationTime: 999, memMb: 5, cpuMs: 90_000 }], 120_000);
  assert.equal(reused.cores, 0, 'a reused pid (other creation time) is not ours');
});

test('makeUseTracker: no record for the baseline, a window after, a history row only once warm', () => {
  const tr = makeUseTracker();
  const tree = { procs: [{ pid: 1, creationTime: 10 }] };
  const tbl = (ms) => [{ pid: 1, creationTime: 10, memMb: 200, cpuMs: ms }];
  assert.equal(tr.add(tree, tbl(0), 0), null, 'baseline');
  const u1 = tr.add(tree, tbl(25_000), 25_000);
  assert.equal(u1.v, 1); assert.equal(u1.n, 1); assert.equal(u1.cpu, 1);
  assert.equal(tr.row({ key: 'k' }, 25_000), null, 'too short to trust');
  tr.add(tree, tbl(75_000), 50_000); // 2 cores
  tr.add(tree, tbl(100_000), 75_000);
  tr.add(tree, tbl(100_000), 100_000);
  const u5 = tr.add(tree, tbl(100_000), 125_000);
  assert.equal(u5.win.length, 4, 'window is the last four');
  const row = tr.row({ key: 'k' }, 125_000);
  assert.equal(row.key, 'k'); assert.equal(row.n, 5); assert.equal(row.cpuMax, 2); assert.equal(row.cpuP90, 2); assert.equal(row.ramMaxMb, 200);
});

test('expectedFor: unknown below minRuns, the p90 over runs, class key as fallback, newest rows only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-live-hist-'));
  try {
    const keys = usageKeys('tests', 'orchard', 'unit tests');
    assert.equal(expectedFor(dir, keys), null, 'no history file');
    const row = (key, key2, cpuP90, ramMaxMb) => ({ ts: 1, key, key2, cpuP90, ramMaxMb });
    appendUsage(dir, row(keys.exact, keys.coarse, 2, 1000));
    appendUsage(dir, row(keys.exact, keys.coarse, 3, 2000));
    assert.equal(expectedFor(dir, keys), null, 'two runs are not enough');
    appendUsage(dir, row(keys.exact, keys.coarse, 1, 3000));
    const exact = expectedFor(dir, keys);
    assert.deepEqual({ cpu: exact.cpu, ramMb: exact.ramMb, runs: exact.runs, basis: exact.basis }, { cpu: 3, ramMb: 3000, runs: 3, basis: 'exact' });
    const other = usageKeys('tests', 'orchard', 'a different job');
    assert.equal(expectedFor(dir, other).basis, 'class', 'the class key answers when the exact key has no history');
    assert.equal(expectedFor(dir, usageKeys('build', 'orchard', 'unit tests')), null);
    for (let i = 0; i < 25; i += 1) appendUsage(dir, row(keys.exact, keys.coarse, 1, 100));
    assert.equal(expectedFor(dir, keys).cpu, 1, 'only the newest 20 rows are read');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cpu time in process snapshots: ps time column (with and without), Windows kernel+user time', () => {
  assert.equal(parsePsTime('00:00:07'), 7000);
  assert.equal(parsePsTime('01:02:03.50'), 3_723_500);
  assert.equal(parsePsTime('2-00:00:01'), 172_801_000);
  assert.equal(parsePsTime('12:30'), 750_000);
  assert.equal(parsePsTime('garbage'), null);
  const withTime = parsePsOutput('  412   1  20480  00:01:30 Sat Nov 21 10:00:00 2026 /usr/bin/worker --serve\n');
  assert.equal(withTime.length, 1);
  assert.equal(withTime[0].pid, 412); assert.equal(withTime[0].cpuMs, 90_000); assert.equal(withTime[0].memMb, 20); assert.equal(withTime[0].cmd, '/usr/bin/worker --serve');
  const without = parsePsOutput('  412   1  20480 Sat Nov 21 10:00:00 2026 /usr/bin/worker --serve\n');
  assert.equal(without.length, 1);
  assert.equal('cpuMs' in without[0], false);
  const win = parseWinJson(JSON.stringify([{ p: 5, pp: 1, n: 'a.exe', e: 'C:\\a.exe', c: 'a.exe', s: '20261121100000.000000+000', w: 2097152, k: 25_000_000 }, { p: 6, pp: 1, n: 'b.exe', c: 'b.exe', w: 1048576 }]));
  assert.equal(win[0].cpuMs, 2500);
  assert.equal('cpuMs' in win[1], false, 'no k: no cpuMs');
});

// ---------------------------------------------------------------- admission by free CPU and RAM

test('free CPU: a request is refused when the machine has not that many idle cores, admitted when it has, and live off never asks', async () => {
  const mk = (live) => world({ live, cores: 64, budget: 16, reserve: 8, loadPct: Infinity });
  const w = mk(true);
  try {
    w.busy = 60; // outside work keeps 60 of 64 cores busy; the threshold is 56 (8 kept idle)
    const a = await w.acq({ box: 1, label: 'holder', pid: 9001 });
    w.t += 200_000; // past warm-up: no promised-but-unmeasured cpu in the way
    let b = null;
    const pb = w.acq({ box: 3, label: 'wants three', pid: 9002 }).then((l) => { b = l; });
    await settle(40);
    assert.equal(b, null, 'refused: no free cpu');
    assert.match(reasonOf(w, 'wants three'), /cpu 3 wanted \(declared\), 0 free \(60 cores busy of 64, 8 kept idle/);
    w.busy = 50; // load drops: 6 free
    await settle(40);
    await pb;
    assert.ok(b && !b.off, 'admitted once the cores are free');
    a.release(); b.release();
  } finally { w.done(); }
  const off = mk(false);
  try {
    off.busy = 60;
    const a = await off.acq({ box: 1, label: 'holder', pid: 9001 });
    const b = await off.acq({ box: 3, label: 'wants three', pid: 9002, maxWaitMs: 5000 });
    assert.equal(off.polls, 0, 'live off: admitted at once, as before');
    a.release(); b.release();
  } finally { off.done(); }
});

test('free CPU uses the expected cpu when the job has a history', async () => {
  const w = world({ cores: 64, budget: 16, reserve: 8, loadPct: Infinity });
  try {
    w.busy = 54; // 2 free under the 56 threshold
    const seed = await w.acq({ box: 3, label: 'nightly suite', cls: 'tests', pid: 9001 });
    seedHistory(w, seed, { cpuP90: 1, ramMaxMb: 500 });
    seed.release();
    const holder = await w.acq({ box: 1, label: 'holder', pid: 9002 });
    w.t += 200_000;
    const known = await w.acq({ box: 3, label: 'nightly suite', cls: 'tests', pid: 9003, maxWaitMs: 1e9 });
    assert.equal(w.leases().find((l) => l.id === known.id).expCpu, 1, 'the lease records what it was expected to use');
    let other = null;
    const po = w.acq({ box: 3, label: 'fresh job', cls: 'other', pid: 9004 }).then((l) => { other = l; });
    await settle(40);
    assert.equal(other, null, 'no history: declared 3 against 2 free');
    known.release(); holder.release();
    await settle(40);
    await po;
    other.release();
  } finally { w.done(); }
});

test('RAM: a running job is charged its expected peak while it ramps up, then drops out of the committed RAM', async () => {
  const w = world();
  try {
    w.free = 40 * GB; w.total = 64 * GB; // 40960 MB free, reserve 1000 MB
    const seed = await w.acq({ box: 2, label: 'build', cls: 'compile', pid: 9001 });
    seedHistory(w, seed, { cpuP90: 1, ramMaxMb: 30_000 });
    seed.release();
    const a = await w.acq({ box: 2, label: 'build', cls: 'compile', pid: 9002 });
    assert.equal(w.leases().find((l) => l.id === a.id).expRamMb, 30_000);
    let b = null;
    const pb = w.acq({ box: 2, ramMb: 20_000, label: 'needs ram', pid: 9003 }).then((l) => { b = l; });
    await settle(8); // the waiter's polls move the fake clock 1.5 s each: stay inside the 60 s ramp
    assert.equal(b, null, '30 GB still ramping up leaves too little');
    assert.match(reasonOf(w, 'needs ram'), /RAM 20000 MB needed, \d+ MB free after a \d+ MB reserve and 30000 MB still ramping up/);
    w.t += 61_000; // ramp over: the real free RAM (fake: unchanged) is what counts
    await settle(40);
    await pb;
    assert.ok(b && !b.off);
    a.release(); b.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- charge follows measure

test('charge follows the measure after warm-up: an idle holder costs the floor and a second job gets in; live off keeps declared', async () => {
  for (const live of [true, false]) {
    const w = world({ live, cores: 64, budget: 16 });
    try {
      const rt = fakeProcs();
      w.busy = 1;
      const a = await w.acq({ box: 12, label: 'idle holder', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
      warm(w, rt, a, 0.3, 16); // the charge ramps down from declared, one unit per tick
      const h = boxHolder(w, 'idle holder');
      assert.equal(h.declared, 12);
      assert.equal(h.charged, live ? 1 : 12, live ? 'the floor' : 'declared, as before');
      let b = null;
      const pb = w.acq({ box: 8, label: 'second job', pid: 9002 }).then((l) => { b = l; });
      await settle(40);
      if (live) {
        assert.ok(b && !b.off, '1 + 8 fits a budget of 16');
        assert.equal(resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box').held, 9);
      } else {
        assert.equal(b, null, '12 + 8 does not');
        assert.match(reasonOf(w, 'second job'), /box:8 wanted, 4 available of 16/);
        a.release();
        await settle(40);
      }
      await pb;
      assert.ok(b && !b.off);
      a.release(); b.release();
    } finally { w.done(); }
  }
});

test('charge: warm and fresh measure charges ceil(peak of the window); declared is the cap; a stale measure goes back to declared', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 6, label: 'busy holder', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 2.2);
    assert.equal(boxHolder(w, 'busy holder').charged, 3);
    pump(w, rt, a, 40, 4); // far over declared
    assert.equal(boxHolder(w, 'busy holder').charged, 6, 'never above declared');
    pump(w, rt, a, 0.1, 4);
    assert.equal(boxHolder(w, 'busy holder').charged, 5, 'the charge ramps down (the window still held the burst for 3 ticks), it does not fall to the floor at once');
    pump(w, rt, a, 0.1, 6);
    assert.equal(boxHolder(w, 'busy holder').charged, 1);
    w.t += LIVE_DEFAULTS.staleMs + 1_000; // the wrapper stopped ticking
    const h = boxHolder(w, 'busy holder');
    assert.equal(h.charged, 6, 'stale: declared again');
    assert.equal(h.measured.fresh, false);
    a.release();
  } finally { w.done(); }
});

test('physical cores cap: the box limit is min(budget, cores) with live on, the budget alone with live off', async () => {
  for (const live of [true, false]) {
    const w = world({ live, cores: 4, budget: 16 });
    try {
      w.busy = 0;
      const a = await w.acq({ box: 3, label: 'first', pid: 9001 });
      let b = null;
      const pb = w.acq({ box: 3, label: 'second', pid: 9002 }).then((l) => { b = l; });
      await settle(40);
      if (live) {
        assert.equal(b, null, '3 + 3 is over the 4 physical cores');
        assert.match(reasonOf(w, 'second'), /box:3 wanted, 1 available of 4, capped at the 4 physical cores/);
        a.release();
        await settle(40);
      }
      await pb;
      assert.ok(b && !b.off, live ? 'admitted after the first released' : 'live off: the 16-unit budget admits it');
      if (!live) a.release();
      b.release();
    } finally { w.done(); }
  }
});

test('ramp limit: a lease still warming is charged its expected usage, so a burst of grants cannot pass the cores; unmeasured past warmingMs it is declared', async () => {
  const w = world({ cores: 4, budget: 4, reserve: 0 });
  try {
    w.busy = 0;
    const seed = await w.acq({ box: 4, label: 'burst job', cls: 'tests', pid: 9001 });
    seedHistory(w, seed, { cpuP90: 1.5, ramMaxMb: 200 });
    seed.release();
    const a = await w.acq({ box: 4, label: 'burst job', cls: 'tests', pid: 9002 });
    const b = await w.acq({ box: 4, label: 'burst job', cls: 'tests', pid: 9003 });
    assert.equal(boxHolder(w, 'burst job').charged, 2, 'expected 1.5 cores, charged 2 while warming');
    assert.equal(resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box').held, 4, 'two warming leases charge 2 + 2');
    let c = null;
    const pc = w.acq({ box: 4, label: 'burst job', cls: 'tests', pid: 9004 }).then((l) => { c = l; });
    await settle(40);
    assert.equal(c, null, 'a third would pass the 4 cores');
    assert.match(reasonOf(w, 'burst job'), /box:2 \(expected, declared 4\) wanted, 0 available of 4/);
    w.t += LIVE_DEFAULTS.warmingMs + 1_000; // never measured (no wrapper ticks): back to declared, 4 + 4
    const h = resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box');
    assert.equal(h.held, 8, 'past the warm-up window an unmeasured lease costs its declared size');
    a.release(); b.release();
    await settle(40);
    await pc;
    c.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- status

test('status: each holder reports declared, charged, measured and expected; the machine reports liveCapacity', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    rt.memMb = 640;
    const a = await w.acq({ box: 6, label: 'measured one', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    let st = resourceStatus({ ...w.opts });
    assert.equal(st.machine.liveCapacity, true);
    assert.equal(boxHolder(w, 'measured one').measured, null, 'nothing measured yet');
    warm(w, rt, a, 2, 10);
    const h = boxHolder(w, 'measured one');
    assert.equal(h.declared, 6); assert.equal(h.charged, 2);
    assert.equal(h.measured.warm, true); assert.equal(h.measured.fresh, true); assert.equal(h.measured.cpu, 2); assert.equal(h.measured.ramMb, 640);
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /declared 6 \/ charged 2 \/ measured 2 cpu 640 MB/);
    w.t += LIVE_DEFAULTS.staleMs + 1_000;
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /warming up or stale: charged as declared/);
    a.release();
    const off = world({ live: false });
    try { assert.equal(resourceStatus({ ...off.opts }).machine.liveCapacity, false); } finally { off.done(); }
  } finally { w.done(); }
});

test('status: every waiter gets its reason, not only the first', async () => {
  const w = world({ cores: 4, budget: 4 });
  try {
    w.busy = 0;
    const a = await w.acq({ box: 4, label: 'holder', pid: 9001 });
    let b = null; let c = null;
    const pb = w.acq({ box: 3, label: 'waiter one', pid: 9002 }).then((l) => { b = l; });
    await settle(20);
    const pc = w.acq({ box: 2, label: 'waiter two', pid: 9003 }).then((l) => { c = l; });
    await settle(40);
    const text = formatResourceStatus(resourceStatus({ ...w.opts, sample: true }));
    const whys = text.split('\n').filter((l) => /^\s+why: /.test(l));
    assert.equal(whys.length, 2, text);
    assert.match(whys[0], /box:3 wanted/);
    assert.match(whys[1], /queued behind pid 9002|box:2 wanted/);
    a.release();
    await settle(40);
    await pb; b.release();
    await settle(40);
    await pc; c.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- the wrapper's tick and the history row

test('track() writes lease-<id>.use; release() removes it and appends one usage row that the next request reads', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 4, label: 'recorded job 3', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    assert.equal(existsSync(useFile(w.dir, a.id)), false, 'no sidecar before the first interval');
    a.track();
    assert.equal(existsSync(useFile(w.dir, a.id)), false, 'the baseline reading writes nothing');
    pump(w, rt, a, 1.5, 4);
    const use = readUse(w.dir, a.id);
    assert.equal(use.n, 4); assert.equal(use.cpu, 1.5); assert.deepEqual(use.win, [1.5, 1.5, 1.5, 1.5]); assert.equal(use.ramMb, 300);
    a.release();
    assert.equal(existsSync(useFile(w.dir, a.id)), false, 'the sidecar goes with the lease');
    const rows = readFileSync(usageFile(w.dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cpuP90, 1.5); assert.equal(rows[0].ramMaxMb, 300); assert.equal(rows[0].n, 4); assert.equal(rows[0].declared, 4); assert.equal(rows[0].cls, 'tests');
    assert.equal(rows[0].key, usageKeys('tests', rows[0].repo, 'recorded job 3').exact, 'numbers in the label are folded');
    for (let i = 0; i < 2; i += 1) { // two more runs make the job known (minRuns 3)
      const r = await w.acq({ box: 4, label: `recorded job ${i + 4}`, cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
      warm(w, rt, r, 1.5); r.release();
    }
    const next = await w.acq({ box: 4, label: 'recorded job 9', cls: 'tests', pid: 9050 });
    assert.equal(w.leases().find((l) => l.id === next.id).expCpu, 1.5);
    assert.deepEqual(w.tickets(), []);
    next.release();
  } finally { w.done(); }
});

test('a run shorter than the warm-up leaves no history row', async () => {
  const w = world();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 4, label: 'quick job', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 1, 2);
    a.release();
    assert.equal(existsSync(usageFile(w.dir)), false);
  } finally { w.done(); }
});

test('live off: no sidecar, no history row, no expected values, declared charge, and the option reads from the environment', async () => {
  const w = world({ live: false, cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 6, label: 'plain job', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 0.2);
    assert.equal(existsSync(useFile(w.dir, a.id)), false);
    const rec = w.leases().find((l) => l.id === a.id);
    assert.equal(rec.ukey, undefined); assert.equal(rec.expCpu, undefined);
    assert.equal(boxHolder(w, 'plain job').charged, 6);
    a.release();
    assert.equal(existsSync(usageFile(w.dir)), false);
  } finally { w.done(); }
  const prev = process.env.CLAUDE_PLUGIN_OPTION_LIVE_CAPACITY;
  const e = world({ live: undefined, cores: 64, budget: 16 });
  try {
    process.env.CLAUDE_PLUGIN_OPTION_LIVE_CAPACITY = 'off';
    assert.equal(resourceStatus({ ...e.opts }).machine.liveCapacity, false, 'the option text off turns it off');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_LIVE_CAPACITY; else process.env.CLAUDE_PLUGIN_OPTION_LIVE_CAPACITY = prev;
    e.done();
  }
});

// ---------------------------------------------------------------- stuck holders (leg 4b): progress sampler and verdict

const pt = (pid, ppid, ct, extra = {}) => ({ pid, ppid, name: 'worker.exe', exe: 'C:\\fake\\worker.exe', cmd: 'worker.exe', creationTime: ct, memMb: 50, ...extra });
const progTree = (...pids) => ({ procs: pids.map((p) => ({ pid: p, creationTime: p * 10 })) });

test('procIo: Linux rchar + wchar; null elsewhere, on a read failure, or with no counters', () => {
  const read = () => 'rchar: 100\nwchar: 50\nsyscr: 3\n';
  assert.equal(procIo(7, { platform: 'linux', read }), 150);
  assert.equal(procIo(7, { platform: 'darwin', read }), null);
  assert.equal(procIo(7, { platform: 'win32', read }), null);
  assert.equal(procIo(7, { platform: 'linux', read: () => { throw new Error('gone'); } }), null);
  assert.equal(procIo(7, { platform: 'linux', read: () => 'syscr: 3\n' }), null);
});

test('sampleProgress: the first reading is a baseline; cpu, io and spawn deltas count; the snapshot probe child does not', () => {
  const tree = progTree(1, 2);
  const t0 = [pt(1, 9, 10, { cpuMs: 1000, ioBytes: 5000 }), pt(2, 1, 20, { cpuMs: 500, ioBytes: 100 })];
  const first = sampleProgress(null, tree, t0, 100_000);
  assert.deepEqual([first.cpu, first.io, first.spawn], [false, false, false]);
  assert.equal(first.haveCpu, true); assert.equal(first.haveIo, true);
  // a snapshot child (powershell Get-CimInstance Win32_Process) in the tree this tick: not a spawn, not cpu
  const probe = { ...pt(3, 1, 30), name: 'powershell.exe', cmd: 'powershell -Command Get-CimInstance Win32_Process | ConvertTo-Json', cpuMs: 400, ioBytes: 9000 };
  const treeP = progTree(1, 2, 3);
  const quiet = sampleProgress(first, treeP, [pt(1, 9, 10, { cpuMs: 1000, ioBytes: 5000 }), pt(2, 1, 20, { cpuMs: 500, ioBytes: 100 }), probe], 125_000);
  assert.deepEqual([quiet.cpu, quiet.io, quiet.spawn], [false, false, false], 'nothing moved but the probe');
  assert.deepEqual(quiet.pids, [1, 2]);
  // cpu: 1.25 s over 25 s = 5% of a core
  const busy = sampleProgress(quiet, tree, [pt(1, 9, 10, { cpuMs: 2250, ioBytes: 5000 }), pt(2, 1, 20, { cpuMs: 500, ioBytes: 100 })], 150_000);
  assert.equal(busy.cpu, true); assert.equal(busy.io, false);
  // io: 2 KB moved
  const ioMoved = sampleProgress(busy, tree, [pt(1, 9, 10, { cpuMs: 2250, ioBytes: 7048 }), pt(2, 1, 20, { cpuMs: 500, ioBytes: 100 })], 175_000);
  assert.equal(ioMoved.io, true); assert.equal(ioMoved.cpu, false);
  // a pid that appears is a spawn
  const spawned = sampleProgress(ioMoved, progTree(1, 2, 4), [pt(1, 9, 10, { cpuMs: 2250, ioBytes: 7048 }), pt(2, 1, 20, { cpuMs: 500, ioBytes: 100 }), pt(4, 1, 40)], 200_000);
  assert.equal(spawned.spawn, true);
});

test('sampleProgress: no cpu column and no io counter reads null; the io reader fills the counters a table lacks', () => {
  const tree = progTree(1);
  assert.equal(sampleProgress(null, tree, [pt(1, 9, 10)], 100_000), null);
  assert.equal(sampleProgress(null, tree, 'nope', 100_000), null);
  const first = sampleProgress(null, tree, [pt(1, 9, 10, { cpuMs: 10 })], 100_000, { ioOf: () => 1000 });
  assert.equal(first.haveIo, true);
  const next = sampleProgress(first, tree, [pt(1, 9, 10, { cpuMs: 10 })], 125_000, { ioOf: () => 9000 });
  assert.equal(next.io, true);
});

test('makeProgressTracker: the baseline starts the clock; only cpu, io, spawn or output move it', () => {
  const tree = progTree(1);
  const tr = makeProgressTracker(PROG_DEFAULTS);
  const row = (cpu, io) => [pt(1, 9, 10, { cpuMs: cpu, ioBytes: io })];
  const a = tr.add(tree, row(0, 0), 100_000);
  assert.equal(a.lastAt, 100_000); assert.equal(a.n, 1);
  const b = tr.add(tree, row(0, 0), 125_000);
  assert.equal(b.lastAt, 100_000, 'a quiet tick does not move it'); assert.equal(b.n, 2);
  const c = tr.add(tree, row(0, 4096), 150_000);
  assert.equal(c.lastAt, 150_000); assert.equal(c.sig.io, 150_000); assert.equal(c.sig.cpu, 0);
  tr.noteOutput(10, 160_000);
  const d = tr.add(tree, row(0, 4096), 175_000);
  assert.equal(d.lastAt, 160_000); assert.equal(d.outBytes, 10); assert.equal(d.sig.out, 160_000);
  assert.equal(tr.add(null, [], 200_000), null);
});

test('stuckOf: stuck needs all signals silent past the window, a hold past the expected one, and an io or output witness', () => {
  const rule = { quietMs: 120_000, defaultHoldMs: 240_000 };
  const now = 1_000_000;
  const prog = (o = {}) => ({ at: now - 10_000, n: 9, lastAt: now - 300_000, sig: { cpu: 0, io: 0, spawn: 0, out: 0 }, cpuMs: 5000, ioBytes: 70_000, outBytes: 0, ...o });
  const args = (o = {}) => ({ prog: prog(), startedAt: now - 600_000, maxHoldMs: null, rule, now, ...o });
  const v = stuckOf(args());
  assert.equal(v.stuck, true);
  assert.equal(v.quietMs, 300_000); assert.equal(v.quietLimitMs, 120_000);
  assert.equal(v.heldMs, 600_000); assert.equal(v.expectedHoldMs, 240_000);
  assert.deepEqual(v.signals, ['cpu', 'io', 'spawn']);
  // tree cpu alone: no io counters, no output: never a verdict, however quiet
  assert.equal(stuckOf(args({ prog: prog({ ioBytes: null }) })).stuck, false);
  // output is a witness in place of io counters
  assert.equal(stuckOf(args({ prog: prog({ ioBytes: null, outBytes: 5 }) })).stuck, true);
  // not past the expected hold (the lease's own limit wins over the default)
  assert.equal(stuckOf(args({ startedAt: now - 200_000 })).stuck, false);
  assert.equal(stuckOf(args({ maxHoldMs: 900_000 })).stuck, false);
  assert.equal(stuckOf(args({ maxHoldMs: 500_000 })).stuck, true);
  // any signal inside the window clears it: the lease's own latest io, the idle probe seeing activity
  assert.equal(stuckOf(args({ prog: prog({ lastAt: now - 60_000, sig: { cpu: 0, io: now - 60_000, spawn: 0, out: 0 } }) })).stuck, false);
  const probed = stuckOf(args({ act: { sampledAt: now - 5_000, activeAt: now - 30_000 } }));
  assert.equal(probed.stuck, false); assert.equal(probed.by, 'probe');
  assert.equal(stuckOf(args({ act: { sampledAt: now - 400_000, activeAt: now - 30_000 } })).stuck, true, 'a stale probe sample is ignored');
  // too few readings, or a record the wrapper stopped refreshing: no verdict at all
  assert.equal(stuckOf(args({ prog: prog({ n: 1 }) })), null);
  assert.equal(stuckOf(args({ prog: prog({ at: now - 200_000 }) })), null);
  assert.equal(stuckOf(args({ prog: null })), null);
});

test('stuck, end to end through the wrapper tick: a silent worker with io counters reads STUCK in status; any cpu or io tick clears it', async () => {
  const w = makeWorld({ live: true, rules: { ...baseRules(), rules: [{ id: 'stuck', enabled: true, appliesTo: ['run'], quietMs: 120_000, defaultHoldMs: 240_000 }] } });
  try {
    const rt = { cpuMs: 1000, io: 50_000 };
    rt.reapSeams = {
      table: () => [proc(WRAPPER, 1, 'node.exe', 1000), proc(CHILD, WRAPPER, 'worker.exe', 2000, { cpuMs: rt.cpuMs, ioBytes: rt.io })],
      kill: () => ({ ok: true }),
    };
    const a = await w.acq({ box: 2, label: 'hung job', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    a.track();
    for (let i = 0; i < 6; i += 1) { w.t += 25_000; a.track(); }
    assert.equal(boxHolder(w, 'hung job').stuck, null, '150 s quiet but held under the 240 s expected hold');
    for (let i = 0; i < 8; i += 1) { w.t += 25_000; a.track(); }
    const h = boxHolder(w, 'hung job');
    assert.ok(h.stuck, 'quiet 350 s, held 350 s');
    assert.ok(h.stuck.quietMs >= 300_000);
    assert.equal(h.stuck.expectedHoldMs, 240_000);
    assert.ok(h.stuck.signals.includes('io'));
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /STUCK \(no progress \d+m(?:\d+s)? on cpu, io: held \d+m(?:\d+s)? > expected 4m(?:00s)?; policy flag: kept\)/);
    w.t += 25_000; rt.io += 8192; a.track(); // the worker reads a file: progress
    assert.equal(boxHolder(w, 'hung job').stuck, null);
    for (let i = 0; i < 14; i += 1) { w.t += 25_000; rt.cpuMs += 5000; a.track(); } // busy on cpu, no io
    assert.equal(boxHolder(w, 'hung job').stuck, null, 'cpu moving is progress');
    a.release();
  } finally { w.done(); }
});

test('stuck: with no io counters (a snapshot without them) tree cpu alone never gives a verdict', async () => {
  const w = makeWorld({ live: true, rules: { ...baseRules(), rules: [{ id: 'stuck', enabled: true, appliesTo: ['run'], quietMs: 120_000, defaultHoldMs: 240_000 }] } });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 2, label: 'cpu only job', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    a.track();
    for (let i = 0; i < 20; i += 1) { w.t += 25_000; a.track(); }
    const h = boxHolder(w, 'cpu only job');
    assert.equal(h.stuck, null);
    assert.equal(h.progress.stuck, false);
    a.release();
  } finally { w.done(); }
});

test('io counters missing for the tree (elevated child) while other processes have them: no io witness, so never STUCK on tree cpu alone', () => {
  const tree = progTree(41);
  const mine = pt(41, 1, 410, { cpuMs: 1000 }); // no ioBytes: a protected child
  const other = pt(99, 1, 990, { cpuMs: 10, ioBytes: 5000 }); // someone else's process has them
  const first = sampleProgress(null, tree, [mine, other], 100_000);
  assert.equal(first.haveIo, false, 'the tree has no io counters');
  const tr = makeProgressTracker(PROG_DEFAULTS);
  tr.add(tree, [mine, other], 100_000);
  const rec = tr.add(tree, [mine, other], 125_000);
  assert.equal(rec.ioBytes, null);
  const now = 1_000_000;
  const v = stuckOf({ prog: { ...rec, at: now - 10_000, lastAt: now - 900_000 }, startedAt: now - 1_800_000, maxHoldMs: null, rule: { quietMs: 120_000, defaultHoldMs: 240_000 }, now });
  assert.equal(v.stuck, false);
  assert.ok(!v.signals.includes('io'));
  // the tree's own io counters make the witness
  const withIo = sampleProgress(null, tree, [{ ...mine, ioBytes: 7 }, other], 100_000);
  assert.equal(withIo.haveIo, true);
});

// ---------------------------------------------------------------- overage (0.36.7): status only, admission unchanged

test('overage: 0 below declared and while warming; above declared it is measured minus declared, and the charge stays capped', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 4, label: 'overrunner', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    assert.equal(boxHolder(w, 'overrunner').overage, 0, 'nothing measured yet');
    a.track(); pump(w, rt, a, 9, 1);
    assert.equal(boxHolder(w, 'overrunner').overage, 0, 'still warming: not trusted');
    pump(w, rt, a, 9, 4);
    let h = boxHolder(w, 'overrunner');
    assert.equal(h.measured.cpu, 9);
    assert.equal(h.charged, 4, 'the charge is capped at declared');
    assert.equal(h.overage, 5, 'measured 9 minus declared 4');
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /declared 4 \/ charged 4 \/ measured 9 cpu .* OVER \+5/);
    pump(w, rt, a, 2, 4);
    h = boxHolder(w, 'overrunner');
    assert.equal(h.measured.cpu, 2);
    assert.equal(h.overage, 0, 'below declared: no overage');
    assert.doesNotMatch(formatResourceStatus(resourceStatus({ ...w.opts })), /OVER \+/);
    w.t += LIVE_DEFAULTS.staleMs + 1_000;
    assert.equal(boxHolder(w, 'overrunner').overage, 0, 'a stale measure is not trusted');
    a.release();
  } finally { w.done(); }
});

test('overage: status splits busy cores into ours and outside; admission still counts busy minus charged (numbers unchanged)', async () => {
  const w = world({ cores: 32, budget: 16 }); // 16 cores of headroom, as on the measured day
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 8, label: 'suite-x', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 15, 6); // the job uses 15 cores against a declared 8
    w.busy = 31.7;
    const st = resourceStatus({ ...w.opts, sample: true });
    const m = st.machine;
    assert.equal(m.busyCores, 31.7);
    assert.equal(st.resources.find((r) => r.name === 'box').held, 8, 'charged is still capped at declared');
    assert.equal(m.externalCores, 24, 'admission figure: busy minus charged, as before');
    assert.equal(m.oursCores, 15);
    assert.equal(m.chargedCores, 8);
    assert.equal(m.overageCores, 7);
    assert.equal(m.outsideCores, 16.7, 'busy minus what our jobs use');
    assert.equal(boxHolder(w, 'suite-x').overage, 7);
    const text = formatResourceStatus(st);
    assert.match(text, /cpu busy 31\.7 cores: ours 15 \(charged 8, overage 7\), outside ~16\.7; admission counts ~24 \(busy minus charged\)/);
    // Admission: counted outside = 24 - 16 headroom = 8, so 16 - 8 held - 8 counted = 0 free: a one-unit request still waits.
    let b = null;
    const pb = w.acq({ box: 1, label: 'waiter', pid: 9003 }).then((l) => { b = l; });
    await settle(40);
    assert.equal(b, null, 'the overrun still holds admission back, exactly as before');
    assert.match(reasonOf(w, 'waiter'), /box:1 wanted, 0 available of 16 \(8 held, outside load ~24 cores; 8 count against the budget after 16 cores of headroom\)/);
    a.release();
    await settle(40);
    await pb;
    b?.release();
  } finally { w.done(); }
});

test('ours: a lease nested in a measured lease is counted once (its processes are in the outer job); the charge and an unmeasured parent are unchanged', () => {
  const ctx = { heavyCost: 3, legacyUnits: 0 };
  const lease = (id, units, over = {}) => ({ id, kind: 'full', units, heavy: 0, ...over });
  const measured = { warm: true, fresh: true, cpu: 7 };
  const alone = ourCpu(ctx, { legacy: [], leases: [lease('a'.repeat(12), 6, { measure: measured }), lease('b'.repeat(12), 8)] });
  assert.deepEqual(alone, { ours: 7 + 8, charged: 14, overage: 1 }, 'no parent link: both count, as before');
  const nested = ourCpu(ctx, { legacy: [], leases: [lease('a'.repeat(12), 6, { measure: measured }), lease('b'.repeat(12), 8, { parent: 'a'.repeat(12) })] });
  assert.deepEqual(nested, { ours: 7, charged: 14, overage: 1 }, 'the nested lease adds nothing to ours or the overage; admission still charges both');
  const unmeasured = ourCpu(ctx, { legacy: [], leases: [lease('a'.repeat(12), 6), lease('b'.repeat(12), 8, { parent: 'a'.repeat(12) })] });
  assert.deepEqual(unmeasured, { ours: 14, charged: 14, overage: 0 }, 'the parent has only its charge, so the nested lease still counts');
  const chain = ourCpu(ctx, { legacy: [], leases: [lease('a'.repeat(12), 6, { measure: measured }), lease('b'.repeat(12), 2, { parent: 'a'.repeat(12) }), lease('c'.repeat(12), 2, { parent: 'b'.repeat(12) })] });
  assert.equal(chain.ours, 7, 'a lease two levels down is inside the measured job too');
  const cycle = ourCpu(ctx, { legacy: [], leases: [lease('a'.repeat(12), 2, { parent: 'b'.repeat(12) }), lease('b'.repeat(12), 2, { parent: 'a'.repeat(12) })] });
  assert.equal(cycle.ours, 4, 'a parent cycle with no measure terminates and counts both');
  const gone = ourCpu(ctx, { legacy: [], leases: [lease('b'.repeat(12), 8, { parent: 'c'.repeat(12) })] });
  assert.equal(gone.ours, 8, 'a parent that is no longer held leaves the lease counted');
});

test('a lease taken under another lease records it as its parent (from AC_RESOURCE_LEASE); a bad value records nothing', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const outer = '000000000042';
    const a = await w.acq({ box: 2, label: 'inner', pid: WRAPPER, env: { ...w.opts.env, AC_RESOURCE_LEASE: outer } });
    assert.equal(w.leases()[0].parent, outer);
    a.release();
    const b = await w.acq({ box: 2, label: 'odd', pid: WRAPPER, env: { ...w.opts.env, AC_RESOURCE_LEASE: 'not-an-id' } });
    assert.equal('parent' in w.leases()[0], false);
    b.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- rate control (ADR 0015)

test('overDeclared and hardCapRate: over means more than 2x declared and 4 cores above it, warm only; the cap is declared plus slack over the cores', () => {
  assert.equal(overDeclared(6, 1), true);
  assert.equal(overDeclared(5, 1), true, 'exactly 4 cores above and past 2x');
  assert.equal(overDeclared(4.9, 1), false, 'under 4 cores above declared');
  assert.equal(overDeclared(9, 5), false, 'not past 2x declared');
  assert.equal(overDeclared(20, 5), true);
  assert.equal(overDeclared(20, 5, { warm: false }), false, 'a warming lease is not judged');
  assert.equal(overDeclared(NaN, 1), false);
  assert.equal(hardCapRate(1, 32), Math.round((3 / 32) * 10000), 'slack is at least 2 cores');
  assert.equal(hardCapRate(16, 32), Math.round((20 / 32) * 10000), 'slack is 25% of a large declared size');
  assert.equal(hardCapRate(64, 32), 10000, 'never above the whole machine');
});

/** A world with a stubbed helper: every rate request lands in `calls`. */
function rateWorld(extra = {}, reply = { ok: true }) {
  const calls = [];
  const w = world({ cores: 32, budget: 16, jobRate: (want) => { calls.push(want); return reply; }, ...extra });
  return { w, calls };
}

test('rate control: a lease declared 1 that measures 6 cores once warm gets weight 1, and weight 5 again after it is back under', async () => {
  const { w, calls } = rateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    a.track(); pump(w, rt, a, 6, 2);
    await settle();
    assert.deepEqual(calls, [], 'still warming: nothing is sent');
    pump(w, rt, a, 6, 1);
    await settle();
    assert.deepEqual(calls, [{ weight: 1 }], 'warm and over: one request');
    pump(w, rt, a, 6, 3);
    await settle();
    assert.equal(calls.length, 1, 'no request while nothing changes');
    let h = boxHolder(w, 'hog');
    assert.equal(h.overDeclared, true);
    assert.equal(h.rateAction, 'demoted (weight 1)');
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /OVER \+5, demoted \(weight 1\)/);
    // back to 1 core (declared 1): the first sample at or under the declared size lets the lease go, whatever the window holds
    pump(w, rt, a, 1, 1);
    await settle();
    assert.deepEqual(calls, [{ weight: 1 }, null], 'one tick at declared: back to the neutral weight');
    h = boxHolder(w, 'hog');
    assert.equal(h.overDeclared, false);
    assert.equal(h.rateAction, '');
    a.release();
  } finally { w.done(); }
});

test('rate control: a dip that stays above the declared size does not restore the weight for one tick (hysteresis)', async () => {
  const { w, calls } = rateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 6, 4);
    pump(w, rt, a, 3, 1); pump(w, rt, a, 6, 2);
    await settle();
    assert.deepEqual(calls, [{ weight: 1 }], 'one tick at 3 cores (declared 1) keeps the flag, the next 6 keeps it');
    a.release();
  } finally { w.done(); }
});

test('rate control: one burst is not sustained overuse, two samples in a row are', async () => {
  const { w, calls } = rateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'spiky', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 1, 4);
    pump(w, rt, a, 12, 1); // one startup spike
    await settle();
    assert.deepEqual(calls, [], 'a single sample past the limit asks for nothing');
    assert.equal(boxHolder(w, 'spiky').overDeclared, false);
    pump(w, rt, a, 1, 3);
    await settle();
    assert.deepEqual(calls, [], 'and the spike leaving the window changes nothing');
    pump(w, rt, a, 12, 2); // now it holds
    await settle();
    assert.deepEqual(calls, [{ weight: 1 }]);
    assert.equal(boxHolder(w, 'spiky').overDeclared, true);
    a.release();
  } finally { w.done(); }
});

test('rate control: a lease whose newest sample is at its declared size is let go at once, and the alert reports the figure that triggered it', async () => {
  const { w, calls } = rateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 8, label: 'suite', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 24, 5);
    await settle();
    assert.deepEqual(calls, [{ weight: 1 }], 'declared 8, steady 24: caught and demoted');
    pump(w, rt, a, 24, 1); // the accepted rate shows on the next record
    const open = resourceStatus({ ...w.opts }).alerts.filter((x) => x.kind === 'lease-over-declared');
    assert.equal(open.length, 1);
    assert.match(open[0].summary, /ran at 24 cores \(declared 8\), now 24: demoted \(weight 1\)/);
    pump(w, rt, a, 2, 1);
    await settle();
    assert.deepEqual(calls, [{ weight: 1 }, null], 'one tick back under declared restores the weight');
    assert.equal(boxHolder(w, 'suite').overDeclared, false);
    w.t += 61_000; // the alert check runs at most once a minute
    assert.equal(resourceStatus({ ...w.opts }).alerts.filter((x) => x.kind === 'lease-over-declared').length, 0, 'the alert closes');
    a.release();
  } finally { w.done(); }
});

test('sustainedPeak: the lowest of the last n samples, 0 until n exist', () => {
  assert.equal(sustainedPeak([1, 12], 2), 1);
  assert.equal(sustainedPeak([1, 12, 12], 2), 12);
  assert.equal(sustainedPeak([12], 2), 0);
  assert.equal(sustainedPeak([], 2), 0);
  assert.equal(sustainedPeak([12, 12, 1]), 1, 'default is LIVE_DEFAULTS.sustainN');
});

test('rate control: "off" sends nothing and never flags a rate, "hard" sends the cap, a refusal is logged and the lease runs on', async () => {
  const off = rateWorld({ rateControl: 'off' });
  try {
    const rt = fakeProcs();
    const a = await off.w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(off.w, rt, a, 6, 5);
    await settle();
    assert.deepEqual(off.calls, [], 'off: the helper hears nothing');
    assert.equal(boxHolder(off.w, 'hog').rateAction, 'flagged only');
    a.release();
  } finally { off.w.done(); }
  const hard = rateWorld({ rateControl: 'hard' });
  try {
    const rt = fakeProcs();
    const a = await hard.w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(hard.w, rt, a, 6, 5);
    await settle();
    assert.deepEqual(hard.calls, [{ cap: hardCapRate(1, 32) }]);
    pump(hard.w, rt, a, 6, 1); // the accepted rate shows on the next record
    assert.match(boxHolder(hard.w, 'hog').rateAction, /^capped at 3 cores$/);
    a.release();
  } finally { hard.w.done(); }
  const refused = rateWorld({}, { ok: false, reason: 'error 50' });
  try {
    const rt = fakeProcs();
    const a = await refused.w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(refused.w, rt, a, 6, 5);
    await settle();
    assert.equal(refused.calls.length, 1, 'asked once, not every tick');
    assert.ok(refused.w.lines.some((l) => /rate request .* refused \(error 50\); the lease runs on/.test(l)));
    assert.equal(boxHolder(refused.w, 'hog').rateAction, 'not demoted: error 50', 'a refusal says why, not "flagged only"');
    a.release();
  } finally { refused.w.done(); }
});

// ---- the answer to a rate request reaches .use, the alert and the usage row (queue sizing plan, stage 2)

/** A helper whose answers the test controls: each request waits for resolve(i, reply). */
function slowRateWorld(extra = {}) {
  const calls = []; const resolvers = [];
  const w = world({ cores: 32, budget: 16, jobRate: (want) => { calls.push(want); return new Promise((res) => { resolvers.push(res); }); }, ...extra });
  return { w, calls, answer: (i, reply) => resolvers[i](reply) };
}
const useOf = (w, lease) => readUse(w.dir, lease.id);
const usageRows = (w) => (existsSync(usageFile(w.dir)) ? readFileSync(usageFile(w.dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('rate answer: pending until the answer, then .use and the alert carry the new rate in the same tick, with no later sample', async () => {
  const { w, calls, answer } = slowRateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 6, 5);
    assert.equal(calls.length, 1);
    assert.equal(useOf(w, a).ratePend, true);
    assert.equal(useOf(w, a).rate, undefined);
    assert.equal(boxHolder(w, 'hog').rateAction, 'demotion pending');
    answer(0, { ok: true });
    await settle();
    assert.equal(useOf(w, a).rate, 'weight1', 'the answer is in .use before the next track()');
    assert.equal(useOf(w, a).ratePend, undefined);
    assert.equal(boxHolder(w, 'hog').rateAction, 'demoted (weight 1)');
    a.release();
  } finally { w.done(); }
});

test('rate answer: a refusal puts its reason in .use (clipped), the alert and the usage row', async () => {
  const { w, calls, answer } = slowRateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog job 1', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 6, 5);
    answer(0, { ok: false, reason: `no job meter ${'x'.repeat(200)}` });
    await settle();
    assert.equal(calls.length, 1);
    const u = useOf(w, a);
    assert.equal(u.rate, undefined);
    assert.equal(u.rateErr.length, 80);
    assert.match(boxHolder(w, 'hog job 1').rateAction, /^not demoted: no job meter x+$/);
    const open = resourceStatus({ ...w.opts }).alerts.filter((x) => x.kind === 'lease-over-declared');
    assert.match(open[0].summary, /not demoted: no job meter/);
    a.release();
    const rows = usageRows(w);
    assert.equal(rows.length, 1);
    assert.match(rows[0].rateErr, /^no job meter x+$/);
  } finally { w.done(); }
});

test('rate answer: an answer after the lease was released writes nothing and recreates no file', async () => {
  const { w, answer } = slowRateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 6, 5);
    assert.equal(useOf(w, a).ratePend, true);
    a.release();
    assert.equal(existsSync(useFile(w.dir, a.id)), false);
    answer(0, { ok: true });
    await settle();
    assert.equal(existsSync(useFile(w.dir, a.id)), false, 'a late answer must not bring .use back');
    assert.deepEqual(w.files(/\.use(\.|$)/), []);
  } finally { w.done(); }
});

test('rate answer: an answer to an older request is dropped when the current request is another', async () => {
  const { w, calls, answer } = slowRateWorld();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 6, 5);
    pump(w, rt, a, 1, 1); // back under: a second request (restore) goes out while the first is unanswered
    assert.deepEqual(calls, [{ weight: 1 }, null]);
    answer(0, { ok: false, reason: 'old refusal' });
    await settle();
    assert.equal(useOf(w, a).rateErr, undefined, 'the stale answer changes nothing');
    assert.equal(useOf(w, a).ratePend, true, 'the current request is still pending');
    answer(1, { ok: true });
    await settle();
    assert.equal(useOf(w, a).ratePend, undefined);
    a.release();
  } finally { w.done(); }
});

test('rate answer: rate control off gives no pending and no refusal text, only "flagged only"', async () => {
  const { w, calls } = slowRateWorld({ rateControl: 'off' });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 6, 5);
    assert.deepEqual(calls, []);
    assert.equal(useOf(w, a).ratePend, undefined);
    assert.equal(boxHolder(w, 'hog').rateAction, 'flagged only');
    a.release();
  } finally { w.done(); }
});

test('rate control off Windows (no helper): nothing is sent, the lease is flagged and the alert opens and closes', async () => {
  const w = world({ cores: 32, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    warm(w, rt, a, 6, 4);
    assert.equal(boxHolder(w, 'hog').rateAction, 'flagged only');
    const open = resourceStatus({ ...w.opts }).alerts.filter((x) => x.kind === 'lease-over-declared');
    assert.equal(open.length, 1);
    assert.match(open[0].summary, /\[hog\] ran at 6 cores \(declared 1\), now 6: flagged only/);
    pump(w, rt, a, 1, LIVE_DEFAULTS.winN + 2);
    w.t += 61_000; // the alert check runs at most once a minute
    assert.equal(resourceStatus({ ...w.opts }).alerts.filter((x) => x.kind === 'lease-over-declared').length, 0, 'back under: closed');
    a.release();
  } finally { w.done(); }
});

test('overage: a lease still warming counts its charge as ours; with no lease the old one-figure line stays', async () => {
  const w = world({ cores: 32, budget: 16 });
  try {
    w.busy = 5;
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts, sample: true })), /cpu busy 5 cores, outside load ~5/, 'nothing of ours runs: the whole load is outside');
    const rt = fakeProcs();
    const a = await w.acq({ box: 6, label: 'warming', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    w.busy = 9;
    const m = resourceStatus({ ...w.opts, sample: true }).machine;
    assert.equal(m.oursCores, 6, 'unmeasured: its charge stands in');
    assert.equal(m.overageCores, 0);
    assert.equal(m.outsideCores, 3);
    assert.equal(resourceStatus({ ...w.opts }).machine.outsideCores, null, 'not sampled: no outside figure');
    a.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- the reap tick schedule (adaptive, fake clock)

/** Drive one lease the way the wrapper's timer does: every tick waits the schedule's delay; `step(i, delayMs)` moves the fake world first. */
function drive(w, lease, ticks, step = () => {}) {
  const sch = makeTickSchedule(reapSettings({}));
  const at = []; const delays = [sch.first()]; let t = 0;
  for (let i = 0; i < ticks; i += 1) {
    const d = delays[delays.length - 1];
    t += d; w.t += d; step(i, d);
    lease.track(); at.push(t);
    delays.push(sch.next(lease.changed));
  }
  return { at, delays, sch };
}

test('tick schedule: warm-up ticks at 3, 13, 23 and 33 s; the first measured use (n >= warmN) is ready at 33 s', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 4, label: 'warm up', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    const { at } = drive(w, a, 4, (_i, d) => { rt.cpuMs += Math.round(1.5 * d); });
    assert.deepEqual(at, [3000, 13000, 23000, 33000]);
    const use = readUse(w.dir, a.id);
    assert.equal(use.n, 3); assert.ok(use.n >= LIVE_DEFAULTS.warmN, 'warm at the fourth tick');
    a.release();
  } finally { w.done(); }
});

test('tick schedule: a stable tree reaches 60 s ticks after 4 steady ticks and never goes above 60 s; the tree file is written once', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 4, label: 'stable', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    const { delays } = drive(w, a, 16, (_i, d) => { rt.cpuMs += Math.round(1.5 * d); });
    assert.deepEqual(delays.slice(0, 12), [3000, 10000, 10000, 10000, 25000, 25000, 25000, 25000, 40000, 60000, 60000, 60000]);
    assert.ok(Math.max(...delays) <= 60_000, 'never above 60 s');
    assert.equal(delays[delays.length - 1], 60_000);
    a.release();
  } finally { w.done(); }
});

test('tick schedule: the tree file is not rewritten while the pid set is unchanged, and is when it changes', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs(); let extra = false;
    const seams = { ...rt.reapSeams, table: () => [...rt.reapSeams.table(), ...(extra ? [proc(CHILD + 1, WRAPPER, 'extra.exe', 3000)] : [])] };
    const a = await w.acq({ box: 4, label: 'tree write', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: seams });
    a.track();
    const pidsOf = () => readTree(w.dir, a.id).procs.map((p) => p.pid);
    assert.deepEqual(pidsOf(), [CHILD]);
    const file = treeFile(w.dir, a.id);
    const m1 = statSync(file).mtimeMs; utimesSync(file, 1, 1); // mark the file: a rewrite replaces the mark
    w.t += 25_000; rt.cpuMs += 25_000; a.track();
    assert.equal(statSync(file).mtimeMs, 1000, 'unchanged pid set: no write');
    assert.ok(m1 > 1000);
    assert.equal(a.changed, false);
    extra = true;
    w.t += 25_000; a.track();
    assert.deepEqual(pidsOf().sort(), [CHILD, CHILD + 1], 'a new pid: written');
    assert.equal(a.changed, true);
    a.release();
  } finally { w.done(); }
});

/** Back off a stable lease to 60 s, then apply `perturb` and return the next delay. */
async function afterPerturb({ perturb, label, extra = {}, box = 4 }) {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const ctl = { total: 1, active: 1 };
    const a = await w.acq({
      box, label, pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams,
      jobCpu: () => ({ cpuMs: rt.cpuMs, total: ctl.total, active: ctl.active, pids: [CHILD] }), ...extra,
    });
    const sch = makeTickSchedule(reapSettings({}));
    let d = sch.first(); let last = d;
    const tick = (mut) => { mut?.(); w.t += d; rt.cpuMs += Math.round(rt.cores * d); a.track(); last = d; d = sch.next(a.changed); };
    rt.cores = 1;
    for (let i = 0; i < 12; i += 1) tick();
    assert.equal(d, 60_000, 'backed off first');
    tick(() => perturb(rt, ctl));
    return { delay: d, changed: a.changed, last };
  } finally { w.done(); }
}

test('tick schedule: a new job member, a 1-core change or an over-declared lease resets the tick to 25 s', async () => {
  const job = await afterPerturb({ label: 'new member', perturb: (_rt, ctl) => { ctl.total += 1; ctl.active += 1; } });
  assert.equal(job.delay, 25_000, 'job total moved');
  const active = await afterPerturb({ label: 'member exited', perturb: (_rt, ctl) => { ctl.active -= 1; } });
  assert.equal(active.delay, 25_000, 'job active count moved');
  const cores = await afterPerturb({ label: 'one core', perturb: (rt) => { rt.cores = 2.2; } });
  assert.equal(cores.delay, 25_000, 'measured cores moved by more than 1');
  const small = await afterPerturb({ label: 'small move', perturb: (rt) => { rt.cores = 1.4; } });
  assert.equal(small.delay, 60_000, 'a move under one core is not a change');
  const over = await afterPerturb({ label: 'over declared', box: 1, perturb: (rt) => { rt.cores = 1.2; } });
  assert.equal(over.delay, 60_000, 'at its size: not over');
});

test('tick schedule: an over-declared lease stays at the steady rate', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 1, label: 'hog', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    const { delays } = drive(w, a, 14, (_i, d) => { rt.cpuMs += Math.round(5 * d); });
    assert.equal(Math.max(...delays.slice(4)), 25_000, 'over its declared size the tick stays at 25 s');
    a.release();
  } finally { w.done(); }
});

test('tick schedule: no job (off Windows or job off) judges on the pid set and cores only, same schedule', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 4, label: 'no job', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: rt.reapSeams });
    const { delays } = drive(w, a, 12, (_i, d) => { rt.cpuMs += Math.round(1.5 * d); });
    assert.deepEqual(delays.slice(0, 11), [3000, 10000, 10000, 10000, 25000, 25000, 25000, 25000, 40000, 60000, 60000]);
    a.release();
  } finally { w.done(); }
});

test('tick schedule: trackMs / firstTickMs overrides keep one flat cadence; warmStepMs and maxTrackMs are settings', () => {
  const flat = makeTickSchedule(reapSettings({ reap: { policy: 'on', firstTickMs: 10, trackMs: 20 } }));
  assert.equal(flat.first(), 10);
  for (let i = 0; i < 12; i += 1) assert.equal(flat.next(false), 20);
  const custom = reapSettings({ reap: { policy: 'on', warmStepMs: 5000, maxTrackMs: 30_000 } });
  assert.equal(custom.warmStepMs, 5000); assert.equal(custom.maxTrackMs, 30_000);
  const s = makeTickSchedule(custom);
  const ds = Array.from({ length: 12 }, () => s.next(false));
  assert.deepEqual(ds, [5000, 5000, 5000, 25000, 25000, 25000, 25000, 30000, 30000, 30000, 30000, 30000]);
});

test('orphan: swept within 60 s while another lease keeps ticking', async () => {
  const w = world({ cores: 64, budget: 16 });
  try {
    const ORPHAN_WRAPPER = 9300; const ORPHAN_KID = 9301;
    const kills = [];
    let rows = [proc(WRAPPER, 1, 'node.exe', 1000), proc(CHILD, WRAPPER, 'worker.exe', 2000), proc(ORPHAN_WRAPPER, 1, 'node.exe', 1100), proc(ORPHAN_KID, ORPHAN_WRAPPER, 'daemon.exe', 2100)];
    const seams = { table: () => rows.map((r) => ({ ...r })), kill: (t) => { kills.push(t.pid); rows = rows.filter((r) => r.pid !== t.pid); return { ok: true }; } };
    const b = await w.acq({ box: 2, label: 'dies', pid: ORPHAN_WRAPPER, reap: { policy: 'on' }, reapSeams: seams });
    const a = await w.acq({ box: 2, label: 'ticks on', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: seams });
    b.track(); // records its tree
    // b's wrapper dies without releasing: its lease is reclaimed, its daemon stays
    w.dead.add(ORPHAN_WRAPPER);
    rows = rows.filter((r) => r.pid !== ORPHAN_WRAPPER);
    sweepLedger({ ...w.opts, reap: { policy: 'off' }, reapSeams: seams }); // reclaims the lease, no orphan pass
    const { at } = drive(w, a, 12, () => {});
    // the first tick of the surviving lease after the death is within 60 s of it at any point of the schedule
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    assert.ok(Math.max(...gaps) <= 60_000);
    assert.deepEqual(kills, [ORPHAN_KID], 'the orphan was stopped by the other lease tick');
    a.release();
  } finally { w.done(); }
});
