// The per-lease temp folder of the resource queue (docs/resource-queue.md, "Per-lease temp folder"): the environment of a
// leased command, nested reuse, removal at release, the live-process and locked-file cases, the stale sweep, the off
// switch, the unwritable-base fallback and the status field. Fake lease, fake spawn, fake process table: no real
// process is stopped. Sandboxes are temp folders named ac-*.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import {
  mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, utimesSync, symlinkSync, lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runUnderQueue } from '../scripts/resource-queue.mjs';
import { resourceStatus, formatResourceStatus } from '../scripts/ci-budget.mjs';
import { writeTree } from '../scripts/lib/reaper.mjs';
import {
  leaseTmpSettings, applyLeaseTmpEnv, removeLeaseTmp, sweepStaleLeaseTmp, leaseProcsAlive, tmpNoteFile, SWEEP_STAMP,
} from '../scripts/lib/lease-tmp.mjs';
import { makeWorld } from './resource-queue-world.mjs';

const ID = '1a'.repeat(6);
const sandbox = () => mkdtempSync(join(tmpdir(), 'ac-lease-tmp-test-'));
const BASE_REQ = { box: 1, resources: {}, ramMb: 0, limits: {}, monitored: false, reapTree: false };

/** One leased run: a fake lease named ID whose release is logged, a fake spawn that records the environment it was given. */
function harness({ base, ledgerDir = '', env = {}, leaseTmp, rm, ledger, onSpawn, request = BASE_REQ } = {}) {
  const seen = { env: null, order: [], dirAtSpawn: false, lines: [] };
  const lease = {
    id: ID, dir: ledgerDir, trackable: false, bound: false, off: false, cleared: false, released: false,
    release() { this.released = true; seen.order.push(`release (folder ${seen.env && existsSync(seen.env.TEMP ?? '') ? 'present' : 'absent'})`); },
    checkCleared: () => false,
  };
  const io = {
    env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '', ...env }, err: (l) => seen.lines.push(l), acquire: async () => lease,
    leaseTmp: leaseTmp ?? { on: true, base, staleMs: 86_400_000 }, startHelper: () => null, rm, ledger,
    spawn: (_f, _a, o) => {
      seen.env = o.env; seen.dirAtSpawn = existsSync(o.env.TEMP ?? '');
      const c = new EventEmitter(); c.pid = 5; c.kill = () => {};
      onSpawn?.(o.env);
      setImmediate(() => c.emit('exit', 0, null));
      return c;
    },
  };
  const run = () => runUnderQueue({ request, label: 't', cmd: ['x'] }, io);
  return { io, lease, seen, run };
}

delete process.env.CI_LOCAL_LOCK; // like the other queue tests: a leased run, never the bypass

