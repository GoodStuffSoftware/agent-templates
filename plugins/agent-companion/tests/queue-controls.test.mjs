// Queue controls, stage 2A: the ctl marker, order and front, the operator's pause, the clean-up and put-back of the side files,
// and the admit lock check right before a lease is created. Temp ledger, fake clock and fake liveness: nothing here sleeps,
// samples the cpu or touches the real ledger. Spec: the queue app plan, "How a control works" and "The two guarantees".

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './isolate.mjs';
import {
  acquireResources, resourceStatus, reserveResource, unreserveResource, holdMine, resumeMine, sweepLedger, formatResourceStatus,
  setTicketPause, clearTicketPause, setTicketOrder, setTicketCancel, setOperatorStop, clearOperatorStop, acquire, MAX_PAUSE_MS, OPERATOR_STOP_GROUP,
} from '../scripts/ci-budget.mjs';
import { cli } from '../scripts/resource-queue.mjs';

const H = 3600_000;
const MIN = 60_000;
const NOID = ['aaaa11', '112222'].join(''); // a plain 12-character id no ticket has
const NO_RULES = { version: 1, resources: {}, classes: [], rules: [] };

function world(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-ctl-'));
  const w = { dir, t: 1_700_000_000_000, dead: new Set(), gates: [], pid: 900 };
  w.now = () => w.t;
  w.delay = () => new Promise((r) => { w.gates.push(r); });
  w.opts = (o = {}) => ({
    dir, now: w.now, delay: w.delay, sleep: () => {}, isAlive: (p) => !w.dead.has(p), sampler: () => 0,
    budget: 8, cores: 8, staleMs: 1e12, rules: NO_RULES, env: {}, legacyDir: join(dir, 'legacy'), log: () => {},
    registerExit: false, heartbeat: 'off', session: '', project: 'p', repo: 'r', worktree: dir,
    freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, ...extra, ...o,
  });
  // A waiter: a distinct pid, a later createdAt than the one before it.
  w.start = (o = {}) => {
    w.t += 10;
    w.pid += 1;
    const s = { done: false, lease: null, pid: w.pid };
    s.promise = acquireResources(w.opts({ pid: w.pid, ...o })).then((l) => { s.done = true; s.lease = l; return l; });
    return s;
  };
  w.tick = async () => {
    const g = w.gates.splice(0);
    for (const r of g) r();
    await new Promise((r) => { setImmediate(r); });
    await new Promise((r) => { setImmediate(r); });
  };
  w.status = (o = {}) => resourceStatus(w.opts(o));
  w.idOf = (s) => w.status({ sweep: false }).queue.find((q) => q.pid === s.pid)?.id;
  w.entry = (s) => w.status({ sweep: false }).queue.find((q) => q.pid === s.pid);
  w.order = () => w.status({ sweep: false }).queue.map((q) => q.pid);
  w.files = (re) => readdirSync(dir).filter((n) => re.test(n));
  w.leaseFiles = () => w.files(/^lease-[0-9a-f]+\.json$/).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')));
  w.done = () => rmSync(dir, { recursive: true, force: true });
  return w;
}

// The sweep after a freeze is measured against the waiters; the holder is alive and heartbeating, so its lease stays fresh.
function freshenLeases(w) {
  for (const n of w.files(/^lease-[0-9a-f]+\.json$/)) {
    const f = join(w.dir, n);
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), heartbeatAt: w.t }));
  }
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

// ---------------------------------------------------------------- the marker

test('a new ticket and the lease it becomes carry ctl, and the lease names its ticket', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    assert.equal(w.leaseFiles()[0].ctl, 1);
    const a = w.start({ resources: { r: 1 } });
    const e = w.entry(a);
    assert.equal(e.ctl, 1, 'status says the runner reads controls');
    assert.equal(JSON.parse(readFileSync(join(w.dir, `ticket-${e.id}.json`), 'utf8')).ctl, 1);
    holder.release();
    await w.tick();
    assert.equal(a.done, true);
    const lease = w.leaseFiles().find((l) => l.pid === a.pid);
    assert.equal(lease.tid, e.id, 'the lease carries the id of the ticket it came from');
    assert.equal(lease.ctl, 1);
    a.lease.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- order

test('order: a job moved between two neighbours stands between them, and keeps its real start', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    const c = w.start({ resources: { r: 1 } });
    assert.deepEqual(w.order(), [a.pid, b.pid, c.pid]);
    const ea = w.entry(a); const eb = w.entry(b); const ec = w.entry(c);
    const mid = (ea.createdAt + eb.createdAt) / 2;
    const moved = setTicketOrder(w.opts(), ec.id, { sortAt: mid });
    assert.equal(moved.ok, true);
    assert.deepEqual(w.order(), [a.pid, c.pid, b.pid], 'between a and b');
    const after = w.entry(c);
    assert.equal(after.createdAt, ec.createdAt, 'createdAt stays as it was');
    assert.equal(after.sortAt, mid);
    assert.equal(after.front, false);
    assert.equal(after.waitedMs, ec.waitedMs, 'the waiting time still counts from the real start');
    assert.match(formatResourceStatus(w.status({ sweep: false })), /moved by you/);
    holder.release();
    await w.tick();
    assert.equal(a.done, true);
    assert.equal(c.done, false);
    a.lease.release();
    await w.tick();
    assert.equal(c.done, true, 'the moved job goes before b');
    assert.equal(b.done, false);
    c.lease.release();
    await w.tick();
    assert.equal(b.done, true);
    b.lease.release();
    assert.deepEqual(w.files(/^ticket-/), []);
  } finally { w.done(); }
});

