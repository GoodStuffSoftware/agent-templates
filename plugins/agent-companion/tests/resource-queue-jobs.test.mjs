// `resource-queue.mjs jobs`: the report builder, the text form and the sampling (lib/lease-jobs.mjs), and the
// CLI verb on a seeded ledger with the native helper faked. Read only: nothing here touches a real lease.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildJobsReport, formatJobs, collectJobsReport, treePids, jobReason, jobNameOf, JOB_ROWS_DEFAULT,
} from '../scripts/lib/lease-jobs.mjs';
import { cli } from '../scripts/resource-queue.mjs';
import { acquireResources } from '../scripts/ci-budget.mjs';

const row = (pid, ppid, name, cpuMs, memMb, creationTime = 1000 + pid) => ({ pid, ppid, name, cmd: name, cpuMs, memMb, creationTime });
const lease = (over = {}) => ({ id: 'a1b2', pid: 10, label: 'suite-x', project: 'proj-a', declared: 8, charged: 8, measuredCpu: 14.95, bound: false, foreign: false, ...over });

// pid 10 wrapper, 11 child of 10, 12 detached grandchild (ppid 1: left the tree), 20 unrelated
const T0 = [row(10, 1, 'node.exe', 1000, 100), row(11, 10, 'node.exe', 2000, 150), row(12, 1, 'postgres.exe', 500, 200), row(20, 1, 'other.exe', 0, 50)];
const T1 = [row(10, 1, 'node.exe', 1100, 100), row(11, 10, 'node.exe', 2900, 160), row(12, 1, 'postgres.exe', 600, 210), row(20, 1, 'other.exe', 0, 50), row(13, 11, 'late.exe', 400, 5)];

test('job source: members are the job pids, cpu comes from two snapshots, the detached child is included', () => {
  const r = buildJobsReport({
    leases: [lease()], table0: T0, table1: T1, sampleMs: 1000, platform: 'win32',
    jobOf: () => ({ ok: true, cpuMs: 1, total: 4, active: 4, pids: [10, 11, 12, 13] }), treeOf: () => [10, 11],
  });
  const l = r.leases[0];
  assert.equal(l.source, 'job');
  assert.equal(l.reason, null);
  assert.deepEqual(l.members.map((m) => m.pid), [11, 13, 12, 10], 'sorted by cpu, highest first');
  const by = Object.fromEntries(l.members.map((m) => [m.pid, m]));
  assert.equal(by[11].cpu, 0.9, 'cpu cores from the cpu-ms delta over the interval');
  assert.equal(by[12].cpu, 0.1, 'the detached child is a member');
  assert.equal(by[13].cpu, 0.4, 'started inside the window: all its cpu is in the window');
  assert.equal(by[11].ramMb, 160);
  assert.equal(by[11].ppid, 10);
  assert.deepEqual(l.totals, { count: 4, cpu: 1.5, ramMb: 475, wsMb: 475 });
  assert.equal(l.overage, 6.95, 'measured minus charged');
  assert.equal(r.sampleMs, 1000);
});

test('tree fallback carries the reason: job gone, access denied, bound, foreign, helper missing', () => {
  const tree = () => [10, 11];
  const run = (l, reply) => buildJobsReport({ leases: [l], table0: T0, table1: T1, sampleMs: 1000, platform: 'win32', jobOf: () => reply, treeOf: tree }).leases[0];
  const gone = run(lease(), { ok: false, reason: 'OpenJobObject failed, Win32 error 2' });
  assert.equal(gone.source, 'tree');
  assert.match(gone.reason, /^job: job gone/);
  assert.deepEqual(gone.members.map((m) => m.pid).sort(), [10, 11]);
  assert.match(run(lease(), { ok: false, reason: 'OpenJobObject failed, Win32 error 5 (access denied)' }).reason, /access denied/);
  assert.match(run(lease({ bound: true }), null).reason, /bound lease/);
  assert.match(run(lease({ foreign: true }), null).reason, /another ledger/);
  assert.match(run(lease(), null).reason, /native helper unavailable/);
  assert.equal(jobReason({ ok: true, pids: [] }), null);
  assert.equal(jobNameOf('abc'), 'Local\\ac-lease-abc');
  const linux = buildJobsReport({ leases: [lease()], table0: T0, table1: T1, sampleMs: 1000, platform: 'linux', jobOf: () => { throw new Error('never asked'); }, treeOf: tree }).leases[0];
  assert.equal(linux.source, 'tree');
  assert.equal(linux.reason, null, 'off Windows the tree is the normal source');
});