test('the leased command gets one TEMP, TMP, TMPDIR and AC_LEASE_TMP, whatever the inherited casing; the folder is gone after release', async () => {
  const base = sandbox();
  try {
    const h = harness({ base, env: { Temp: 'C:\\old', tmp: 'C:\\old2', TMPDIR: '/old', ac_lease_tmp: 'x', KEEP: '1' } });
    assert.equal(await h.run(), 0);
    const dir = join(base, `ac-lease-${ID}`);
    const keys = Object.keys(h.seen.env).filter((k) => /^(temp|tmp|tmpdir|ac_lease_tmp)$/i.test(k)).sort();
    assert.deepEqual(keys, ['AC_LEASE_TMP', 'TEMP', 'TMP', 'TMPDIR']);
    for (const k of keys) assert.equal(h.seen.env[k], dir);
    assert.equal(h.seen.env.KEEP, '1');
    assert.equal(h.seen.dirAtSpawn, true, 'created before the spawn');
    assert.match(h.seen.order[0], /folder present/, 'still there at release');
    assert.equal(existsSync(dir), false, 'removed after release');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('a nested lease reuses the outer folder: no new folder, and the inner run never removes it', async () => {
  const base = sandbox(); const w = makeWorld();
  try {
    const outerLease = await w.acq({ box: 1, label: 'outer' });
    const outer = join(base, `ac-lease-${outerLease.id}`);
    mkdirSync(outer);
    const h = harness({
      base, env: { AC_RESOURCE_LEASE: outerLease.id, TEMP: outer, TMP: outer, TMPDIR: outer, AC_LEASE_TMP: outer },
      ledger: w.opts, request: { ...BASE_REQ, resources: { pool: 1 } },
    });
    assert.equal(await h.run(), 0);
    assert.equal(h.seen.env.TEMP, outer);
    assert.equal(h.seen.env.AC_LEASE_TMP, outer);
    assert.equal(existsSync(join(base, `ac-lease-${ID}`)), false, 'no folder of its own');
    assert.equal(existsSync(outer), true, 'the outer folder is not removed by the inner run');
  } finally { rmSync(base, { recursive: true, force: true }); w.done(); }
});

test('a recorded process of the lease still running: the folder stays; once it is gone, it goes', async () => {
  const base = sandbox(); const ledgerDir = sandbox();
  try {
    writeTree(ledgerDir, ID, { v: 1, root: { pid: 100, creationTime: 1 }, procs: [{ pid: 4242, creationTime: 7, image: 'db.exe', parentPid: 100 }] });
    let rows = [{ pid: 4242, ppid: 1, name: 'db.exe', creationTime: 7 }];
    const h = harness({ base, ledgerDir, ledger: { reapSeams: { table: () => rows } } });
    assert.equal(await h.run(), 0);
    const dir = join(base, `ac-lease-${ID}`);
    assert.equal(existsSync(dir), true, 'a live member keeps the folder');
    assert.ok(h.seen.lines.some((l) => /still running/.test(l)));
    rows = [{ pid: 4242, ppid: 1, name: 'other.exe', creationTime: 99 }]; // pid reused by an unrelated process
    const h2 = harness({ base, ledgerDir, ledger: { reapSeams: { table: () => rows } } });
    assert.equal(await h2.run(), 0);
    assert.equal(existsSync(dir), false, 'a reused pid is not a member');
  } finally { rmSync(base, { recursive: true, force: true }); rmSync(ledgerDir, { recursive: true, force: true }); }
});

test('leaseProcsAlive: job members count, the wrapper does not, an unreadable table counts as alive', () => {
  assert.equal(leaseProcsAlive({ table: [{ pid: 9, creationTime: 1 }], jobPids: [9], selfPids: [] }), true);
  assert.equal(leaseProcsAlive({ table: [{ pid: 9, creationTime: 1 }], jobPids: [9], selfPids: [9] }), false);
  assert.equal(leaseProcsAlive({ table: null, jobPids: [], selfPids: [] }), true);
  assert.equal(leaseProcsAlive({ table: [], jobPids: [9], selfPids: [] }), false);
});

test('a locked file that blocks the removal is tolerated: the run still ends with its own exit code and the folder stays', async () => {
  const base = sandbox();
  try {
    const h = harness({ base, rm: () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; } });
    assert.equal(await h.run(), 0);
    assert.equal(existsSync(join(base, `ac-lease-${ID}`)), true);
    assert.ok(h.seen.lines.some((l) => /could not remove/.test(l)));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('the off switch leaves TEMP untouched and makes no folder', async () => {
  const base = sandbox();
  try {
    const h = harness({ base, leaseTmp: { on: false, base: '', staleMs: 1 }, env: { TEMP: 'C:\\mine' } });
    assert.equal(await h.run(), 0);
    assert.equal(h.seen.env.TEMP, 'C:\\mine');
    assert.equal(h.seen.env.AC_LEASE_TMP, undefined);
    assert.equal(existsSync(join(base, `ac-lease-${ID}`)), false);
    assert.equal(leaseTmpSettings((k) => (k === 'lease_tmp_dir' ? 'Off' : 24)).on, false);
    assert.equal(leaseTmpSettings(() => '', { tmp: () => '/x/tmp' }).base.endsWith('tmp'), true);
    assert.equal(leaseTmpSettings((k, d) => (k === 'lease_tmp_stale_hours' ? 2 : d), { tmp: () => '/x' }).staleMs, 2 * 3_600_000);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('an unwritable base falls back to the old behaviour, logs one line and never fails the run', async () => {
  const root = sandbox();
  try {
    const blocker = join(root, 'a-file');
    writeFileSync(blocker, 'x');
    const h = harness({ base: join(blocker, 'sub'), env: { TEMP: 'C:\\mine' } });
    assert.equal(await h.run(), 0);
    assert.equal(h.seen.env.TEMP, 'C:\\mine');
    assert.equal(h.seen.env.AC_LEASE_TMP, undefined);
    assert.equal(h.seen.lines.filter((l) => /not usable/.test(l)).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the stale sweep: age, prefix-only and the hourly rate limit', () => {
  const base = sandbox(); const ledger = sandbox();
  try {
    const now = Date.now(); const old = (now - 48 * 3_600_000) / 1000;
    const mk = (name, ageOld = true) => { const d = join(base, name); mkdirSync(d); writeFileSync(join(d, 'f.txt'), 'x'); if (ageOld) utimesSync(d, old, old); return d; };
    const stale = mk('ac-lease-111111111111');
    const fresh = mk('ac-lease-222222222222', false);
    const leased = mk('ac-lease-333333333333'); writeFileSync(join(ledger, 'lease-333333333333.json'), '{}');
    const treed = mk('ac-lease-444444444444'); writeFileSync(join(ledger, 'lease-444444444444.tree'), '{}');
    const other = mk('keep-me'); const short = mk('ac-lease-xyz'); const file = join(base, 'ac-lease-555555555555'); writeFileSync(file, 'f');
    writeFileSync(tmpNoteFile(ledger, '666666666666'), 'x'); // an orphaned note
    const r1 = sweepStaleLeaseTmp({ base, ledgerDir: ledger, staleMs: 24 * 3_600_000, now });
    assert.equal(r1.ran, true);
    assert.deepEqual(r1.removed, ['ac-lease-111111111111']);
    assert.equal(existsSync(stale), false);
    for (const d of [fresh, leased, treed, other, short, file]) assert.equal(existsSync(d), true, `${d} stays`);
    assert.equal(existsSync(tmpNoteFile(ledger, '666666666666')), false);
    assert.ok(existsSync(join(ledger, SWEEP_STAMP)));
    const again = mk('ac-lease-777777777777');
    assert.equal(sweepStaleLeaseTmp({ base, ledgerDir: ledger, staleMs: 24 * 3_600_000, now: now + 59 * 60_000 }).ran, false, 'rate limited');
    assert.equal(existsSync(again), true);
    const r2 = sweepStaleLeaseTmp({ base, ledgerDir: ledger, staleMs: 24 * 3_600_000, now: now + 61 * 60_000 });
    assert.equal(r2.ran, true);
    assert.deepEqual(r2.removed, ['ac-lease-777777777777']);
  } finally { rmSync(base, { recursive: true, force: true }); rmSync(ledger, { recursive: true, force: true }); }
});

test('the stale sweep and removeLeaseTmp never follow a junction or symlink out of the base', (t) => {
  const base = sandbox(); const ledger = sandbox(); const outside = sandbox();
  try {
    writeFileSync(join(outside, 'precious.txt'), 'keep');
    const now = Date.now(); const old = (now - 48 * 3_600_000) / 1000;
    const inside = join(base, `ac-lease-${'a1'.repeat(6)}`); mkdirSync(inside);
    const linked = join(base, `ac-lease-${'b2'.repeat(6)}`);
    try {
      symlinkSync(outside, join(inside, 'link'), 'junction');
      symlinkSync(outside, linked, 'junction');
    } catch (e) { t.skip(`cannot create a junction or symlink here (${e.code || e.message})`); return; }
    utimesSync(inside, old, old);
    const r = sweepStaleLeaseTmp({ base, ledgerDir: ledger, staleMs: 24 * 3_600_000, now });
    assert.deepEqual(r.removed, [`ac-lease-${'a1'.repeat(6)}`], 'the folder holding a link goes; a link named like a lease folder is skipped');
    assert.equal(existsSync(inside), false);
    assert.equal(existsSync(join(outside, 'precious.txt')), true, 'the link target outside the base survives the sweep');
    assert.equal(lstatSync(linked).isSymbolicLink(), true, 'a link named like a lease folder is left alone');
    const own = join(base, `ac-lease-${'c3'.repeat(6)}`); mkdirSync(own);
    symlinkSync(outside, join(own, 'link'), 'junction');
    assert.equal(removeLeaseTmp(own), true);
    assert.equal(existsSync(join(outside, 'precious.txt')), true, 'the link target outside the base survives removeLeaseTmp');
  } finally {
    for (const d of [base, ledger, outside]) rmSync(d, { recursive: true, force: true });
  }
});

test('a relative or unexpanded lease_tmp_dir turns the feature off with a reason; an absolute one stays on', () => {
  const abs = resolve(tmpdir(), 'ac-abs');
  for (const v of ['.', '..', 'tmp', '~/x', '%TEMP%\\x', '$TMPDIR/x']) {
    const s = leaseTmpSettings((k) => (k === 'lease_tmp_dir' ? v : 24));
    assert.equal(s.on, false, v);
    assert.equal(s.base, '', v);
    assert.match(s.reason, /absolute path/, v);
  }
  const ok = leaseTmpSettings((k) => (k === 'lease_tmp_dir' ? abs : 24));
  assert.equal(ok.on, true);
  assert.equal(ok.base, abs);
  assert.equal(ok.reason, undefined);
  assert.equal(leaseTmpSettings(() => '', { tmp: () => abs }).on, true, 'empty means the system temp folder');
});

test('a relative lease_tmp_dir logs one line and the run keeps its temp folder', async () => {
  const cwdBefore = process.cwd();
  const h = harness({ leaseTmp: leaseTmpSettings((k) => (k === 'lease_tmp_dir' ? '.' : 24)), env: { TEMP: 'C:\\mine' } });
  assert.equal(await h.run(), 0);
  assert.equal(h.seen.env.TEMP, 'C:\\mine');
  assert.equal(h.seen.env.AC_LEASE_TMP, undefined);
  assert.equal(h.seen.lines.filter((l) => /absolute path/.test(l)).length, 1);
  assert.equal(existsSync(join(cwdBefore, `ac-lease-${ID}`)), false);
});

test('applyLeaseTmpEnv does not change its input', () => {
  const env = { temp: 'a', PATH: 'p' };
  const out = applyLeaseTmpEnv(env, '/d');
  assert.deepEqual(env, { temp: 'a', PATH: 'p' });
  assert.equal(out.TEMP, '/d');
  assert.equal('temp' in out, false);
});

test('status shows the lease temp folder: one short item in the text, a field in the json', async () => {
  const w = makeWorld(); const base = sandbox();
  try {
    const lease = await w.acq({ box: 1, label: 'job' });
    const dir = join(base, `ac-lease-${lease.id}`);
    writeFileSync(tmpNoteFile(w.dir, lease.id), dir);
    const st = resourceStatus({ ...w.opts, sample: false });
    const holder = st.resources[0].holders.find((x) => x.id === lease.id);
    assert.equal(holder.tmp, dir);
    assert.match(formatResourceStatus(st), new RegExp(`tmp ${dir.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`));
    lease.release();
    assert.equal(existsSync(tmpNoteFile(w.dir, lease.id)), false, 'release drops the note');
  } finally { rmSync(base, { recursive: true, force: true }); w.done(); }
});

test('a live Windows Job Object member keeps the folder at release; once it is gone the folder goes', { skip: process.platform !== 'win32' }, async () => {
  const base = sandbox();
  try {
    const runWith = async (members) => {
      const helper = {
        snap: async () => [], ports: async () => [], close() {},
        jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: [process.pid] } }),
        jobQuery: async () => ({ ok: true, cpuMs: 1, total: 1 + members.length, active: 1 + members.length, pids: [process.pid, ...members] }),
      };
      const h = harness({
        base, request: { ...BASE_REQ, reapTree: true },
        ledger: { reap: { policy: 'on', firstTickMs: 10, trackMs: 20 }, reapSeams: { table: () => members.map((pid) => ({ pid, ppid: 1, name: 'db.exe', creationTime: 1 })) } },
      });
      h.lease.trackable = true; h.lease.track = () => {};
      Object.assign(h.io, { platform: 'win32', startHelper: () => helper, rules: { cpu: {}, rules: [] } });
      return { h, code: await h.run() };
    };
    const dir = join(base, `ac-lease-${ID}`);
    const a = await runWith([4321]);
    assert.equal(a.code, 0);
    assert.equal(existsSync(dir), true, 'a live job member keeps the folder');
    assert.ok(a.h.seen.lines.some((l) => /still running/.test(l)));
    const b = await runWith([]);
    assert.equal(b.code, 0);
    assert.equal(existsSync(dir), false, 'no member left: the folder goes');
  } finally { rmSync(base, { recursive: true, force: true }); }
});