test('order: removing sortAt and front puts the job back in its natural place', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    setTicketOrder(w.opts(), w.idOf(b), { front: true });
    assert.deepEqual(w.order(), [b.pid, a.pid]);
    const back = setTicketOrder(w.opts(), w.idOf(b), { front: false });
    assert.equal(back.ok, true);
    assert.deepEqual(w.order(), [a.pid, b.pid]);
    assert.deepEqual(w.files(/\.order$/), [], 'the file is gone when nothing is set');
    holder.release();
    await w.tick();
    a.lease.release();
    await w.tick();
    b.lease.release();
  } finally { w.done(); }
});

test('front: sorts before an older job that waited past the aging limit, and counts as aged at once', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const old = w.start({ resources: { r: 1 } });
    w.t += 11 * MIN; // past the 10 minute aging limit
    await w.tick();
    const fresh = w.start({ resources: { r: 1 } });
    const behind = w.start({ resources: { r: 1 } });
    holder.release(); // the slot is free (nobody polled yet): only the order keeps the later jobs out, so the wait reads "behind"
    // Before the front: the fresh job is just a queued one, so a job behind it is "queued behind", not stuck behind an aged head.
    assert.ok(w.entry(behind).blockedBy.includes('queue'), 'behind an aged head (the old job) the wait is filed under the queue');
    setTicketOrder(w.opts(), w.idOf(fresh), { front: true });
    assert.deepEqual(w.order(), [fresh.pid, old.pid, behind.pid], 'front goes before the aged job');
    assert.equal(w.entry(fresh).front, true);
    assert.match(formatResourceStatus(w.status({ sweep: false })), /at the front \(moved by you\)/);
    await w.tick();
    assert.equal(fresh.done, true, 'the front job is granted first');
    assert.equal(old.done, false);
    fresh.lease.release();
    await w.tick();
    assert.equal(old.done, true);
    old.lease.release();
    await w.tick();
    behind.lease.release();
  } finally { w.done(); }
});

test('front counts as aged: a job behind a fresh front head waits behind it, as behind an aged head', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    const why = () => w.entry(b);
    assert.deepEqual(why().blockedBy, ['r'], 'an ordinary head: the wait is on the resource');
    assert.doesNotMatch(why().blockedReason, /aging limit/);
    holder.release(); // the slot is free (nobody polled yet): only the order keeps b out
    setTicketOrder(w.opts(), w.idOf(a), { front: true });
    assert.deepEqual(why().blockedBy.includes('queue'), true, 'a front head is filed like an aged one');
    assert.match(why().blockedReason, /\(moved to the front by you; it goes first\)/);
    await w.tick();
    a.lease.release();
    await w.tick();
    b.lease.release();
  } finally { w.done(); }
});

test('front still waits for a held named slot', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    setTicketOrder(w.opts(), w.idOf(b), { front: true });
    await w.tick(); await w.tick();
    assert.equal(b.done, false, 'the slot is held: front does not take it');
    assert.equal(w.leaseFiles().filter((l) => l.resources?.r).length, 1, 'still one holder');
    holder.release();
    await w.tick();
    assert.equal(b.done, true);
    assert.equal(a.done, false);
    b.lease.release();
    await w.tick();
    assert.equal(a.done, true);
    a.lease.release();
  } finally { w.done(); }
});

test('front still waits for a reserved slot', async () => {
  const w = world();
  try {
    reserveResource(w.opts({ resource: 'r', forGroup: 'train', until: w.t + H, ownerPid: 5000 }));
    const a = w.start({ resources: { r: 1 } });
    setTicketOrder(w.opts(), w.idOf(a), { front: true });
    await w.tick(); await w.tick();
    assert.equal(a.done, false, 'reserved for another group: front is passed over like any other');
    assert.equal(w.entry(a).passedOver, true);
    unreserveResource(w.opts({ resource: 'r' }));
    await w.tick();
    assert.equal(a.done, true);
    a.lease.release();
  } finally { w.done(); }
});

test('front never starts over capacity: it waits for free box units', async () => {
  const logs = [];
  const w = world({ log: (m) => logs.push(String(m)) });
  try {
    const holder = await acquireResources(w.opts({ box: 8, pid: 899 }));
    const a = w.start({ box: 2 });
    const b = w.start({ box: 2 });
    setTicketOrder(w.opts(), w.idOf(b), { front: true });
    await w.tick(); await w.tick();
    assert.equal(b.done, false);
    assert.equal(a.done, false);
    assert.match(logs.at(-1), /position 1 of 2 .*box:2 wanted, 0 available of 8/, 'b is the head and waits for free units');
    holder.release();
    await w.tick();
    assert.equal(b.done, true);
    b.lease.release();
    await w.tick();
    a.lease.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- pause by the operator

test('operator pause: the session\'s resume and hold leave it alone and say so, and it can be lifted by the app', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 }, session: 'sess-a' });
    const id = w.idOf(a);
    const p = setTicketPause(w.opts(), id);
    assert.equal(p.ok, true);
    assert.ok(p.until <= w.t + MAX_PAUSE_MS);
    let e = w.entry(a);
    assert.equal(e.paused, true);
    assert.equal(e.pausedBy, 'operator');
    assert.match(formatResourceStatus(w.status({ sweep: false })), /PAUSED \(paused by you\)/);
    assert.match(e.blockedReason, /paused by you in the queue app/);
    const back = resumeMine(w.opts({ session: 'sess-a' }));
    assert.deepEqual(back.ids, []);
    assert.deepEqual(back.skipped, [id]);
    const held = holdMine(w.opts({ session: 'sess-a' }));
    assert.deepEqual(held.ids, []);
    assert.deepEqual(held.skipped, [id]);
    assert.equal(w.entry(a).pausedBy, 'operator', 'a session\'s hold did not take it over');
    // The CLI says so.
    const out = [];
    const run = (argv) => cli(argv, { out: (l) => out.push(l), err: (l) => out.push(l), env: { CLAUDE_CODE_SESSION_ID: 'sess-a' }, rules: NO_RULES, ledger: w.opts({ session: 'sess-a' }) });
    assert.equal(await run(['resume']), 0);
    assert.match(out.at(-1), /resumed 0 of your queued entries; 1 paused by the operator in the queue app was not resumed/);
    assert.equal(await run(['hold']), 0);
    assert.match(out.at(-1), /1 paused by the operator in the queue app was not held/);
    holder.release();
    await w.tick();
    assert.equal(a.done, false, 'still paused');
    const lift = clearTicketPause(w.dir, id);
    assert.deepEqual([lift.ok, lift.cleared, lift.by], [true, true, 'operator']);
    await w.tick();
    assert.equal(a.done, true);
    a.lease.release();
    assert.deepEqual(w.files(/^ticket-/), []);
  } finally { w.done(); }
});

