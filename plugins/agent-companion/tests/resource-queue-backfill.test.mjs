// Admission backfill of the resource queue: shadow-time (EASY) backfill over box, cpu and RAM, the head aging clamp, the
// overrun guard, the per-head pass cap, strict FIFO on exclusive lanes, and the new grant-row fields. Fake clock, fake
// load, fake RAM; every ledger is a fresh temp dir. Spec: docs/resource-queue.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendUsage } from '../scripts/lib/live-capacity.mjs';
import { BACKFILL_MAX_PASSES, orderFreeExtra, laneExtraSpare, resourceStatus, grantsSummary } from '../scripts/ci-budget.mjs';
import { makeWorld, baseRules, settle } from './resource-queue-world.mjs';

const MB = 1024 * 1024;
const MIN = 60_000;
const world = (over = {}) => makeWorld({ live: true, rules: { ...baseRules(), rules: [] }, cores: 32, budget: 16, reserve: 4, loadPct: Infinity, ...over });
const grantRows = (w) => {
  const f = join(w.dir, 'grants.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const rowOf = (w, label) => grantRows(w).filter((r) => r.label === label).pop();
const passedFiles = (w) => readdirSync(w.dir).filter((n) => /^ticket-[0-9a-f]+\.passed$/.test(n));

/** Seed a job's history (3 runs): one throwaway lease gives the key the ledger derives for (cls, label). */
async function seed(w, { cls, label, cpuP90 = 0.5, ramMaxMb = 100, durMs = null, box = 1 }) {
  const l = await w.acq({ box, label, cls, pid: 8000 });
  const rec = w.leases().find((x) => x.id === l.id);
  for (let i = 0; i < 3; i += 1) appendUsage(w.dir, { ts: 1000 + i, key: rec.ukey, key2: rec.key2, cls: rec.cls, cpuP90, ramMaxMb, n: 5, ...(durMs ? { durMs } : {}) });
  l.release();
}

/** Start a request and keep its result. */
function want(w, extra) {
  const r = { lease: null };
  r.p = w.acq({ maxWaitMs: 1e12, ...extra }).then((l) => { r.lease = l; return l; });
  return r;
}

/**
 * The cpu-blocked head: two box:1 holders that history says use 8 cores each and run 10 minutes, a head box:6 that history
 * says needs 16.2 cores and 3 GB of RAM. Accounting holds 2 of 16 units; free cpu is 28 - 16 promised = 12, so the head waits
 * on cpu. Its shadow is the holders' end (10 minutes); the spare cpu then is 28 - 16.2 = 11.8.
 */
async function cpuJam(w) {
  await seed(w, { cls: 'hold', label: 'holder job', cpuP90: 8, ramMaxMb: 500, durMs: 10 * MIN });
  await seed(w, { cls: 'head', label: 'big job', box: 6, cpuP90: 16.2, ramMaxMb: 3000, durMs: 5 * MIN });
  const h1 = await w.acq({ box: 1, label: 'holder job', cls: 'hold', pid: 9001 });
  const h2 = await w.acq({ box: 1, label: 'holder job', cls: 'hold', pid: 9002 });
  const head = want(w, { box: 6, label: 'big job', cls: 'head', pid: 9003 });
  await settle(10);
  assert.equal(head.lease, null, 'the head waits on cpu');
  return { h1, h2, head };
}
async function finish(...parts) {
  for (const p of parts) { if (p.lease) p.lease.release(); else if (p.release) p.release(); }
}

// ---------------------------------------------------------------- cpu-blocked head

test('a head that waits for cpu is passed by a short job that ends before its shadow time', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'short', label: 'short job', box: 2, cpuP90: 11.9, durMs: 60_000 }); // 11.9 cores: more than the 11.8 spare, so only the shadow admits it
    const { h1, h2, head } = await cpuJam(w);
    const s = want(w, { box: 2, label: 'short job', cls: 'short', pid: 9010 });
    await settle(20);
    assert.ok(s.lease && !s.lease.off, 'short job goes ahead of the head');
    assert.equal(head.lease, null, 'the head still waits');
    const row = rowOf(w, 'short job');
    assert.equal(row.backfilled, true);
    assert.equal(row.backfillKind, 'shadow');
    assert.ok(row.shadowAt > w.opts.now() - 1, 'shadowAt is a time in the future');
    assert.equal(row.expDurMs, 60_000);
    assert.equal(row.blockedBy.length, 1, 'blocked by the head ticket');
    const files = passedFiles(w);
    assert.equal(files.length, 1);
    assert.equal(readFileSync(join(w.dir, files[0]), 'utf8'), '1', 'one pass; .passed holds only the integer, as 0.36.1 reads it');
    const shadows = readdirSync(w.dir).filter((n) => /^ticket-[0-9a-f]+\.shadow$/.test(n));
    assert.equal(shadows.length, 1);
    assert.match(readFileSync(join(w.dir, shadows[0]), 'utf8'), /^\d+$/, 'the shadow time sits in its own sidecar');
    s.lease.release(); await finish(h1, h2); await head.p; head.lease.release();
  } finally { w.done(); }
});

test('a job that would run past the shadow time and does not fit in the spare room is refused', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'long', label: 'long job', box: 2, cpuP90: 11.9, durMs: 40 * MIN });
    const { h1, h2, head } = await cpuJam(w);
    const l = want(w, { box: 2, label: 'long job', cls: 'long', pid: 9010 });
    await settle(30);
    assert.equal(l.lease, null, '40 minutes past a 10 minute shadow, 11.9 cores against 11.8 spare');
    assert.equal(head.lease, null);
    assert.deepEqual(passedFiles(w), []);
    await finish(h1, h2); await head.p; head.lease.release(); await l.p; l.lease.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- RAM-blocked head

test('a RAM-blocked head is passed by a short job that ends before its shadow time', async () => {
  const w = world();
  try {
    w.free = 4500 * MB; w.total = 64 * 1024 * MB; // reserve 1000 MB
    await seed(w, { cls: 'hold', label: 'holder job', ramMaxMb: 1500, durMs: 10 * MIN });
    await seed(w, { cls: 'head', label: 'ram job', box: 2, ramMaxMb: 3000, durMs: 5 * MIN });
    await seed(w, { cls: 'short', label: 'short job', ramMaxMb: 600, durMs: 60_000 });
    await seed(w, { cls: 'long', label: 'long job', ramMaxMb: 600, durMs: 40 * MIN });
    const h = await w.acq({ box: 1, label: 'holder job', cls: 'hold', pid: 9001 });
    const head = want(w, { box: 2, label: 'ram job', cls: 'head', pid: 9003 });
    await settle(10);
    assert.equal(head.lease, null, '2000 MB free of the 3000 the head needs');
    const long = want(w, { box: 1, label: 'long job', cls: 'long', pid: 9011 });
    await settle(20);
    assert.equal(long.lease, null, 'ends after the shadow time and 600 MB is more than the 500 spare');
    h.release(); await settle(5); await head.p; head.lease.release(); await long.p; long.lease.release();
  } finally { w.done(); }
  const w2 = world();
  try {
    w2.free = 4500 * MB; w2.total = 64 * 1024 * MB;
    await seed(w2, { cls: 'hold', label: 'holder job', ramMaxMb: 1500, durMs: 10 * MIN });
    await seed(w2, { cls: 'head', label: 'ram job', box: 2, ramMaxMb: 3000, durMs: 5 * MIN });
    await seed(w2, { cls: 'short', label: 'short job', ramMaxMb: 600, durMs: 60_000 });
    const h = await w2.acq({ box: 1, label: 'holder job', cls: 'hold', pid: 9001 });
    const head = want(w2, { box: 2, label: 'ram job', cls: 'head', pid: 9003 });
    await settle(10);
    const s = want(w2, { box: 1, label: 'short job', cls: 'short', pid: 9010 });
    await settle(20);
    assert.ok(s.lease && !s.lease.off, 'the short job goes ahead of the RAM-blocked head');
    assert.equal(head.lease, null);
    assert.equal(rowOf(w2, 'short job').backfillKind, 'shadow');
    s.lease.release(); h.release(); await settle(5); await head.p; head.lease.release();
  } finally { w2.done(); }
});

