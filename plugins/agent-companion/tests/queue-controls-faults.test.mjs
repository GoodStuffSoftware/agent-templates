// Queue controls, fix round after the review: a cancel or pause that meets a frozen wrapper, an order change that must never make
// two jobs wait for each other (old and new runners mixed), the cancel that must not say ok for a job that started, the stop that
// reaches older runners, full runs that are not controllable, and a setter that never blocks its caller for long.
// Temp ledger, fake clock and fake liveness; the real staleMs is kept (the reproductions need the sweep to act).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './isolate.mjs';
import {
  acquireResources, resourceStatus, setTicketPause, setTicketOrder, setTicketCancel, setOperatorStop, clearOperatorStop, acquire,
} from '../scripts/ci-budget.mjs';

const MIN = 60_000;
const NO_RULES = { version: 1, resources: {}, classes: [], rules: [] };
const STALE = 90_000;
const FULL_RUN_TEXT = "A full test run can't be paused or cancelled here.";
const FULL_MOVE_TEXT = "A full test run can't be moved here.";

function world(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-flt-'));
  const w = { dir, t: 1_700_000_000_000, dead: new Set(), gates: [], pid: 900 };
  w.now = () => w.t;
  w.delay = () => new Promise((r) => { w.gates.push(r); });
  w.opts = (o = {}) => ({
    dir, now: w.now, delay: w.delay, sleep: () => {}, isAlive: (p) => !w.dead.has(p), sampler: () => 0,
    budget: 8, cores: 8, staleMs: STALE, rules: NO_RULES, env: {}, legacyDir: join(dir, 'legacy'), log: () => {},
    registerExit: false, heartbeat: 'off', session: '', project: 'p', repo: 'r', worktree: dir,
    freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, procStart: () => 1_600_000_000_000, ...extra, ...o, // the wrapper's process started long before its ticket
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

test('freeze: a number another program took over does not keep a dead ticket; the start time must fit the ticket', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    assert.equal(setTicketCancel(w.opts(), id).ok, true);
    w.t += STALE + 1000;
    // the process with that number started after the ticket was written: it is not the wrapper
    resourceStatus(w.opts({ sweep: true, procStart: () => w.t - 1000 }));
    assert.equal(existsSync(join(w.dir, `ticket-${id}.json`)), false, 'the dead ticket is swept at once, not kept for hours');
    assert.equal(existsSync(join(w.dir, `ticket-${id}.cancel`)), false);
    holder.release();
    a.promise.catch(() => {});
  } finally { w.done(); }
});

// ---------------------------------------------------------------- 2: no order change makes two jobs wait for each other

// A ticket file as a runner that reads the controls writes it (ctl 1), at a chosen time.
function newTicket(w, pid, createdAt) {
  const id = String(pid).padStart(12, 'c').slice(-12).replace(/[^0-9a-f]/g, 'd');
  writeFileSync(join(w.dir, `ticket-${id}.json`), JSON.stringify({
    id, pid, createdAt, heartbeatAt: w.t, repo: 'r', worktree: w.dir, kind: 'run', desired: 1, boxUnits: 0,
    resources: { r: 1 }, ramMb: 0, label: 'new runner', ctl: 1,
  }));
  return id;
}

// Who each waiting job waits for: a new runner counts the jobs before its own place, an older one the jobs that queued before it.
// (The comparison is the one the runners use: front first, then the place, then the real start, the pid and the id.)
function waitsFor(w) {
  const q = w.status().queue;
  const newCmp = (a, b) => (b.front ? 1 : 0) - (a.front ? 1 : 0) || (a.sortAt || a.createdAt) - (b.sortAt || b.createdAt) || a.createdAt - b.createdAt || a.pid - b.pid || (a.id < b.id ? -1 : 1);
  const oldCmp = (a, b) => a.createdAt - b.createdAt || a.pid - b.pid || (a.id < b.id ? -1 : 1);
  const g = new Map();
  for (const x of q) g.set(x.id, q.filter((y) => y.id !== x.id && (x.ctl ? newCmp(y, x) : oldCmp(y, x)) < 0).map((y) => y.id));
  return g;
}
function cycleIn(g) {
  const state = new Map();
  const visit = (n, path) => {
    if (state.get(n) === 2) return null;
    if (state.get(n) === 1) return [...path.slice(path.indexOf(n)), n];
    state.set(n, 1);
    for (const m of g.get(n) ?? []) { const c = visit(m, [...path, n]); if (c) return c; }
    state.set(n, 2);
    return null;
  };
  for (const n of g.keys()) { const c = visit(n, []); if (c) return c; }
  return null;
}

test('order: a job cannot be put behind an older version\'s job that queued after it; the queue keeps its order', () => {
  const w = world();
  try {
    const t0 = w.t;
    const n1 = newTicket(w, 11, t0 + 10);
    const o = oldTicket(w, 12, { createdAt: t0 + 20 });
    const n2 = newTicket(w, 13, t0 + 30);
    w.t = t0 + 100;
    const r = setTicketOrder(w.opts(), n1, { sortAt: t0 + 25 }); // between the old job and the next one: behind the old job
    assert.equal(r.ok, false);
    assert.equal(r.code, 'old-neighbour');
    assert.equal(r.neighbour, o);
    assert.equal(existsSync(join(w.dir, `ticket-${n1}.order`)), false, 'nothing written');
    assert.equal(cycleIn(waitsFor(w)), null);
    // behind a new job it is fine, and so is a place before the old one
    assert.equal(setTicketOrder(w.opts(), n1, { sortAt: t0 + 35 }).code, 'old-neighbour', 'still behind the old job');
    assert.equal(setTicketOrder(w.opts(), n2, { sortAt: t0 + 15 }).ok, true, 'ahead of the old job is fine');
    assert.equal(setTicketOrder(w.opts(), n1, { front: true }).ok, true, 'the front waits for nobody');
    assert.equal(cycleIn(waitsFor(w)), null);
  } finally { w.done(); }
});

test('order: a place in the future is refused', () => {
  const w = world();
  try {
    const a = newTicket(w, 21, w.t - 1000);
    const r = setTicketOrder(w.opts(), a, { sortAt: w.t + 5 * MIN });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'bad-order');
    assert.equal(existsSync(join(w.dir, `ticket-${a}.order`)), false);
    assert.equal(setTicketOrder(w.opts(), a, { sortAt: w.t }).ok, true, 'now is fine');
  } finally { w.done(); }
});

