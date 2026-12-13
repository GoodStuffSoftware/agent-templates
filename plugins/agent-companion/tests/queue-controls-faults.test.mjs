// Queue controls, fix round after the review: a cancel or pause that meets a frozen wrapper, an order change that must never make
// two jobs wait for each other (old and new runners mixed), the cancel that must not say ok for a job that started, the stop that
// reaches older runners, full runs that are not controllable, and a setter that never blocks its caller for long.
// Temp ledger, fake clock and fake liveness; the real staleMs is kept (the reproductions need the sweep to act).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './isolate.mjs';
import {
  acquireResources, resourceStatus, setTicketPause, setTicketOrder, setTicketCancel, setOperatorStop, clearOperatorStop, acquire,
} from '../scripts/ci-budget.mjs';

const MIN = 60_000;
const NO_RULES = { version: 1, resources: {}, classes: [], rules: [] };
const STALE = 90_000;

function world(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-flt-'));
  const w = { dir, t: 1_700_000_000_000, dead: new Set(), gates: [], pid: 900 };
  w.now = () => w.t;
  w.delay = () => new Promise((r) => { w.gates.push(r); });
  w.opts = (o = {}) => ({
    dir, now: w.now, delay: w.delay, sleep: () => {}, isAlive: (p) => !w.dead.has(p), sampler: () => 0,
    budget: 8, cores: 8, staleMs: STALE, rules: NO_RULES, env: {}, legacyDir: join(dir, 'legacy'), log: () => {},
    registerExit: false, heartbeat: 'off', session: '', project: 'p', repo: 'r', worktree: dir,
    freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, procStart: () => null, ...extra, ...o,
  });
  w.start = (o = {}) => {
    w.t += 10;
    w.pid += 1;
    const s = { st: 'waiting', lease: null, pid: w.pid, err: null };
    s.promise = acquireResources(w.opts({ pid: w.pid, ...o })).then((l) => { s.st = 'started'; s.lease = l; return l; }, (e) => { s.st = 'ended'; s.err = e; });
    return s;
  };
  w.tick = async () => {
    for (const r of w.gates.splice(0)) r();
    for (let i = 0; i < 3; i += 1) await new Promise((r) => { setImmediate(r); });
  };
  w.status = (o = {}) => resourceStatus(w.opts({ sweep: false, ...o }));
  w.idOf = (s) => w.status().queue.find((q) => q.pid === s.pid)?.id;
  w.files = (re) => readdirSync(dir).filter((n) => re.test(n));
  w.done = () => rmSync(dir, { recursive: true, force: true });
  return w;
}

// A ticket as a runner from before the controls wrote it: no ctl.
function oldTicket(w, pid, extra = {}) {
  const id = String(pid).padStart(12, 'a').slice(-12).replace(/[^0-9a-f]/g, 'b');
  writeFileSync(join(w.dir, `ticket-${id}.json`), JSON.stringify({
    id, pid, createdAt: w.t, heartbeatAt: w.t, repo: 'r', worktree: w.dir, kind: 'run', desired: 1, boxUnits: 0,
    resources: { r: 1 }, ramMb: 0, label: 'old runner', ...extra,
  }));
  return id;
}

// ---------------------------------------------------------------- 1: a freeze past the sweep limit

test('freeze: a cancel that answered ok still stops the job when its wrapper was frozen past the sweep limit', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    assert.equal(setTicketCancel(w.opts(), id).ok, true);
    holder.release();
    w.t += STALE + 1000; // the wrapper froze: its heartbeat is stale, its process is alive
    await w.tick(); await w.tick();
    assert.equal(a.st, 'ended', 'the command never runs');
    assert.equal(a.err.code, 'ECANCELLED');
    assert.deepEqual(w.files(/^lease-[0-9a-f]+\.json$/), []);
    assert.deepEqual(w.files(/^ticket-/), [], 'nothing is left behind');
  } finally { w.done(); }
});

test('freeze: a cancel written while the ticket is stale is not swept by another runner either', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1, staleMs: 1e12 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    w.t += STALE + 1000;
    assert.equal(setTicketCancel(w.opts(), id).ok, true);
    // somebody else sweeps now, before the frozen wrapper wakes
    resourceStatus(w.opts({ sweep: true }));
    assert.ok(existsSync(join(w.dir, `ticket-${id}.cancel`)), 'the cancel survives the sweep of a live pid');
    assert.ok(existsSync(join(w.dir, `ticket-${id}.json`)));
    holder.release();
    await w.tick(); await w.tick();
    assert.equal(a.st, 'ended');
    assert.equal(a.err.code, 'ECANCELLED');
  } finally { w.done(); }
});

test('freeze: a pause set during the freeze is kept, and the job stays held after it wakes', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    assert.equal(setTicketPause(w.opts(), id).ok, true);
    holder.release();
    w.t += STALE + 1000;
    await w.tick(); await w.tick();
    assert.equal(a.st, 'waiting', 'still paused');
    assert.ok(w.status().queue.find((q) => q.pid === a.pid)?.paused, 'status still shows the pause');
    assert.deepEqual(w.files(/^lease-[0-9a-f]+\.json$/), []);
    a.promise.catch(() => {});
  } finally { w.done(); }
});

test('freeze: an order set during the freeze is kept', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    await w.tick();
    const ida = w.idOf(a);
    assert.equal(setTicketOrder(w.opts(), ida, { front: true }).ok, true);
    holder.release();
    w.t += STALE + 1000;
    await w.tick(); await w.tick();
    assert.equal(a.st, 'started', 'the front job still goes first');
    assert.equal(b.st, 'waiting');
    a.lease.release();
  } finally { w.done(); }
});