// ---------------------------------------------------------------- no history

test('a request with no duration history gets room or extra only, never a shadow pass', async () => {
  const w = world();
  try {
    const { h1, h2, head } = await cpuJam(w);
    const big = want(w, { box: 12, label: 'new big job', cls: 'nohist', pid: 9010 });
    await settle(20);
    assert.equal(big.lease, null, 'no history: no shadow pass, and 12 cores do not fit the spare room');
    assert.deepEqual(passedFiles(w), []);
    await finish(h1, h2); await head.p; head.lease.release(); await big.p; big.lease.release();
  } finally { w.done(); }
  const w2 = world();
  try {
    const { h1, h2, head } = await cpuJam(w2);
    const tiny = want(w2, { box: 1, label: 'new tiny job', cls: 'nohist2', pid: 9011 });
    await settle(20);
    assert.ok(tiny.lease && !tiny.lease.off, 'small enough for the spare room the head will not need');
    assert.equal(rowOf(w2, 'new tiny job').backfillKind, 'extra', 'extra, not shadow');
    assert.equal(rowOf(w2, 'new tiny job').expDurMs, undefined);
    tiny.lease.release(); await finish(h1, h2); await head.p; head.lease.release();
  } finally { w2.done(); }
});

// ---------------------------------------------------------------- pass cap, exclusive lanes

test('the 6-pass cap: a head at the cap is not passed again, even by a short job', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'short', label: 'short job', durMs: 60_000 });
    const { h1, h2, head } = await cpuJam(w);
    writeFileSync(join(w.dir, `ticket-${w.tickets()[0].id}.passed`), String(BACKFILL_MAX_PASSES));
    const s = want(w, { box: 1, label: 'short job', cls: 'short', pid: 9010 });
    await settle(20);
    assert.equal(s.lease, null, 'the head used its passes');
    await finish(h1, h2); await head.p; head.lease.release(); await s.p; s.lease.release();
  } finally { w.done(); }
});

test('passes are counted on the head: three short jobs, three passes', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'short', label: 'short job', durMs: 60_000 });
    const { h1, h2, head } = await cpuJam(w);
    const got = [];
    for (let i = 0; i < 3; i += 1) {
      const s = want(w, { box: 1, label: 'short job', cls: 'short', pid: 9010 + i });
      await settle(20);
      assert.ok(s.lease && !s.lease.off, `short job ${i + 1} goes ahead`);
      got.push(s.lease);
    }
    assert.match(readFileSync(join(w.dir, passedFiles(w)[0]), 'utf8'), /^3$/);
    for (const l of got) l.release();
    await finish(h1, h2); await head.p; head.lease.release();
  } finally { w.done(); }
});

test('an exclusive lane stays strict FIFO even for a short job with history', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'short', label: 'short lane job', durMs: 10_000 });
    const a = await w.acq({ box: 1, resources: { 'app-e2e': 1 }, label: 'A' });
    const b = want(w, { box: 1, resources: { 'app-e2e': 1 }, label: 'B', pid: 9020 });
    await settle(5);
    const c = want(w, { box: 1, resources: { 'app-e2e': 1 }, label: 'short lane job', cls: 'short', pid: 9021 });
    await settle(20);
    assert.equal(c.lease, null, 'C waits for B on the lane');
    assert.equal(b.lease, null);
    a.release(); await b.p; assert.equal(c.lease, null, 'B first'); b.lease.release(); await c.p; c.lease.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- aging

test('aging: after 10 minutes the head needs only the capped cpu, and it is granted with agedHead', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'head', label: 'big job', box: 6, cpuP90: 16.2, ramMaxMb: 3000, durMs: 5 * MIN });
    const holder = await w.acq({ box: 1, label: 'plain holder', pid: 9001 });
    w.busy = 14; // 28 - 14 = 14 free cores once the holder's promise lapses; the head wants 16.2
    const head = want(w, { box: 6, label: 'big job', cls: 'head', pid: 9003 });
    await settle(10);
    assert.equal(head.lease, null);
    w.t += 9 * MIN; await settle(10);
    assert.equal(head.lease, null, 'at 9 minutes it still waits for 16.2 cores');
    w.t += 1.2 * MIN; await settle(10);
    assert.ok(head.lease && !head.lease.off, 'past 10 minutes it needs min(16.2, max(6, 16 / 2)) = 8 cores');
    const row = rowOf(w, 'big job');
    assert.equal(row.agedHead, true);
    assert.ok(row.waitedMs >= 10 * MIN);
    assert.ok(row.blockedBy.length > 0, 'the row names what it waited on');
    head.lease.release(); holder.release();
  } finally { w.done(); }
});

test('aging: nothing may go ahead of an aged head, even a short job with a shadow', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'short', label: 'short job', durMs: 60_000 });
    const { h1, h2, head } = await cpuJam(w);
    w.busy = 22; // after the promises lapse: 28 - 22 = 6 free, the capped head needs 8
    w.t += 8 * MIN; await settle(10);
    const s = want(w, { box: 1, label: 'short job', cls: 'short', pid: 9010 });
    await settle(20);
    assert.ok(s.lease && !s.lease.off, 'at 8 minutes the head is not aged: the short job still passes');
    s.lease.release();
    w.t += 2.5 * MIN; w.busy = 25; await settle(10); // aged: its capped need is a quarter of the budget (4 cores), 3 are free
    const s2 = want(w, { box: 1, label: 'short job', cls: 'short', pid: 9011 });
    await settle(20);
    assert.equal(head.lease, null, 'the head cannot start either: 3 free cores');
    assert.equal(s2.lease, null, 'the aged head blocks every pass');
    w.busy = 14;
    await settle(20);
    assert.ok(head.lease && !head.lease.off, 'the head starts when its capped 4 cores are free');
    assert.equal(rowOf(w, 'big job').agedHead, true);
    await s2.p; s2.lease.release(); head.lease.release(); await finish(h1, h2);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- overrun guard

