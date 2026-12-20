// A waiting `gpu` job looks at the graphics card before it starts (scripts/ci-budget.mjs acquireResources, scripts/lib/gpu-wait.mjs;
// spec: docs/resource-queue.md, "Graphics-card jobs"). The card, the clock and the queue's own processes are injected: nothing
// really waits and no card is read. Every test has its own ledger folder.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { makeWorld, settle, GB } from './resource-queue-world.mjs';

const MB = 1024 * 1024;
const BOUND = 30_000;
const START = 1_700_000 * 1000; // a fixed process start time (ms), built at run time
const SEC = 1000;

/** Let the waiters poll until `cond()` holds (the clock moves only through their delays). */
async function until(cond, what, rounds = 30_000) {
  for (let i = 0; i < rounds && !cond(); i += 1) await settle(2);
  assert.ok(cond(), `never happened: ${what}`);
}
/** Start a waiter and note when (on the fake clock) it got its lease. */
function waiter(w, extra) {
  const rec = { at: null, lease: null };
  rec.p = w.acq(extra).then((l) => { rec.at = w.t; rec.lease = l; return l; });
  return rec;
}
/** Poll on until `ms` of fake time have passed. */
const pass = (w, ms) => { const end = w.t + ms; return until(() => w.t >= end, `${ms} ms pass`); };

/** A fake card: programs with a memory figure and a busy figure; each `read()` is one raw reply of the helper. */
function makeCard(w, { totalMb = 16 * 1024, baseMb = 700 } = {}) {
  const c = { reads: 0, mode: 'ok', procs: new Map(), lastAt: w.t };
  const accrue = () => {
    const dt = w.t - c.lastAt; c.lastAt = w.t;
    if (dt > 0) for (const p of c.procs.values()) p.acc += (p.use / 100) * dt * 10_000; // running time in 100 ns
  };
  c.add = (pid, name, memMb, use) => { accrue(); c.procs.set(pid, { pid, name, memMb, use, acc: 0 }); };
  c.drop = (pid) => { accrue(); c.procs.delete(pid); };
  c.read = () => {
    c.reads += 1;
    if (c.mode === 'null') return null;
    if (c.mode === 'throw') throw new Error('injected reader failure');
    if (c.mode === 'hang') return new Promise(() => {});
    if (c.mode === 'nocard') return { card: false, why: 'no adapter' };
    accrue();
    const list = [...c.procs.values()];
    const used = baseMb + list.reduce((a, p) => a + p.memMb, 0);
    return {
      card: true, t: c.fixedT ?? w.t, total: totalMb * MB, used: used * MB,
      procs: list.map((p) => ({ p: p.pid, n: p.name, s: START + p.pid, m: p.memMb * MB, e: { '3D': Math.round(p.acc) } })),
    };
  };
  return c;
}
const rig = (over = {}) => {
  const w = makeWorld();
  const c = makeCard(w, over);
  const gpu = (extra = {}) => ({ gpuRead: c.read, gpuOwn: [], ...extra });
  return { w, c, gpu };
};
const cardLines = (w) => w.lines.filter((l) => /graphics card/.test(l));

test('waits while an outside program has the card, names it, and starts when it is gone', async () => {
  const { w, c, gpu } = rig();
  try {
    c.add(7001, 'solver.exe', 8 * 1024, 90);
    const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A' }));
    await until(() => w.tickets().some((t) => t.cardWait), 'the ticket carries the mark');
    const t0 = w.t;
    await pass(w, 120 * SEC);
    assert.equal(a.at, null, 'still waiting while the program has the card');
    const mark = w.tickets()[0].cardWait;
    assert.match(mark.text, /solver is using the graphics card/);
    assert.ok(w.t - mark.at < 60 * SEC, 'the mark is kept fresh');
    assert.ok(w.lines.some((l) => /waiting, position 1.*solver is using the graphics card/.test(l)), 'the wait line names the program');
    assert.ok(w.t - t0 >= 120 * SEC);
    c.drop(7001);
    await until(() => a.at !== null, 'A starts once the card is free');
    assert.equal(w.tickets().length, 0);
    assert.equal(w.leases().length, 1);
    a.lease.release();
  } finally { w.done(); }
});

