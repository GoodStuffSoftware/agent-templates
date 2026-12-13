// Committed memory in the resource queue: a job's memory figure is the larger of its working set and its private
// committed bytes, the working set stays as its own figure, history rows say which figure they hold, and a lease's
// committed-but-not-resident memory is separated out for admission. Pure functions and fake rows: nothing real is
// sampled or stopped. Spec: docs/resource-queue.md ("Committed memory").

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AC_PROC_SOURCE, parseRows, memFigures } from '../scripts/lib/win-proc.mjs';
import { parseWinJson, parsePsOutput } from '../scripts/lib/reaper.mjs';
import {
  sampleUse, makeUseTracker, measureOf, readUse, writeUse, expectedFor, expectedRamMb, unbackedRamMb, ramDiffers, appendUsage, LIVE_DEFAULTS,
} from '../scripts/lib/live-capacity.mjs';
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

function runTracker(rows, n = 4) {
  const tr = makeUseTracker();
  let use = null;
  for (let i = 0; i < n; i += 1) use = tr.add(tree, rows.map((r) => ({ ...r, cpuMs: r.cpuMs + i * 2000 })), 100_000 + i * 5000, 4) ?? use;
  return { tr, use };
}

test('tracker: the use record carries both figures and the history row says it holds the commit figure', () => {
  const { tr, use } = runTracker(rowsCommit);
  assert.equal(use.ramMb, 49 * GB + 400); assert.equal(use.wsMb, 3 * GB + 400);
  const row = tr.row({ key: 'k' }, 200_000);
  assert.equal(row.ramMaxMb, 49 * GB + 400);
  assert.equal(row.ramBasis, 'commit');
});

test('tracker: a run sampled without commit figures writes no ramBasis (its rows stay working-set rows)', () => {
  const { tr } = runTracker(rowsCommit.map(({ privMb, ...r }) => r));
  assert.equal('ramBasis' in tr.row({ key: 'k' }, 200_000), false);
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

const hist = (ram, basis) => ({ key: 'K', key2: 'C', cpuP90: 1, ramMaxMb: ram, durMs: 1000, ...(basis ? { ramBasis: basis } : {}) });

test('expected RAM: old working-set rows alone give the same figure as before', () => {
  assert.equal(expectedRamMb([hist(500), hist(600), hist(700)]), 700);
});

test('expected RAM: enough commit rows are used alone, old working-set rows do not pull it down', () => {
  const rows = [hist(300), hist(300), hist(300), hist(300), hist(40_000, 'commit'), hist(48_000, 'commit'), hist(50_000, 'commit')];
  assert.equal(expectedRamMb(rows), 50_000);
});

test('expected RAM: one commit row among old rows is a floor, old rows (a lower bound) cannot lower it; the mix is not inflated by it either', () => {
  assert.equal(expectedRamMb([hist(300), hist(300), hist(30_000, 'commit')]), 30_000, 'not below the commit row');
  // commit rows smaller than old rows (the job changed): the old rows still count, so the mix is not wrong low
  assert.equal(expectedRamMb([hist(900), hist(900), hist(400, 'commit')]), 900);
});

test('expectedFor uses the mixed history through the ledger file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-commit-hist-'));
  try {
    for (const r of [hist(300), hist(300), hist(48_000, 'commit')]) appendUsage(dir, r);
    const e = expectedFor(dir, { exact: 'K', coarse: 'C' }, LIVE_DEFAULTS);
    assert.equal(e.ramMb, 48_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unbackedRamMb: only committed memory past the working set is new to the free figure', () => {
  assert.equal(unbackedRamMb({ ramMb: 49 * GB, wsMb: 3 * GB, fresh: true }), 46 * GB);
  assert.equal(unbackedRamMb({ ramMb: 800, wsMb: 800, fresh: true }), 0, 'resident memory is already out of free RAM: not counted twice');
  assert.equal(unbackedRamMb({ ramMb: 49 * GB, wsMb: 3 * GB, fresh: false }), 0, 'a stale measure is not trusted');
  assert.equal(unbackedRamMb({ ramMb: 500, fresh: true }), 0, 'no working-set figure (old use file): nothing');
  assert.equal(unbackedRamMb(null), 0);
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
