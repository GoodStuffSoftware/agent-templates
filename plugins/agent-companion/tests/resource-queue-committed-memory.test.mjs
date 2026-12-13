// Committed memory in the resource queue: the queue SHOWS and RECORDS the larger of a job's working set and its private
// committed bytes (use file, status, jobs, history field commitMaxMb) next to the working set. It does not use committed
// memory to decide whether a job fits: admission compares resident memory (working set) with physical memory, so history
// rows keep ramMaxMb as the peak working set and lane room credits a holder's measured working set. Fake rows and a fake
// world: nothing real is sampled or stopped. Spec: docs/resource-queue.md ("Committed memory").

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AC_PROC_SOURCE, parseRows, memFigures } from '../scripts/lib/win-proc.mjs';
import { parseWinJson, parsePsOutput } from '../scripts/lib/reaper.mjs';
import {
  sampleUse, makeUseTracker, measureOf, readUse, writeUse, expectedFor, ramDiffers, appendUsage, LIVE_DEFAULTS,
} from '../scripts/lib/live-capacity.mjs';
import { makeWorld, baseRules, settle } from './resource-queue-world.mjs';
import { buildJobsReport, formatJobs } from '../scripts/lib/lease-jobs.mjs';

const MB = 1048576;
const GB = 1024;

test('memFigures: the larger of working set and private bytes counts, the working set stays separate', () => {
  assert.deepEqual(memFigures(3 * GB * MB, 49 * GB * MB), { memMb: 49 * GB, wsMb: 3 * GB, privMb: 49 * GB });
  assert.deepEqual(memFigures(800 * MB, 200 * MB), { memMb: 800, wsMb: 800, privMb: 200 }, 'shared pages: the working set is the larger');
});

test('memFigures: no readable commit figure falls back to the working set', () => {
  assert.deepEqual(memFigures(500 * MB, null), { memMb: 500, wsMb: 500 });
  assert.deepEqual(memFigures(500 * MB, 0), { memMb: 500, wsMb: 500 }, '0 means not reported');
  assert.deepEqual(memFigures(null, null), { memMb: null, wsMb: null });
});

test('the native helper reads PrivatePageCount and writes it as pv; parseRows turns it into memMb, wsMb, privMb', () => {
  assert.match(AC_PROC_SOURCE, /off \+ 200/);
  assert.match(AC_PROC_SOURCE, /\\"pv\\"/);
  const [a, b] = parseRows([
    { p: 5, pp: 1, n: 'python.exe', w: 3 * GB * MB, pv: 49 * GB * MB, s: 1, k: 0 },
    { p: 6, pp: 1, n: 'old.exe', w: 100 * MB, s: 1, k: 0 }, // a helper that sends no pv
  ]);
  assert.equal(a.memMb, 49 * GB); assert.equal(a.wsMb, 3 * GB); assert.equal(a.privMb, 49 * GB);
  assert.equal(b.memMb, 100); assert.equal(b.wsMb, 100); assert.equal('privMb' in b, false);
});

test('PowerShell fallback rows carry the private bytes; ps rows (no commit figure) keep the resident size', () => {
  const [w] = parseWinJson(JSON.stringify([{ p: 5, pp: 1, n: 'python.exe', w: 3 * GB * MB, v: 49 * GB * MB, s: '/Date(1795312235661)/' }]));
  assert.equal(w.memMb, 49 * GB); assert.equal(w.wsMb, 3 * GB);
  const [p] = parsePsOutput('  100     1  2048  00:00:01 Sat Nov 21 10:00:00 2026 /usr/bin/python3 x.py\n');
  assert.equal(p.memMb, 2); assert.equal(p.wsMb, 2); assert.equal('privMb' in p, false);
});

const tree = { procs: [{ pid: 1, creationTime: 10 }, { pid: 2, creationTime: 20 }] };
const rowsCommit = [
  { pid: 1, creationTime: 10, memMb: 49 * GB, wsMb: 3 * GB, privMb: 49 * GB, cpuMs: 1000 },
  { pid: 2, creationTime: 20, memMb: 400, wsMb: 400, privMb: 120, cpuMs: 500 },
];

test('sampleUse: ram is the sum of the per-process larger figure, wsMb the sum of the working sets', () => {
  const s = sampleUse(null, tree, rowsCommit, 100_000);
  assert.equal(s.ramMb, 49 * GB + 400);
  assert.equal(s.wsMb, 3 * GB + 400);
  assert.equal(s.commit, true);
});

test('sampleUse: one row without a commit figure marks the sample working-set only', () => {
  const s = sampleUse(null, tree, [rowsCommit[0], { pid: 2, creationTime: 20, memMb: 400, cpuMs: 500 }], 100_000);
  assert.equal(s.commit, false);
  assert.equal(s.ramMb, 49 * GB + 400);
});

test('sampleUse: an exiting process with no memory at all does not turn the commit figure off', () => {
  const exiting = { pid: 2, creationTime: 20, memMb: 0, wsMb: 0, cpuMs: 500 };
  const s = sampleUse(null, tree, [rowsCommit[0], exiting], 100_000);
  assert.equal(s.commit, true);
  assert.equal(s.ramMb, 49 * GB);
});

