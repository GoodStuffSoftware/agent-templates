// Leg B of 0.36.4: the Job Object lease tree. Everything runs on fakes (a fake process table, a fake helper that
// answers jobcreate / jobquery, the fake world of the ledger tests): no real job is created here. The real one is
// measured by `node scripts/lib/win-proc.mjs --selftest-job`. Spec: docs/resource-queue.md ("Job Object lease tree").

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { sampleTree } from '../scripts/lib/resource-rules.mjs';
import { sampleUse } from '../scripts/lib/live-capacity.mjs';
import { makeJobMeter, startHelper, noteNative, resetHelperState } from '../scripts/lib/win-proc.mjs';
import { readTree } from '../scripts/lib/reaper.mjs';
import { runUnderQueue } from '../scripts/resource-queue.mjs';
import { resourceStatus } from '../scripts/ci-budget.mjs';
import { readUse } from '../scripts/lib/live-capacity.mjs';
import { makeWorld, baseRules } from './resource-queue-world.mjs';

const proc = (pid, ppid, name, cpuMs, cmd = name, extra = {}) => ({ pid, ppid, name, cmd, cpuMs, startedAt: null, ...extra });
const ROOT = 10;

// ---------------------------------------------------------------- detached database server (the detached database server shape)

/**
 * The wrapper (10) started node A, which started a detached `pg-up` node B and exited (A is gone, B's ppid is dead);
 * B started postgres, which forks short-lived backends. Nothing under B is reachable by the parent walk.
 */
const pgRows = (cpu) => [
  proc(ROOT, 1, 'node.exe', 500),
  proc(21, 20, 'node.exe', 80 + cpu / 10, 'node pg-up.js'),
  proc(22, 21, 'postgres.exe', 120 + cpu / 10, 'postgres -D data'),
  proc(23, 22, 'postgres.exe', cpu / 5, 'postgres: backend'),
  proc(24, 22, 'postgres.exe', cpu / 5, 'postgres: backend'),
];

test('detached postgres: the parent walk measures about nothing; with the job the lease is 1.0 core and B and postgres are in the tree', () => {
  // Without a job (the 0.36.3 path, asserting the bug): only the wrapper is in the tree, its cpu does not move.
  const a0 = sampleTree(ROOT, { now: 0, table: () => pgRows(0), msys: () => [] });
  const a1 = sampleTree(ROOT, { prev: a0, now: 30_000, table: () => pgRows(30_000), msys: () => [] });
  assert.equal(a1.size, 1, 'the tree is the wrapper alone');
  assert.equal(a1.ev.pct, 0);
  assert.equal(a1.active, false, 'a busy database server reads as idle');

  // With the job: its pids join the tree and its cpu delta (30 000 ms in 30 s) is the measure.
  const jobAt = (cpuMs) => ({ pids: [21, 22, 23, 24], cpuMs, total: 9, active: 4 });
  const b0 = sampleTree(ROOT, { now: 0, table: () => pgRows(0), job: jobAt(0) });
  const b1 = sampleTree(ROOT, { prev: b0, now: 30_000, table: () => pgRows(30_000), job: jobAt(30_000) });
  assert.equal(b1.size, 5);
  assert.ok(b1.seen.includes(21) && b1.seen.includes(22), 'B and postgres are members');
  assert.equal(b1.ev.cpuMs, 30_000);
  assert.ok(Math.abs(b1.ev.pct - 100) < 1, `pct ${b1.ev.pct}`);
  assert.equal(b1.active, true);
  assert.deepEqual(b1.ev.job, { cpuMs: 30_000, total: 9, active: 4 });

  // Live capacity: sampleUse with the job total gives 1.0 core; without it the per-pid path sees ~0.
  const tree = { procs: [{ pid: ROOT, creationTime: 1 }] };
  const tab = (cpu) => pgRows(cpu).map((r) => ({ ...r, creationTime: r.pid, memMb: 10 }));
  const u0 = sampleUse(null, tree, tab(0), 0, { totalCpuMs: 0 });
  const u1 = sampleUse(u0, tree, tab(30_000), 30_000, { totalCpuMs: 30_000 });
  assert.ok(Math.abs(u1.cores - 1) <= 0.01, `cores ${u1.cores}`);
  const v0 = sampleUse(null, tree, tab(0), 0);
  const v1 = sampleUse(v0, tree, tab(30_000), 30_000);
  assert.equal(v1.cores, 0, 'no job: the per-pid sum, and the tree is the wrapper alone');
});