test('a browser, a video program and the desktop do not hold the card', async () => {
  const { w, c, gpu } = rig();
  try {
    c.add(7101, 'chrome.exe', 3 * 1024, 80);
    c.add(7102, 'dwm.exe', 500, 40);
    c.add(7103, 'vlc-player.exe', 100, 5); // under the busy and the memory limits
    c.add(7104, 'discord.exe', 900, 60);
    const a = await w.acq(gpu({ resources: { gpu: 1 }, label: 'A' }));
    assert.ok(a.id);
    assert.equal(cardLines(w).filter((l) => /is using the graphics card/.test(l)).length, 0);
    a.release();
  } finally { w.done(); }
});

test('too little free card memory holds the job, with and without gpuMemMb', async () => {
  // 16 GB card; an idle program that is not on the desktop list holds 8 GB: about 7.3 GB free.
  {
    const { w, c, gpu } = rig();
    try {
      c.add(7201, 'worker.exe', 8 * 1024, 0);
      const a = waiter(w, gpu({ resources: { gpu: 1 }, gpuMemMb: 9000, label: 'big' }));
      await until(() => w.tickets().some((t) => /only .* of the graphics card is free/.test(t.cardWait?.text ?? '')), 'memory reason');
      assert.match(w.tickets()[0].cardWait.text, /needs 8\.8 GB/);
      assert.equal(w.tickets()[0].gpuMemMb, 9000, 'the ticket carries the figure');
      await pass(w, 60 * SEC);
      assert.equal(a.at, null);
      c.drop(7201);
      await until(() => a.at !== null, 'starts when the memory is free');
      assert.equal(w.leases()[0].gpuMemMb, 9000, 'the lease carries the figure');
      a.lease.release();
    } finally { w.done(); }
  }
  { // not known: half the card (8 GB) and 1 GB to spare is needed, so 7.3 GB free is too little; 9 GB free is enough
    const { w, c, gpu } = rig();
    try {
      c.add(7202, 'worker.exe', 8 * 1024, 0);
      const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'unknown size' }));
      await until(() => w.tickets().some((t) => /graphics card is free/.test(t.cardWait?.text ?? '')), 'memory reason');
      await pass(w, 40 * SEC);
      assert.equal(a.at, null);
      assert.equal('gpuMemMb' in w.tickets()[0], false, '0 = not known is not written');
      c.drop(7202); c.add(7203, 'worker.exe', 6 * 1024, 0);
      await until(() => a.at !== null, 'starts with 9 GB free');
      a.lease.release();
    } finally { w.done(); }
  }
  { // a size that fits starts at once
    const { w, c, gpu } = rig();
    try {
      c.add(7204, 'worker.exe', 8 * 1024, 0);
      const a = await w.acq(gpu({ resources: { gpu: 1 }, gpuMemMb: 4000, label: 'small' }));
      a.release();
    } finally { w.done(); }
  }
});

test('the queue\'s own jobs do not count as outside programs (their processes come from the live leases)', async () => {
  const { w, c } = rig();
  try {
    const holder = await w.acq({ resources: { other: 1 }, label: 'a running job' }); // its lease records this process
    c.add(process.pid, 'node.exe', 6 * 1024, 90);
    const a = await w.acq({ gpuRead: c.read, resources: { gpu: 1 }, label: 'A' });
    assert.ok(a.id, 'started although a program of a live lease has the card');
    a.release(); holder.release();
  } finally { w.done(); }
  { // the same reading with nobody's lease: it is an outside program
    const w2 = makeWorld(); const c2 = makeCard(w2);
    try {
      c2.add(process.pid, 'node.exe', 6 * 1024, 90);
      const b = waiter(w2, { gpuRead: c2.read, resources: { gpu: 1 }, label: 'B' });
      await until(() => w2.tickets().some((t) => /node is using/.test(t.cardWait?.text ?? '')), 'an outside program');
      await pass(w2, 40 * SEC);
      assert.equal(b.at, null);
      c2.drop(process.pid);
      await until(() => b.at !== null, 'B starts');
      b.lease.release();
    } finally { w2.done(); }
  }
});

