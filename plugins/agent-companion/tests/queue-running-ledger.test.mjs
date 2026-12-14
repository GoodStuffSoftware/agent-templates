// Queue: cancel and slow down a running job, the ledger side. The app writes lease-<id>.cancel and lease-<id>.slow; the job's wrapper
// writes lease-<id>.ctl. Own temp ledger, fake clock and liveness; the one test with real processes starts small waiting Node
// processes itself (hidden window) and the reaper policy is off, so nothing is ever ended. Never the live queue.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import './isolate.mjs';
import {
  acquire, acquireResources, resourceStatus, sweepLedger, releaseLease, setLeaseCancel, setLeaseSlow, clearLeaseSlow, defaultReapTable,
  setTicketCancel, appendCancelRecord, recentCancels, capNames,
} from '../scripts/ci-budget.mjs';
import { writeTree } from '../scripts/lib/reaper.mjs';

const MIN = 60_000;
const NO_RULES = { version: 1, resources: {}, classes: [], rules: [] };
const NOID = ['bbbb22', '223333'].join('');
const NO_CTL_TEXT = "This job was started by a version that can't be stopped or slowed down here.";

function world(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-run-'));
  const w = { dir, t: 1_700_000_000_000, dead: new Set(), table: [], reads: 0 };
  w.now = () => w.t;
  w.opts = (o = {}) => ({
    dir, now: w.now, sleep: () => {}, isAlive: (p) => !w.dead.has(p), sampler: () => 0,
    budget: 8, cores: 8, staleMs: 1e12, rules: NO_RULES, env: {}, legacyDir: join(dir, 'legacy'), log: () => {},
    registerExit: false, heartbeat: 'off', session: '', project: 'p', repo: 'r', worktree: dir,
    freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3,
    reap: { policy: 'off', never: '' }, reapSeams: { table: () => { w.reads += 1; return w.table; } }, ...extra, ...o,
  });
  w.files = (re) => readdirSync(dir).filter((n) => re.test(n));
  w.lease = (pid = 900) => {
    const before = new Set(w.files(/^lease-[0-9a-f]+\.json$/));
    const l = acquire(w.opts({ kind: 'targeted', pid }));
    const name = w.files(/^lease-[0-9a-f]+\.json$/).find((n) => !before.has(n));
    const id = name.slice(6, -5);
    const rec = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    return { l, id, startedAt: rec.startedAt, pid };
  };
  w.write = (name, obj) => writeFileSync(join(dir, name), typeof obj === 'string' ? obj : JSON.stringify(obj));
  w.read = (name) => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  w.ctl = (id, o = {}) => w.write(`lease-${id}.ctl`, {
    v: 1, at: w.t, pid: 900, state: 'running', req: 0, can: { cancel: true, slow: true }, why: { cancel: null, slow: null }, slow: false, ended: null, left: [], ...o,
  });
  w.status = (o = {}) => resourceStatus(w.opts(o));
  w.holder = (id, o = {}) => {
    for (const r of w.status(o).resources) { const h = r.holders.find((x) => x.id === id); if (h) return h; }
    return null;
  };
  w.done = () => rmSync(dir, { recursive: true, force: true });
  return w;
}
// The tombstone (.cleared) a sweep or a manual release leaves is not one of the side files.
const leaseFilesOf = (w, id) => w.files(new RegExp(`^lease-${id}\\.(?!cleared$)`));

// ---------------------------------------------------------------- the file list

test('release removes the lease and the cancel, slow and ctl files with it', () => {
  const w = world();
  try {
    const { l, id } = w.lease();
    w.ctl(id); w.write(`lease-${id}.cancel`, { at: w.t, by: 'operator' }); w.write(`lease-${id}.slow`, { at: w.t, by: 'operator' });
    assert.ok(leaseFilesOf(w, id).length >= 4);
    l.release();
    assert.deepEqual(leaseFilesOf(w, id), []);
  } finally { w.done(); }
});