// ---------------------------------------------------------------- Playwright shape

test('Playwright shape: orphaned bash, browser engines, console hosts and short-lived cmd processes are all charged through the job', () => {
  // wrapper -> bash 11 (exec'd: its Windows child is gone) ; orphan bash 12 (parent dead) -> node npx playwright 13 -> browsers, conhosts
  const rows = (cpu) => [
    proc(ROOT, 1, 'node.exe', 500),
    proc(11, ROOT, 'bash.exe', 20, '/usr/bin/bash -c test'),
    proc(12, 99, 'bash.exe', 20, '/usr/bin/bash'),
    proc(13, 12, 'node.exe', 400 + cpu / 10, 'node npx playwright test'),
    ...[14, 15, 16].map((p) => proc(p, 13, 'WebKitWebProcess.exe', 100 + cpu / 10)),
    ...Array.from({ length: 70 }, (_, i) => proc(100 + i, 13, 'conhost.exe', 1)),
  ];
  const members = [12, 13, 14, 15, 16, ...Array.from({ length: 70 }, (_, i) => 100 + i)];
  let msysCalls = 0;
  const msys = () => { msysCalls += 1; return []; };

  const off = sampleTree(ROOT, { now: 0, table: () => rows(0), msys, busyChildren: ['playwright'] });
  assert.equal(off.size, 2, 'without the job the tree is the wrapper and its bash');
  assert.equal(off.ev.kids, 0, 'the busy-child test misses the orphan chain');
  assert.equal(msysCalls, 1, 'no job: the msys parent links are read (a ps call)');

  msysCalls = 0;
  const job = (cpuMs) => ({ pids: [11, ...members], cpuMs, total: 200, active: 76 });
  const s0 = sampleTree(ROOT, { now: 0, table: () => rows(0), msys, busyChildren: ['playwright'], job: job(1000) });
  assert.equal(s0.size, 1 + 1 + members.length, 'every live member is in the tree');
  assert.equal(s0.ev.kids >= 1, true);
  assert.match(s0.why, /^child node/, 'the busy child is found');
  // 9 000 ms of cpu in 30 s by the job, of which only ~300 ms is visible in the table: the 12 short-lived `net use`
  // processes that appear in no snapshot are in the job's total.
  const s1 = sampleTree(ROOT, { prev: s0, now: 30_000, table: () => rows(3000), msys, job: job(10_000) });
  assert.equal(s1.ev.cpuMs, 9000);
  assert.equal(msysCalls, 0, 'the job path reads no msys links (no ps call)');
});

test('the job path makes no ps call: sampleTree with a job never calls its msys seam, even with msys shells in the tree', () => {
  const rows = [proc(ROOT, 1, 'sh.exe', 5, '/usr/bin/sh'), proc(11, ROOT, 'bash.exe', 5, '/usr/bin/bash')];
  const msys = () => assert.fail('msys links must not be read when the job charges the lease');
  const s = sampleTree(ROOT, { now: 0, table: () => rows, msys, job: { pids: [11], cpuMs: 10, total: 2, active: 2 } });
  assert.equal(s.ev.links, 0);
  // control: the same table without a job does read them
  let calls = 0;
  sampleTree(ROOT, { now: 0, table: () => rows, msys: () => { calls += 1; return []; } });
  assert.equal(calls, 1);
});

test('an unreadable job member list (listed: false) keeps the msys link read as the fallback', () => {
  const rows = [proc(ROOT, 1, 'sh.exe', 5, '/usr/bin/sh'), proc(11, ROOT, 'bash.exe', 5, '/usr/bin/bash')];
  let calls = 0;
  sampleTree(ROOT, { now: 0, table: () => rows, msys: () => { calls += 1; return []; }, job: { pids: [], listed: false, cpuMs: 10, total: 2, active: 2 } });
  assert.equal(calls, 1, 'no exact membership, so the links are still read');
});