test('operator pause ends by itself within 4 hours; a session\'s own hold still works as before', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 }, session: 'sess-a' });
    setTicketPause(w.opts(), w.idOf(a), { until: w.t + 100 * H });
    assert.ok(w.entry(a).pausedUntil <= w.t + 4 * H, 'capped at 4 h');
    holder.release();
    await w.tick();
    assert.equal(a.done, false);
    w.t += 4 * H + 1;
    await w.tick();
    assert.equal(a.done, true, 'the pause lapsed');
    a.lease.release();
    // A session's hold on a ticket the operator did not pause is as before.
    const holder2 = await acquireResources(w.opts({ resources: { r: 1 }, pid: 898 }));
    const b = w.start({ resources: { r: 1 }, session: 'sess-b' });
    assert.equal(holdMine(w.opts({ session: 'sess-b' })).ids.length, 1);
    assert.equal(w.entry(b).pausedBy, 'sess-b');
    assert.equal(resumeMine(w.opts({ session: 'sess-b' })).ids.length, 1);
    holder2.release();
    await w.tick();
    assert.equal(b.done, true);
    b.lease.release();
  } finally { w.done(); }
});

test('operator pause on a ticket from an older version is obeyed; a move is refused for it', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const id = oldTicket(w, 4242);
    const e = w.status({ sweep: false }).queue.find((q) => q.id === id);
    assert.equal(e.ctl, 0, 'the status says it cannot be moved');
    assert.equal(e.front, false);
    const moved = setTicketOrder(w.opts(), id, { front: true });
    assert.equal(moved.ok, false);
    assert.equal(moved.code, 'no-ctl');
    assert.deepEqual(w.files(/\.order$/), [], 'no file written for it');
    // A hand-written order file next to it is ignored as well.
    writeFileSync(join(w.dir, `ticket-${id}.order`), JSON.stringify({ at: w.t, sortAt: 1, front: true }));
    const e2 = w.status({ sweep: false }).queue.find((q) => q.id === id);
    assert.equal(e2.front, false);
    assert.equal(e2.sortAt, null);
    // Pause works for it.
    assert.equal(setTicketPause(w.opts(), id).ok, true);
    assert.equal(w.status({ sweep: false }).queue.find((q) => q.id === id).pausedBy, 'operator');
    const fresh = w.start({ resources: { r: 1 } });
    holder.release();
    await w.tick();
    assert.equal(fresh.done, true, 'a paused old ticket ahead does not block the one behind');
    fresh.lease.release();
  } finally { w.done(); }
});

test('the setters refuse an id that is not a plain id, and a ticket that is not there', () => {
  const w = world();
  try {
    for (const bad of ['', '../x', 'abc', NOID.toUpperCase(), `${NOID}/../b`, `${NOID}g`, null, undefined, 12]) {
      assert.equal(setTicketPause(w.opts(), bad).ok, false, `pause ${String(bad)}`);
      assert.equal(setTicketOrder(w.opts(), bad, { front: true }).ok, false, `order ${String(bad)}`);
      assert.equal(clearTicketPause(w.dir, bad).ok, false, `clear ${String(bad)}`);
    }
    assert.equal(setTicketPause(w.opts(), NOID).code, 'no-ticket');
    assert.equal(setTicketOrder(w.opts(), NOID, { front: true }).code, 'no-ticket');
    assert.deepEqual(readdirSync(w.dir), [], 'nothing written');
    const id = oldTicket(w, 77);
    assert.equal(setTicketOrder(w.opts(), id, { sortAt: -1 }).ok, false);
    assert.equal(setTicketPause(w.opts(), id).ok, true);
    assert.deepEqual(readdirSync(w.dir).filter((n) => /\.tmp-/.test(n)), [], 'written to a temporary file and renamed: none left');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- broken side files

test('a broken, empty or half-written side file counts as absent and never stops the queue', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 }, session: 'sess-a' });
    const b = w.start({ resources: { r: 1 } });
    const id = w.idOf(a);
    for (const junk of ['', '{', '{"by":"operator","at":', 'null', '[]', '"x"', '{"sortAt":"soon","front":"yes"}', '\u0000\u0000']) {
      writeFileSync(join(w.dir, `ticket-${id}.paused`), junk);
      writeFileSync(join(w.dir, `ticket-${id}.order`), junk);
      const st = w.status({ sweep: false });
      assert.equal(st.ok, true, `status with ${JSON.stringify(junk)}`);
      const e = st.queue.find((q) => q.id === id);
      assert.equal(e.paused, false);
      assert.equal(e.front, false);
      assert.equal(e.sortAt, null);
      assert.deepEqual(w.order(), [a.pid, b.pid]);
    }
    holder.release();
    await w.tick();
    assert.equal(a.done, true, 'granted in spite of the broken files');
    a.lease.release();
    await w.tick();
    b.lease.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- clean-up

test('clean-up: the side files go with the ticket at the grant, and when the runner dies', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    setTicketOrder(w.opts(), w.idOf(a), { sortAt: 5, front: true });
    setTicketPause(w.opts(), w.idOf(b));
    assert.equal(w.files(/\.(order|paused)$/).length, 2);
    holder.release();
    await w.tick();
    assert.equal(a.done, true);
    assert.deepEqual(w.files(/\.order$/), [], 'the order file left with the granted ticket');
    w.dead.add(b.pid); // the paused runner dies: the sweep removes ticket and pause
    const cleared = sweepLedger(w.opts());
    assert.deepEqual(cleared.map((c) => c.why), ['process is gone']);
    assert.deepEqual(w.files(/^ticket-/), []);
    a.lease.release();
  } finally { w.done(); }
});

