// Lane room (0.36.19): a job behind a head that waits for a full named slot (app-e2e) may go ahead when the box, RAM and cpu the
// slot's holder gives back at its end still cover the head after the grant. Fake clock, fake load, fake RAM; spec: docs/resource-queue.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendUsage, writeUse } from '../scripts/lib/live-capacity.mjs';
import { makeWorld, baseRules, settle } from './resource-queue-world.mjs';

const MB = 1024 * 1024;
const MIN = 60_000;
const rulesWith = (admission, slot = 1) => {
  const r = { ...baseRules(), rules: [], ...(admission ? { admission } : {}) };
  r.resources = { ...r.resources, 'app-e2e': { capacity: slot } };
  return r;
};
const world = (over = {}) => makeWorld({ live: true, rules: rulesWith(), cores: 32, budget: 16, reserve: 4, loadPct: Infinity, ...over });
const rowOf = (w, label) => {
  const f = join(w.dir, 'grants.jsonl');
  const rows = existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return rows.filter((r) => r.label === label).pop();
};
function want(w, extra) {
  const r = { lease: null };
  r.p = w.acq({ maxWaitMs: 1e12, ...extra }).then((l) => { r.lease = l; return l; });
  return r;
}
const ok = (r) => Boolean(r.lease && !r.lease.off);
const E2E = { 'app-e2e': 1 };

/** Seed a job's history (3 runs): one throwaway lease gives the key the ledger derives for (cls, label). */
async function seed(w, { cls, label, cpuP90, ramMaxMb = 100, box = 1 }) {
  const l = await w.acq({ box, label, cls, pid: 8000 });
  const rec = w.leases().find((x) => x.id === l.id);
  for (let i = 0; i < 3; i += 1) appendUsage(w.dir, { ts: 1000 + i, key: rec.ukey, key2: rec.key2, cls: rec.cls, cpuP90, ramMaxMb, n: 5 });
  l.release();
}

/** L holds box `lb` and the slot, plus plain holders; the head waits for the slot. Leases are old enough that no cpu is promised. */
async function jam(w, { lb = 8, others = [], head = { box: 8 }, aged = true, ahead = null } = {}) {
  const lane = await w.acq({ box: lb, resources: E2E, label: 'lane-holder', pid: 9001, ...(w.laneOpts ?? {}) });
  const plain = [];
  for (const [i, b] of others.entries()) plain.push(await w.acq({ box: b, label: `plain-${i}`, pid: 9010 + i }));
  w.t += 3 * MIN; await settle(5);
  let front = null;
  if (ahead) { front = want(w, { label: 'ahead-job', pid: 9050, ...ahead }); await settle(10); }
  const h = want(w, { resources: E2E, label: 'head-e2e', pid: 9003, ...head });
  await settle(10);
  assert.equal(h.lease, null, 'the head waits for the slot');
  if (aged) { w.t += 11 * MIN; await settle(10); }
  return { lane, plain, head: h, front };
}
async function cleanUp(w, { lane, plain = [], head, front }, ...more) {
  for (const m of more) if (ok(m)) m.lease.release();
  lane.release(); await head.p; head.lease.release();
  if (front) { await front.p; front.lease.release(); }
  for (const p of plain) p.release();
}

for (const aged of [false, true]) test(`box 16, holder 8, 8 free, head needs 8 plus the slot${aged ? ', aged' : ', not aged'}: a box 4 job goes ahead`, async () => {
  const w = world();
  try {
    const j = await jam(w, { aged });
    const r = want(w, { box: 4, label: 'small', pid: 9100 });
    await settle(20);
    assert.ok(ok(r), '8 free + 8 given back - 4 = 12 >= 8');
    assert.equal(rowOf(w, 'small').backfillKind, 'lane-room');
    assert.equal(j.head.lease, null, 'the head keeps waiting for the slot');
    await cleanUp(w, j, r);
  } finally { w.done(); }
});