// ---------------------------------------------------------------- the job meter

/** A fake helper: jobcreate returns `create`, each jobquery the next of `reads` (then repeats the last). */
const fakeJobHelper = ({ create, reads }) => {
  let i = 0;
  return { jobCreate: async () => create, jobQuery: async () => reads[Math.min(i++, reads.length - 1)] };
};

test('makeJobMeter: the wrapper own cpu is subtracted, the figure never decreases, and the baseline starts at zero', async () => {
  let self = 100; let t = 1000;
  const h = fakeJobHelper({
    create: { ok: true, q: { cpuMs: 600, total: 1, active: 1, pids: [ROOT] } },
    reads: [
      { ok: true, cpuMs: 1600, total: 3, active: 2, pids: [ROOT, 31] }, // job +1000, wrapper +500 -> lease +500
      { ok: true, cpuMs: 1500, total: 3, active: 2, pids: [ROOT, 31] }, // a (bogus) lower reading
    ],
  });
  const m = makeJobMeter(h, { name: 'Local\\ac-lease-x', pid: ROOT, selfMs: () => self, now: () => t });
  assert.equal(await m.start(), true);
  assert.equal(m.on, true); assert.equal(m.reason, null);
  assert.equal(m.read().cpuMs, 0, 'nothing used at the baseline');
  self = 600; t = 2000;
  const r = await m.refresh();
  assert.equal(r.cpuMs, 500, 'job 1000 more, minus the wrapper own 500');
  assert.deepEqual(r.pids, [31], 'the wrapper is not a member of its own lease');
  t = 3000; self = 600;
  assert.equal((await m.refresh()).cpuMs, 500, 'never decreases');
  t = 3000 + 20_000;
  assert.equal(m.read(), null, 'a reading older than maxAgeMs is not served');
});

test('makeJobMeter: a refused or unanswered start leaves the job off with a named reason; three failed reads turn it off', async () => {
  const refused = makeJobMeter(fakeJobHelper({ create: { ok: false, reason: 'AssignProcessToJobObject: access denied (5)' }, reads: [] }), { name: 'Local\\ac-lease-a' });
  assert.equal(await refused.start(), false);
  assert.equal(refused.on, false);
  assert.match(refused.reason, /AssignProcessToJobObject/);
  assert.equal(refused.read(), null);
  assert.equal(await refused.refresh(), null);

  const silent = makeJobMeter(fakeJobHelper({ create: null, reads: [] }), { name: 'Local\\ac-lease-b' });
  assert.equal(await silent.start(), false);
  assert.match(silent.reason, /did not answer/);
  assert.match(makeJobMeter(null, { name: 'x' }).reason, /not started/);
  const none = makeJobMeter(null, { name: 'x' }); await none.start();
  assert.match(none.reason, /no native helper/);

  const flaky = makeJobMeter(fakeJobHelper({ create: { ok: true, q: { cpuMs: 0, pids: [] } }, reads: [null] }), { name: 'Local\\ac-lease-c', selfMs: () => 0 });
  await flaky.start();
  for (let i = 0; i < 3; i += 1) await flaky.refresh();
  assert.equal(flaky.on, false);
  assert.ok(flaky.reason);
});

test('startHelper.jobCreate sends the request only for a plain, Local\\-prefixed or bare job name and a real pid', async () => {
  resetHelperState();
  const written = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdin.on('data', (b) => written.push(String(b))); child.stdout = new PassThrough();
  child.kill = () => {}; child.pid = 7;
  const h = startHelper({ ensure: () => 'ac-proc.exe', spawn: () => child });
  assert.ok(h);
  for (const bad of ['a b', 'Local\\x y', 'x\nsnap', '', 'Local\\']) assert.equal(await h.jobCreate({ name: bad, pid: 5 }), null, `refused: ${JSON.stringify(bad)}`);
  assert.equal(await h.jobCreate({ name: 'Local\\ac-lease-ok', pid: -1 }), null);
  assert.deepEqual(written, [], 'nothing reached the helper');
  h.jobCreate({ name: 'Local\\ac-lease-ok', pid: 5 }); // a good one is written (it never answers here: do not await)
  assert.deepEqual(written, ['jobcreate Local\\ac-lease-ok 5\n']);
  h.close();
});