test('a first reading alone waits for the second, then starts', async () => {
  const { w, c, gpu } = rig();
  try {
    const t0 = w.t;
    const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A' }));
    await until(() => a.at !== null, 'A starts');
    assert.equal(c.reads, 2, 'two readings');
    assert.ok(a.at - t0 >= 5 * SEC, `waited for the second reading (${a.at - t0} ms)`);
    assert.ok(w.lines.some((l) => /reading the graphics card/.test(l)));
    a.lease.release();
  } finally { w.done(); }
});

test('past the 30 minute bound a job waiting for the card is not started over capacity, and it holds no one else back', async () => {
  const { w, c, gpu } = rig();
  try {
    c.add(7301, 'solver.exe', 8 * 1024, 90);
    const holder = await w.acq({ resources: { pool: 2 }, label: 'pool holder' });
    const t0 = w.t;
    const a = waiter(w, gpu({ maxWaitMs: BOUND, resources: { gpu: 1, pool: 1 }, label: 'A (gpu)' })); w.t += 5; await settle();
    const b = waiter(w, { maxWaitMs: BOUND, resources: { pool: 1 }, label: 'B (pool)' });
    await until(() => b.at !== null, 'B starts at its own bound');
    assert.ok(b.at - t0 < BOUND + 30 * SEC, `B did not wait for A (${b.at - t0} ms)`);
    await pass(w, 3 * BOUND);
    assert.equal(a.at, null, 'A is not started over capacity while a program has the card');
    assert.ok(w.tickets().some((t) => t.cardWait), 'A waits for the card');
    assert.equal(w.leases().filter((l) => /gpu/.test(l.label)).length, 0);
    b.lease.release(); holder.release();
    c.drop(7301);
    await until(() => a.at !== null, 'A starts when the card and the pool are free');
    a.lease.release();
  } finally { w.done(); }
});

test('the jobs behind it start while it waits for the card, also when the box fills up, and it has its old place when the card is free', async () => {
  const { w, c, gpu } = rig();
  try {
    c.add(7401, 'solver.exe', 8 * 1024, 90);
    const a = waiter(w, gpu({ resources: { gpu: 1, 'app-e2e': 1 }, box: 10, label: 'A (gpu)' }));
    await until(() => w.tickets().some((t) => t.cardWait), 'A waits for the card');
    w.t += 5;
    const b = await w.acq({ box: 10, label: 'B (box)' }); // the box units: A is passed over
    const d = waiter(w, { resources: { 'app-e2e': 1 }, label: 'D (named slot)' }); // the named slot A names
    await until(() => d.at !== null, 'D takes the slot A would have taken');
    assert.equal(a.at, null);
    // the box is full now (10 held): A still waits for the card, keeps its mark and it stays fresh
    const markAt = () => w.tickets().find((t) => /gpu/.test(t.label))?.cardWait?.at ?? 0;
    const was = markAt();
    await pass(w, 100 * SEC);
    assert.ok(markAt() - was >= 60 * SEC, 'the mark is kept while the box is full');
    const e = waiter(w, { box: 10, label: 'E (box)' });
    d.lease.release(); b.release();
    await until(() => e.at !== null, 'E starts when the box is free although A is older');
    assert.equal(a.at, null);
    e.lease.release();
    c.drop(7401);
    await until(() => a.at !== null, 'A starts when the card is free');
    assert.equal(w.tickets().length, 0);
    a.lease.release();
  } finally { w.done(); }
});