function runTracker(rows, n = 4) {
  const tr = makeUseTracker();
  let use = null;
  for (let i = 0; i < n; i += 1) use = tr.add(tree, rows.map((r) => ({ ...r, cpuMs: r.cpuMs + i * 2000 })), 100_000 + i * 5000, 4) ?? use;
  return { tr, use };
}

test('tracker: the use record carries both figures; the history row keeps the peak working set in ramMaxMb and the commit peak in commitMaxMb', () => {
  const { tr, use } = runTracker(rowsCommit);
  assert.equal(use.ramMb, 49 * GB + 400); assert.equal(use.wsMb, 3 * GB + 400);
  const row = tr.row({ key: 'k' }, 200_000);
  assert.equal(row.ramMaxMb, 3 * GB + 400);
  assert.equal(row.commitMaxMb, 49 * GB + 400);
  assert.equal('ramBasis' in row, false);
});

test('tracker: a run sampled without commit figures writes no commitMaxMb', () => {
  const { tr } = runTracker(rowsCommit.map(({ privMb, ...r }) => r));
  const row = tr.row({ key: 'k' }, 200_000);
  assert.equal('commitMaxMb' in row, false);
  assert.equal(row.ramMaxMb, 3 * GB + 400);
});

test('the use file round-trips wsMb and measureOf hands it on; an old file without it still reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-commit-'));
  try {
    const { use } = runTracker(rowsCommit);
    writeUse(dir, 'L1', use);
    const back = readUse(dir, 'L1');
    assert.equal(back.wsMb, 3 * GB + 400);
    assert.equal(measureOf(back, 4, back.at + 1000).wsMb, 3 * GB + 400);
    const { wsMb, ...old } = use;
    writeUse(dir, 'L2', old);
    assert.equal('wsMb' in readUse(dir, 'L2'), false);
    assert.equal('wsMb' in measureOf(readUse(dir, 'L2'), 4, old.at + 1000), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const hist = (ram, commit) => ({ key: 'K', key2: 'C', cpuP90: 1, ramMaxMb: ram, durMs: 1000, ...(commit ? { commitMaxMb: commit } : {}) });

test('expected RAM is the percentile of the peak working sets; commitMaxMb never enters it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-commit-hist-'));
  try {
    for (const r of [hist(500), hist(600, 40_000), hist(700, 50_000)]) appendUsage(dir, r);
    const e = expectedFor(dir, { exact: 'K', coarse: 'C' }, LIVE_DEFAULTS);
    assert.equal(e.ramMb, 700);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ramDiffers: both figures show only when they differ a lot', () => {
  assert.equal(ramDiffers(49 * GB, 3 * GB), true);
  assert.equal(ramDiffers(900, 700), false);
  assert.equal(ramDiffers(300, 40), false, 'big ratio but small: not worth a line');
});

test('lease jobs report shows committed and working set when they differ, plain when they do not', () => {
  const lease = { id: 'L', pid: 9, label: 'job', declared: 4, charged: 4 };
  const mk = (rows) => formatJobs(buildJobsReport({ leases: [lease], table0: rows, platform: 'linux', treeOf: () => rows.map((r) => r.pid) }));
  const big = mk([{ pid: 1, ppid: 0, name: 'python', memMb: 49 * GB, wsMb: 3 * GB, cpuMs: 1, startedAt: 1 }]);
  assert.match(big, new RegExp(`ram ${49 * GB} MB committed, ${3 * GB} MB working set`));
  const plain = mk([{ pid: 1, ppid: 0, name: 'node', memMb: 700, wsMb: 700, cpuMs: 1, startedAt: 1 }]);
  assert.doesNotMatch(plain, /working set/);
});

// ---- admission compares with physical memory: every figure in that test is resident memory (working set)

const rulesWithSlot = () => {
  const r = { ...baseRules(), rules: [] };
  r.resources = { ...r.resources, 'app-e2e': { capacity: 1 } };
  return r;
};
const slotWorld = (over = {}) => makeWorld({ live: true, rules: rulesWithSlot(), cores: 32, budget: 16, reserve: 4, loadPct: Infinity, ...over });
const E2E = { 'app-e2e': 1 };
const wantLease = (w, extra) => {
  const r = { lease: null };
  r.p = w.acq({ maxWaitMs: 1e12, ...extra }).then((l) => { r.lease = l; return l; });
  return r;
};
const okLease = (r) => Boolean(r.lease && !r.lease.off);