// ---------------------------------------------------------------- the wrapper

const wrapperRun = async ({ rules, helper, probe, ledger, rulesCpu, order, spawn, spared = 0 }) => {
  let ctx = null; let child = null; let ticks = 0;
  const lease = {
    id: 'lease1', dir: '', trackable: true, bound: false, off: false, cleared: false, released: false,
    track() { ticks += 1; lease.ticks = ticks; (lease.notes ??= []).push(ctx.sampleNote()); (lease.jobs ??= []).push(ctx.jobCpu()); if (ticks >= 3) setImmediate(() => child.emit('exit', 0, null)); },
    release() { this.released = true; order?.push('release'); }, sparedAtRelease: spared, checkCleared: () => false,
    recordActivity(_at, _act, ev) { (lease.evs ??= []).push(ev); },
  };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, err: () => {}, platform: 'win32', rules: { cpu: rulesCpu ?? {}, rules: [{ id: 'idle', sampleMs: 15 }], ...(rules ?? {}) },
    startHelper: () => helper, snapTtlMs: 15, probeMs: 15,
    acquire: async (c) => { ctx = c; return lease; },
    spawn: spawn ?? (() => { order?.push('spawn'); const c = new EventEmitter(); c.pid = 5; c.kill = () => {}; child = c; setTimeout(() => c.emit('exit', 0, null), 5000); return c; }),
    ledger: { reap: { policy: 'on', firstTickMs: 10, trackMs: 20 }, ...(ledger ?? {}) },
    probe,
  };
  const code = await runUnderQueue({ request: { box: 1, resources: {}, ramMb: 0, limits: {}, monitored: true, reapTree: true, probe: {} }, label: 't', cmd: ['x'] }, io);
  return { code, ctx, lease };
};

const baseHelper = (extra = {}) => ({
  snap: async () => [{ pid: 5, ppid: 1, name: 'a.exe', exe: '', cmd: 'a', creationTime: 1, memMb: 1, cpuMs: 10, ioBytes: 0 }],
  ports: async () => [], close() {}, ...extra,
});

test('wrapper: the job is created before the command starts, the probe gets the job reading, and no ps link read is asked for', async () => {
  const order = []; const jobOpts = [];
  const helper = baseHelper({
    jobCreate: async (o) => { order.push(`jobCreate ${o.name}`); return { ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [process.pid] } }; },
    jobQuery: async () => ({ ok: true, cpuMs: 4000, total: 3, active: 2, pids: [process.pid, 77] }),
  });
  const { code } = await wrapperRun({
    helper, order,
    probe: (_pid, o) => { jobOpts.push(o.job ?? null); return { at: Date.now(), active: false, ev: { n: 1 } }; },
  });
  assert.equal(code, 0);
  assert.deepEqual(order.filter((x) => x !== 'release'), ['jobCreate Local\\ac-lease-lease1', 'spawn'], 'one job, named after the lease, created before the command starts');
  assert.ok(jobOpts.some((j) => j && j.pids.includes(77)), 'the probe received the job pids');
});