test('clean-up: a side file whose ticket is gone is removed once it is a minute old, not before', () => {
  const w = world();
  try {
    const ghost = NOID;
    const order = join(w.dir, `ticket-${ghost}.order`);
    const pause = join(w.dir, `ticket-${ghost}.paused`);
    writeFileSync(order, JSON.stringify({ at: w.t, front: true }));
    writeFileSync(pause, JSON.stringify({ by: 'operator', at: w.t, until: w.t + H }));
    sweepLedger(w.opts());
    assert.equal(existsSync(order) && existsSync(pause), true, 'young: may belong to a ticket being written');
    const old = new Date(Date.now() - 5 * MIN);
    utimesSync(order, old, old); utimesSync(pause, old, old);
    sweepLedger(w.opts());
    assert.deepEqual(w.files(/^ticket-/), []);
  } finally { w.done(); }
});

test('clean-up: the wrapper ending without a grant (timeout or exit) leaves no side file', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 }, maxWaitMs: 1e12, timeoutMs: 5 * MIN });
    const caught = a.promise.catch((e) => e);
    setTicketOrder(w.opts(), w.idOf(a), { front: true });
    setTicketPause(w.opts(), w.idOf(a), { until: w.t + 100 * H });
    w.t += 6 * MIN;
    await w.tick();
    // A pause is policy: it does not time out, so end the wait the other way: lift the pause and let the timeout fire.
    clearTicketPause(w.dir, w.idOf(a));
    // The clock moves in steps under a minute: one jump of 6 minutes between two polls would count as the PC asleep.
    for (let i = 0; i < 8; i += 1) { w.t += 50_000; await w.tick(); }
    const err = await Promise.race([caught, new Promise((r) => { setTimeout(() => r('still waiting'), 200); })]);
    assert.ok(err instanceof Error || a.done, 'the wait ended');
    assert.deepEqual(w.files(/^ticket-/), [], 'ticket and side files are all gone');
    holder.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- put-back

test('put-back: a ticket the sweep took during a freeze comes back with its order (and its pause, if it still runs)', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    const id = w.idOf(b);
    assert.equal(setTicketOrder(w.opts(), id, { front: true }).ok, true);
    assert.equal(setTicketPause(w.opts(), id).ok, true);
    await w.tick(); // b polls once with the files in place: it remembers them
    w.t += 4 * H + 10 * MIN; // b is frozen past the cap a control keeps a ticket for (4 h): the sweep takes it; its pause has run out by then
    freshenLeases(w);
    const swept = sweepLedger(w.opts({ staleMs: 5 * MIN }));
    assert.ok(swept.some((c) => c.why === 'heartbeat is stale'), 'the sweep took the frozen ticket');
    assert.equal(existsSync(join(w.dir, `ticket-${id}.json`)), false);
    assert.deepEqual(w.files(/\.(order|paused)$/), [], 'its side files went with it');
    await w.tick(); // b wakes
    assert.equal(existsSync(join(w.dir, `ticket-${id}.json`)), true, 'put back');
    const e = w.entry(b);
    assert.equal(e.paused, false, 'the pause ran out during the freeze: not brought back');
    assert.equal(e.front, true, 'its place at the front still holds');
    assert.deepEqual(w.order(), [b.pid, a.pid]);
    holder.release();
    b.promise.catch(() => {}); a.promise.catch(() => {});
  } finally { w.done(); }
});

