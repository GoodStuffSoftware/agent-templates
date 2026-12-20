// Four faults found in a live run of the graphics-card pause: a reading stamped a few ms ahead of the clock, a program that just
// started, the pace of the second sighting, and a side-file rename that fails while a reader holds the file.
// Every clock and file call is a seam; nothing here reads the card.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FUTURE_SKEW_MS, ageOf, averageUse, outsideUser, renameRetry, takeSample, writeSample } from '../scripts/lib/gpu-card.mjs';
import { awaitingConfirm, initialYieldState, yieldStep } from '../scripts/lib/gpu-yield.mjs';
import { createGpuRun, GPU_RUN_DEFAULTS } from '../scripts/lib/gpu-run.mjs';
import { makeCardGate } from '../scripts/lib/gpu-wait.mjs';

const MB = 1048576;
const GB = 1024 * MB;
const NOW = Date.now();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-fix-'));
const settle = () => new Promise((r) => setImmediate(r));

const proc = (pid, name, { start = NOW - 600_000, eng = {}, memMb = 4000 } = {}) => ({ pid, name, start, memB: memMb * MB, eng });
const reading = ({ at, t = at, procs = [] }) => ({ card: true, at, t, totalB: 12 * GB, usedB: 4 * GB, procs });
const pct = (p, gapMs) => Math.round((p / 100) * gapMs * 10_000);

// ---- 1: a reading a few ms ahead of the clock

test('ageOf: up to 5 s ahead is age 0, further ahead stays negative', () => {
  assert.equal(ageOf(NOW + 1, NOW), 0);
  assert.equal(ageOf(NOW + FUTURE_SKEW_MS, NOW), 0);
  assert.equal(ageOf(NOW + FUTURE_SKEW_MS + 1, NOW), -FUTURE_SKEW_MS - 1);
  assert.equal(ageOf(NOW - 3000, NOW), 3000);
});

test('a reading 1 ms ahead of the judging clock is usable; one over the limit ahead is unknown', () => {
  const mk = (ahead) => ({
    prev: reading({ at: NOW + ahead - 10_000, procs: [proc(4242, 'big.exe', { eng: { '3D': 1000 } })] }),
    cur: reading({ at: NOW + ahead, procs: [proc(4242, 'big.exe', { eng: { '3D': 1000 + pct(90, 10_000) } })] }),
  });
  assert.equal(outsideUser(mk(1), { now: NOW }).pid, 4242);
  assert.equal(outsideUser(mk(FUTURE_SKEW_MS), { now: NOW }).pid, 4242);
  assert.equal(outsideUser(mk(FUTURE_SKEW_MS + 1), { now: NOW }), 'unknown');
});

test('takeSample reuses a shared reading that looks a few ms ahead, and does not read again', async () => {
  const dir = tmp();
  writeSample(dir, { cur: reading({ at: NOW + 2 }), prev: null });
  let reads = 0;
  const s = await takeSample({ dir, now: NOW, read: async () => { reads += 1; return null; } });
  assert.equal(s.cur.at, NOW + 2);
  assert.equal(reads, 0);
});

test('a card gate reuses a shared reading a few ms ahead of its clock (no new read)', async () => {
  const dir = tmp();
  const eng = (p) => ({ '3D': 1000 + pct(p, 10_000) });
  writeSample(dir, {
    prev: reading({ at: NOW - 10_000, procs: [proc(4242, 'big.exe', { eng: { '3D': 1000 } })] }),
    cur: reading({ at: NOW + 1, procs: [proc(4242, 'big.exe', { eng: eng(90) })] }),
  });
  let reads = 0;
  const gate = makeCardGate({ dir, read: () => { reads += 1; return null; }, own: [] });
  const v = await gate.test({}, NOW);
  assert.equal(v.wait, true);
  assert.equal(v.real, true);
  assert.equal(reads, 0);
});