test('a sweep that clears a dead lease and releaseLease take the same files', () => {
  const w = world();
  try {
    const a = w.lease(901);
    for (const x of ['ctl', 'cancel', 'slow']) w.write(`lease-${a.id}.${x}`, { at: w.t, by: 'operator' });
    w.dead.add(901);
    sweepLedger(w.opts());
    assert.deepEqual(leaseFilesOf(w, a.id), [], 'process is gone: the lease and its side files go');
    // releaseLease (the manual release)
    for (const f of w.files(/^lease-/)) rmSync(join(w.dir, f));
    const b = w.lease(902);
    for (const x of ['ctl', 'cancel', 'slow']) w.write(`lease-${b.id}.${x}`, { at: w.t, by: 'operator' });
    assert.equal(releaseLease(w.opts({ id: b.id })).ok, true);
    assert.deepEqual(leaseFilesOf(w, b.id), []);
  } finally { w.done(); }
});

test('leftovers of a lease that is gone are taken after 5 minutes, not before', () => {
  const w = world();
  try {
    const keep = w.lease();
    for (const x of ['ctl', 'cancel', 'slow']) { w.write(`lease-${NOID}.${x}`, { at: 1 }); }
    w.status({ sweep: true });
    assert.equal(w.files(new RegExp(`^lease-${NOID}\\.`)).length, 3, 'fresh leftovers stay');
    const old = new Date(Date.now() - 6 * MIN);
    for (const x of ['ctl', 'cancel', 'slow']) utimesSync(join(w.dir, `lease-${NOID}.${x}`), old, old);
    w.status({ sweep: true });
    assert.deepEqual(w.files(new RegExp(`^lease-${NOID}\\.`)), []);
    assert.equal(existsSync(join(w.dir, `lease-${keep.id}.json`)), true, 'the live lease is not touched');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- the setters

test('setters: a bad id and a lease that is not there', () => {
  const w = world();
  try {
    for (const fn of [setLeaseCancel, setLeaseSlow, clearLeaseSlow]) {
      assert.equal(fn(w.opts(), '../x').code, 'bad-id');
      assert.equal(fn(w.opts(), 42).code, 'bad-id');
      const r = fn(w.opts(), NOID, { startedAt: 1 });
      assert.deepEqual([r.ok, r.code], [false, 'ended']);
    }
    assert.deepEqual(w.files(/\.(cancel|slow)$/), []);
  } finally { w.done(); }
});

test('setters: no .ctl answers no-ctl with the sentence and writes nothing', () => {
  const w = world();
  try {
    const { id, startedAt } = w.lease();
    for (const fn of [setLeaseCancel, setLeaseSlow]) {
      const r = fn(w.opts(), id, { startedAt });
      assert.deepEqual([r.ok, r.code, r.error], [false, 'no-ctl', NO_CTL_TEXT]);
    }
    w.write(`lease-${id}.ctl`, '{"v":1,"sta'); // broken: counts as absent
    assert.equal(setLeaseCancel(w.opts(), id, { startedAt }).code, 'no-ctl');
    assert.deepEqual(w.files(/\.(cancel|slow)$/), []);
  } finally { w.done(); }
});

test('setters: not-possible carries the sentence from .ctl', () => {
  const w = world();
  try {
    const { id, startedAt } = w.lease();
    w.ctl(id, { can: { cancel: false, slow: false }, why: { cancel: 'It runs a thing others use.', slow: 'The queue cannot see all processes of this job.' } });
    const c = setLeaseCancel(w.opts(), id, { startedAt });
    assert.deepEqual([c.ok, c.code, c.error], [false, 'not-possible', 'It runs a thing others use.']);
    const s = setLeaseSlow(w.opts(), id, { startedAt });
    assert.deepEqual([s.ok, s.code, s.error], [false, 'not-possible', 'The queue cannot see all processes of this job.']);
    assert.deepEqual(w.files(/\.(cancel|slow)$/), []);
  } finally { w.done(); }
});

test('setLeaseCancel writes {at, by}, leaves no temp file, and a second request changes nothing', () => {
  const w = world();
  try {
    const { id, startedAt } = w.lease();
    w.ctl(id);
    const r = setLeaseCancel(w.opts(), id, { startedAt });
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(w.read(`lease-${id}.cancel`), { at: w.t, by: 'operator' });
    assert.deepEqual(w.files(/\.tmp-/), []);
    w.t += 5000;
    const again = setLeaseCancel(w.opts(), id, { startedAt });
    assert.equal(again.ok, true);
    assert.equal(w.read(`lease-${id}.cancel`).at, w.t - 5000, 'the file the wrapper may have answered is not rewritten');
    // and while the wrapper says it is cancelling, a file that was removed is not written again
    rmSync(join(w.dir, `lease-${id}.cancel`));
    w.ctl(id, { state: 'cancelling' });
    assert.equal(setLeaseCancel(w.opts(), id, { startedAt }).ok, true);
    assert.deepEqual(w.files(/\.cancel$/), []);
  } finally { w.done(); }
});

test('setLeaseSlow writes the file and clearLeaseSlow removes it; clearing needs no .ctl', () => {
  const w = world();
  try {
    const { id, startedAt } = w.lease();
    w.ctl(id);
    assert.deepEqual(setLeaseSlow(w.opts(), id, { startedAt }), { ok: true });
    assert.deepEqual(w.read(`lease-${id}.slow`), { at: w.t, by: 'operator' });
    assert.deepEqual(clearLeaseSlow(w.opts(), id, { startedAt }), { ok: true });
    assert.deepEqual(w.files(/\.slow$/), []);
    assert.deepEqual(clearLeaseSlow(w.opts(), id, { startedAt }), { ok: true }, 'clearing twice is fine');
    rmSync(join(w.dir, `lease-${id}.ctl`));
    w.write(`lease-${id}.slow`, { at: 1, by: 'operator' });
    assert.deepEqual(clearLeaseSlow(w.opts(), id, { startedAt }), { ok: true });
    assert.deepEqual(w.files(/\.slow$/), []);
  } finally { w.done(); }
});

test('setters: a different start time is another run, answered ended, and its files are not touched', () => {
  const w = world();
  try {
    const { id, startedAt } = w.lease();
    w.ctl(id); w.write(`lease-${id}.slow`, { at: 1, by: 'operator' });
    assert.equal(setLeaseCancel(w.opts(), id, { startedAt: startedAt + 1 }).code, 'ended');
    assert.equal(clearLeaseSlow(w.opts(), id, { startedAt: startedAt + 1 }).code, 'ended');
    assert.equal(existsSync(join(w.dir, `lease-${id}.slow`)), true);
    assert.equal(setLeaseSlow(w.opts(), id).code, 'bad-start', 'no startedAt: refused');
    assert.equal(setLeaseSlow(w.opts(), id, { startedAt }).ok, true);
  } finally { w.done(); }
});

test('setters: a job that ends between the write and the look leaves no file and answers ended', () => {
  const w = world();
  try {
    const { l, id, startedAt } = w.lease();
    w.ctl(id);
    const r = setLeaseCancel(w.opts({ afterCtlWrite: () => l.release() }), id, { startedAt });
    assert.deepEqual([r.ok, r.code], [false, 'ended']);
    assert.deepEqual(leaseFilesOf(w, id), []);
    const b = w.lease(903);
    w.ctl(b.id);
    const s = setLeaseSlow(w.opts({ afterCtlWrite: () => b.l.release() }), b.id, { startedAt: b.startedAt });
    assert.equal(s.code, 'ended');
    assert.deepEqual(leaseFilesOf(w, b.id), []);
  } finally { w.done(); }
});

test('setters: a file that cannot be written answers io, never throws', () => {
  const w = world();
  try {
    const { id, startedAt } = w.lease();
    w.ctl(id);
    mkdirSync(join(w.dir, `lease-${id}.slow`)); // a folder where the file belongs: the rename fails
    const r = setLeaseSlow(w.opts(), id, { startedAt });
    assert.deepEqual([r.ok, r.code], [false, 'io']);
    assert.deepEqual(w.files(/\.tmp-/), []);
    assert.doesNotThrow(() => setLeaseCancel(null, id), 'a missing ledger argument does not throw');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- status

test('status: a holder with a .ctl gets control; one without gets none; a broken .ctl is none', () => {
  const w = world();
  try {
    const a = w.lease(901);
    const b = w.lease(902);
    assert.equal('control' in w.holder(a.id, { sweep: false }), false, 'no .ctl: nothing added to the holder');
    w.ctl(a.id, {
      state: 'cancelling', can: { cancel: true, slow: false }, why: { cancel: null, slow: 'Not on this PC.' }, slow: true, slowCores: 2.456,
      left: [{ pid: 4242, name: 'node.exe' }, 'junk'], spared: [{ pid: 77, name: 'x'.repeat(100) }, 5, null],
    });
    w.write(`lease-${b.id}.ctl`, '[1,');
    assert.deepEqual(w.holder(a.id, { sweep: false }).control, {
      state: 'cancelling', can: { cancel: true, slow: false }, why: { cancel: null, slow: 'Not on this PC.' }, slow: true, slowCores: 2.46, left: [{ pid: 4242, name: 'node.exe' }], spared: [{ pid: 77, name: 'x'.repeat(80) }], refusal: null,
    });
    assert.equal('control' in w.holder(b.id, { sweep: false }), false);
  } finally { w.done(); }
});

test('status: the refusal code in .ctl reaches the holder control, so the page can say why', () => {
  const w = world();
  try {
    const a = w.lease(903);
    w.ctl(a.id, { state: 'refused', refusal: 'nothing-to-end', spared: [{ pid: 77, name: 'postgres.exe' }] });
    const c = w.holder(a.id, { sweep: false }).control;
    assert.equal(c.state, 'refused');
    assert.equal(c.refusal, 'nothing-to-end');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- a cancelled job whose wrapper has died

const row = (pid, creationTime) => ({ pid, ppid: 1, name: 'node.exe', creationTime });
const WRAPPER_START = 1_699_999_000_000;
function cancelled(w, procs, ctl = {}) {
  const a = w.lease(900);
  w.ctl(a.id, { state: 'cancelling', ...ctl });
  writeTree(w.dir, a.id, { v: 1, root: { pid: 900, creationTime: WRAPPER_START }, at: w.t, costMs: null, procs: procs.map((p) => ({ pid: p.pid, creationTime: p.creationTime, image: 'node.exe', parentPid: 900 })) });
  w.dead.add(900);
  return a;
}
// Counted = a live holder (a cleared lease is still listed by status, marked stale).
// A full sweep (the admit path) checks the start times; a cheap one (status, heartbeat) never reads the process table.
const counted = (w, id) => { sweepLedger(w.opts()); const h = w.holder(id); return h !== null && !h.stale; };
const countedCheap = (w, id) => { const h = w.holder(id); return h !== null && !h.stale; };

test('cancelling, wrapper gone, a recorded process alive: the lease stays, counted, until none is alive', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111), row(5002, 222)]);
    w.table = [row(5002, 222)];
    assert.equal(counted(w, a.id), true);
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.json`)), true);
    const held = w.status().resources.find((r) => r.holders.some((h) => h.id === a.id));
    assert.equal(held.held > 0, true, 'its capacity is still counted');
    w.table = [];
    w.t += 31_000; // the table read is shared for 30 s
    assert.equal(counted(w, a.id), false, 'none alive: the usual path clears it');
    assert.deepEqual(leaseFilesOf(w, a.id), [`lease-${a.id}.tree`], 'its files go with it; the tree stays for the orphan pass');
  } finally { w.done(); }
});

test('cancelling: the same number with another start time is not the recorded process', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111)]);
    w.table = [row(5001, 999)]; // the number was reused by a later process
    assert.equal(counted(w, a.id), false);
  } finally { w.done(); }
});

test('cancelling: kept at most 10 minutes after the wrapper was last seen', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111)]);
    w.table = [row(5001, 111)];
    w.t += 9 * MIN;
    assert.equal(counted(w, a.id), true);
    w.t += 2 * MIN;
    assert.equal(counted(w, a.id), false);
  } finally { w.done(); }
});

test('a dead wrapper whose .ctl does not say cancelling is cleared at once, as today', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111)], { state: 'running' });
    w.table = [row(5001, 111)];
    assert.equal(counted(w, a.id), false);
    const b = cancelled(w, [row(5001, 111)]);
    rmSync(join(w.dir, `lease-${b.id}.ctl`));
    assert.equal(counted(w, b.id), false, 'no .ctl: the same');
  } finally { w.done(); }
});

test('a live wrapper is never affected by the wait, and a cancelling lease without a tree is cleared', () => {
  const w = world();
  try {
    const a = w.lease(900);
    w.ctl(a.id, { state: 'cancelling' });
    w.table = [row(5001, 111)];
    assert.equal(counted(w, a.id), true);
    w.dead.add(900);
    assert.equal(counted(w, a.id), false, 'wrapper gone and no recorded tree: nothing to wait for');
  } finally { w.done(); }
});

test('real processes: the lease stays while a recorded Node process lives and goes when it has ended', async () => {
  const w = world({ reapSeams: {} });
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { windowsHide: true, stdio: 'ignore' });
  try {
    await new Promise((r) => { child.once('spawn', r); });
    const mine = defaultReapTable().find((r) => r.pid === child.pid);
    assert.ok(mine && mine.creationTime != null, 'the child is in the process table');
    const a = cancelled(w, [row(child.pid, mine.creationTime)]);
    assert.equal(counted(w, a.id), true, 'alive: kept');
    await new Promise((r) => { child.once('exit', r); child.kill(); });
    w.t += 31_000;
    assert.equal(counted(w, a.id), false, 'ended: cleared');
  } finally { child.kill(); w.done(); }
});

// ---------------------------------------------------------------- the cost of waiting for a cancelled job's processes

test('cancelling: no recorded pid exists -> the process table is not read at all', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111), row(5002, 222)]);
    w.dead.add(5001); w.dead.add(5002);
    for (let i = 0; i < 5; i += 1) { w.t += 1000; assert.equal(counted(w, a.id), false); }
    assert.equal(w.reads, 0);
  } finally { w.done(); }
});

test('cancelling: the table is read at most once per 30 s for all wrappers; the start time is checked from the shared answer', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111)]);
    w.table = [row(5001, 111), row(5002, 999)]; // 5002 is another process now
    const b = w.lease(901); // (this acquire sweeps once: that is the first read)
    w.t += 40_000; w.reads = 0;
    w.ctl(b.id, { state: 'cancelling' });
    writeTree(w.dir, b.id, { v: 1, root: { pid: 901, creationTime: WRAPPER_START }, at: w.t, costMs: null, procs: [{ pid: 5002, creationTime: 222, image: 'node.exe', parentPid: 901 }] });
    w.dead.add(901);
    for (let i = 0; i < 10; i += 1) { // ten polls from ten different wrappers (each makes its own settings) within 20 s
      w.t += 2000;
      sweepLedger(w.opts());
    }
    assert.equal(w.reads, 1, 'one read for the whole machine');
    assert.equal(counted(w, a.id), true);
    assert.equal(counted(w, b.id), false, 'the same number with another start time is not the process');
    w.t += 31_000;
    sweepLedger(w.opts());
    assert.equal(w.reads, 2, 'a new read after 30 s');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- a refused cancel can be asked again

test('setLeaseCancel: after the wrapper refused, a new click is a new request (the old file is replaced)', () => {
  const w = world();
  try {
    const { id, startedAt } = w.lease();
    w.ctl(id, { state: 'refused', req: w.t });
    w.write(`lease-${id}.cancel`, { at: w.t, by: 'operator' });
    w.t += 5000;
    const r = setLeaseCancel(w.opts(), id, { startedAt });
    assert.deepEqual(r, { ok: true });
    assert.equal(w.read(`lease-${id}.cancel`).at, w.t, 'a new `at` for the wrapper to answer');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- finding 5: a cancelled job's lease is kept when nothing can be proved

test('cancelling: a table that cannot be read, a read that throws and a damaged shared file keep the lease (up to 10 minutes)', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111)]);
    w.table = null; // the read answers nothing, and there are no older rows
    assert.equal(counted(w, a.id), true, 'unreadable: kept');
    w.t += 31_000;
    const reads = w.reads;
    w.opts = ((o) => (x = {}) => ({ ...o(x), reapSeams: { table: () => { w.reads += 1; throw new Error('boom'); } } }))(w.opts);
    assert.equal(counted(w, a.id), true, 'a read that throws: kept');
    assert.ok(w.reads > reads);
    w.t += 31_000;
    writeFileSync(join(w.dir, 'cancel-table.json'), JSON.stringify({ at: w.t - 100, rows: [null, 'x'] }));
    assert.equal(counted(w, a.id), true, 'a damaged shared file: kept');
    w.t += 11 * MIN;
    assert.equal(counted(w, a.id), false, 'past the limit it is cleared');
  } finally { w.done(); }
});

test('cancelling: a cheap sweep never reads the process table; a recorded pid that is alive keeps the lease', () => {
  const w = world();
  try {
    const a = cancelled(w, [row(5001, 111)]);
    w.table = [];
    w.reads = 0;
    assert.equal(countedCheap(w, a.id), true, 'the pid is alive: kept without a table');
    assert.equal(w.reads, 0);
    sweepLedger(w.opts());
    assert.equal(w.reads, 1, 'the full sweep reads once and finds none of them');
    assert.equal(countedCheap(w, a.id), false);
  } finally { w.done(); }
});

test('setters refuse a request without startedAt, so the run is always checked', () => {
  const w = world();
  try {
    const { id } = w.lease();
    w.ctl(id);
    for (const r of [setLeaseCancel(w.opts(), id), setLeaseSlow(w.opts(), id, {}), clearLeaseSlow(w.opts(), id)]) {
      assert.equal(r.ok, false); assert.equal(r.code, 'bad-start');
    }
    assert.deepEqual(w.files(/\.(cancel|slow)$/), []);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- a signal while the wrapper waits for a cancelled job

// A wrapper of the test's own: a real lease with the real exit and signal hooks (registerExit), a .ctl saying cancelling, a tree
// naming one process, then waitForControl with a control that never settles. The signal is emitted by the process itself (on Windows
// process.kill ends a process without its handlers), so the hooks and waitForControl's own handler both run, as for a real signal.
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const CHILD_SCRIPT = `
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquire } from ${JSON.stringify(pathToFileURL(join(SCRIPTS, 'ci-budget.mjs')).href)};
import { waitForControl } from ${JSON.stringify(pathToFileURL(join(SCRIPTS, 'resource-queue.mjs')).href)};
import { writeTree } from ${JSON.stringify(pathToFileURL(join(SCRIPTS, 'lib', 'reaper.mjs')).href)};
const [dir, pid, ct] = process.argv.slice(2);
acquire({
  dir, kind: 'targeted', budget: 8, cores: 8, staleMs: 1e12, rules: { version: 1, resources: {}, classes: [], rules: [] }, env: {}, legacyDir: join(dir, 'legacy'),
  log: () => {}, registerExit: true, heartbeat: 'off', session: '', project: 'p', repo: 'r', worktree: dir, sampler: () => 0,
  freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, reap: { policy: 'off', never: '' },
});
const id = readdirSync(dir).find((n) => /^lease-[0-9a-f]+\\.json$/.test(n)).slice(6, -5);
writeFileSync(join(dir, 'lease-' + id + '.ctl'), JSON.stringify({ v: 1, at: Date.now(), pid: process.pid, state: 'cancelling', req: 0, can: { cancel: true, slow: true }, why: { cancel: null, slow: null }, slow: false, ended: 0, left: [] }));
writeTree(dir, id, { v: 1, root: { pid: process.pid, creationTime: 1 }, at: Date.now(), costMs: null, procs: [{ pid: Number(pid), creationTime: Number(ct), image: 'node.exe', parentPid: process.pid }] });
console.log('ready ' + id);
waitForControl({ childGone() {}, settled: () => new Promise(() => {}) }, {});
setTimeout(() => process.emit('SIGTERM'), 200);
`;

test('a signal while the wrapper waits for a cancelled job keeps the lease and its side files; a sweep keeps it while a recorded process lives, then clears it', async () => {
  const w = world({ reapSeams: {} });
  const scriptDir = mkdtempSync(join(tmpdir(), 'rq-wrap-script-'));
  const script = join(scriptDir, 'wrapper.mjs');
  writeFileSync(script, CHILD_SCRIPT);
  const waiter = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { windowsHide: true, stdio: 'ignore' });
  let wrapper = null;
  try {
    await new Promise((r) => { waiter.once('spawn', r); });
    const mine = defaultReapTable().find((r) => r.pid === waiter.pid);
    assert.ok(mine && mine.creationTime != null, 'the job process is in the process table');
    wrapper = spawn(process.execPath, [script, w.dir, String(waiter.pid), String(mine.creationTime)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    wrapper.stdout.on('data', (d) => { out += d; }); wrapper.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((r) => { wrapper.once('exit', r); });
    assert.equal(code, 143, `the wrapper ended with the signal's code: ${err}`);
    const id = /ready ([0-9a-f]+)/.exec(out)?.[1];
    assert.ok(id, `the wrapper got as far as the wait: ${out} ${err}`);
    assert.deepEqual(leaseFilesOf(w, id).filter((n) => !n.endsWith('.hb')).sort(), [`lease-${id}.ctl`, `lease-${id}.json`, `lease-${id}.tree`], 'lease, .ctl and tree stay');
    assert.equal(w.read(`lease-${id}.ctl`).state, 'cancelling');
    w.dead.add(wrapper.pid);
    assert.equal(counted(w, id), true, 'a recorded process is alive: the lease is kept');
    await new Promise((r) => { waiter.once('exit', r); waiter.kill(); });
    w.t += 31_000;
    assert.equal(counted(w, id), false, 'none alive: cleared');
  } finally { waiter.kill(); wrapper?.kill(); rmSync(scriptDir, { recursive: true, force: true }); w.done(); }
});

// ---------------------------------------------------------------- the cancel record (cancels.jsonl)

const cancelRow = (w, o = {}) => ({
  id: 'job1', kind: 'run', startedAt: w.t - 5000, queuedAt: null, label: 'build', at: w.t - 1000, how: 'ended',
  spared: [], sparedMore: 0, left: [], leftMore: 0, ...o,
});
const cancelsPath = (w) => join(w.dir, 'cancels.jsonl');

test('cancels: no file is an empty list, and a status carries the list on the good return and on the error return', () => {
  const w = world();
  try {
    assert.deepEqual(recentCancels(w.dir, { now: w.t }), []);
    assert.deepEqual(w.status().cancels, []);
    appendCancelRecord(w.dir, cancelRow(w));
    assert.equal(w.status().cancels.length, 1);
    const bad = resourceStatus({ dir: join(w.dir, 'a-file'), now: w.now, rules: { version: 1, get resources() { throw new Error('boom'); } } });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.cancels, []);
  } finally { w.done(); }
});

test('cancels: oldest first, only the last 60 s, a record writes whole lines and the writer never throws', () => {
  const w = world();
  try {
    appendCancelRecord(w.dir, cancelRow(w, { id: 'old', at: w.t - 61_000 }));
    appendCancelRecord(w.dir, cancelRow(w, { id: 'a', at: w.t - 30_000 }));
    appendCancelRecord(w.dir, cancelRow(w, { id: 'b', at: w.t - 10_000, how: 'left', left: ['x.exe'], leftMore: 0 }));
    const got = recentCancels(w.dir, { now: w.t, sinceMs: 60_000 });
    assert.deepEqual(got.map((c) => c.id), ['a', 'b']);
    assert.equal(got[1].how, 'left');
    assert.doesNotThrow(() => appendCancelRecord(join(w.dir, 'no', 'such', 'folder'), cancelRow(w)));
    assert.doesNotThrow(() => appendCancelRecord(null, cancelRow(w)));
  } finally { w.done(); }
});

test('cancels: half a line, damaged lines and entries with a wrong type are skipped', () => {
  const w = world();
  try {
    const good = JSON.stringify(cancelRow(w, { id: 'good' }));
    const lines = [
      '{"id":"half","kind":"run","start', // a torn line in the middle
      'not json at all',
      JSON.stringify(cancelRow(w, { id: 5 })),
      JSON.stringify(cancelRow(w, { kind: 'other' })),
      JSON.stringify(cancelRow(w, { at: 'now' })),
      JSON.stringify(cancelRow(w, { how: 'gone' })),
      JSON.stringify(cancelRow(w, { spared: 'x' })),
      JSON.stringify(cancelRow(w, { left: [1, 2] })),
      JSON.stringify(cancelRow(w, { leftMore: '2' })),
      JSON.stringify(cancelRow(w, { startedAt: 'x' })),
      JSON.stringify([1, 2]), 'null', '',
      good,
    ];
    writeFileSync(cancelsPath(w), `${lines.join('\n')}\n{"id":"torn-at-the-end","kind":"ru`);
    assert.deepEqual(recentCancels(w.dir, { now: w.t }).map((c) => c.id), ['good']);
  } finally { w.done(); }
});

test('cancels: reads only the last 64 KB and drops a first line that is cut', () => {
  const w = world();
  try {
    const filler = JSON.stringify(cancelRow(w, { id: 'filler', label: 'x'.repeat(150) }));
    const n = Math.ceil((70 * 1024) / (filler.length + 1));
    const head = JSON.stringify(cancelRow(w, { id: 'too-early' }));
    writeFileSync(cancelsPath(w), `${head}\n${Array(n).fill(filler).join('\n')}\n${JSON.stringify(cancelRow(w, { id: 'last' }))}\n`);
    const got = recentCancels(w.dir, { now: w.t });
    assert.ok(got.length > 100 && got.length < n, `read a part of the file (${got.length} of ${n})`);
    assert.equal(got.at(-1).id, 'last');
    assert.equal(got.some((c) => c.id === 'too-early'), false);
    assert.equal(got.every((c) => c.id === 'filler' || c.id === 'last'), true, 'no cut line came through');
  } finally { w.done(); }
});

test('cancels: more than 5 names are cut to 5, long names and labels are cut', () => {
  const w = world();
  try {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    appendCancelRecord(w.dir, cancelRow(w, { spared: names, sparedMore: 3, left: [...names, 'h'], leftMore: 4, label: 'L'.repeat(500) }));
    appendCancelRecord(w.dir, cancelRow(w, { id: 'long', spared: ['n'.repeat(400)] }));
    const [a, b] = recentCancels(w.dir, { now: w.t });
    assert.deepEqual(a.spared, ['a', 'b', 'c', 'd', 'e']);
    assert.equal(a.sparedMore, 3);
    assert.equal(a.left.length, 5);
    assert.equal(a.leftMore, 4);
    assert.ok(a.label.length <= 200);
    assert.ok(b.spared[0].length <= 80);
  } finally { w.done(); }
});

test('cancels: leftCount is read when a whole number above 0, null when missing or not; capNames counts different names only', () => {
  const w = world();
  try {
    appendCancelRecord(w.dir, cancelRow(w, { id: 'a', how: 'left', left: ['node.exe'], leftCount: 4 }));
    appendCancelRecord(w.dir, cancelRow(w, { id: 'b', how: 'left', left: ['node.exe'] }));
    appendCancelRecord(w.dir, cancelRow(w, { id: 'c', how: 'left', left: ['node.exe'], leftCount: 0 }));
    appendCancelRecord(w.dir, cancelRow(w, { id: 'd', how: 'left', left: ['node.exe'], leftCount: '2' }));
    assert.deepEqual(recentCancels(w.dir, { now: w.t }).map((c) => c.leftCount), [4, null, null, null]);
    assert.deepEqual(capNames(['node.exe', 'node.exe', 'node.exe', 'node.exe']), { names: ['node.exe'], more: 0 });
    assert.deepEqual(capNames(['a', 'b', 'a', 'c', 'd', 'e', 'f', 'g', 'g']), { names: ['a', 'b', 'c', 'd', 'e'], more: 2 });
  } finally { w.done(); }
});

test('cancels: a cancelled waiting ticket has its record once the ticket is gone', async () => {
  const w = world();
  const gates = [];
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const wait = acquireResources(w.opts({ resources: { r: 1 }, pid: 2, label: 'waits', delay: () => new Promise((r) => { gates.push(r); }) }))
      .then(() => null, (e) => e);
    for (let i = 0; i < 5 && !w.files(/^ticket-[0-9a-f]+\.json$/).length; i += 1) await new Promise((r) => { setImmediate(r); });
    const tname = w.files(/^ticket-[0-9a-f]+\.json$/)[0];
    const tid = tname.slice(7, -5);
    const created = w.read(tname).createdAt;
    assert.equal(setTicketCancel(w.opts(), tid).ok, true);
    w.t += 2000;
    for (const g of gates.splice(0)) g();
    const e = await wait;
    assert.equal(e.code, 'ECANCELLED');
    assert.deepEqual(w.files(/^ticket-/), [], 'the ticket is gone');
    const [c] = recentCancels(w.dir, { now: w.t });
    assert.equal(c.id, tid);
    assert.equal(c.kind, 'wait');
    assert.equal(c.queuedAt, created);
    assert.equal(c.startedAt, null);
    assert.equal(c.label, 'waits');
    assert.equal(c.how, 'ended');
    assert.deepEqual([c.spared, c.left, c.sparedMore, c.leftMore], [[], [], 0, 0]);
    holder.release();
  } finally { w.done(); }
});