test('the live case: refused with a box 8 job ahead of the head, passes without it', async () => {
  const w = world();
  try {
    // box 10 of 16 held (holder 8, another 2), 6 free; the head wants box 8 plus the slot; a box 8 job stands ahead of it
    await seed(w, { cls: 'e2e', label: 'head-e2e', box: 8, cpuP90: 3 }); // the head's history says about 3 cores
    const j = await jam(w, { others: [2], ahead: { box: 8 }, head: { box: 8, cls: 'e2e' } });
    const r = want(w, { box: 4, label: 'small', pid: 9100 });
    await settle(20);
    assert.equal(r.lease, null, '6 + 8 - 4 - 8 = 2 < 8: it would make the head start later');
    await cleanUp(w, j, r); await r.p; r.lease.release();
  } finally { w.done(); }
  const w2 = world();
  try {
    await seed(w2, { cls: 'e2e', label: 'head-e2e', box: 8, cpuP90: 3 });
    const j = await jam(w2, { others: [2], head: { box: 8, cls: 'e2e' } });
    const r = want(w2, { box: 4, label: 'small', pid: 9100 });
    await settle(20);
    assert.ok(ok(r), '6 + 8 - 4 = 10 >= 8');
    await cleanUp(w2, j, r);
  } finally { w2.done(); }
});

test('the holder gives back less than the head needs: refused (box)', async () => {
  const w = world();
  try {
    const j = await jam(w, { lb: 2, others: [6] }); // 8 free + 2 given back - 4 = 6 < 8
    const r = want(w, { box: 4, label: 'small', pid: 9100 });
    await settle(20);
    assert.equal(r.lease, null);
    await cleanUp(w, j, r); await r.p; r.lease.release();
  } finally { w.done(); }
});

test('the holder gives back less RAM than the head needs: refused, with RAM alone short', async () => {
  const run = async (reqRam) => {
    const w = world();
    try {
      w.free = 20_000 * MB; w.total = 64 * 1024 * MB; // 1000 MB reserve: 19000 free
      w.laneOpts = { ramMb: 3000 };
      const j = await jam(w, { head: { box: 8, ramMb: 8000 } });
      writeUse(w.dir, j.lane.id, { v: 1, at: w.t, n: 4, cpu: 1, ramMb: 3000, wsMb: 3000, ramPeakMb: 3000, win: [1, 1, 1], hold: 1 }); // a fresh reading: 3000 MB resident
      const r = want(w, { box: 4, ramMb: reqRam, label: 'small', pid: 9100 });
      await settle(20);
      const passed = ok(r);
      await cleanUp(w, j, r); if (!passed) { await r.p; r.lease.release(); }
      return passed;
    } finally { w.done(); }
  };
  assert.equal(await run(12_000), true, '19000 + 3000 - 12000 = 10000 >= 8000');
  assert.equal(await run(15_000), false, '19000 + 3000 - 15000 = 7000 < 8000, though the request fits now');
});

test('cpu alone short: refused; with the cpu there it passes', async () => {
  const run = async (busy) => {
    const w = world();
    try {
      const j = await jam(w, { head: { box: 8 } }); // declared cpu 8
      w.busy = busy; // free cpu = 28 - busy
      const r = want(w, { box: 1, label: 'small', pid: 9100 });
      await settle(20);
      const passed = ok(r);
      await cleanUp(w, j, r); if (!passed) { await r.p; r.lease.release(); }
      return passed;
    } finally { w.done(); }
  };
  assert.equal(await run(18), true, '10 free - 1 >= 4');
  assert.equal(await run(25), false, '3 free - 1 < 4 (the aged head cap): the box is fine, only cpu is short');
});

test('three jobs in turn use up the spare; the fourth waits', async () => {
  const w = world();
  try {
    const j = await jam(w, { lb: 6, head: { box: 10 } }); // 10 free, 6 given back: a job of 2 passes while free >= 6
    const rs = [];
    for (let i = 0; i < 4; i += 1) {
      const r = want(w, { box: 2, label: `small-${i}`, pid: 9100 + i });
      await settle(20);
      rs.push(r); r.label = `small-${i}`;
    }
    assert.deepEqual(rs.slice(0, 3).map((r) => rowOf(w, r.label)?.backfillKind), [undefined, undefined, undefined].map(() => 'lane-room'));
    assert.equal(rs[3].lease, null, 'the formula refuses it, and no other pass (blocked, room, extra, shadow) lets it by');
    await cleanUp(w, j, ...rs.filter(ok)); if (!ok(rs[3])) { await rs[3].p; rs[3].lease.release(); }
  } finally { w.done(); }
});