test('run: a reading stamped by a later clock call than the step start still decides (the step pauses the job)', async () => {
  const dir = tmp();
  let t = NOW;
  const now = () => t;
  let timer = null;
  const setTimer = (fn) => { timer = fn; return { unref() {} }; };
  let prevR = null;
  let suspends = 0;
  let acc = 0;
  // The reading is stamped by a clock call after the step took its own time: 1 ms ahead of the step's time.
  const readCard = async () => {
    t += 1;
    acc += pct(90, 10_000);
    const cur = reading({
      at: t, procs: [proc(100, 'job.exe', { start: 1000, memMb: 3000 }), proc(900, 'game.exe', { start: 5, eng: { '3D': acc } })],
    });
    const sample = { cur, prev: prevR };
    prevR = cur;
    return sample;
  };
  const run = createGpuRun({
    dir, leaseId: 'x', declared: true, readCard, now, setTimer, clearTimer() {}, log() {}, excludePids: [],
    ownProcesses: async () => [{ pid: 100, start: 1000 }],
    suspend: async (e) => { suspends += 1; return e.map((x) => ({ pid: x.pid, result: 'suspended' })); },
    resume: async (e) => e.map((x) => ({ pid: x.pid, result: 'resumed' })),
  });
  run.start();
  for (let i = 0; i < 4 && suspends === 0; i += 1) {
    t += 12_000;
    const fn = timer; timer = null;
    fn();
    for (let k = 0; k < 20; k += 1) await settle();
  }
  assert.equal(suspends, 1, 'paused');
  assert.equal(run.state().phase, 'paused');
  await run.stop({ ending: true });
});

// ---- 2: a program that has just started

test('a program absent from the older reading counts, averaged from its start time to the newer reading', () => {
  const gap = 10_000;
  const prev = reading({ at: NOW - gap, procs: [] });
  // started 6 s before the newer reading, busy 90% of those 6 s
  const cur = reading({ at: NOW, procs: [proc(77, 'new.exe', { start: NOW - 6000, eng: { '3D': pct(90, 6000) } })] });
  const u = averageUse({ prev, cur }).get(77);
  assert.ok(Math.abs(u.usePct - 90) < 0.5, `${u.usePct}`);
  assert.equal(outsideUser({ prev, cur }, { now: NOW }).pid, 77);
});

test('a very young program is averaged over at least 5 s, so half a second of work is not 100%', () => {
  const prev = reading({ at: NOW - 10_000, procs: [] });
  const cur = reading({ at: NOW, procs: [proc(77, 'new.exe', { start: NOW - 500, eng: { '3D': pct(100, 500) } })] });
  const u = averageUse({ prev, cur }).get(77);
  assert.ok(Math.abs(u.usePct - 10) < 0.1, `${u.usePct}`);
});

test('a new program with no start time is averaged over the whole gap; a reused pid is treated as new', () => {
  const prev = reading({ at: NOW - 10_000, procs: [proc(5, 'a.exe', { start: NOW - 900_000, eng: { '3D': pct(50, 1_000_000) } })] });
  const none = reading({ at: NOW, procs: [proc(77, 'new.exe', { start: null, eng: { '3D': pct(60, 10_000) } })] });
  assert.ok(Math.abs(averageUse({ prev, cur: none }).get(77).usePct - 60) < 0.1);
  const reused = reading({ at: NOW, procs: [proc(5, 'b.exe', { start: NOW - 8000, eng: { '3D': pct(40, 8000) } })] });
  assert.ok(Math.abs(averageUse({ prev, cur: reused }).get(5).usePct - 40) < 0.5, 'old counters are not subtracted');
});

test('a program that started before the older reading, and is in it, is still the plain difference', () => {
  const p = (e) => proc(9, 'old.exe', { eng: { '3D': e } });
  const s = { prev: reading({ at: NOW - 10_000, procs: [p(5000)] }), cur: reading({ at: NOW, procs: [p(5000 + pct(30, 10_000))] }) };
  assert.ok(Math.abs(averageUse(s).get(9).usePct - 30) < 0.1);
});

// ---- 3: the second sighting comes sooner