test('a job that commits 49 GB but keeps 3 GB resident is admitted on a 64 GB machine with 40 GB free (real tracker, real ledger)', async () => {
  const w = slotWorld();
  try {
    const first = await w.acq({ box: 1, label: 'big-commit', cls: 'py', pid: 8000 });
    const rec = w.leases().find((x) => x.id === first.id);
    first.release();
    for (let i = 0; i < 3; i += 1) {
      const { tr } = runTracker(rowsCommit.slice(0, 1));
      appendUsage(w.dir, tr.row({ key: rec.ukey, key2: rec.key2, cls: rec.cls, durMs: 1000 }, 1000 + i));
    }
    const small = await w.acq({ box: 1, label: 'small-holder', pid: 8100 });
    w.free = 40 * GB * MB; w.total = 64 * GB * MB;
    const r = wantLease(w, { box: 1, label: 'big-commit', cls: 'py', pid: 8200 });
    await settle(20);
    const passed = okLease(r);
    small.release(); await r.p; r.lease.release();
    assert.ok(passed, 'expected RAM is the 3 GB peak working set, not the 49 GB commit');
  } finally { w.done(); }
});

test('lane room: a holder past the ramp with 40 GB committed gives back its measured resident memory, not the commit', async () => {
  const run = async (holderWs, at = null) => {
    const w = slotWorld();
    try {
      w.free = (4 * GB + 1000) * MB; w.total = 64 * GB * MB; // 1000 MB reserve: 4 GB free after it
      const lane = await w.acq({ box: 8, resources: E2E, label: 'lane-holder', pid: 9001, ramMb: 40 * GB });
      w.t += 3 * 60_000; await settle(5);
      const head = wantLease(w, { box: 8, resources: E2E, ramMb: 6 * GB, label: 'head-e2e', pid: 9003 });
      await settle(10);
      w.t += 11 * 60_000; await settle(10);
      writeUse(w.dir, lane.id, { v: 1, at: at ?? w.t, n: 4, cpu: 1, ramMb: 40 * GB, wsMb: holderWs, ramPeakMb: 40 * GB, win: [1, 1, 1], hold: 1 });
      const r = wantLease(w, { box: 1, ramMb: 2 * GB, label: 'small', pid: 9100 });
      await settle(20);
      const passed = okLease(r);
      if (passed) r.lease.release();
      lane.release(); await head.p; head.lease.release();
      if (!passed) { await r.p; r.lease.release(); }
      return passed;
    } finally { w.done(); }
  };
  assert.equal(await run(3 * GB), false, '4 + 3 - 2 = 5 < 6');
  assert.equal(await run(5 * GB), true, '4 + 5 - 2 = 7 >= 6');
  assert.equal(await run(5 * GB, 1), false, 'a reading older than the stale window credits nothing: 4 - 2 < 6');
});

test('lane room: a stale holder reading credits no cpu', async () => {
  const run = async (at) => {
    const w = slotWorld();
    try {
      const lane = await w.acq({ box: 8, resources: E2E, label: 'lane-holder', pid: 9001 });
      w.t += 3 * 60_000; await settle(5);
      const head = wantLease(w, { box: 8, resources: E2E, label: 'head-e2e', pid: 9003 });
      await settle(10);
      w.t += 11 * 60_000; await settle(10);
      writeUse(w.dir, lane.id, { v: 1, at: at ?? w.t, n: 4, cpu: 6, ramMb: 100, ramPeakMb: 100, win: [6, 6, 6], hold: 6 });
      w.busy = 25; // 3 cores free
      const r = wantLease(w, { box: 1, label: 'small', pid: 9100 });
      await settle(20);
      const passed = okLease(r);
      if (passed) r.lease.release();
      lane.release(); await head.p; head.lease.release();
      if (!passed) { await r.p; r.lease.release(); }
      return passed;
    } finally { w.done(); }
  };
  assert.equal(await run(), true, 'fresh: 3 + 6 - 1 >= 4');
  assert.equal(await run(1), false, 'stale: 3 - 1 < 4');
});

test('lane room: jobs waiting for the same slot count as needs ahead when the slot holds more than one', async () => {
  const run = async (slot) => {
    const w = makeWorld({ live: true, rules: (() => { const r = rulesWithSlot(); r.resources['app-e2e'] = { capacity: slot }; return r; })(), cores: 32, budget: 16, reserve: 4, loadPct: Infinity });
    try {
      const lane = await w.acq({ box: 4, resources: E2E, label: 'lane-holder', pid: 9001 });
      w.t += 3 * 60_000; await settle(5);
      // the request asks for the whole slot, so it waits while the holder has any of it
      const ahead = wantLease(w, { box: 6, resources: { 'app-e2e': slot }, label: 'same-slot-ahead', pid: 9002 });
      await settle(10);
      const head = wantLease(w, { box: 6, resources: { 'app-e2e': slot }, label: 'head-e2e', pid: 9003 });
      await settle(10);
      w.t += 11 * 60_000; await settle(10);
      const r = wantLease(w, { box: 5, label: 'small', pid: 9100 });
      await settle(20);
      const passed = okLease(r);
      lane.release(); await ahead.p; ahead.lease.release(); await head.p; head.lease.release();
      if (!passed) await r.p;
      r.lease.release();
      return passed;
    } finally { w.done(); }
  };
  assert.equal(await run(1), true, 'capacity 1: they run one after another: 12 free + 4 - 5 = 11 >= 6');
  assert.equal(await run(2), false, 'capacity 2: the job ahead can run beside the head: 12 + 4 - 5 - 6 = 5 < 6');
});