test('overrun guard: a head still waiting after an earlier shadow time blocks further shadow passes', async () => {
  for (const guarded of [false, true]) {
    const w = world();
    try {
      await seed(w, { cls: 'short', label: 'short job', box: 2, cpuP90: 11.9, durMs: 60_000 }); // 11.9 cores: more than the 11.8 spare, so only the shadow admits it
      const { h1, h2, head } = await cpuJam(w);
      if (guarded) { writeFileSync(join(w.dir, `ticket-${w.tickets()[0].id}.passed`), "1"); writeFileSync(join(w.dir, `ticket-${w.tickets()[0].id}.shadow`), String(w.t - 1000)); }
      const s = want(w, { box: 2, label: 'short job', cls: 'short', pid: 9010 });
      await settle(20);
      if (guarded) {
        assert.equal(s.lease, null, 'the head outlived the shadow time of an earlier pass');
        await finish(h1, h2); await head.p; head.lease.release(); await s.p; s.lease.release();
      } else {
        assert.ok(s.lease && !s.lease.off, 'control: without an earlier shadow the same job passes');
        s.lease.release(); await finish(h1, h2); await head.p; head.lease.release();
      }
    } finally { w.done(); }
  }
});

// ---------------------------------------------------------------- regression: a jam modelled on a real one

test('regression: a box:6 head that expects 16.2 cores waits on cpu; small jobs go ahead, and the head is granted once aged', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'small', label: 'small job a', box: 1, cpuP90: 0.6, ramMaxMb: 200, durMs: 45_000 });
    await seed(w, { cls: 'small2', label: 'small job b', box: 2, cpuP90: 1.5, ramMaxMb: 300, durMs: 90_000 });
    const { h1, h2, head } = await cpuJam(w);
    const got = [];
    for (const [i, [label, cls, box]] of [['small job a', 'small', 1], ['small job b', 'small2', 2], ['small job a', 'small', 1]].entries()) {
      const s = want(w, { box, label, cls, pid: 9100 + i });
      await settle(20);
      assert.ok(s.lease && !s.lease.off, `${label} goes ahead of the blocked head`);
      got.push(s.lease);
    }
    assert.equal(head.lease, null);
    assert.equal(grantRows(w).filter((r) => r.backfilled).length, 3);
    for (const l of got) l.release();
    // The outside load rises while the head waits; once it has aged it is granted on the capped need.
    w.busy = 14;
    w.t += 11 * MIN; await settle(20);
    assert.ok(head.lease && !head.lease.off, 'the aged head is granted');
    const row = rowOf(w, 'big job');
    assert.equal(row.agedHead, true);
    assert.ok(row.waitedMs >= 10 * MIN);
    head.lease.release(); await finish(h1, h2);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- a head blocked by outside load