test('wrapper fallback: a job that cannot be created keeps the 0.36.3 probe options and records "job: off (reason)" in the ev', async () => {
  const queried = [];
  const helper = baseHelper({ jobCreate: async () => ({ ok: false, reason: 'AssignProcessToJobObject: access denied (5)' }), jobQuery: async () => { queried.push('jobQuery'); return null; } });
  const seen = [];
  const { code, lease } = await wrapperRun({
    helper,
    probe: (_pid, o) => { seen.push(o); return { at: Date.now(), active: false, ev: { n: 1 } }; },
  });
  assert.equal(code, 0);
  assert.deepEqual(queried, [], 'no job: no reads');
  assert.ok(seen.length > 0 && seen.every((o) => !('job' in o)), 'no job option reaches sampleTree: today\'s path');
  assert.match(lease.evs[0].job, /^off \(.*access denied/);
  const r2 = await wrapperRun({ helper, probe: () => null });
  assert.ok(r2.lease.jobs.length > 0 && r2.lease.jobs.every((j) => j === null), 'track() gets no job reading: per-pid sampleUse');
  assert.ok(r2.lease.notes.every((n) => /tree walk \(job off: .*access denied/.test(n)), r2.lease.notes[0]);
});

test('wrapper: cpu.jobTree false never asks for a job and says so', async () => {
  const asked = [];
  const helper = baseHelper({ jobCreate: async () => { asked.push('jobCreate'); return null; }, jobQuery: async () => { asked.push('jobQuery'); return null; } });
  const { code, ctx, lease } = await wrapperRun({ helper, rulesCpu: { jobTree: false }, probe: () => null });
  assert.equal(code, 0);
  assert.deepEqual(asked, [], 'the helper is never asked for a job');
  assert.match(lease.notes[0], /cpu\.jobTree is false/);
  assert.equal(ctx.jobReap, false);
});

test('wrapper: at the orderly end keepMembers is asked once, after the lease release and before the helper closes, only when the release spared something; with cpu.jobTree false it is never asked', async () => {
  const order = [];
  const mk = () => baseHelper({
    jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [process.pid] } }),
    jobQuery: async () => ({ ok: true, cpuMs: 0, total: 1, active: 1, pids: [process.pid] }),
    keepMembers: async () => { order.push('keep'); return { ok: true, cleared: 1 }; },
    close() { order.push('close'); },
  });
  const a = await wrapperRun({ helper: mk(), probe: () => null, order, spared: 1 });
  assert.equal(a.code, 0);
  assert.deepEqual(order.filter((x) => x !== 'spawn'), ['release', 'keep', 'close']);
  order.length = 0;
  const n = await wrapperRun({ helper: mk(), probe: () => null, order, spared: 0 });
  assert.equal(n.code, 0);
  assert.deepEqual(order.filter((x) => x !== 'spawn'), ['release', 'close'], 'nothing spared: kill-on-close stays, no request');
  order.length = 0;
  const b = await wrapperRun({ helper: mk(), rulesCpu: { jobTree: false }, probe: () => null, order, spared: 1 });
  assert.equal(b.code, 0);
  assert.deepEqual(order.filter((x) => x !== 'spawn'), ['release', 'close'], 'no job: no request');
});

test('wrapper: a keepMembers that rejects, throws, answers null or is missing leaves the exit code as it is; one that never answers is waited for about 2 s', async () => {
  const job = { jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [process.pid] } }), jobQuery: async () => ({ ok: true, cpuMs: 0, total: 1, active: 1, pids: [process.pid] }) };
  for (const [what, keepMembers] of [['rejects', async () => { throw new Error('boom'); }], ['throws', () => { throw new Error('boom'); }], ['returns null', async () => null], ['is missing', undefined]]) {
    const { code } = await wrapperRun({ helper: baseHelper({ ...job, ...(keepMembers ? { keepMembers } : {}) }), probe: () => null, spared: 1 });
    assert.equal(code, 0, `keepMembers ${what}`);
  }
  const t0 = Date.now();
  const { code } = await wrapperRun({ helper: baseHelper({ ...job, keepMembers: () => new Promise(() => {}) }), probe: () => null, spared: 1 });
  assert.equal(code, 0, 'a keepMembers that never answers');
  assert.ok(Date.now() - t0 < 9000, 'the wait for it is capped');
});