test('put-back: a pause that was lifted before the freeze is not brought back', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const id = w.idOf(a);
    setTicketPause(w.opts(), id);
    await w.tick();
    clearTicketPause(w.dir, id);
    await w.tick(); // the next poll sees no pause: nothing to remember
    w.t += 10 * MIN;
    freshenLeases(w);
    sweepLedger(w.opts({ staleMs: 5 * MIN }));
    await w.tick();
    assert.equal(w.entry(a).paused, false);
    holder.release();
    await w.tick();
    assert.equal(a.done, true);
    a.lease.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- the admit lock

test('admit lock: a runner frozen inside its turn, whose lock was taken over, creates no lease', async () => {
  const w = world();
  try {
    let fired = false; let b = null;
    const A_PID = 901;
    // Inside A's turn (the lock file exists), the operator pauses A and a second job B takes the lock over (it is 61 s old)
    // and is granted the slot, because a paused ticket ahead does not block it. This is the moment A is "frozen".
    const frozen = (p) => {
      if (!fired && p === A_PID && existsSync(join(w.dir, 'admit.lock'))) {
        fired = true;
        const id = readdirSync(w.dir).map((n) => /^ticket-([0-9a-f]+)\.json$/.exec(n)).filter(Boolean)
          .find((m) => JSON.parse(readFileSync(join(w.dir, m[0]), 'utf8')).pid === A_PID)[1];
        assert.equal(setTicketPause(w.opts(), id).ok, true);
        w.t += 61_000;
        b = acquireResources(w.opts({ pid: 950, resources: { r: 1 } }));
      }
      return !w.dead.has(p);
    };
    const a = w.start({ resources: { r: 1 }, isAlive: frozen });
    assert.equal(fired, true, 'the seam ran inside A\'s turn');
    const bLease = await b;
    assert.equal(bLease.off, undefined, 'B was granted by the queue');
    await w.tick();
    assert.equal(a.done, false, 'A did not take the slot B holds');
    const holders = w.leaseFiles().filter((l) => l.resources?.r);
    assert.equal(holders.length, 1, 'one holder of the named slot');
    assert.equal(holders[0].pid, 950);
    assert.equal(w.files(/^lease-[0-9a-f]+\.json$/).length, 1);
    // The ticket survives and is served after B, when the pause is lifted.
    const id = w.idOf(a);
    assert.ok(id, 'A is still queued');
    bLease.release();
    clearTicketPause(w.dir, id);
    await w.tick();
    assert.equal(a.done, true);
    assert.equal(w.leaseFiles().filter((l) => l.resources?.r).length, 1);
    a.lease.release();
    assert.deepEqual(w.files(/^(lease|ticket)-/), []);
  } finally { w.done(); }
});

test('admit lock: the same check holds when the lock is simply gone', async () => {
  const w = world();
  try {
    let fired = false;
    const frozen = (p) => {
      if (!fired && p === 901 && existsSync(join(w.dir, 'admit.lock'))) {
        fired = true;
        rmSync(join(w.dir, 'admit.lock')); // taken over and released by someone else
      }
      return !w.dead.has(p);
    };
    const a = w.start({ resources: { r: 1 }, isAlive: frozen });
    await w.tick();
    assert.equal(fired, true);
    // The first turn made no lease; the second took a fresh lock and made exactly one.
    assert.equal(a.done, true);
    assert.equal(w.leaseFiles().filter((l) => l.resources?.r).length, 1);
    a.lease.release();
  } finally { w.done(); }
});

test('operator-stop reservations are not lifted by unreserve', async () => {
  const w = world();
  try {
    writeFileSync(join(w.dir, `reservation-${NOID}.json`), JSON.stringify({
      id: NOID, resource: 'box', forGroup: OPERATOR_STOP_GROUP, owner: { pid: 0, session: '' }, createdAt: w.t, expiresAt: w.t + H, reason: 'stop',
    }));
    reserveResource(w.opts({ resource: 'box', forGroup: 'train', until: w.t + H, ownerPid: 5000 }));
    const r = unreserveResource(w.opts({ resource: 'box' }));
    assert.equal(r.removed.length, 1);
    assert.equal(r.removed[0].forGroup, 'train');
    assert.equal(r.kept.length, 1);
    assert.equal(existsSync(join(w.dir, `reservation-${NOID}.json`)), true);
    const out = [];
    await cli(['unreserve', 'box'], { out: (l) => out.push(l), err: (l) => out.push(l), env: {}, rules: NO_RULES, ledger: w.opts() });
    assert.match(out.at(-1), /no reservation on box that you can lift; left 1 the operator set in the queue app/);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- reads per poll

test('a poll with several tickets and no side files opens no .order or .paused file; one that appears is seen at the next poll', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const w = world();
  const real = fs.readFileSync;
  const opened = [];
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const waiters = [w.start({ resources: { r: 1 } }), w.start({ resources: { r: 1 } }), w.start({ resources: { r: 1 } })];
    await w.tick();
    fs.readFileSync = function patched(file, ...rest) { opened.push(String(file)); return real.call(this, file, ...rest); };
    syncBuiltinESMExports();
    try {
      await w.tick(); // every waiter polls: readState over three tickets
      w.status({ sweep: false });
    } finally {
      fs.readFileSync = real;
      syncBuiltinESMExports();
    }
    assert.ok(opened.some((f) => /ticket-[0-9a-f]+\.json$/.test(f)), 'the patch saw the ticket reads');
    assert.deepEqual(opened.filter((f) => /\.(?:order|paused)$/.test(f)), [], 'no side file opened when none is listed');
    // A pause written now is read at the next poll.
    const id = w.idOf(waiters[1]);
    assert.equal(setTicketPause(w.opts(), id).ok, true);
    assert.equal(w.entry(waiters[1]).pausedBy, 'operator');
    holder.release();
    for (const x of waiters) x.promise.catch(() => {});
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
    w.done();
  }
});

// ================================================================ stage 2B: cancel, stop, cpu-hold

const lockFile = (w) => join(w.dir, 'admit.lock');
const sideFiles = (w) => w.files(/^ticket-[0-9a-f]+\.(?:json|paused|passed|shadow|order|cancel)$/);

test('cancel: a waiting job ends with ECANCELLED at its next poll and leaves no ticket, side file or lease behind', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    const b = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    assert.equal(setTicketOrder(w.opts(), id, { sortAt: w.t }).ok, true);
    const r = setTicketCancel(w.opts(), id);
    assert.equal(r.ok, true);
    assert.equal(existsSync(join(w.dir, `ticket-${id}.cancel`)), true);
    const seen = a.promise.then(() => null, (e) => e);
    await w.tick();
    const err = await seen;
    assert.equal(err.code, 'ECANCELLED');
    assert.equal(err.by, 'operator');
    assert.deepEqual(sideFiles(w).filter((n) => n.includes(id)), [], 'no file of the cancelled ticket is left');
    assert.equal(w.leaseFiles().length, 1, 'only the holder\'s lease exists');
    assert.equal(w.order().includes(a.pid), false);
    assert.equal(w.order().includes(b.pid), true, 'the others keep waiting');
    holder.release();
    await w.tick();
    assert.equal(b.done, true);
    b.lease.release();
  } finally { w.done(); }
});