test('--no-sample: one snapshot, cpu is null, totals have no cpu, the text says so', () => {
  const r = buildJobsReport({ leases: [lease()], table0: T1, table1: null, sampleMs: null, platform: 'linux', treeOf: () => [10, 11] });
  assert.equal(r.sampleMs, null);
  assert.ok(r.leases[0].members.every((m) => m.cpu === null));
  assert.equal(r.leases[0].totals.cpu, null);
  assert.equal(r.leases[0].totals.ramMb, 260);
  assert.match(formatJobs(r), /one snapshot: cpu not measured/);
});

test('rows without memory (off Windows) give null ram, not 0', () => {
  const t = [{ pid: 10, ppid: 1, name: 'a', cpuMs: 0, startedAt: 5 }];
  const r = buildJobsReport({ leases: [lease()], table0: t, platform: 'linux', treeOf: () => [10] });
  assert.equal(r.leases[0].members[0].ramMb, null);
  assert.equal(r.leases[0].totals.ramMb, null);
});

test('the text form caps at 40 rows unless all, and names the hidden count', () => {
  const big = [row(10, 1, 'root', 0, 1)];
  for (let i = 0; i < 59; i += 1) big.push(row(100 + i, 10, 'w.exe', 0, 1));
  const r = buildJobsReport({ leases: [lease()], table0: big, platform: 'linux', treeOf: () => big.map((x) => x.pid) });
  assert.equal(r.leases[0].members.length, 60, 'json keeps every member');
  const text = formatJobs(r);
  assert.equal(text.split('\n').filter((l) => /w\.exe|root/.test(l)).length, JOB_ROWS_DEFAULT);
  assert.match(text, /\.\.\. 20 more \(use --all\)/);
  assert.match(text.split('\n')[0], /^lease a1b2 pid 10 \[suite-x\] @proj-a, box 8, measured 14.95 cpu, 60 members \(tree\)/);
  assert.equal(formatJobs(r, { rows: null }).split('\n').filter((l) => /w\.exe|root/.test(l)).length, 60);
  assert.equal(formatJobs({ leases: [], sampleMs: null }), 'no live leases');
});

test('treePids: the recorded tree united with the live walk; a reused pid is not ours', () => {
  const recorded = { v: 1, root: { pid: 10, creationTime: 1010 }, procs: [{ pid: 12, creationTime: 1012, image: 'postgres.exe' }, { pid: 20, creationTime: 9999, image: 'old.exe' }] };
  assert.deepEqual(treePids(T1, lease(), recorded).sort((a, b) => a - b), [10, 11, 12, 13], 'walk finds 11 and 13; the record adds the detached 12; pid 20 was reused');
  assert.deepEqual(treePids(T1, lease({ pid: 999 })), [], 'a dead lease pid has no members');
});

test('collectJobsReport: two snapshots around one wait, then one jobpids per ordinary lease; bound and foreign leases are not asked', async () => {
  const snaps = [T0, T1]; const asked = []; const waits = []; let t = 5000;
  const r = await collectJobsReport({
    leases: [lease(), lease({ id: 'b2', bound: true }), lease({ id: 'c3', foreign: true })],
    snap: async () => snaps.shift(), jobPids: async (n) => { asked.push(n); return { ok: true, cpuMs: 0, total: 3, active: 3, pids: [10, 11, 12] }; },
    sleep: async (ms) => { waits.push(ms); t += ms + 20; }, now: () => t, sampleMs: 1000, platform: 'win32', dir: 'D',
  });
  assert.deepEqual(asked, ['Local\\ac-lease-a1b2']);
  assert.deepEqual(waits, [1000]);
  assert.equal(r.sampleMs, 1020, 'the real elapsed time is the divisor');
  assert.equal(r.leases[0].source, 'job');
  assert.equal(r.leases[1].source, 'tree');
  assert.equal(r.dir, 'D');
  const none = await collectJobsReport({ leases: [lease()], snap: async () => null, fallbackTable: () => null });
  assert.equal(none.ok, false);
});

// ---------------------------------------------------------------- the CLI verb on a seeded ledger, helper faked

async function seeded(fn) {
  const root = mkdtempSync(join(tmpdir(), 'rq jobs '));
  const env = { ...process.env, CI_BUDGET_DIR: join(root, 'ledger'), CI_LOCAL_LOCK_DIR: join(root, 'legacy'), CLAUDE_CONFIG_DIR: join(root, 'cfg'), CI_LOCAL_BUDGET: '16' };
  for (const k of ['RESOURCE_QUEUE', 'CI_LOCAL_LOCK', 'AC_RESOURCE_LEASE', 'AC_RESOURCE_RULES', 'CI_BUDGET_RESOURCES']) delete env[k];
  const held = await acquireResources({ dir: env.CI_BUDGET_DIR, env, legacyDir: env.CI_LOCAL_LOCK_DIR, box: 3, label: 'jobs-holder', heartbeat: 'off', registerExit: false, log: () => {} });
  try { await fn({ env, held }); } finally { held.release(); rmSync(root, { recursive: true, force: true }); }
}
const run = async (argv, io) => {
  const lines = []; const errs = [];
  const code = await cli(argv, { out: (l) => lines.push(l), err: (l) => errs.push(l), ...io });
  return { code, out: lines.join('\n'), err: errs.join('\n') };
};