test('two waiting gpu jobs share one reading per 15 s, and one starts', async () => {
  const { w, c, gpu } = rig();
  try {
    c.add(7501, 'solver.exe', 8 * 1024, 90);
    const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A' }));
    const b = waiter(w, gpu({ resources: { gpu: 1 }, label: 'B' }));
    const t0 = w.t;
    await pass(w, 180 * SEC);
    const span = w.t - t0;
    assert.ok(c.reads <= Math.ceil(span / (15 * SEC)) + 3, `${c.reads} readings in ${span} ms`);
    assert.ok(c.reads >= Math.floor(span / (15 * SEC)) - 1, `${c.reads} readings in ${span} ms`);
    assert.equal(a.at ?? b.at, null);
    c.drop(7501);
    await until(() => (a.at ?? b.at) !== null, 'one starts');
    await settle(40);
    assert.equal(w.leases().length, 1, 'only one holds the gpu slot');
    const first = a.at !== null ? a : b; const second = first === a ? b : a;
    first.lease.release();
    await until(() => second.at !== null, 'the other starts after it');
    second.lease.release();
  } finally { w.done(); }
});

test('a card that cannot be read: starts after three tries and says so once', async () => {
  for (const mode of ['null', 'throw', 'hang']) {
    const { w, c, gpu } = rig();
    try {
      c.mode = mode;
      const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A', gpuReadLimitMs: 10 }));
      await until(() => a.at !== null, `A starts (${mode})`);
      assert.equal(c.reads, 3, `three tries (${mode})`);
      assert.equal(w.lines.filter((l) => /could not be read; this job starts without the graphics-card test/.test(l)).length, 1, 'said once');
      a.lease.release();
    } finally { w.done(); }
  }
});

test('a machine with no card starts the job and says so once', async () => {
  const { w, c, gpu } = rig();
  try {
    c.mode = 'nocard';
    const a = await w.acq(gpu({ resources: { gpu: 1 }, label: 'A' }));
    assert.equal(w.lines.filter((l) => /no graphics card to read/.test(l)).length, 1);
    a.release();
  } finally { w.done(); }
});

test('a job without the gpu slot, or a gpu job waiting for cores or RAM, causes no reading', async () => {
  const { w, c, gpu } = rig();
  try {
    const x = await w.acq(gpu({ box: 2, label: 'no gpu slot' }));
    assert.equal(c.reads, 0);
    x.release();
    const holder = await w.acq({ box: 16, label: 'box holder' });
    const a = waiter(w, gpu({ box: 4, resources: { gpu: 1 }, label: 'A (waits for the box)' }));
    await pass(w, 60 * SEC);
    assert.equal(a.at, null);
    assert.equal(c.reads, 0, 'waiting for the box: no reading');
    holder.release();
    await until(() => a.at !== null, 'A starts');
    assert.ok(c.reads >= 2, 'now it looked at the card');
    a.lease.release();
    // RAM
    w.free = 3 * GB;
    const r = await w.acq({ ramMb: 500, label: 'ram holder' }); // something must be held for the RAM test to apply
    const reads = c.reads;
    const rr = waiter(w, gpu({ ramMb: 60_000, resources: { gpu: 1 }, label: 'R (waits for RAM)' }));
    await pass(w, 40 * SEC);
    assert.equal(rr.at, null);
    assert.equal(c.reads, reads, 'waiting for RAM: no reading');
    w.free = 48 * GB;
    await until(() => rr.at !== null, 'R starts');
    rr.lease.release(); r.release();
  } finally { w.done(); }
});