test('cancel: refusals have their own codes', async () => {
  const w = world();
  try {
    assert.equal(setTicketCancel(w.opts(), 'not-an-id').code, 'bad-id');
    assert.equal(setTicketCancel(w.opts(), 42).code, 'bad-id');
    assert.equal(setTicketCancel(w.opts(), NOID).code, 'no-ticket');
    const old = oldTicket(w, 4242);
    assert.equal(setTicketCancel(w.opts(), old).code, 'no-ctl');
    assert.equal(existsSync(join(w.dir, `ticket-${old}.cancel`)), false, 'nothing was written for a runner that cannot read it');
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const tid = holder.id;
    assert.equal(w.leaseFiles().length, 1);
    const started = w.leaseFiles()[0].tid;
    const r = setTicketCancel(w.opts(), started);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'started', 'a job that started already says so');
    assert.equal(w.files(/\.cancel$/).length, 0);
    assert.ok(tid);
    holder.release();
  } finally { w.done(); }
});

test('cancel race: the cancel lands between the poll and the lock: the job never starts and holds nothing', async () => {
  const w = world();
  try {
    let fired = false; let setResult = null;
    // The free box sends the first poll to the cpu sample, which runs before the lock is taken; the cancel arrives during it.
    const sampler = () => {
      if (!fired) {
        fired = true;
        const id = /^ticket-([0-9a-f]+)\.json$/.exec(w.files(/^ticket-[0-9a-f]+\.json$/)[0])[1];
        setResult = setTicketCancel(w.opts(), id);
      }
      return 0;
    };
    const a = w.start({ box: 1, sampler });
    const err = await a.promise.then(() => null, (e) => e);
    assert.equal(setResult.ok, true, 'the cancel was accepted: the job had not started');
    assert.equal(err?.code, 'ECANCELLED', 'so it never starts');
    assert.equal(w.leaseFiles().length, 0, 'and holds nothing');
    assert.deepEqual(sideFiles(w), []);
    assert.equal(existsSync(lockFile(w)), false);
  } finally { w.done(); }
});

test('cancel race: the grant comes first: the job runs, the cancel is refused and writes nothing; never both', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    holder.release();
    await w.tick();
    assert.equal(a.done, true, 'the job got its grant');
    const r = setTicketCancel(w.opts(), id);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'started');
    assert.equal(w.files(/\.cancel$/).length, 0);
    assert.equal(w.leaseFiles().length, 1);
    a.lease.release();
  } finally { w.done(); }
});

test('cancel race: the cancel is on the ticket when the grant turn begins: nothing is granted, the lock is released', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    assert.equal(setTicketCancel(w.opts(), id).ok, true);
    const seen = a.promise.then(() => null, (e) => e);
    holder.release(); // the slot frees in the same moment as the cancel
    await w.tick();
    const err = await seen;
    assert.equal(err?.code, 'ECANCELLED');
    assert.equal(w.leaseFiles().length, 0, 'no lease was created');
    assert.equal(existsSync(lockFile(w)), false, 'the admit lock is free');
    assert.deepEqual(sideFiles(w), []);
  } finally { w.done(); }
});

test('cancel: a setter that finds the admit lock held by a live runner waits for it, then decides on what the ledger shows', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    // A stale lock (its pid is gone) is taken over, so the setter is not stuck behind a dead process.
    writeFileSync(lockFile(w), JSON.stringify({ pid: 777, at: w.t, token: 'x' }));
    w.dead.add(777);
    assert.equal(setTicketCancel(w.opts(), id).ok, true);
    assert.equal(existsSync(lockFile(w)), false);
    holder.release();
    a.promise.catch(() => {});
    await w.tick();
  } finally { w.done(); }
});

test('cancel: a wrapper that dies after the cancel was written leaves nothing; the sweep clears ticket and cancel file together', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    assert.equal(setTicketCancel(w.opts(), id).ok, true);
    w.dead.add(a.pid);
    sweepLedger(w.opts());
    assert.deepEqual(sideFiles(w).filter((n) => n.includes(id)), []);
    // And a cancel file whose ticket is gone is removed once it is a minute old.
    writeFileSync(join(w.dir, `ticket-${NOID}.cancel`), JSON.stringify({ at: w.t, by: 'operator' }));
    sweepLedger(w.opts());
    assert.equal(existsSync(join(w.dir, `ticket-${NOID}.cancel`)), true, 'young: kept');
    const old = new Date(Date.now() - 2 * MIN);
    utimesSync(join(w.dir, `ticket-${NOID}.cancel`), old, old);
    sweepLedger(w.opts());
    assert.equal(existsSync(join(w.dir, `ticket-${NOID}.cancel`)), false);
    holder.release();
    a.promise.catch(() => {});
  } finally { w.done(); }
});

