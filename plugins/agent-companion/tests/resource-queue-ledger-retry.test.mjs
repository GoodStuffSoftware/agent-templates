// The resource queue's ledger errors (scripts/ci-budget.mjs, acquireResources): a transient file error
// (EPERM, EACCES, EBUSY) must not let heavy work skip admission. It is retried inside a bounded window, the
// ticket is kept, and only a ledger that stays unusable, or a non-transient error, fails open, with a row in
// bypass.jsonl. Faults are injected by replacing fs functions (live ESM bindings); the clock and ctx.delay
// are the fake ones of resource-queue-world.mjs. Spec: docs/resource-queue.md ("When the ledger fails").

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { makeWorld } from './resource-queue-world.mjs';

/** Replace fs[name] with a wrapper `fn(real, args)`; returns the restore function. */
function patchFs(name, fn) {
  const real = fs[name];
  fs[name] = (...args) => fn(real, args);
  syncBuiltinESMExports();
  return () => { fs[name] = real; syncBuiltinESMExports(); };
}
const fault = (code) => Object.assign(new Error(`${code}: injected`), { code });
const bypassRows = (w) => {
  const f = join(w.dir, 'bypass.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
// The admit lock is the first ledger write of every admission attempt; withAdmit retries a transient code 10 times itself.
const onAdmitLock = (args) => String(args[0]).endsWith('admit.lock');

test('one transient EPERM during the wait: the job is still admitted through the queue, ticket kept', async () => {
  const w = makeWorld({ ledgerRetryMs: 60_000 });
  let hits = 0; let ticketAtFault = null;
  const restore = patchFs('writeFileSync', (real, args) => {
    if (onAdmitLock(args) && hits < 11) { // one whole poll: the first try plus withAdmit's 10 retries
      hits += 1;
      ticketAtFault ??= w.tickets().length;
      throw fault('EPERM');
    }
    return real(...args);
  });
  try {
    const lease = await w.acq({ box: 2, label: 'transient' });
    assert.equal(lease.off, undefined, 'a real lease, not the no-op one');
    assert.equal(ticketAtFault, 1, 'the ticket was kept while the poll was skipped');
    assert.equal(w.leases().filter((l) => l.label === 'transient').length, 1);
    assert.equal(w.tickets().length, 0);
    assert.equal(w.polls, 1, 'one poll was skipped');
    assert.deepEqual(bypassRows(w), []);
    assert.ok(!w.lines.some((l) => /running without the queue/.test(l)));
    lease.release();
  } finally { restore(); w.done(); }
});

test('EPERM that outlasts the window fails open, writes a bypass row and says how long it retried', async () => {
  const w = makeWorld({ ledgerRetryMs: 5000 });
  const restore = patchFs('writeFileSync', (real, args) => {
    if (onAdmitLock(args)) throw fault('EPERM');
    return real(...args);
  });
  try {
    const lease = await w.acq({ box: 2, resources: { pool: 1 }, label: 'persistent' });
    assert.equal(lease.off, true);
    assert.equal(w.tickets().length, 0, 'the ticket is dropped when the queue is bypassed');
    const rows = bypassRows(w);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].site, 'poll');
    assert.equal(rows[0].code, 'EPERM');
    assert.ok(rows[0].retried_ms >= 5000, `retried ${rows[0].retried_ms} ms`);
    assert.equal(rows[0].label, 'persistent');
    assert.deepEqual(rows[0].resources, { box: 2, pool: 1 });
    assert.equal(rows[0].worktree, 'wt-rq');
    assert.ok(Number.isFinite(rows[0].at));
    assert.ok(w.lines.some((l) => /failed at poll \(EPERM\) after retrying \d+\.\d s; running without the queue/.test(l)));
  } finally { restore(); w.done(); }
});

// A non-transient error elsewhere keeps the place for a while (resource-queue-waiter-bounds.test.mjs); a ledger folder that
// cannot be written at all, as here, fails open at once.
test('a non-transient error in a folder that cannot be written fails open at once, without waiting out the window', async () => {
  const w = makeWorld({ ledgerRetryMs: 60_000 });
  const restore = patchFs('writeFileSync', (real, args) => {
    if (onAdmitLock(args) || String(args[0]).includes('.probe-')) throw fault('ENOSPC');
    return real(...args);
  });
  try {
    const t0 = w.t;
    const lease = await w.acq({ box: 2, label: 'enospc' });
    assert.equal(lease.off, true);
    assert.equal(w.polls, 0, 'no poll was skipped');
    assert.ok(w.t - t0 < 1000, 'no retry time was spent');
    const rows = bypassRows(w);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].code, 'ENOSPC');
    assert.equal(rows[0].retried_ms, 0);
  } finally { restore(); w.done(); }
});