test('slot capacity 2 with holders of 6 and 2: only the 2 counts; a holder that never releases counts 0', async () => {
  const w = world({ rules: rulesWith(null, 2) });
  try {
    const a = await w.acq({ box: 6, resources: E2E, label: 'holder-a', pid: 9001 });
    const b = await w.acq({ box: 2, resources: E2E, label: 'holder-b', pid: 9002 });
    w.t += 3 * MIN; await settle(5);
    const head = want(w, { box: 8, resources: E2E, label: 'head-e2e', pid: 9003 });
    await settle(10);
    assert.equal(head.lease, null);
    w.t += 11 * MIN; await settle(10);
    const r = want(w, { box: 4, label: 'small', pid: 9100 });
    await settle(20);
    assert.equal(r.lease, null, '8 free + 2 - 4 = 6 < 8; counting the 6 holder would admit it');
    a.release(); await settle(10);
    b.release(); await head.p; head.lease.release(); await r.p; r.lease.release();
  } finally { w.done(); }
  const w2 = world();
  try {
    const d = await w2.acq({ box: 8, resources: E2E, label: 'daemon', pid: 9001, bindPid: 4242 });
    w2.t += 3 * MIN; await settle(5);
    const head = want(w2, { box: 8, resources: E2E, label: 'head-e2e', pid: 9003 });
    await settle(10);
    w2.t += 11 * MIN; await settle(10);
    const r = want(w2, { box: 4, label: 'small', pid: 9100 });
    await settle(20);
    assert.equal(r.lease, null, 'a pid-bound holder gives back nothing: 8 + 0 - 4 < 8');
    d.release(); await head.p; head.lease.release(); await r.p; r.lease.release();
  } finally { w2.done(); }
});

test('two jobs wait for the same slot: the request is tested against the same room for each, not the sum', async () => {
  const w = world();
  try {
    const lane = await w.acq({ box: 4, resources: E2E, label: 'lane-holder', pid: 9001 });
    w.t += 3 * MIN; await settle(5);
    const h1 = want(w, { box: 6, resources: E2E, label: 'head-1', pid: 9003 });
    await settle(10);
    const h2 = want(w, { box: 6, resources: E2E, label: 'head-2', pid: 9004 });
    await settle(10);
    const r = want(w, { box: 6, label: 'small', pid: 9100 });
    await settle(20);
    assert.ok(ok(r), '12 free + 4 - 6 = 10 >= 6 for each head; summed it would be 4');
    r.lease.release(); lane.release(); await h1.p; h1.lease.release(); await h2.p; h2.lease.release();
  } finally { w.done(); }
});

for (const off of [{ shadowBackfill: false }, { headAgeMinutes: 0 }]) test(`off switch ${Object.keys(off)[0]}: the old refusal, no lane room`, async () => {
  const w = world({ rules: rulesWith(off) });
  try {
    const j = await jam(w, {});
    const r = want(w, { box: 4, label: 'small', pid: 9100 });
    await settle(20);
    assert.equal(r.lease, null, 'the head keeps its box free again');
    await cleanUp(w, j, r); await r.p; r.lease.release();
  } finally { w.done(); }
});