test('order: over mixed queues, no sequence of moves, fronts and clears makes two jobs wait for each other', () => {
  let seed = 12345; // a fixed generator: the same queues every run
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < 40; round += 1) {
    const w = world();
    try {
      const t0 = w.t; const ids = []; const times = [];
      const size = 3 + rnd(5);
      for (let i = 0; i < size; i += 1) {
        const at = t0 + (i + 1) * 100;
        times.push(at);
        ids.push(rnd(3) === 0 ? { id: oldTicket(w, 30 + i, { createdAt: at }), old: true } : { id: newTicket(w, 30 + i, at), old: false });
      }
      w.t = t0 + (size + 2) * 100;
      for (let step = 0; step < 25; step += 1) {
        const pick = ids[rnd(ids.length)];
        const kind = rnd(5);
        const when = times[rnd(times.length)] + (rnd(3) - 1) * 50;
        let r;
        if (kind === 0) r = setTicketOrder(w.opts(), pick.id, { front: true });
        else if (kind === 1) r = setTicketOrder(w.opts(), pick.id, { front: false });
        else if (kind === 2) r = setTicketOrder(w.opts(), pick.id, { sortAt: null });
        else if (kind === 3) r = setTicketOrder(w.opts(), pick.id, { sortAt: when });
        else r = setTicketOrder(w.opts(), pick.id, { sortAt: when, front: rnd(2) === 0 });
        if (pick.old) assert.equal(r.code, 'no-ctl');
        assert.equal(cycleIn(waitsFor(w)), null, `round ${round} step ${step}: ${JSON.stringify(r)}`);
      }
    } finally { w.done(); }
  }
});

// ---------------------------------------------------------------- 3 and 8: the setter under the lock

const TOKEN_HEX = () => ['f', 'e', 'd', 'c'].join('').repeat(3);