test('cancel: a broken cancel file counts as absent', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const a = w.start({ resources: { r: 1 } });
    await w.tick();
    const id = w.idOf(a);
    writeFileSync(join(w.dir, `ticket-${id}.cancel`), '{"at": ');
    await w.tick();
    assert.equal(a.done, false);
    assert.equal(w.order().includes(a.pid), true);
    holder.release();
    await w.tick();
    assert.equal(a.done, true);
    a.lease.release();
  } finally { w.done(); }
});

test('cancel through the wrapper: exit code 79, the command never runs (not through the fail-open way), nothing held', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const lines = []; let spawned = 0;
    w.t += 10;
    const run = cli(['run', '--resource', 'r:1', '--', 'node', '-e', '0'], {
      out: (l) => lines.push(l), err: (l) => lines.push(l), env: {}, rules: NO_RULES, ledger: w.opts({ pid: 901 }),
      spawn: () => { spawned += 1; throw new Error('the command must not run'); },
    });
    await w.tick();
    const id = w.status({ sweep: false }).queue.find((q) => q.pid === 901)?.id;
    assert.ok(id, 'the wrapper waits in the queue');
    assert.equal(setTicketCancel(w.opts(), id).ok, true);
    await w.tick();
    assert.equal(await run, 79);
    assert.equal(spawned, 0);
    assert.match(lines.join('\n'), /cancelled by operator at .* while it waited.*Do not queue it again without asking/);
    assert.equal(w.leaseFiles().length, 1, 'only the holder');
    assert.deepEqual(sideFiles(w), []);
    assert.equal(w.files(/^bypass\.jsonl$/).length, 0, 'it did not go through the fail-open way');
    holder.release();
  } finally { w.done(); }
});

test('stop: nothing starts while it is there, running jobs go on, waiting jobs say so; lifting it lets them start', async () => {
  const w = world();
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const s = setOperatorStop(w.opts(), { until: w.t + 5 * H });
    assert.equal(s.ok, true);
    assert.equal(s.until, w.t + 4 * H, 'capped at 4 h');
    assert.equal(existsSync(join(w.dir, 'operator-stop.json')), true);
    const res = w.status({ sweep: false }).reservations.find((r) => r.forGroup === OPERATOR_STOP_GROUP);
    assert.equal(res.resource, 'box', 'older runners obey a reservation for the whole box');
    const a = w.start({ resources: { q: 1 } }); // a free slot: only the stop holds it
    await w.tick();
    assert.equal(a.done, false);
    const st = w.status({ sweep: false });
    assert.match(w.entry(a).blockedReason, /^Stopped by you until \d{1,2}:\d{2}\s?[AP]M/);
    assert.equal(st.stop.until, s.until);
    assert.equal(holder.release !== undefined, true);
    assert.equal(w.leaseFiles().length, 1, 'the running job goes on');
    assert.equal(clearOperatorStop(w.opts()).cleared, true);
    assert.equal(existsSync(join(w.dir, 'operator-stop.json')), false);
    assert.equal(w.files(/^reservation-.*\.json$/).length, 0, 'the reservation went too');
    await w.tick();
    assert.equal(a.done, true);
    assert.equal(w.status({ sweep: false }).stop, null);
    a.lease.release(); holder.release();
  } finally { w.done(); }
});

test('stop: it ends by itself at its time; an idle stop does not lapse like a plain reservation; a broken file is absent', async () => {
  const w = world();
  try {
    setOperatorStop(w.opts(), { until: w.t + 2 * H });
    w.t += 30 * MIN; // past the idle lapse of a plain reservation (20 min), with no job of its group
    sweepLedger(w.opts());
    assert.equal(w.files(/^reservation-.*\.json$/).length, 1, 'still there');
    assert.ok(w.status({ sweep: false }).stop);
    w.t += 2 * H;
    assert.equal(w.status({ sweep: false }).stop, null);
    writeFileSync(join(w.dir, 'operator-stop.json'), '{"at":');
    assert.equal(w.status({ sweep: false }).stop, null);
    assert.equal(clearOperatorStop(w.opts()).ok, true);
  } finally { w.done(); }
});

test('stop: the box queue for full and targeted runs obeys it, also past its bounded wait', () => {
  const w = world();
  try {
    setOperatorStop(w.opts(), { until: w.t + H });
    const sleepAdvance = (ms) => { w.t += ms; };
    for (const kind of ['targeted', 'full']) {
      assert.throws(
        () => acquire(w.opts({ kind, sleep: sleepAdvance, timeoutMs: 5 * MIN, queueMaxWaitMs: MIN, expressMaxWaitMs: MIN, pollMs: 10_000 })),
        (e) => e.code === 'EBUDGETTIMEOUT',
        `${kind} waits for the stop, never goes on over budget`,
      );
      assert.equal(w.leaseFiles().length, 0);
      assert.deepEqual(w.files(/^ticket-/), []);
    }
    clearOperatorStop(w.opts());
    const l = acquire(w.opts({ kind: 'targeted', sleep: sleepAdvance }));
    assert.equal(w.leaseFiles().length, 1);
    l.release();
  } finally { w.done(); }
});