// A small fixed-seed random check: leases end in a random order; the head never starts after fewer holder ends with the request
// admitted than without it (no later job is admitted in between: nothing else is submitted).
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pick = (rand, lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

async function endsBeforeHeadStarts(seed, withReq) {
  const rand = rng(seed);
  const lb = pick(rand, 1, 8); const others = Array.from({ length: pick(rand, 0, 3) }, () => pick(rand, 1, 2));
  const hb = pick(rand, 4, 10); const rb = pick(rand, 1, 5);
  const perm = Array.from({ length: 1 + others.length }, (_, i) => i).sort(() => rand() - 0.5);
  const reqAt = pick(rand, 0, perm.length);
  const w = world();
  try {
    const holders = [await w.acq({ box: lb, resources: E2E, label: 'lane-holder', pid: 9001 })];
    for (const [i, b] of others.entries()) holders.push(await w.acq({ box: b, label: `plain-${i}`, pid: 9010 + i }));
    w.t += 3 * MIN; await settle(3);
    const head = want(w, { box: hb, resources: E2E, label: 'head-e2e', pid: 9003 });
    await settle(8);
    w.t += 11 * MIN; await settle(8); // aged: only the lane-room formula can let the request pass
    let req = null;
    if (withReq) { req = want(w, { box: rb, label: 'small', pid: 9100 }); await settle(12); }
    const admitted = Boolean(req && ok(req));
    let ends = 0;
    for (const [pos, idx] of perm.entries()) {
      if (admitted && pos === reqAt) req.lease.release();
      holders[idx].release(); ends += 1; await settle(10);
      if (head.lease) break;
    }
    if (!head.lease) { await head.p; }
    head.lease.release();
    return { ends, admitted };
  } finally { w.done(); }
}

test('random leases ending in any order: the head never starts later because the request went ahead', async () => {
  const t0 = Date.now();
  let admittedRuns = 0;
  for (let seed = 1; seed <= 6; seed += 1) {
    const base = await endsBeforeHeadStarts(seed, false);
    const withR = await endsBeforeHeadStarts(seed, true);
    if (withR.admitted) admittedRuns += 1;
    assert.ok(withR.ends <= base.ends, `seed ${seed}: head started after ${withR.ends} ends with the request, ${base.ends} without`);
  }
  assert.ok(admittedRuns > 0, 'the request was admitted at least once');
  assert.ok(Date.now() - t0 < 5000, 'stays small');
});

for (const aged of [false, true]) test(`the formula refuses a slot-waiting head: no other pass admits the request (${aged ? 'aged' : 'not aged'})`, async () => {
  // Box short for the head (4 free, head needs 8, the holder gives back 2): the blocked pass would let any job by.
  const w = world();
  try {
    const j = await jam(w, { lb: 2, others: [10], aged });
    const r = want(w, { box: 1, label: 'small', pid: 9100 });
    await settle(20);
    assert.equal(r.lease, null, '4 free + 2 given back - 1 = 5 < 8');
    assert.equal(rowOf(w, 'small'), undefined);
    for (const p of j.plain) p.release(); // the head needs the box before it can finish
    await cleanUp(w, j, r); await r.p; r.lease.release();
  } finally { w.done(); }
  // Box fine, cpu short: the room, extra and shadow passes must not admit it either.
  const w2 = world();
  try {
    const j = await jam(w2, { aged }); // declared cpu 8 (4 when aged)
    w2.busy = 25; // 3 cores free
    const r = want(w2, { box: 1, label: 'small', pid: 9100 });
    await settle(20);
    assert.equal(r.lease, null, aged ? '3 - 1 < 4' : '3 - 1 < 8');
    await cleanUp(w2, j, r); await r.p; r.lease.release();
  } finally { w2.done(); }
});

test('the holder holds no box, so no box is held: the cpu room is the threshold less the busy cores', async () => {
  const run = async (busy) => {
    const w = world();
    try {
      const lane = await w.acq({ box: 0, resources: E2E, label: 'lane-holder', pid: 9001 });
      w.t += 3 * MIN; await settle(5);
      const head = want(w, { box: 4, resources: E2E, label: 'head-e2e', pid: 9003 }); // needs 4 cores; the outside load counts against the box past 16 cores
      await settle(10);
      assert.equal(head.lease, null, 'the head waits for the slot');
      w.t += 11 * MIN; w.busy = busy; await settle(10);
      const r = want(w, { box: 4, label: 'small', pid: 9100 });
      await settle(20);
      const passed = ok(r);
      lane.release(); await head.p; head.lease.release();
      if (!passed) { await r.p; r.lease.release(); } else r.lease.release();
      return passed;
    } finally { w.done(); }
  };
  assert.equal(await run(22), false, 'outside load high: 6 free, the request fits (4) but 6 - 4 < 4 for the head, refused on cpu');
  assert.equal(await run(0), true, 'outside load low: 28 - 4 >= 4');
});

test('a holder whose measured cpu is given back is what makes the formula pass', async () => {
  const run = async (holderCpu) => {
    const w = world();
    try {
      const j = await jam(w, { head: { box: 8 } }); // aged head, cpu capped at 4
      if (holderCpu) writeUse(w.dir, j.lane.id, { v: 1, at: w.t, n: 0, cpu: holderCpu, ramMb: 100, ramPeakMb: 100, win: [], hold: null });
      w.busy = 25; // 3 cores free
      const r = want(w, { box: 1, label: 'small', pid: 9100 });
      await settle(20);
      const passed = ok(r);
      await cleanUp(w, j, r); if (!passed) { await r.p; r.lease.release(); }
      return passed;
    } finally { w.done(); }
  };
  assert.equal(await run(0), false, '3 + 0 - 1 < 4');
  assert.equal(await run(6), true, '3 + 6 - 1 >= 4');
});

// The cpu kept for a head that waits for a full slot is its capped need (box 16 here: cap 4), aged or not. Box and RAM keep the full need.
// The live case of 2026-12-20: the head expects about 18 cores, the machine is nearly idle, and box-only jobs waited for minutes.
const cpuCase = async ({ busy = 6, lb = 6, reqBox = 6, aged = false, headBox = 5, ram = null } = {}) => {
  const w = world();
  try {
    if (ram) { w.free = ram.free * MB; w.total = 64 * 1024 * MB; }
    await seed(w, { cls: 'e2e', label: 'head-e2e', box: headBox, cpuP90: 18, ramMaxMb: ram ? ram.head : 100 });
    const j = await jam(w, { lb, head: { box: headBox, cls: 'e2e', ...(ram ? { ramMb: ram.head } : {}) }, aged });
    w.busy = busy;
    const r = want(w, { box: reqBox, label: 'small', pid: 9100 });
    await settle(20);
    const passed = ok(r);
    const kind = rowOf(w, 'small')?.backfillKind;
    await cleanUp(w, j, r); if (!passed) { await r.p; r.lease.release(); }
    return { passed, kind };
  } finally { w.done(); }
};

test('lane cpu: a head expecting 18 cores keeps only the capped 4 free while it waits for the slot', async () => {
  for (const aged of [false, true]) {
    const r = await cpuCase({ aged });
    assert.equal(r.passed, true, `28 - 6 - 6 = 16 >= 4 (old rule: 16 < 18), aged ${aged}`);
    assert.equal(r.kind, 'lane-room');
  }
});

test('lane cpu: RAM short for the head is still held', async () => {
  const r = await cpuCase({ ram: { free: 20_000, head: 19_500 } }); // 19000 free - request ram < head's 19500
  assert.equal(r.passed, false);
});

test('lane cpu: box short for the head is still held', async () => {
  const r = await cpuCase({ lb: 2, reqBox: 6, headBox: 12 }); // 16 - 2 + 2 - 6 = 10 < 12
  assert.equal(r.passed, false);
});

test('lane cpu: the request\'s own cpu test still holds it when too few cores are free', async () => {
  const r = await cpuCase({ busy: 25 }); // 3 cores free, the request wants 6
  assert.equal(r.passed, false);
});

test('lane cpu: a busy machine where less than the capped need would remain is still held', async () => {
  const r = await cpuCase({ busy: 19 }); // 28 - 19 - 6 = 3 < 4
  assert.equal(r.passed, false);
  const ok2 = await cpuCase({ busy: 17 }); // 28 - 17 - 6 = 5 >= 4
  assert.equal(ok2.passed, true);
});

test('lane cpu: the head\'s own admission still asks for its full expected cores when it is not aged', async () => {
  const run = async (busy) => {
    const w = world();
    try {
      await seed(w, { cls: 'e2e', label: 'head-e2e', box: 5, cpuP90: 18 });
      const plain = await w.acq({ box: 1, label: 'plain', pid: 9010 }); // a held box, so the cpu room is measured
      w.t += 3 * MIN; await settle(5);
      w.busy = busy;
      const h = want(w, { box: 5, resources: E2E, cls: 'e2e', label: 'head-e2e', pid: 9003 });
      await settle(20);
      const started = ok(h);
      if (!started) { w.busy = 0; w.t += 11 * MIN; await settle(20); }
      await h.p; h.lease.release(); plain.release();
      return started;
    } finally { w.done(); }
  };
  assert.equal(await run(6), true, '22 free >= 18');
  assert.equal(await run(14), false, '14 free < 18: not aged, so no cap');
});