test('cancel setter: frozen after its write while the job started: it does not say ok and leaves no cancel behind', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    const leaseName = w.files(/^lease-[0-9a-f]+\.json$/)[0];
    const hook = () => {
      // while the setter was frozen: its lock was taken over, the job got its grant, the ticket is gone
      writeFileSync(join(w.dir, 'admit.lock'), JSON.stringify({ pid: 4242, at: w.t, token: 'other' }));
      const l = JSON.parse(readFileSync(join(w.dir, leaseName), 'utf8'));
      writeFileSync(join(w.dir, `lease-${TOKEN_HEX()}.json`), JSON.stringify({ ...l, id: TOKEN_HEX(), pid: a.pid, tid: id }));
      rmSync(join(w.dir, `ticket-${id}.json`));
      rmSync(join(w.dir, 'admit.lock')); // and the other turn ended
    };
    const r = setTicketCancel(w.opts({ afterCtlWrite: hook }), id);
    assert.equal(r.ok, false, 'a job that started is not cancelled');
    assert.equal(r.code, 'started');
    assert.deepEqual(w.files(/\.cancel$/), [], 'the cancel file was taken back');
    holder.release();
    a.promise.catch(() => {});
  } finally { w.done(); }
});

test('cancel setter: the lock was taken over but the job still waits: the cancel is written again under a lock that is ours', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    const hook = () => {
      writeFileSync(join(w.dir, 'admit.lock'), JSON.stringify({ pid: 4242, at: w.t, token: 'other' }));
      rmSync(join(w.dir, 'admit.lock'));
    };
    const r = setTicketCancel(w.opts({ afterCtlWrite: hook }), id);
    assert.equal(r.ok, true);
    assert.ok(existsSync(join(w.dir, `ticket-${id}.cancel`)));
    assert.equal(existsSync(join(w.dir, 'admit.lock')), false, 'the lock is released');
    holder.release();
    await w.tick(); await w.tick();
    assert.equal(a.err?.code, 'ECANCELLED');
  } finally { w.done(); }
});

test('cancel setter: a lock held by a live process makes it answer busy within the wait limit and change nothing', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 1 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    writeFileSync(join(w.dir, 'admit.lock'), JSON.stringify({ pid: 4242, at: w.t, token: 'other' }));
    const t0 = Date.now();
    const r = setTicketCancel(w.opts({ lockWaitMs: 100 }), id);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'busy');
    assert.ok(Date.now() - t0 < 2500, 'it did not wait for the 60 s of a runner');
    assert.deepEqual(w.files(/\.cancel$/), []);
    assert.ok(existsSync(join(w.dir, 'admit.lock')), 'the other\'s lock is untouched');
    rmSync(join(w.dir, 'admit.lock'));
    holder.release();
    a.promise.catch(() => {});
  } finally { w.done(); }
});

// ---------------------------------------------------------------- 5: full runs are not controllable

test('full run: no ctl in status, pause, cancel and order answer full-run, and write nothing', () => {
  const w = world();
  try {
    const id = oldTicket(w, 777, { kind: 'full', boxUnits: 1, resources: {}, ctl: 1, desired: 4 });
    const q = w.status({ sweep: false }).queue.find((x) => x.id === id);
    assert.ok(q, 'the full run is listed');
    assert.equal(q.ctl, 0, 'status shows no controls for it');
    const orderAnswer = setTicketOrder(w.opts(), id, { front: true });
    for (const [r, code] of [[setTicketPause(w.opts(), id), 'full-run'], [orderAnswer, 'full-run'], [setTicketCancel(w.opts(), id), 'full-run']]) {
      assert.equal(r.ok, false);
      assert.equal(r.code, code);
      assert.equal(r.error, r === orderAnswer ? FULL_MOVE_TEXT : FULL_RUN_TEXT);
    }
    assert.deepEqual(w.files(/^ticket-[0-9a-f]+\.(paused|order|cancel)$/), []);
  } finally { w.done(); }
});