for (const off of [false, true]) test(`outside load blocks a head and no shadow exists: a small request is still granted (0.36.1 room test)${off ? ', admission.shadowBackfill off' : ''}`, async () => {
  const w = world(off ? { rules: { ...baseRules(), rules: [], admission: { shadowBackfill: false } } } : {});
  try {
    await seed(w, { cls: 'head', label: 'big job', box: 6, cpuP90: 8, ramMaxMb: 300, durMs: 5 * MIN });
    await seed(w, { cls: 'small', label: 'small job', box: 1, cpuP90: 0.5, ramMaxMb: 100, durMs: 45_000 });
    const l1 = await w.acq({ box: 2, label: 'holder', cls: 'plain', pid: 9001 }); // declared 2 cores, no history
    w.busy = 21; // outside work keeps the machine busy: about 5 idle cores left, the head wants 8, the holder frees only 2
    const head = want(w, { box: 6, label: 'big job', cls: 'head', pid: 9003 });
    await settle(10);
    assert.equal(head.lease, null, 'the head waits on cpu that lease releases cannot free');
    const s = want(w, { box: 1, label: 'small job', cls: 'small', pid: 9010 });
    await settle(20);
    assert.ok(s.lease && !s.lease.off, 'the small request passes on box and RAM room and its own cpu');
    assert.equal(head.lease, null);
    assert.equal(rowOf(w, 'small job').backfillKind, 'room');
    assert.equal(rowOf(w, 'small job').shadowAt, undefined, 'no shadow pass');
    s.lease.release(); w.busy = 0; l1.release(); await settle(10); await head.p; head.lease.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- grant rows

test('grant rows carry the new fields only when they apply', async () => {
  const w = world();
  try {
    const plain = await w.acq({ box: 1, label: 'plain job' });
    const row = rowOf(w, 'plain job');
    for (const k of ['backfillKind', 'shadowAt', 'expDurMs', 'blockedBy', 'agedHead']) assert.equal(k in row, false, `${k} absent on a plain grant`);
    plain.release();
    await seed(w, { cls: 'short', label: 'short job', box: 2, cpuP90: 11.9, durMs: 60_000 }); // 11.9 cores: more than the 11.8 spare, so only the shadow admits it
    const { h1, h2, head } = await cpuJam(w);
    const s = want(w, { box: 2, label: 'short job', cls: 'short', pid: 9010 });
    await settle(20);
    const r = rowOf(w, 'short job');
    assert.equal(r.backfillKind, 'shadow');
    assert.equal(typeof r.shadowAt, 'number');
    assert.equal(r.expDurMs, 60_000);
    assert.ok(Array.isArray(r.blockedBy) && r.blockedBy.length === 1);
    assert.equal('agedHead' in r, false);
    s.lease.release(); await finish(h1, h2); await head.p; head.lease.release();
  } finally { w.done(); }
});

test('an orphan .shadow sidecar (no ticket, older than a minute) is swept, a young one is kept', async () => {
  const w = world();
  try {
    const old = join(w.dir, 'ticket-ab12.shadow');
    const young = join(w.dir, 'ticket-ab13.shadow');
    writeFileSync(old, String(w.t)); writeFileSync(young, String(w.t));
    const past = new Date(Date.now() - 5 * MIN);
    utimesSync(old, past, past);
    const l = await w.acq({ box: 1, label: 'sweeper', cls: 'x', pid: 9100 });
    l.release();
    assert.equal(existsSync(old), false, 'the old orphan is swept');
    assert.equal(existsSync(young), true, 'a young one may be in flight');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- 0.36.3: lane relief, the real aging cap, the named cause

/**
 * The live case: a lane holder keeps app-e2e, two more small holders (box 3 of 16 held), outside load leaves 5.8 free cores, and
 * the head wants box:8 + app-e2e:1 (declared cpu 8, more than the free 5.8). The head ages past the 10 minute limit.
 */
async function laneJam(w) {
  const lane = await w.acq({ box: 1, resources: { 'app-e2e': 1 }, label: 'lane-holder', pid: 9001 });
  const h2 = await w.acq({ box: 1, label: 'plain-holder', pid: 9002 });
  const h3 = await w.acq({ box: 1, label: 'plain-holder-b', pid: 9004 });
  w.busy = 22.2; // 28 - 22.2 = 5.8 free cores
  const head = want(w, { box: 8, resources: { 'app-e2e': 1 }, label: 'head-e2e', pid: 9003 });
  await settle(10);
  assert.equal(head.lease, null, 'the head waits on the lane');
  w.t += 11 * MIN; await settle(10); // aged
  return { lane, h2, h3, head };
}

test('lane relief: an aged head blocked on app-e2e does not stop box-only jobs of box 1 to 5, and keeps its place', async () => {
  const w = world();
  try {
    const { lane, h2, h3, head } = await laneJam(w);
    for (let b = 1; b <= 5; b += 1) {
      const s = want(w, { box: b, label: `small-job-${b}`, pid: 9100 + b });
      await settle(20);
      assert.ok(s.lease && !s.lease.off, `box:${b} goes ahead of the aged lane-blocked head`);
      const row = rowOf(w, `small-job-${b}`);
      assert.equal(row.backfilled, true);
      assert.equal(row.backfillKind, 'room');
      s.lease.release();
    }
    assert.equal(head.lease, null, 'the head still waits for the lane');
    assert.equal(w.tickets().length, 1, 'the head keeps its ticket');
    lane.release(); await settle(20);
    assert.ok(head.lease && !head.lease.off, 'the head starts when the lane frees');
    head.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('lane relief: the head cpu term is not required (declared 8, 5.8 free) but the request still passes its own cpu test', async () => {
  const w = world();
  try {
    const { lane, h2, h3, head } = await laneJam(w);
    w.busy = 24.5; // 3.5 free: a box:5 request wants 5 cores, so its own cpu test fails
    const big = want(w, { box: 5, label: 'big-job', pid: 9110 });
    await settle(20);
    assert.equal(big.lease, null, 'its own cpu test still applies');
    w.busy = 22.2; await settle(20);
    assert.ok(big.lease && !big.lease.off, 'with 5.8 free it passes');
    big.lease.release(); lane.release(); await head.p; head.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('lane relief: the pass cap does not apply to a lane-blocked head (6 passes already)', async () => {
  const w = world();
  try {
    const { lane, h2, h3, head } = await laneJam(w);
    writeFileSync(join(w.dir, `ticket-${w.tickets()[0].id}.passed`), String(BACKFILL_MAX_PASSES));
    const s = want(w, { box: 1, label: 'small-job', pid: 9120 });
    await settle(20);
    assert.ok(s.lease && !s.lease.off, 'room pass past the cap');
    s.lease.release(); lane.release(); await head.p; head.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('lane relief: a request that also wants app-e2e stays strict FIFO behind the head', async () => {
  const w = world();
  try {
    const { lane, h2, h3, head } = await laneJam(w);
    const s = want(w, { box: 1, resources: { 'app-e2e': 1 }, label: 'lane-job', pid: 9130 });
    await settle(20);
    assert.equal(s.lease, null, 'shares the lane: waits behind the head');
    lane.release(); await head.p; assert.equal(s.lease, null, 'the head first');
    head.lease.release(); await s.p; s.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('lane relief: the head box still has to fit after the grant, and no shadow or extra pass goes past an aged head', async () => {
  const w = world();
  try {
    await seed(w, { cls: 'short', label: 'short-job', box: 6, cpuP90: 6, durMs: 30_000 }); // history says it really uses 6 cores
    const { lane, h2, h3, head } = await laneJam(w);
    const s = want(w, { box: 6, label: 'short-job', cls: 'short', pid: 9140 }); // 16 - 3 - 6 = 7 left, the head wants 8
    await settle(20);
    assert.equal(s.lease, null, 'no room for the head afterwards');
    lane.release(); await head.p; head.lease.release(); await s.p; s.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('aged head blocked on box units: a small job goes ahead as a blocked pass (F4) until the pass cap, then waits under queue', async () => {
  const w = world();
  try {
    const hold = await w.acq({ box: 6, label: 'big-holder', pid: 9001 });
    w.busy = 6;
    const head = want(w, { box: 12, label: 'head-box', pid: 9003 }); // 10 free, wants 12: cannot start with or without the request
    await settle(10);
    w.t += 11 * MIN; await settle(10);
    const s = want(w, { box: 1, label: 'small-job', pid: 9150 });
    await settle(20);
    assert.equal(head.lease, null);
    assert.ok(s.lease && !s.lease.off, 'the head cannot start now anyway: a blocked pass');
    assert.equal(rowOf(w, 'small-job').backfillKind, 'blocked');
    s.lease.release();
    writeFileSync(join(w.dir, `ticket-${w.tickets()[0].id}.passed`), String(BACKFILL_MAX_PASSES));
    // box:5 is over the head's guaranteed spare (6 held, deficit 2: spare 4), so no safe-extra pass either
    const s2 = want(w, { box: 5, label: 'small-job-2', pid: 9151 });
    await settle(20);
    assert.equal(s2.lease, null, 'at the pass cap an aged head holds the queue again');
    hold.release(); await head.p; head.lease.release(); await s2.p; s2.lease.release();
    const row = rowOf(w, 'small-job-2');
    assert.ok(row.limiting.includes('queue'));
    assert.ok(row.waitedBy.queue > 0);
  } finally { w.done(); }
});

/** The live case: held 3 of 16 (13 free), #1 box:8 + app-e2e aged, #2 box:8 waiting; later small jobs. */
async function f4Jam(w) {
  const j = await laneJam(w);
  const head2 = want(w, { box: 8, label: 'head-box-8', pid: 9200 });
  await settle(10);
  assert.equal(head2.lease, null);
  return { ...j, head2 };
}

test('F4: behind a lane-blocked head and a box:8 head that cannot start, box:1 and box:2 go ahead; box:6 is refused by present room', async () => {
  const w = world();
  try {
    const { lane, h2, h3, head, head2 } = await f4Jam(w);
    const s1 = want(w, { box: 1, label: 'small-job-1', pid: 9201 });
    await settle(20);
    assert.ok(s1.lease && !s1.lease.off, 'box:1 goes ahead');
    assert.equal(rowOf(w, 'small-job-1').backfilled, true);
    const s2 = want(w, { box: 2, label: 'small-job-2', pid: 9202 });
    await settle(20);
    assert.ok(s2.lease && !s2.lease.off, 'box:2 goes ahead');
    const s6 = want(w, { box: 6, label: 'small-job-6', pid: 9206 });
    await settle(20);
    assert.equal(s6.lease, null, '16 - 6 held - 6 = 4 left for the first head that needs 8');
    s1.lease.release(); s2.lease.release(); lane.release();
    await head.p; head.lease.release(); await head2.p; head2.lease.release(); await s6.p; s6.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('F4: starvation guard, a head passed 6 times is not passed a 7th time', async () => {
  const w = world();
  try {
    const { lane, h2, h3, head, head2 } = await f4Jam(w);
    const id2 = w.tickets().find((t) => t.pid === 9200).id;
    writeFileSync(join(w.dir, `ticket-${id2}.passed`), String(BACKFILL_MAX_PASSES));
    const s = want(w, { box: 1, label: 'small-job', pid: 9210 });
    await settle(20);
    assert.equal(s.lease, null, 'the cap is reached');
    lane.release(); await head.p; head.lease.release(); await head2.p; head2.lease.release(); await s.p; s.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('F4: admission.shadowBackfill false restores the earlier refusal', async () => {
  const w = world({ rules: { ...baseRules(), rules: [], admission: { shadowBackfill: false } } });
  try {
    const { lane, h2, h3, head, head2 } = await f4Jam(w);
    const s = want(w, { box: 1, label: 'small-job', pid: 9220 });
    await settle(20);
    assert.equal(s.lease, null, 'no blocked pass with the switch off');
    lane.release(); await head.p; head.lease.release(); await head2.p; head2.lease.release(); await s.p; s.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('F4: admission.headAgeMinutes 0 restores the earlier refusal', async () => {
  const w = world({ rules: { ...baseRules(), rules: [], admission: { headAgeMinutes: 0 } } });
  try {
    const { lane, h2, h3, head, head2 } = await f4Jam(w);
    const s = want(w, { box: 1, label: 'small-job', pid: 9221 });
    await settle(20);
    assert.equal(s.lease, null, 'no blocked pass with aging off');
    void lane; void h2; void h3; void head; void head2; // left held: w.done() closes the world
  } finally { w.done(); }
});

test('aging cap: an aged head that declares 5 cores is granted at 4 free cores (a quarter of the box budget)', async () => {
  const w = world();
  try {
    const holder = await w.acq({ box: 1, label: 'plain-holder', pid: 9001 });
    w.busy = 24; // 28 - 24 = 4 free cores
    const head = want(w, { box: 5, label: 'head-cpu', pid: 9003 });
    await settle(10);
    assert.equal(head.lease, null, 'at the start it wants 5 cores');
    w.t += 9 * MIN; await settle(10);
    assert.equal(head.lease, null, 'at 9 minutes it still waits');
    w.t += 1.5 * MIN; await settle(10);
    assert.ok(head.lease && !head.lease.off, 'past 10 minutes it needs min(5, max(1, 16 / 4)) = 4 cores');
    assert.equal(rowOf(w, 'head-cpu').agedHead, true);
    head.lease.release(); holder.release();
  } finally { w.done(); }
});

test('the waiting reason names cpu with the free cores, and the grant row files the wait under cpu', async () => {
  const w = world();
  try {
    const holder = await w.acq({ box: 1, label: 'plain-holder', pid: 9001 });
    w.busy = 22.2;
    const head = want(w, { box: 8, label: 'head-cpu', pid: 9003 });
    await settle(10);
    const st = resourceStatus({ ...w.opts, sample: true });
    const e = st.queue[0];
    assert.deepEqual(e.blockedBy, ['cpu']);
    assert.equal(e.cpuFree, 4.8); // 28 - 22.2 busy, less the 1 core the warming holder has promised
    w.busy = 0; await settle(20); await head.p;
    head.lease.release(); holder.release();
    const row = rowOf(w, 'head-cpu');
    assert.ok(row.limiting.includes('cpu'));
    assert.ok(row.waitedBy.cpu > 0);
    const g = grantsSummary({ ...w.opts, hours: 24 });
    assert.ok(Math.abs(g.limiting.reduce((a, r) => a + r.share, 0) - 1) < 0.01, 'the shares still total 100%');
  } finally { w.done(); }
});

for (const off of ['shadowBackfill', 'headAgeMinutes']) test(`kill switch: admission.${off} off restores the earlier rule for an aged lane-blocked head`, async () => {
  const admission = off === 'shadowBackfill' ? { shadowBackfill: false } : { headAgeMinutes: 0 };
  const w = world({ rules: { ...baseRules(), rules: [], admission } });
  try {
    const { lane, h2, h3, head } = await laneJam(w);
    const s = want(w, { box: 1, label: 'small-job', pid: 9160 });
    await settle(20);
    assert.equal(s.lease, null, 'either switch alone leaves the 0.36.2 pass rule (no history: no shadow or extra pass past a cpu-short head)');
    w.busy = 0; // without aging the cpu-short head only starts once the load drops
    lane.release(); await head.p; head.lease.release(); await s.p; s.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- 0.36.4: safe extra past a head that blocks

const ctxOf = () => ({ heavyCost: 3, now: () => 0, rules: {}, budget: 16, cores: 16 });
const lease = (units, over = {}) => ({ id: `l${units}-${Math.random()}`, kind: 'full', units, heavy: 0, ramMb: 0, startedAt: 0, ...over });
const ramOfL = (l) => l.ramMb ?? 0;
const cpuOfL = (l) => l.units;
const FREE = (box, cpu = 10, ram = 1e9) => ({ box, cpu, ram });
const NEED = (box, cpu = 0, ram = 0) => ({ box, cpu, ram });
const extra = (leases, free, need, cpuOf = cpuOfL) => orderFreeExtra(ctxOf(), { leases }, 0, free, need, ramOfL, cpuOf);

test('orderFreeExtra: one lease of 8, free 8, need 12 leaves 4 spare', () => {
  assert.equal(extra([lease(8)], FREE(8), NEED(12)).box, 4);
});

test('orderFreeExtra: the spare holds for every release order (3, 5, 6; free 2; need 10 gives 0, not the 3 one order shows)', () => {
  // Deficit 8: subsets reaching it total 8, 9, 11 or 14. The 3 + 6 = 9 order alone would say 1; 3 + 5 = 8 gives 0.
  assert.equal(extra([lease(3), lease(5), lease(6)], FREE(2), NEED(10)).box, 0);
});

test('orderFreeExtra: no spare bound when the releasable leases cannot cover the deficit', () => {
  assert.equal(extra([lease(8, { boundPid: 4242 }), lease(4)], FREE(4), NEED(12)), null, 'a pid-bound daemon never releases');
});

test('orderFreeExtra: a head that is not box-short has no bound', () => {
  assert.equal(extra([lease(8)], FREE(12), NEED(12)), null);
  assert.equal(extra([lease(8)], FREE(16), NEED(12)), null);
});

test('orderFreeExtra: a warming lease credits its declared cpu, not its first reading', () => {
  const l = lease(8, { kind: 'run', use: { cpu: 0.05 } });
  const cpuOf = (x) => Math.max(x.use?.cpu ?? 0, x.expCpu ?? x.units);
  assert.equal(extra([l], FREE(8, 5.4), NEED(12, 4), cpuOf).cpu, 5.4 + 8 - 4);
});

test('orderFreeExtra: an unmeasured cpu stays unmeasured', () => {
  assert.equal(extra([lease(8)], { box: 8, cpu: null, ram: 1e9 }, NEED(12, 4)).cpu, null);
});

test('orderFreeExtra: RAM spare uses the least RAM a covering subset releases', () => {
  const r = extra([lease(4, { ramMb: 1000 }), lease(4, { ramMb: 5000 })], FREE(4, 10, 2000), NEED(8, 0, 500));
  assert.equal(r.ram, 2000 + 1000 - 500);
  assert.equal(r.box, 0, 'either lease alone covers the deficit of 4');
});

/**
 * The live case: one holder keeps 8 of 16, the head wants box:12 and has aged; outside load leaves a little cpu. Optionally the
 * head has been passed BACKFILL_MAX_PASSES times, so the blocked pass (F4) is spent.
 */
async function agedBoxJam(w, { passed = BACKFILL_MAX_PASSES, busy = 14.6, age = true } = {}) {
  const hold = await w.acq({ box: 8, label: 'big-holder', pid: 9001 });
  w.busy = busy;
  const head = want(w, { box: 12, label: 'head-box-12', pid: 9003 });
  await settle(10);
  assert.equal(head.lease, null, 'the head waits: 8 free, wants 12');
  if (age) { w.t += 11 * MIN; await settle(10); }
  writeFileSync(join(w.dir, `ticket-${w.tickets()[0].id}.passed`), String(passed));
  return { hold, head };
}
const headPassed = (w) => Number(readFileSync(join(w.dir, `ticket-${w.tickets().find((t) => t.pid === 9003).id}.passed`), 'utf8'));

test('safe extra: past an aged head at the pass cap, a box:4 job goes ahead, box:8 does not, and the head spends no pass', async () => {
  const w = world();
  try {
    const { hold, head } = await agedBoxJam(w);
    const s4 = want(w, { box: 4, label: 'small-job-4', pid: 9301 });
    await settle(20);
    assert.ok(s4.lease && !s4.lease.off, 'box:4 cannot delay the head: 8 free + 8 released - 4 = 12');
    const row = rowOf(w, 'small-job-4');
    assert.equal(row.backfilled, true);
    assert.equal(row.backfillKind, 'safe-extra');
    assert.equal(headPassed(w), BACKFILL_MAX_PASSES, 'a safe pass is not counted on the head');
    const s8 = want(w, { box: 8, label: 'small-job-8', pid: 9302 });
    await settle(20);
    assert.equal(s8.lease, null, 'box:8 would take units the head needs');
    s4.lease.release(); hold.release(); await head.p; head.lease.release(); await s8.p; s8.lease.release();
  } finally { w.done(); }
});

test('safe extra: regression, head box:12, 8 held by one lease, waiters box:4 and box:8: only box:4 passes', async () => {
  const w = world();
  try {
    const { hold, head } = await agedBoxJam(w);
    const a = want(w, { box: 4, label: 'waiter-4', pid: 9311 });
    await settle(20);
    const b = want(w, { box: 8, label: 'waiter-8', pid: 9312 });
    await settle(20);
    assert.ok(a.lease && !a.lease.off, 'box:4 passes');
    assert.equal(b.lease, null, 'box:8 waits');
    assert.equal(head.lease, null);
    a.lease.release(); hold.release(); await head.p; head.lease.release(); await b.p; b.lease.release();
  } finally { w.done(); }
});

test('safe extra: once a box:4 job holds its units the head has no spare left, a second box:4 job waits', async () => {
  const w = world();
  try {
    const { hold, head } = await agedBoxJam(w);
    const a = want(w, { box: 4, label: 'small-a', pid: 9321 });
    await settle(20);
    assert.ok(a.lease && !a.lease.off);
    const b = want(w, { box: 4, label: 'small-b', pid: 9322 });
    await settle(20);
    assert.equal(b.lease, null, 'deficit is now 8 and the cheapest cover (8) leaves 0');
    a.lease.release(); hold.release(); await head.p; head.lease.release(); await b.p; b.lease.release();
  } finally { w.done(); }
});

test('safe extra: a head that is not aged but at the pass cap is still passed within the spare', async () => {
  const w = world();
  try {
    const { hold, head } = await agedBoxJam(w, { age: false, busy: 6 });
    const s = want(w, { box: 4, label: 'small-job', pid: 9331 });
    await settle(20);
    assert.ok(s.lease && !s.lease.off);
    assert.equal(rowOf(w, 'small-job').backfillKind, 'safe-extra');
    s.lease.release(); hold.release(); await head.p; head.lease.release();
  } finally { w.done(); }
});

test('safe extra: admission.shadowBackfill false turns it off', async () => {
  const w = world({ rules: { ...baseRules(), rules: [], admission: { shadowBackfill: false } } });
  try {
    const { hold, head } = await agedBoxJam(w);
    const s = want(w, { box: 4, label: 'small-job', pid: 9341 });
    await settle(20);
    assert.equal(s.lease, null);
    hold.release(); await head.p; head.lease.release(); await s.p; s.lease.release();
  } finally { w.done(); }
});

test('safe extra: a head blocked on a named lane keeps lane relief (a room pass), not safe extra', async () => {
  const w = world();
  try {
    const { lane, h2, h3, head } = await laneJam(w);
    const s = want(w, { box: 2, label: 'small-job', pid: 9351 });
    await settle(20);
    assert.ok(s.lease && !s.lease.off);
    assert.equal(rowOf(w, 'small-job').backfillKind, 'room');
    s.lease.release(); lane.release(); await head.p; head.lease.release(); h2.release(); h3.release();
  } finally { w.done(); }
});

test('safe extra: with two box-short heads ahead one spare is not spent against both', async () => {
  const w = world();
  try {
    const a = await w.acq({ box: 7, label: 'holder-a', pid: 9401 });
    const b = await w.acq({ box: 7, label: 'holder-b', pid: 9402 });
    w.busy = 2;
    const h1 = want(w, { box: 8, label: 'head-1', pid: 9403 });
    const h2 = want(w, { box: 8, label: 'head-2', pid: 9404 });
    await settle(10);
    assert.equal(h1.lease, null);
    assert.equal(h2.lease, null);
    w.t += 11 * MIN; await settle(10);
    for (const tk of w.tickets().filter((q) => q.pid === 9403 || q.pid === 9404)) writeFileSync(join(w.dir, `ticket-${tk.id}.passed`), String(BACKFILL_MAX_PASSES));
    // Each head alone has a spare of 1 (7 + 2 free covers 8 with 1 over), but R would be held against both: after head-1 starts
    // and holder-b ends, head-2 has 16 - 8 - 1 = 7 free, short of its 8.
    const r = want(w, { box: 1, label: 'small-r', pid: 9405 });
    await settle(20);
    assert.equal(r.lease, null, 'the spare of head-1 is spoken for: head-2 starts after it on the same units');
    a.release(); b.release(); await h1.p; h1.lease.release(); await h2.p; h2.lease.release(); await r.p; r.lease.release();
  } finally { w.done(); }
});

test('orderFreeExtra: never above the true spare at the head start, for every release order (brute force)', () => {
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let n = 0; n < 200; n += 1) {
    const k = 1 + Math.floor(rnd() * 5);
    const leases = Array.from({ length: k }, () => lease(1 + Math.floor(rnd() * 6), { ramMb: Math.floor(rnd() * 2000) }));
    const freeBox = Math.floor(rnd() * 4);
    const need = freeBox + 1 + Math.floor(rnd() * 8);
    const r = extra(leases, FREE(freeBox, 10, 1000), NEED(need, 0, 200));
    // Walk every release order; the head starts at the first prefix whose box total covers the need.
    const perm = (xs) => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => perm([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    for (const order of perm(leases)) {
      let box = freeBox; let ram = 1000; let started = false;
      for (const l of order) {
        box += l.units; ram += l.ramMb;
        if (box >= need) { started = true; break; }
      }
      if (!started) { assert.equal(r, null, 'covered by no order: no bound'); continue; }
      assert.ok(r, 'a covering order exists, so there is a bound');
      assert.ok(r.box <= box - need + 1e-9, `box spare ${r.box} above the true ${box - need}`);
      assert.ok(r.ram <= ram - 200 + 1e-9, `ram spare ${r.ram} above the true ${ram - 200}`);
    }
  }
});

// ---------------------------------------------------------------- 0.36.18: lane extra (a box-only job passes a slot waiter)

/**
 * A slot holder (app-e2e, `slotBox` units), optionally another job, and a head that wants box + app-e2e. `age` moves the clock
 * past the aging limit. Returns the parts; the head waits for the slot.
 */
async function slotJam(w, { slotBox = 8, otherBox = 0, headBox = 8, headRam = 0, age = true } = {}) {
  const lane = await w.acq({ box: slotBox, resources: { 'app-e2e': 1 }, label: 'lane-holder', pid: 9001 });
  const other = otherBox ? await w.acq({ box: otherBox, label: 'other-job', pid: 9002 }) : null;
  const head = want(w, { box: headBox, resources: { 'app-e2e': 1 }, ...(headRam ? { ramMb: headRam } : {}), label: 'head-e2e', pid: 9003 });
  await settle(10);
  assert.equal(head.lease, null, 'the head waits for the slot');
  if (age) { w.t += 11 * MIN; await settle(10); }
  // The head has used its passes: the blocked pass (a box-short head, F4) is spent, so only the new rule can let a request through.
  for (const tk of w.tickets().filter((q) => q.pid === 9003)) writeFileSync(join(w.dir, `ticket-${tk.id}.passed`), String(BACKFILL_MAX_PASSES));
  return { lane, other, head };
}
async function slotEnd(w, { lane, other, head }, ...reqs) {
  for (const r of reqs) if (r.lease && !r.lease.off) r.lease.release();
  lane.release(); await head.p; head.lease.release(); other?.release();
  for (const r of reqs) if (!r.lease) { await r.p; r.lease.release(); }
}
const headCount = (w) => { const f = passedFiles(w)[0]; return f ? Number(readFileSync(join(w.dir, f), 'utf8')) : 0; };

for (const age of [true, false]) {
  const tag = age ? 'aged head' : 'head not aged yet';
  test(`lane extra A: ${tag}, box 16, slot holder 8, 8 free: box-only jobs of 1 to 8 pass and the head spends no pass`, async () => {
    const w = world();
    try {
      const j = await slotJam(w, { age });
      for (const b of [1, 4, 8]) {
        const s = want(w, { box: b, label: `small-${b}`, pid: 9100 + b });
        await settle(20);
        assert.ok(s.lease && !s.lease.off, `box:${b} goes ahead of the slot waiter`);
        assert.equal(rowOf(w, `small-${b}`).backfillKind, 'lane-extra');
        assert.equal(rowOf(w, `small-${b}`).backfilled, true);
        s.lease.release();
      }
      assert.equal(headCount(w), BACKFILL_MAX_PASSES, 'no pass counted on the head');
      await slotEnd(w, j);
    } finally { w.done(); }
  });

  test(`lane extra B: ${tag}, 13 of 16 held (slot holder 7, another 6): box 2 passes, box 3 waits`, async () => {
    const w = world();
    try {
      const j = await slotJam(w, { slotBox: 7, otherBox: 6, age });
      const s2 = want(w, { box: 2, label: 'small-2', pid: 9203 });
      await settle(20);
      assert.ok(s2.lease && !s2.lease.off, 'box:2 fits the spare of 2 (3 free + 7 returned - 8)');
      assert.equal(rowOf(w, 'small-2').backfillKind, 'lane-extra');
      const s1 = want(w, { box: 1, label: 'small-1', pid: 9202 });
      await settle(20);
      assert.equal(s1.lease, null, 'the spare is spent once box:2 holds its units');
      await slotEnd(w, j, s2, s1);
    } finally { w.done(); }
  });
}

test('lane extra B: box:3 fits now (3 free) but not in the spare of 2, so it waits', async () => {
  const w = world();
  try {
    const j = await slotJam(w, { slotBox: 7, otherBox: 6 });
    const s3 = want(w, { box: 3, label: 'small-3', pid: 9211 });
    await settle(20);
    assert.equal(s3.lease, null);
    await slotEnd(w, j, s3);
  } finally { w.done(); }
});

test('lane extra: a request that fits now but not in the spare waits (slot holder 4, other job 6, head 8)', async () => {
  const w = world();
  try {
    const j = await slotJam(w, { slotBox: 4, otherBox: 6, headBox: 8 });
    const s3 = want(w, { box: 3, label: 'small-3', pid: 9301 }); // 6 free, 3 fit now, spare is 6 + 4 - 8 = 2
    await settle(20);
    assert.equal(s3.lease, null);
    const s2 = want(w, { box: 2, label: 'small-2', pid: 9302 });
    await settle(20);
    assert.ok(s2.lease && !s2.lease.off);
    await slotEnd(w, j, s2, s3);
  } finally { w.done(); }
});

test('lane extra: RAM the head would no longer find after the release keeps a RAM-hungry job waiting', async () => {
  const w = world();
  try {
    const j = await slotJam(w, { headRam: 40_000, age: false });
    const big = want(w, { box: 1, ramMb: 10_000, label: 'ram-big', pid: 9401 });
    await settle(20);
    assert.equal(big.lease, null, 'about 47 GB free, the head wants 40: 10 more would not fit');
    const ok = want(w, { box: 1, ramMb: 3000, label: 'ram-ok', pid: 9402 });
    await settle(20);
    assert.ok(ok.lease && !ok.lease.off, 'a smaller job fits in the RAM spare');
    await slotEnd(w, j, ok, big);
  } finally { w.done(); }
});

test('lane extra: a pool of capacity 2 with holders of 8 and 2 credits only the smaller one', async () => {
  const w = world();
  try {
    const a = await w.acq({ box: 8, resources: { pool: 1 }, label: 'pool-a', pid: 9501 });
    const b = await w.acq({ box: 2, resources: { pool: 1 }, label: 'pool-b', pid: 9502 });
    const head = want(w, { box: 8, resources: { pool: 1 }, label: 'head-pool', pid: 9503 });
    await settle(10);
    assert.equal(head.lease, null);
    w.t += 11 * MIN; await settle(10);
    for (const tk of w.tickets()) writeFileSync(join(w.dir, `ticket-${tk.id}.passed`), String(BACKFILL_MAX_PASSES));
    const s = want(w, { box: 1, label: 'small-1', pid: 9504 }); // 6 free + 2 - 8 = 0 spare
    await settle(20);
    assert.equal(s.lease, null, 'the head may be freed by the 2 alone');
    b.release(); await head.p; head.lease.release(); a.release(); await s.p; s.lease.release();
  } finally { w.done(); }
});

test('lane extra: a pool of capacity 2 with holders of 3 and 4 and a 3 job: spare 1', async () => {
  const w = world();
  try {
    const a = await w.acq({ box: 3, resources: { pool: 1 }, label: 'pool-a', pid: 9511 });
    const b = await w.acq({ box: 4, resources: { pool: 1 }, label: 'pool-b', pid: 9512 });
    const c = await w.acq({ box: 3, label: 'plain', pid: 9513 });
    const head = want(w, { box: 8, resources: { pool: 1 }, label: 'head-pool', pid: 9514 });
    await settle(10);
    assert.equal(head.lease, null);
    for (const tk of w.tickets()) writeFileSync(join(w.dir, `ticket-${tk.id}.passed`), String(BACKFILL_MAX_PASSES));
    const s2 = want(w, { box: 2, label: 'small-2', pid: 9515 });
    await settle(20);
    assert.equal(s2.lease, null, '6 free + 3 - 8 = 1');
    const s1 = want(w, { box: 1, label: 'small-1', pid: 9516 });
    await settle(20);
    assert.ok(s1.lease && !s1.lease.off);
    s1.lease.release(); a.release(); await head.p; head.lease.release(); b.release(); c.release(); await s2.p; s2.lease.release();
  } finally { w.done(); }
});

test('lane extra: a box-short head behind the slot waiter keeps its protection (its deficit is counted on top)', async () => {
  const w = world();
  try {
    const j = await slotJam(w, { slotBox: 8, otherBox: 4, age: false }); // free 4
    const bhead = want(w, { box: 6, label: 'box-head', pid: 9604 });
    await settle(10);
    assert.equal(bhead.lease, null);
    w.t += 11 * MIN; await settle(10);
    for (const tk of w.tickets()) writeFileSync(join(w.dir, `ticket-${tk.id}.passed`), String(BACKFILL_MAX_PASSES));
    const s2 = want(w, { box: 2, label: 'small-2', pid: 9606 });
    await settle(20);
    assert.ok(s2.lease && !s2.lease.off, 'box:2 fits the spare of 2');
    assert.equal(rowOf(w, 'small-2').backfillKind, 'lane-extra');
    s2.lease.release();
    const s3 = want(w, { box: 3, label: 'small-3', pid: 9605 });
    await settle(20);
    assert.equal(s3.lease, null, 'needs 8 + 6 = 14 with 4 free: spare is 12 - 10 = 2, so box:3 waits');
        j.lane.release(); await j.head.p; j.head.lease.release(); await bhead.p; bhead.lease.release(); j.other.release(); await s3.p; s3.lease.release();
  } finally { w.done(); }
});

test('lane extra: three requests in turn use up the spare, the fourth waits', async () => {
  const w = world();
  try {
    const j = await slotJam(w, { slotBox: 8, headBox: 12 }); // spare 8 + 8 - 12 = 4
    const got = [];
    for (const [i, b] of [1, 1, 2].entries()) {
      const s = want(w, { box: b, label: `turn-${i}`, pid: 9700 + i });
      await settle(20);
      assert.ok(s.lease && !s.lease.off, `request ${i + 1} passes`);
      got.push(s);
    }
    const fourth = want(w, { box: 1, label: 'turn-3', pid: 9703 });
    await settle(20);
    assert.equal(fourth.lease, null, 'the spare is spent');
    await slotEnd(w, j, ...got, fourth);
  } finally { w.done(); }
});

test('lane extra: admission.shadowBackfill false gives the old result', async () => {
  const w = world({ rules: { ...baseRules(), rules: [], admission: { shadowBackfill: false } } });
  try {
    const j = await slotJam(w);
    const s = want(w, { box: 1, label: 'small-1', pid: 9801 });
    await settle(20);
    assert.equal(s.lease, null);
    await slotEnd(w, j, s);
  } finally { w.done(); }
});

test('lane extra: a request that also wants the slot stays strict FIFO', async () => {
  const w = world();
  try {
    const j = await slotJam(w);
    const s = want(w, { box: 1, resources: { 'app-e2e': 1 }, label: 'lane-job', pid: 9811 });
    await settle(20);
    assert.equal(s.lease, null);
    j.lane.release(); await j.head.p; assert.equal(s.lease, null);
    j.head.lease.release(); await s.p; s.lease.release();
  } finally { w.done(); }
});

test('laneExtraSpare: never above the true spare at the head start, for every release order (brute force, fixed seed)', () => {
  let seed = 424242;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const perm = (xs) => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => perm([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  const cap = 2;
  const ctx = { ...ctxOf(), rules: { resources: { slot: { capacity: cap } } }, env: {} };
  let granted = 0;
  for (let n = 0; n < 400; n += 1) {
    const k = 1 + Math.floor(rnd() * 5);
    const leases = Array.from({ length: k }, (_, i) => lease(Math.floor(rnd() * 7), {
      id: `p${i}`, ramMb: Math.floor(rnd() * 2000), resources: rnd() < 0.6 ? { slot: 1 } : {},
    }));
    const heldSlot = leases.filter((l) => l.resources.slot).length;
    if (heldSlot > cap) continue;
    const units = 1 + Math.floor(rnd() * cap);
    if (!(units > cap - heldSlot)) continue; // the head must wait for the slot
    const heldBox = leases.reduce((a, l) => a + l.units, 0);
    const freeBox = Math.max(0, 16 - heldBox - Math.floor(rnd() * 3));
    const freeRam = 1000;
    const need = { box: 1 + Math.floor(rnd() * 12), ram: Math.floor(rnd() * 1500) };
    const sp = laneExtraSpare(ctx, { leases }, 0, [['slot', units]], { box: freeBox, ram: freeRam }, need, ramOfL, cpuOfL);
    const chargeReq = Math.max(0, sp.box); // the largest request the rule would let through
    const reqRam = Math.max(0, sp.ram);
    if (sp.box < 0 || sp.ram < 0) continue;
    granted += 1;
    for (const order of perm(leases)) {
      let box = freeBox; let ram = freeRam; let slot = heldSlot;
      for (let i = 0; i <= order.length; i += 1) {
        if (i > 0) { box += order[i - 1].units; ram += order[i - 1].ramMb; slot -= order[i - 1].resources.slot ?? 0; }
        if (box >= need.box && ram >= need.ram && slot + units <= cap) {
          // the head starts here: it still starts here with the request holding chargeReq / reqRam
          assert.ok(box - chargeReq >= need.box, `box: ${box} - ${chargeReq} < ${need.box}`);
          assert.ok(ram - reqRam >= need.ram, `ram: ${ram} - ${reqRam} < ${need.ram}`);
          break;
        }
      }
    }
  }
  assert.ok(granted > 20, `the generator should reach the rule (${granted})`);
});