test('readings without a use figure: after three good ones the memory decides alone, said once', async () => {
  { // the card is quiet: it starts after three readings
    const { w, c, gpu } = rig();
    try {
      c.fixedT = 5000; // every reading carries the same helper time: no pair, no use figure
      const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A' }));
      await until(() => a.at !== null, 'A starts on memory alone');
      assert.equal(c.reads, 3, 'three good readings');
      assert.equal(w.lines.filter((l) => /gives no use figure/.test(l)).length, 1, 'said once');
      a.lease.release();
    } finally { w.done(); }
  }
  { // too little memory still holds it
    const { w, c, gpu } = rig();
    try {
      c.fixedT = 5000;
      c.add(7601, 'worker.exe', 8 * 1024, 0);
      const a = waiter(w, gpu({ resources: { gpu: 1 }, gpuMemMb: 9000, label: 'big' }));
      await pass(w, 120 * SEC);
      assert.equal(a.at, null);
      assert.equal(w.lines.filter((l) => /gives no use figure/.test(l)).length, 1);
      assert.ok(w.tickets()[0].cardWait?.real, 'a memory reason is a real one');
      c.drop(7601);
      await until(() => a.at !== null, 'starts when the memory is free');
      a.lease.release();
    } finally { w.done(); }
  }
});

test('while another queue job holds the gpu slot, the waiting job neither reads the card nor carries the mark', async () => {
  const { w, c, gpu } = rig();
  try {
    const holder = await w.acq(gpu({ resources: { gpu: 1 }, label: 'holder' }));
    const reads = c.reads;
    c.add(7701, 'solver.exe', 8 * 1024, 90);
    const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A' }));
    await pass(w, 90 * SEC);
    assert.equal(c.reads, reads, 'no reading while the slot is held');
    assert.equal(w.tickets().filter((t) => t.cardWait).length, 0, 'no mark');
    assert.ok(w.lines.some((l) => /gpu 1\/1 held/.test(l)), 'the slot is the reason');
    holder.release(); c.drop(7701);
    await until(() => a.at !== null, 'A starts when the slot and the card are free');
    a.lease.release();
  } finally { w.done(); }
});

test('a short wait (reading the card) does not let younger gpu jobs pass; a real reason does', async () => {
  { // both read without a figure: the older job looks first and starts first
    const { w, c, gpu } = rig();
    try {
      c.fixedT = 5000;
      const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A' })); w.t += 5; await settle();
      const b = waiter(w, gpu({ resources: { gpu: 1 }, label: 'B' }));
      await until(() => a.at !== null || b.at !== null, 'one starts');
      assert.notEqual(a.at, null, 'the oldest starts first');
      assert.equal(b.at, null);
      a.lease.release();
      await until(() => b.at !== null, 'B follows');
      b.lease.release();
    } finally { w.done(); }
  }
  { // the card keeps the older, big job out (memory): the younger, small one passes it
    const { w, c, gpu } = rig();
    try {
      c.add(7801, 'worker.exe', 8 * 1024, 0);
      const a = waiter(w, gpu({ resources: { gpu: 1 }, gpuMemMb: 9000, label: 'big' })); w.t += 5; await settle();
      const b = waiter(w, gpu({ resources: { gpu: 1 }, gpuMemMb: 2000, label: 'small' }));
      await until(() => b.at !== null, 'the small one passes the big one');
      assert.equal(a.at, null);
      b.lease.release();
      c.drop(7801);
      await until(() => a.at !== null, 'the big one starts when memory is free');
      a.lease.release();
    } finally { w.done(); }
  }
});