test('full run: a paused ticket ahead of it is passed over, as a resource run passes it over', () => {
  const w = world();
  try {
    const ahead = oldTicket(w, 778, { boxUnits: 1, resources: {}, createdAt: w.t - 1000 });
    writeFileSync(join(w.dir, `ticket-${ahead}.paused`), JSON.stringify({ by: 'operator', at: w.t, until: w.t + 3600_000 }));
    const l = acquire(w.opts({ kind: 'full', desired: 2, timeoutMs: 1000, sleep: () => { w.t += 100; } }));
    assert.ok(l.units >= 1, 'it got its grant instead of waiting for the paused job');
    l.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- the second fix round

// Runs a full run that waits behind an older job, and calls `during(fullTicketId)` once from inside its wait; then times it out.
function withWaitingFull(w, during, extra = {}) {
  oldTicket(w, 700, { boxUnits: 1, resources: {}, createdAt: w.t - 5000, ctl: 1 }); // the head of the box line
  let calls = 0; let seen = null; // acquire runs unmanaged when something else throws inside it: keep the failure and raise it after
  const opts = w.opts({
    kind: 'full', desired: 1, pid: 5000, timeoutMs: 1000, queueMaxWaitMs: 1e9, ...extra,
    sleep: () => {
      calls += 1;
      if (calls === 1) {
        const f = w.files(/^ticket-[0-9a-f]+\.json$/).map((n) => ({ n, d: JSON.parse(readFileSync(join(w.dir, n), 'utf8')) })).find((x) => x.d.kind === 'full');
        try { during(f.d.id, f.d); } catch (err) { seen = err; }
      }
      w.t += 600;
    },
  });
  assert.throws(() => acquire(opts), (e) => e.code === 'EBUDGETTIMEOUT' || seen !== null);
  if (seen) throw seen;
}

test('full run: the ticket says which rules its wrapper follows, so a job can be put behind it', () => {
  const w = world();
  try {
    const a = newTicket(w, 31, w.t - 4000);
    withWaitingFull(w, (fullId, d) => {
      assert.equal(d.ctl, 1, 'the full run writes the marker');
      w.t += 50;
      const r = setTicketOrder(w.opts(), a, { sortAt: d.createdAt + 1 }); // right behind the full run
      assert.equal(r.ok, true, JSON.stringify(r));
    });
  } finally { w.done(); }
});

test('full run: a current full run obeys the stop, so the stop does not count it; an older full run does count', () => {
  const w = world();
  try {
    oldTicket(w, 41, { kind: 'full', boxUnits: 1, resources: {}, desired: 1 }); // no marker: a wrapper from an older version
    setOperatorStop(w.opts(), { until: w.t + 3600_000 });
    withWaitingFull(w, () => {
      assert.equal(w.status().stop.notCovered, 1, 'only the older full run is not covered');
    });
  } finally { w.done(); }
});

test('full run: pause and cancel answer full-run with their own sentence, order with its own', () => {
  const w = world();
  try {
    withWaitingFull(w, (id) => {
      for (const r of [setTicketPause(w.opts(), id), setTicketCancel(w.opts(), id)]) {
        assert.deepEqual([r.ok, r.code, r.error], [false, 'full-run', FULL_RUN_TEXT]);
      }
      const o = setTicketOrder(w.opts(), id, { front: true });
      assert.deepEqual([o.ok, o.code, o.error], [false, 'full-run', FULL_MOVE_TEXT]);
      assert.deepEqual(w.files(/^ticket-[0-9a-f]+\.(paused|order|cancel)$/), []);
    });
  } finally { w.done(); }
});

test('sweep: orphaned lease side files are removed whatever their extension (live too, and the temp names), young ones stay', () => {
  const w = world();
  try {
    const id = ['abc123', 'abc123'].join('');
    const exts = ['hb', 'act', 'live', 'use', 'prog', 'tmpdir', 'tw', 'cancel', 'slow', 'ctl', 'cancel.tmp', 'slow.tmp', 'ctl.tmp'];
    for (const x of exts) {
      const f = join(w.dir, `lease-${id}.${x}`);
      writeFileSync(f, '{}');
      const old = new Date(Date.now() - 20 * MIN);
      utimesSync(f, old, old);
    }
    const young = join(w.dir, ['lease-def456', 'def456.live'].join(''));
    writeFileSync(young, '{}');
    resourceStatus(w.opts({ sweep: true }));
    assert.deepEqual(w.files(new RegExp(`^lease-${id}\\.`)), [], 'every orphan is gone');
    assert.equal(existsSync(young), true, 'a young one may still be in flight');
  } finally { w.done(); }
});

test('order: "last of the line" (the last key plus a gap) lands at now, never in the future; a far future is still refused', () => {
  const w = world();
  try {
    const a = newTicket(w, 51, w.t - 3000);
    const b = newTicket(w, 52, w.t - 300);
    const r = setTicketOrder(w.opts(), a, { sortAt: w.t - 300 + 1000 }); // the last key plus the app's gap: 700 ms after now
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.sortAt, w.t);
    assert.equal(w.status().queue.map((q) => q.id).join(), [b, a].join(), 'a is last');
    assert.equal(setTicketOrder(w.opts(), a, { sortAt: w.t + 5 * MIN }).code, 'bad-order');
  } finally { w.done(); }
});