test('the ticket create retries a transient error with backoff, then queues normally', async () => {
  const w = makeWorld({ ledgerRetryMs: 60_000 });
  let hits = 0; const t0 = w.t;
  const restore = patchFs('writeFileSync', (real, args) => {
    if (String(args[0]).includes('ticket-') && args[2]?.flag === 'wx' && hits < 3) { hits += 1; throw fault('EBUSY'); }
    return real(...args);
  });
  try {
    const lease = await w.acq({ box: 1, label: 'create' });
    assert.equal(lease.off, undefined);
    assert.equal(hits, 3);
    assert.ok(w.t - t0 >= 50 + 100 + 200, 'backed off between tries');
    assert.deepEqual(bypassRows(w), []);
    lease.release();
  } finally { restore(); w.done(); }
});

test('the ticket create and the mkdir fail open after the window, each naming its site', async () => {
  const w = makeWorld({ ledgerRetryMs: 3000 });
  let restore = patchFs('writeFileSync', (real, args) => {
    if (String(args[0]).includes('ticket-') && args[2]?.flag === 'wx') throw fault('EACCES');
    return real(...args);
  });
  try {
    assert.equal((await w.acq({ box: 1, label: 'create' })).off, true);
  } finally { restore(); }
  restore = patchFs('mkdirSync', (real, args) => {
    if (String(args[0]) === w.dir) throw fault('EBUSY');
    return real(...args);
  });
  try {
    assert.equal((await w.acq({ box: 1, label: 'mkdir' })).off, true);
    const rows = bypassRows(w);
    assert.deepEqual(rows.map((r) => [r.site, r.code]), [['ticket-create', 'EACCES'], ['mkdir', 'EBUSY']]);
    assert.ok(rows.every((r) => r.retried_ms >= 3000));
  } finally { restore(); w.done(); }
});

test('when the bypass row cannot be written, the row goes to stderr and the job still runs', async () => {
  const w = makeWorld({ ledgerRetryMs: 1000 });
  const errLines = [];
  const realErr = console.error; console.error = (l) => errLines.push(String(l));
  const r1 = patchFs('writeFileSync', (real, args) => {
    if (onAdmitLock(args)) throw fault('ENOSPC');
    return real(...args);
  });
  const r2 = patchFs('appendFileSync', (real, args) => {
    if (String(args[0]).endsWith('bypass.jsonl')) throw fault('EPERM');
    return real(...args);
  });
  try {
    assert.equal((await w.acq({ box: 1, label: 'noappend' })).off, true);
    assert.ok(errLines.some((l) => /could not record the bypass/.test(l) && /noappend/.test(l)));
  } finally { r2(); r1(); console.error = realErr; w.done(); }
});

test('a transient error after the lease is written and before the ticket is dropped never grants a second lease', async () => {
  let w; let armed = true; let faults = 0;
  // The first ctx.now() call made by grant() itself (its accrue step), which runs right after createLease returned, throws once.
  const now = () => {
    if (armed && w.leases().length === 1 && /at grant /.test(new Error().stack) && !/createLease/.test(new Error().stack)) { armed = false; faults += 1; throw fault('EPERM'); }
    return w.t;
  };
  w = makeWorld({ ledgerRetryMs: 60_000, now });
  try {
    const lease = await w.acq({ box: 2, label: 'once' });
    assert.equal(faults, 1, 'the fault fired at the grant, after the lease file existed');
    assert.equal(lease.off, undefined, 'the real lease, not the no-op one');
    assert.equal(w.leases().length, 1, 'one lease file, no orphan from a second grant');
    assert.equal(w.leases()[0].id, lease.id, 'the file on disk is the lease the caller holds');
    assert.equal(w.tickets().length, 0, 'the ticket is dropped');
    assert.equal(w.polls, 0, 'no second poll: the job is admitted once');
    assert.deepEqual(bypassRows(w), []);
    lease.release();
    assert.equal(w.leases().length, 0);
  } finally { w.done(); }
});