test('wrapper: a throw while the command still runs never asks keepMembers: the command must end with its wrapper', async () => {
  let asked = 0;
  const helper = baseHelper({
    jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [process.pid] } }),
    jobQuery: async () => ({ ok: true, cpuMs: 0, total: 1, active: 1, pids: [process.pid] }),
    keepMembers: async () => { asked += 1; return { ok: true, cleared: 1 }; },
  });
  const spawn = () => ({ pid: 5, kill() {}, on() { throw new Error('broken child'); } });
  await assert.rejects(wrapperRun({ helper, probe: () => null, spawn, ledger: { reap: { policy: 'on', firstTickMs: 60_000, trackMs: 60_000 } } }), /broken child/); // no tick after the throw
  assert.equal(asked, 0);
});

test('wrapper: cpu.jobReap is passed to the ledger only when it is exactly true', async () => {
  const helper = baseHelper({ jobCreate: async () => ({ ok: false, reason: 'x' }) });
  assert.equal((await wrapperRun({ helper, rulesCpu: { jobReap: true }, probe: () => null })).ctx.jobReap, true);
  assert.equal((await wrapperRun({ helper, rulesCpu: { jobReap: 'yes' }, probe: () => null })).ctx.jobReap, false);
  assert.equal((await wrapperRun({ helper, rulesCpu: {}, probe: () => null })).ctx.jobReap, false);
});

// ---------------------------------------------------------------- track(): the ledger side

const WRAPPER = 9100; const CHILD = 9101; const DETACHED = 9300;
const row = (pid, ppid, name, ct, extra = {}) => ({ pid, ppid, name, exe: `C:\\fake\\${name}`, cmd: name, creationTime: ct, memMb: 100, ...extra });
const world = (over = {}) => makeWorld({ live: true, cores: 64, budget: 16, rules: { ...baseRules(), rules: [] }, ...over });

function fakeProcs() {
  const rt = { cpuMs: 0, daemonCpuMs: 0 };
  rt.table = () => [
    row(WRAPPER, 1, 'node.exe', 1000),
    row(CHILD, WRAPPER, 'worker.exe', 2000, { cpuMs: rt.cpuMs }),
    row(DETACHED, 4242, 'postgres.exe', 3000, { cpuMs: rt.daemonCpuMs }), // detached: its parent is gone
  ];
  return rt;
}

test('track(): jobReap off leaves the recorded tree as it always was; on, the detached member is a reap target', async () => {
  for (const jobReap of [false, true]) {
    const w = world();
    try {
      const rt = fakeProcs();
      const a = await w.acq({
        box: 4, label: 'reap shape', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: rt.table, kill: () => ({ ok: true }) },
        jobCpu: () => ({ pids: [CHILD, DETACHED], cpuMs: 0 }), jobReap,
      });
      a.track();
      const pids = (readTree(w.dir, a.id)?.procs ?? []).map((p) => p.pid);
      assert.equal(pids.includes(CHILD), true);
      assert.equal(pids.includes(DETACHED), jobReap, `jobReap ${jobReap}: the detached postgres ${jobReap ? 'is' : 'is not'} recorded`);
      a.release();
    } finally { w.done(); }
  }
});

test('track(): the job total sets the measured cores (a detached daemon the tree cannot see is counted); without a job reading it is the per-pid path', async () => {
  const run = async (withJob) => {
    const w = world();
    try {
      const rt = fakeProcs();
      let total = 0;
      const a = await w.acq({
        box: 4, label: withJob ? 'with job' : 'without job', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: rt.table, kill: () => ({ ok: true }) },
        jobCpu: () => (withJob ? { pids: [], cpuMs: total } : null), sampleNote: () => 'job tree; native sampler',
      });
      a.track();
      for (let i = 0; i < 4; i += 1) { w.t += 25_000; rt.daemonCpuMs += 25_000; total += 25_000; a.track(); } // the daemon burns one core
      const use = readUse(w.dir, a.id);
      a.release();
      return use;
    } finally { w.done(); }
  };
  const withJob = await run(true);
  assert.ok(Math.abs(withJob.cpu - 1) <= 0.01, `job: ${withJob.cpu} cores`);
  assert.equal(withJob.src, 'job tree; native sampler');
  const without = await run(false);
  assert.equal(without.cpu, 0, 'the 0.36.3 per-pid path cannot see the detached daemon (the bug)');
});

