// The bounded wait of the resource queue (scripts/ci-budget.mjs, acquireResources): after the bound only one waiter at a
// time starts over capacity, a waiter that could not start anyway does not hold the others back, time the PC slept does
// not count as waiting, and an unexpected ledger error keeps the place for a while and then lets the waiters go one at a
// time. The clock, the delay and the errors are injected: nothing really waits. Spec: docs/resource-queue.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { readdirSync, existsSync, readFileSync, writeFileSync as writeFileForWorld } from 'node:fs';
import { join } from 'node:path';
import { makeWorld, settle } from './resource-queue-world.mjs';

const BOUND = 30_000;
const fault = (code) => Object.assign(new Error(`${code}: injected`), { code });
const bypassRows = (w) => {
  const f = join(w.dir, 'bypass.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
/** Let the waiters poll until `cond()` holds (the clock moves only through their delays). */
async function until(cond, what, rounds = 20_000) {
  for (let i = 0; i < rounds && !cond(); i += 1) await settle(2);
  assert.ok(cond(), `never happened: ${what}`);
}
/** Start a waiter and note when (on the fake clock) it got its lease. */
function waiter(w, extra) {
  const rec = { at: null, lease: null };
  rec.p = w.acq(extra).then((l) => { rec.at = w.t; rec.lease = l; return l; });
  return rec;
}

test('three waiters past the bound: one starts, the next when it ends, the next a full bound after that start', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const opt = { maxWaitMs: BOUND };
    const b = waiter(w, { ...opt, resources: { pool: 1 }, label: 'B' }); w.t += 5; await settle();
    const c = waiter(w, { ...opt, resources: { pool: 1 }, label: 'C' }); w.t += 5; await settle();
    const d = waiter(w, { ...opt, resources: { pool: 1 }, label: 'D' });
    await until(() => b.at !== null, 'B starts past the bound');
    await settle(3); // a few polls only: well under the bound
    assert.equal(c.at, null, 'C waits while B runs over capacity');
    assert.equal(d.at, null, 'D waits while B runs over capacity');
    assert.equal(w.leases().filter((l) => l.overBound > 0).length, 1);
    assert.ok(w.lines.some((l) => /but "B" was started over capacity and is still running/.test(l) || /but "B" has waited longer/.test(l)), 'the reason says why it waits');
    assert.equal(w.leases().find((l) => l.label === 'A').overBound, undefined, 'a normal lease has no mark');
    b.lease.release(); // the first ends: the next goes, well before a full bound
    await until(() => c.at !== null, 'C starts when B ends');
    assert.ok(c.at - b.at < BOUND, 'C did not wait a full bound');
    await settle(3); // a few polls only: well under the bound
    assert.equal(d.at, null, 'D waits while C runs');
    await until(() => d.at !== null, 'D starts a full bound after C');
    assert.ok(d.at - c.at >= BOUND, `D waited a full bound (${d.at - c.at})`);
    assert.ok(d.at - c.at < BOUND + 10_000);
    for (const x of [c, d, a]) (x.lease ?? x).release();
    await Promise.all([b.p, c.p, d.p]);
  } finally { w.done(); }
});

test('an overdue waiter blocked by an exclusive lane does not hold back a younger overdue one', async () => {
  const w = makeWorld();
  try {
    const lane = await w.acq({ resources: { 'app-e2e': 1 }, label: 'lane holder' });
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const t0 = w.t;
    const x = waiter(w, { maxWaitMs: BOUND, resources: { 'app-e2e': 1 }, label: 'X (lane)' }); w.t += 5; await settle();
    const y = waiter(w, { maxWaitMs: BOUND, resources: { pool: 1 }, label: 'Y (pool)' });
    await until(() => y.at !== null, 'Y starts although the older X is overdue', 2000);
    assert.ok(y.at - t0 < BOUND + 20_000, `Y went at its own bound (${y.at - t0} ms), not behind X`);
    assert.equal(x.at, null, 'X still waits for its lane');
    y.lease.release(); a.release(); lane.release();
    await x.p;
    x.lease.release();
  } finally { w.done(); }
});

test('a sleep gap of an hour is left out of the wait beyond the 60 s that count', async () => {
  const GAP = 3_600_000; const MAX = 300_000;
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const t0 = w.t; let n = 0;
    const b = waiter(w, {
      maxWaitMs: MAX, resources: { pool: 1 }, label: 'B',
      delay: async (ms) => { n += 1; w.t += ms + (n === 3 ? GAP : 0); await settle(1); },
    });
    await until(() => b.at !== null, 'B starts');
    const waitedReal = b.at - t0 - GAP;
    assert.ok(waitedReal >= MAX - 60_000 - 5000 && waitedReal < MAX - 60_000 + 10_000, `the hour did not count (waited ${waitedReal} s of real time)`);
    b.lease.release(); a.release();
  } finally { w.done(); }
});