test('jobs --json on a seeded ledger returns the report shape, with the job members from the faked helper', async () => {
  await seeded(async ({ env, held }) => {
    const pid = process.pid;
    const rows = [row(pid, 1, 'node.exe', 100, 80), row(pid + 1, 1, 'postgres.exe', 50, 90)];
    let closed = 0; const names = [];
    const helper = { snap: async () => rows, jobPids: async (n) => { names.push(n); return { ok: true, cpuMs: 1, total: 2, active: 2, pids: [pid, pid + 1] }; }, close: () => { closed += 1; } };
    const r = await run(['jobs', '--json'], { env, jobs: { platform: 'win32', startHelper: () => helper, sleep: async () => {}, sampleMs: 10 } });
    assert.equal(r.code, 0, r.err);
    const rep = JSON.parse(r.out);
    assert.equal(rep.ok, true);
    assert.equal(rep.leases.length, 1);
    const l = rep.leases[0];
    assert.equal(l.id, held.id);
    assert.equal(l.label, 'jobs-holder');
    assert.equal(l.declared, 3);
    assert.equal(l.source, 'job');
    assert.deepEqual(l.members.map((m) => m.pid).sort((a, b) => a - b), [pid, pid + 1]);
    assert.deepEqual(names, [`Local\\ac-lease-${held.id}`]);
    assert.equal(closed, 1, 'the helper is closed');
    for (const k of ['pid', 'ppid', 'name', 'cpu', 'cpuMs', 'ramMb', 'startedAt']) assert.ok(k in l.members[0], k);
    assert.deepEqual(Object.keys(l.totals), ['count', 'cpu', 'ramMb', 'wsMb']);
    // one lease id, text form, job gone: tree fallback with the reason, and no error
    const gone = { ...helper, jobPids: async () => ({ ok: false, reason: 'OpenJobObject failed, Win32 error 2' }) };
    const t = await run(['jobs', held.id, '--no-sample'], { env, jobs: { platform: 'win32', startHelper: () => gone } });
    assert.equal(t.code, 0, t.err);
    assert.match(t.out, new RegExp(`^lease ${held.id} pid \\d+ \\[jobs-holder\\].*\\(tree; job: job gone`));
  });
});

test('jobs with an unknown lease id exits 2 and names the leases that exist; bad options exit 2', async () => {
  await seeded(async ({ env, held }) => {
    const r = await run(['jobs', 'nosuch'], { env, jobs: { platform: 'linux', processTable: () => [] } });
    assert.equal(r.code, 2);
    assert.match(r.err, new RegExp(`no lease "nosuch"; live leases: ${held.id}`));
    assert.equal((await run(['jobs', '--bogus'], { env })).code, 2);
    assert.equal((await run(['jobs', 'a', 'b'], { env })).code, 2);
  });
});

test('jobs off Windows reads the process tree and never starts a helper', async () => {
  await seeded(async ({ env }) => {
    const t = [row(process.pid, 1, 'node', 10, null), row(process.pid + 5, process.pid, 'child', 10, null)];
    const r = await run(['jobs', '--json', '--no-sample'], { env, jobs: { platform: 'linux', processTable: () => t, startHelper: () => { throw new Error('no helper off Windows'); } } });
    assert.equal(r.code, 0, r.err);
    const l = JSON.parse(r.out).leases[0];
    assert.equal(l.source, 'tree');
    assert.deepEqual(l.members.map((m) => m.pid).sort((a, b) => a - b), [process.pid, process.pid + 5]);
    assert.equal(l.totals.ramMb, null);
  });
});

test('jobs on an empty ledger says there are no live leases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rq jobs '));
  try {
    const env = { ...process.env, CI_BUDGET_DIR: join(root, 'ledger'), CI_LOCAL_LOCK_DIR: join(root, 'legacy'), CLAUDE_CONFIG_DIR: join(root, 'cfg') };
    const r = await run(['jobs'], { env, jobs: { platform: 'linux', processTable: () => [] } });
    assert.equal(r.code, 0);
    assert.equal(r.out, 'no live leases');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