test('status shows why the sampler fell back: the named reason reaches the use sidecar and the status line', async () => {
  resetHelperState();
  noteNative('ac-proc stopped answering');
  const helper = baseHelper({ jobCreate: async () => null });
  const { lease: l3 } = await wrapperRun({ helper, probe: () => null });
  const note = l3.notes[0];
  assert.match(note, /PowerShell fallback \(ac-proc stopped answering\)/);
  assert.match(note, /job off: the helper did not answer the job request/);
  resetHelperState();
  const { lease: l4 } = await wrapperRun({ helper: baseHelper({ jobCreate: async () => ({ ok: true, q: { cpuMs: 0, pids: [] } }), jobQuery: async () => ({ ok: true, cpuMs: 0, pids: [] }) }), probe: () => null });
  assert.match(l4.notes[0], /^job tree; native sampler$/, 'no fallback: the note says so');
  noteNative('ac-proc stopped answering');

  const w = world();
  try {
    const rt = fakeProcs();
    const a = await w.acq({ box: 4, label: 'fallback note', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: rt.table, kill: () => ({ ok: true }) }, sampleNote: () => note });
    a.track();
    for (let i = 0; i < 4; i += 1) { w.t += 25_000; rt.cpuMs += 25_000; a.track(); }
    const h = resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box').holders.find((x) => x.label === 'fallback note');
    assert.match(h.measured.src, /PowerShell fallback \(ac-proc stopped answering\)/);
    a.release();
  } finally { w.done(); }
  resetHelperState();
});

// ---------------------------------------------------------------- measured RAM: job members count

test('track(): measured RAM includes job members the parent walk cannot reach; the reap tree still follows cpu.jobReap', async () => {
  const run = async ({ pids, jobReap }) => {
    const w = world();
    try {
      const rt = fakeProcs();
      const a = await w.acq({
        box: 4, label: 'job ram', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: rt.table, kill: () => ({ ok: true }) },
        jobCpu: () => (pids ? { pids, cpuMs: null } : null), jobReap,
      });
      a.track();
      for (let i = 0; i < 4; i += 1) { w.t += 25_000; rt.cpuMs += 25_000; a.track(); }
      const use = readUse(w.dir, a.id);
      const treePids = (readTree(w.dir, a.id)?.procs ?? []).map((p) => p.pid);
      a.release();
      return { ramMb: use.ramMb, treePids };
    } finally { w.done(); }
  };
  // 100 MB per fake row. The recorded tree holds the wrapper's descendants (the child), not the wrapper itself.
  const off = await run({ pids: [CHILD, DETACHED], jobReap: false });
  assert.equal(off.ramMb, 200, 'RAM counts the detached member');
  assert.equal(off.treePids.includes(DETACHED), false, 'the reap tree is unchanged with jobReap off');
  const on = await run({ pids: [CHILD, DETACHED], jobReap: true });
  assert.equal(on.ramMb, 200, 'the member is counted once, not doubled, when it is also in the reap tree');
  assert.equal(on.treePids.includes(DETACHED), true);
  const noList = await run({ pids: null, jobReap: false });
  assert.equal(noList.ramMb, 100, 'no pid list: the recorded tree alone (the old behaviour)');
  const wrapperOnly = await run({ pids: [WRAPPER, CHILD], jobReap: false });
  assert.equal(wrapperOnly.ramMb, 100, 'the wrapper is never added from the job list');
});

test('wrapper: jobReap takes one last tick after the command ends (a daemon started since the last tick is recorded); off, it does not', async () => {
  const helper = baseHelper({
    jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [process.pid] } }),
    jobQuery: async () => ({ ok: true, cpuMs: 0, total: 1, active: 1, pids: [process.pid] }),
  });
  const on = await wrapperRun({ helper, rulesCpu: { jobReap: true }, probe: () => null });
  assert.equal(on.lease.ticks, 4, 'three scheduled ticks, then the last one before the helper closes');
  const off = await wrapperRun({ helper, rulesCpu: { jobReap: false }, probe: () => null });
  assert.equal(off.lease.ticks, 3);
});