test('a gap of 30 s between two polls counts in full', async () => {
  const MAX = 100_000;
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const t0 = w.t; let n = 0;
    const b = waiter(w, {
      maxWaitMs: MAX, resources: { pool: 1 }, label: 'B',
      delay: async (ms) => { n += 1; w.t += ms + (n === 3 ? 30_000 : 0); await settle(1); },
    });
    await until(() => b.at !== null, 'B starts');
    assert.ok(b.at - t0 >= MAX && b.at - t0 < MAX + 10_000, `started ${b.at - t0} ms after joining`);
    b.lease.release(); a.release();
  } finally { w.done(); }
});

test('an old lease record without the mark counts as a normal lease', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    assert.equal('overBound' in w.leases().find((l) => l.label === 'A'), false);
    const t0 = w.t;
    const b = await w.acq({ maxWaitMs: BOUND, resources: { pool: 1 }, label: 'B' });
    assert.ok(w.t - t0 >= BOUND && w.t - t0 < BOUND + 10_000, 'B went at the bound, A did not hold it back');
    assert.ok(w.leases().find((l) => l.label === 'B').overBound > 0, 'the over-capacity start is marked');
    b.release(); a.release();
  } finally { w.done(); }
});

/** A world whose directory reads fail with an unexpected (not transient) error whenever `bad.on` is set. */
function brokenWorld(over = {}) {
  const bad = { on: false };
  const w = makeWorld({ ...over, readdir: (d, ...r) => { if (bad.on) throw fault('EINVAL'); return readdirSync(d, ...r); } });
  return { w, bad };
}

test('one unexpected error keeps the place: the job is still admitted through the queue', async () => {
  const { w, bad } = brokenWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    let n = 0;
    const b = waiter(w, {
      resources: { pool: 1 }, label: 'B',
      delay: async (ms) => { n += 1; w.t += ms; bad.on = n === 2; if (n === 4) a.release(); await settle(1); },
    });
    await until(() => b.at !== null, 'B starts');
    assert.equal(b.lease.off, undefined, 'a real lease, not the unqueued one');
    assert.deepEqual(bypassRows(w), []);
    assert.equal(w.lines.filter((l) => /could not be read/.test(l)).length, 1, 'said once');
    b.lease.release();
  } finally { w.done(); }
});

test('a lasting error: the waiters keep their place for 5 minutes, then go one at a time, 60 s apart', async () => {
  const { w, bad } = brokenWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const ws = ['B', 'C', 'D'].map((label) => { const r = waiter(w, { resources: { pool: 1 }, label }); w.t += 5; return r; });
    await settle(4);
    const t0 = w.t; bad.on = true;
    await until(() => ws[0].at !== null, 'the first waiter goes');
    assert.ok(ws[0].at - t0 >= 300_000 - 10_000, `not before 5 minutes (${ws[0].at - t0} ms)`);
    await until(() => ws[1].at !== null, 'the second waiter goes');
    await until(() => ws[2].at !== null, 'the third waiter goes');
    const [s1, s2, s3] = ws.map((x) => x.at).sort((p, q) => p - q);
    assert.ok(s2 - s1 >= 60_000 && s2 - s1 < 70_000, `second after ${s2 - s1} ms`);
    assert.ok(s3 - s2 >= 60_000 && s3 - s2 < 70_000, `third after ${s3 - s2} ms`);
    assert.ok(ws.every((x) => x.lease.off === true || x.lease.off === undefined));
    assert.equal(bypassRows(w).length, 3, 'every start without the queue is logged');
    assert.equal(w.lines.filter((l) => /could not be read/.test(l)).length, 3, 'each waiter says so once');
    bad.on = false; a.release();
  } finally { w.done(); }
});

test('a good poll in between starts the 5 minutes over', async () => {
  const { w, bad } = brokenWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const t0 = w.t;
    const b = waiter(w, {
      resources: { pool: 1 }, label: 'B',
      delay: async (ms) => {
        w.t += ms; const dt = w.t - t0;
        bad.on = (dt >= 10_000 && dt < 250_000) || (dt >= 260_000 && dt < 500_000); // two spells of 4 minutes, a good stretch between
        if (dt >= 520_000 && a) a.release();
        await settle(1);
      },
    });
    await until(() => b.at !== null, 'B starts');
    assert.equal(b.lease.off, undefined, 'through the queue: no spell lasted 5 minutes');
    assert.deepEqual(bypassRows(w), []);
    b.lease.release();
  } finally { w.done(); }
});

test('a folder that cannot be written: the job goes without the queue at once', async () => {
  const { w, bad } = brokenWorld({ writeFile: (f, ...r) => { if (bad.on && /\.probe-|failopen/.test(String(f))) throw fault('EROFS'); return writeFileForWorld(f, ...r); } });
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const t0 = w.t; let n = 0;
    const b = waiter(w, { resources: { pool: 1 }, label: 'B', delay: async (ms) => { n += 1; w.t += ms; bad.on = n >= 2; await settle(1); } });
    await until(() => b.at !== null, 'B goes');
    assert.ok(b.at - t0 < 20_000, `at once (${b.at - t0} ms)`);
    assert.equal(bypassRows(w).length, 1);
    a.release();
  } finally { w.done(); }
});