test('readings: one per 15 s in the first 5 minutes of waiting, then one per 60 s; the mark stays valid; verdict reused', async () => {
  let ownCalls = 0;
  const { w, c, gpu } = rig();
  try {
    c.add(7901, 'solver.exe', 8 * 1024, 90);
    const a = waiter(w, gpu({ resources: { gpu: 1 }, label: 'A', gpuOwn: () => { ownCalls += 1; return []; } }));
    await until(() => w.tickets().some((t) => t.cardWait), 'marked');
    const t0 = w.t; const r0 = c.reads;
    let worst = 0;
    while (w.t - t0 < 290 * SEC) { // check the mark's age at every step
      await pass(w, 10 * SEC);
      const m = w.tickets()[0].cardWait;
      worst = Math.max(worst, w.t - m.at);
    }
    const early = c.reads - r0;
    assert.ok(early <= Math.ceil(290 / 15) + 1, `${early} readings in the first 5 minutes`);
    assert.ok(early >= 10, `${early} readings: it keeps looking`);
    await pass(w, 20 * SEC);
    const r1 = c.reads; const t1 = w.t;
    while (w.t - t1 < 600 * SEC) {
      await pass(w, 10 * SEC);
      worst = Math.max(worst, w.t - w.tickets()[0].cardWait.at);
    }
    const late = c.reads - r1;
    assert.ok(late <= Math.ceil(600 / 60) + 1, `${late} readings in 10 later minutes`);
    assert.ok(worst < 60 * SEC, `the mark was never older than ${worst} ms`);
    assert.ok(ownCalls <= c.reads + 6, `the lease files were read ${ownCalls} times for ${c.reads} readings`);
    assert.equal(a.at, null);
    c.drop(7901);
    await until(() => a.at !== null, 'A starts');
    a.lease.release();
  } finally { w.done(); }
});

test('past its longest wait, a job whose gpu slot is held by another queue job still neither reads the card nor carries the mark', async () => {
  const { w, c, gpu } = rig();
  try {
    const holder = await w.acq(gpu({ resources: { gpu: 1 }, label: 'holder' }));
    const reads = c.reads;
    c.add(7801, 'solver.exe', 8 * 1024, 90);
    const a = waiter(w, gpu({ maxWaitMs: BOUND, resources: { gpu: 1 }, label: 'A' }));
    let marked = 0;
    const end = w.t + 6 * BOUND;
    while (w.t < end) { await pass(w, 5 * SEC); marked += w.tickets().filter((t) => t.cardWait).length; }
    assert.equal(c.reads, reads, 'no reading while the slot is held, also past the longest wait');
    assert.equal(marked, 0, 'no mark while the slot is held, also past the longest wait');
    assert.equal(a.at, null);
    holder.release(); c.drop(7801);
    await until(() => a.at !== null, 'A starts when the slot and the card are free');
    a.lease.release();
  } finally { w.done(); }
});

test('past its longest wait, a ticket ahead no longer sends the job away: it tests the card, keeps a steady mark and the reading pace, and starts only when the card is free', async () => {
  const { w, c, gpu } = rig();
  try {
    c.add(7802, 'solver.exe', 8 * 1024, 90);
    const holder = await w.acq({ resources: { pool: 2 }, label: 'pool holder' });
    const x = waiter(w, { resources: { pool: 2 }, label: 'X (older, no gpu)' }); w.t += 5; await settle();
    const a = waiter(w, gpu({ maxWaitMs: BOUND, resources: { gpu: 1, pool: 1 }, label: 'A (gpu)' }));
    await until(() => w.tickets().some((t) => /gpu/.test(t.label) && t.cardWait), 'A waits for the card past its longest wait');
    const mark = () => w.tickets().find((t) => /gpu/.test(t.label))?.cardWait;
    await pass(w, 5 * 60 * SEC); // the first five minutes of waiting for the card are over
    const r0 = c.reads; const t0 = w.t;
    let gaps = 0; let worst = 0;
    while (w.t - t0 < 600 * SEC) {
      await pass(w, 5 * SEC);
      const m = mark();
      if (!m || !m.real) gaps += 1; else worst = Math.max(worst, w.t - m.at);
    }
    assert.equal(gaps, 0, 'the mark never goes off while the job waits for the card');
    assert.ok(worst < 60 * SEC, `the mark was never older than ${worst} ms`);
    const late = c.reads - r0;
    assert.ok(late <= Math.ceil(600 / 60) + 1, `${late} readings in 10 minutes after the first five (the pace is not reset)`);
    assert.equal(a.at, null, 'not started over capacity while a program has the card');
    c.drop(7802);
    await until(() => a.at !== null, 'A starts over capacity once the card is free');
    a.lease.release(); x.lease?.release(); holder.release();
  } finally { w.done(); }
});