test('stop: the box reservation is marked matched until the stop ends, so older runners keep it; clearing removes both', () => {
  const w = world();
  try {
    const s = setOperatorStop(w.opts(), { until: w.t + 3 * H });
    const res = w.status({ sweep: false }).reservations.find((r) => r.forGroup === OPERATOR_STOP_GROUP);
    const act = JSON.parse(readFileSync(join(w.dir, `reservation-${res.id}.active`), 'utf8'));
    assert.equal(act.lastMatchAt, s.until, 'an older runner reads the idle clock as fresh until the stop ends');
    assert.equal(clearOperatorStop(w.opts()).cleared, true);
    assert.deepEqual(w.files(/^reservation-/), []);
    assert.equal(existsSync(join(w.dir, 'operator-stop.json')), false);
  } finally { w.done(); }
});

test('stop: status counts the waiting jobs it does not hold (no ctl: named slots only, or a full run)', () => {
  const w = world();
  try {
    oldTicket(w, 4001); // named slot only, from an older runner
    setOperatorStop(w.opts(), { until: w.t + H });
    assert.equal(w.status({ sweep: false }).stop.notCovered, 1);
    w.start({ resources: { q: 1 } });
    assert.equal(w.status({ sweep: false }).stop.notCovered, 1, 'a runner that reads controls obeys the stop');
  } finally { w.done(); }
});

test('stop: an expired stop file is deleted by the next command that sweeps; a read without sweep leaves it', () => {
  const w = world();
  try {
    setOperatorStop(w.opts(), { until: w.t + H });
    w.t += 2 * H;
    assert.equal(w.status({ sweep: false }).stop, null);
    assert.equal(existsSync(join(w.dir, 'operator-stop.json')), true, 'a plain read does not clean');
    sweepLedger(w.opts());
    assert.equal(existsSync(join(w.dir, 'operator-stop.json')), false);
  } finally { w.done(); }
});

test('stop: the time spent stopped does not count toward the bounded wait (no burst when it ends)', () => {
  const w = world();
  try {
    const advance = (ms) => { w.t += ms; };
    const holder = acquire(w.opts({ kind: 'full', pid: 899, sleep: advance, maxFull: 1 }));
    setOperatorStop(w.opts(), { until: w.t + 10 * MIN });
    const begin = w.t;
    const l = acquire(w.opts({ kind: 'full', pid: 901, sleep: advance, maxFull: 1, timeoutMs: 2 * H, queueMaxWaitMs: 5 * MIN, pollMs: 10_000 }));
    const waited = w.t - begin;
    assert.ok(waited >= 14 * MIN, `waited ${waited / MIN} min: the 10 stopped minutes are left out of the 5-minute bound`);
    assert.ok(waited < 20 * MIN);
    l.release(); holder.release();
  } finally { w.done(); }
});

test('stop: setters never throw on an unusable ledger', () => {
  const r = setOperatorStop({ dir: join(tmpdir(), 'rq-ctl-no', 'x\0y') }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'io');
});

test('an untouched queue opens no cancel file and no operator-stop file per poll', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const w = world();
  const real = fs.readFileSync;
  const opened = [];
  try {
    const holder = await acquireResources(w.opts({ resources: { r: 1 }, pid: 899 }));
    const waiters = [w.start({ resources: { r: 1 } }), w.start({ resources: { r: 1 } })];
    await w.tick();
    fs.readFileSync = function patched(file, ...rest) { opened.push(String(file)); return real.call(this, file, ...rest); };
    syncBuiltinESMExports();
    try { await w.tick(); w.status({ sweep: false }); } finally { fs.readFileSync = real; syncBuiltinESMExports(); }
    assert.ok(opened.some((f) => /ticket-[0-9a-f]+\.json$/.test(f)));
    assert.deepEqual(opened.filter((f) => /\.cancel$|operator-stop\.json$/.test(f)), []);
    holder.release();
    for (const x of waiters) x.promise.catch(() => {});
    await w.tick();
  } finally { fs.readFileSync = real; syncBuiltinESMExports(); w.done(); }
});

// ---------------------------------------------------------------- the cpu-hold record

test('cpu-hold record: the first job held by cores alone for over a minute writes one row a minute, from the sample already made', async () => {
  const { makeWorld, baseRules, settle } = await import('./resource-queue-world.mjs');
  const w = makeWorld({ live: true, rules: { ...baseRules(), rules: [] }, cores: 32, budget: 16, reserve: 4, loadPct: Infinity });
  const rows = () => (existsSync(join(w.dir, 'cpu-holds.jsonl')) ? readFileSync(join(w.dir, 'cpu-holds.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  try {
    const holder = await w.acq({ box: 1, label: 'plain-holder', pid: 9001 });
    w.busy = 22.2;
    const head = { lease: null };
    head.p = w.acq({ maxWaitMs: 1e12, box: 8, label: 'head-cpu', pid: 9003 }).then((l) => { head.lease = l; return l; });
    await settle(10);
    assert.deepEqual(rows(), [], 'not at the start');
    w.t += 30_000; await settle(10);
    assert.deepEqual(rows(), [], 'not before a minute of waiting on cores alone');
    w.t += 30_000; await settle(10);
    assert.equal(rows().length, 1, 'one row once it is over a minute');
    const r = rows()[0];
    assert.equal(r.units, 8);
    assert.equal(r.busy, 22.2);
    assert.ok(Number.isFinite(r.outside) && Number.isFinite(r.free) && r.waitedMs > 60_000, JSON.stringify(r));
    assert.deepEqual(Object.keys(r).sort(), ['at', 'busy', 'free', 'outside', 'units', 'waitedMs']);
    w.t += 15_000; await settle(10);
    assert.equal(rows().length, 1, 'at most one a minute');
    w.t += 50_000; await settle(10);
    assert.equal(rows().length, 2);
    w.busy = 0; w.t += 5000; await settle(10);
    head.lease?.release(); holder.release();
  } finally { w.done(); }
});