test('awaitingConfirm: true after one outside reading while running, false otherwise', () => {
  const s0 = initialYieldState();
  assert.equal(awaitingConfirm(s0), false);
  const r = yieldStep(s0, { now: 1000, outside: { name: 'g.exe' }, fits: true, jobMemMb: 5000 });
  assert.equal(awaitingConfirm(r.state), true);
  const r2 = yieldStep(r.state, { now: 7000, outside: { name: 'g.exe' }, fits: true, jobMemMb: 5000 });
  assert.equal(r2.action, 'pause');
  assert.equal(awaitingConfirm(r2.state), false);
  assert.equal(awaitingConfirm(null), false);
});

test('run: after one outside reading the next one comes after confirmMs (6 s), then the normal pace', async () => {
  assert.ok(GPU_RUN_DEFAULTS.confirmMs >= 5000 && GPU_RUN_DEFAULTS.confirmMs < GPU_RUN_DEFAULTS.fastMs);
  let t = NOW;
  const sets = [];
  const setTimer = (fn, ms) => { sets.push({ fn, ms }); return { unref() {} }; };
  let acc = 0;
  let prevR = null;
  const readCard = async () => {
    acc += pct(90, 10_000);
    const cur = reading({ at: t, procs: [proc(100, 'job.exe', { start: 1000, memMb: 3000 }), proc(900, 'game.exe', { start: 5, eng: { '3D': acc } })] });
    const sample = { cur, prev: prevR };
    prevR = cur;
    return sample;
  };
  const run = createGpuRun({
    dir: tmp(), leaseId: 'y', declared: true, readCard, now: () => t, setTimer, clearTimer() {}, log() {}, excludePids: [],
    ownProcesses: async () => [{ pid: 100, start: 1000 }],
    suspend: async (e) => e.map((x) => ({ pid: x.pid, result: 'suspended' })),
    resume: async (e) => e.map((x) => ({ pid: x.pid, result: 'resumed' })),
  });
  const fire = async (advance) => {
    t += advance;
    sets[sets.length - 1].fn();
    for (let k = 0; k < 20; k += 1) await settle();
  };
  run.start();
  assert.equal(sets[0].ms, GPU_RUN_DEFAULTS.firstMs);
  await fire(20_000); // first reading: no pair yet, so no use figure
  assert.equal(sets[sets.length - 1].ms, GPU_RUN_DEFAULTS.fastMs, 'nothing counted yet: normal pace');
  await fire(10_000); // first outside reading counted
  assert.equal(sets[sets.length - 1].ms, GPU_RUN_DEFAULTS.confirmMs, 'one counted: the next comes soon');
  await fire(6000); // the second one pauses the job
  assert.equal(run.state().phase, 'paused');
  assert.equal(sets[sets.length - 1].ms, GPU_RUN_DEFAULTS.fastMs, 'paused: the normal pace');
  await run.stop({ ending: true });
});

// ---- 4: the rename retries

test('renameRetry: a busy target is retried a few times with short waits, then goes through', () => {
  let calls = 0; const waits = [];
  renameRetry('a', 'b', {
    rename: () => { calls += 1; if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' }); },
    sleep: (ms) => waits.push(ms), platform: 'win32',
  });
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
});

test('renameRetry: bounded (about 100 ms in all), other errors at once, EACCES only on Windows', () => {
  let calls = 0; let slept = 0;
  const busy = () => { calls += 1; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  assert.throws(() => renameRetry('a', 'b', { rename: busy, sleep: (ms) => { slept += ms; }, platform: 'win32' }), { code: 'EBUSY' });
  assert.ok(slept <= 100 && slept > 0, `slept ${slept}`);
  assert.ok(calls <= 6);
  calls = 0;
  const gone = () => { calls += 1; throw Object.assign(new Error('x'), { code: 'ENOENT' }); };
  assert.throws(() => renameRetry('a', 'b', { rename: gone, sleep() {}, platform: 'win32' }), { code: 'ENOENT' });
  assert.equal(calls, 1);
  calls = 0;
  const acc = () => { calls += 1; throw Object.assign(new Error('x'), { code: 'EACCES' }); };
  assert.throws(() => renameRetry('a', 'b', { rename: acc, sleep() {}, platform: 'linux' }));
  assert.equal(calls, 1);
});
