import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGpuRun, sideFile } from '../scripts/lib/gpu-run.mjs';
import { parseReading, takeSample } from '../scripts/lib/gpu-card.mjs';
import { noteGpuRun, gpuRecord, GPU_JOBS_FILE } from '../scripts/lib/gpu-jobs.mjs';

const S = 1000;
const MIN = 60 * S;
const MB = 1024 * 1024;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-run-'));
const settle = () => new Promise((r) => setImmediate(r));

// A fake clock with timers. advance() runs the timers that fall due, in order, one step at a time.
function makeClock(start = 1_000_000) {
  let t = start;
  const timers = [];
  const clock = {
    now: () => t,
    timers,
    setTimer(fn, ms) {
      const h = { at: t + ms, fn, unrefd: false, unref() { h.unrefd = true; } };
      timers.push(h);
      return h;
    },
    clearTimer(h) { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > end) break;
        const h = timers.shift();
        t = Math.max(t, h.at);
        h.fn();
        await settle();
      }
      t = end;
      await settle();
    },
  };
  return clock;
}

// The world around a job: the card, the job's processes, a program outside, and the pause and resume calls.
function makeWorld(clock) {
  const w = {
    totalMb: 16384,
    desktopMb: 1000,
    job: [{ pid: 100, start: 1000 }, { pid: 101, start: 1001 }],
    jobMb: { 100: 6000, 101: 3000 },
    others: [{ pid: 900, name: 'game.exe', start: 5, memMb: 9000, usePct: 80 }],
    wrapper: [{ pid: 50, start: 7 }, { pid: 51, start: 8 }], // the wrapper and the helper: listed, never paused
    calls: { read: [], suspend: [], resume: [], list: 0 },
    suspended: new Set(),
    suspendResult: null,
    resumeResult: null,
    onSuspend: null,
    readFails: false,
    ticks: new Map(),
    lastAt: null,
    prev: null,
  };
  w.raw = () => {
    const t = clock.now();
    const dt = w.lastAt === null ? 0 : t - w.lastAt;
    w.lastAt = t;
    const procs = [];
    let usedMb = w.desktopMb;
    for (const e of w.job) {
      const m = w.jobMb[e.pid] ?? 0;
      usedMb += m;
      procs.push({ p: e.pid, n: 'job.exe', s: e.start, m: m * MB, e: { '3d': 0 } });
    }
    for (const o of w.others) {
      usedMb += o.memMb;
      const next = (w.ticks.get(o.pid) ?? 0) + Math.round((o.usePct / 100) * dt * 10_000);
      w.ticks.set(o.pid, next);
      procs.push({ p: o.pid, n: o.name, s: o.start, m: o.memMb * MB, e: { '3d': next } });
    }
    return { card: true, t, total: w.totalMb * MB, used: usedMb * MB, procs };
  };
  w.readCard = async ({ maxAgeMs } = {}) => {
    w.calls.read.push({ at: clock.now(), maxAgeMs });
    if (w.readFails) throw new Error('helper did not answer');
    const cur = parseReading(w.raw(), clock.now());
    const sample = { cur, prev: w.prev };
    w.prev = cur;
    return sample;
  };
  w.ownProcesses = async () => { w.calls.list += 1; return [...w.job, ...w.wrapper]; };
  w.suspend = async (entries) => {
    w.calls.suspend.push({ at: clock.now(), pids: entries.map((e) => e.pid) });
    w.onSuspend?.(entries);
    return entries.map((e) => {
      const result = w.suspendResult?.(e) ?? 'suspended';
      if (result === 'suspended') w.suspended.add(e.pid);
      return { pid: e.pid, result };
    });
  };
  w.resume = async (entries) => {
    w.calls.resume.push({ at: clock.now(), pids: entries.map((e) => e.pid) });
    return entries.map((e) => {
      const result = w.resumeResult?.(e) ?? 'resumed';
      if (result === 'resumed') w.suspended.delete(e.pid);
      return { pid: e.pid, result };
    });
  };
  // Windows moves most of a paused job's memory away from the card.
  w.evict = () => { w.jobMb = { 100: 2000, 101: 2000 }; };
  return w;
}

function rig(over = {}) {
  const clock = makeClock();
  const w = makeWorld(clock);
  const dir = tmp();
  const logs = [];
  const base = {
    dir, leaseId: 'abc', key: 'proj|python|train.py', declared: true, needMb: 9000,
    readCard: w.readCard, ownProcesses: w.ownProcesses, suspend: w.suspend, resume: w.resume,
    freeRamMb: () => 40000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: (m) => logs.push(m),
    excludePids: [50, 51],
  };
  const run = createGpuRun({ ...base, ...over });
  const side = () => JSON.parse(fs.readFileSync(sideFile(dir, 'abc'), 'utf8'));
  return { clock, w, dir, logs, run, side, base };
}

// The game runs; the job is paused at the third reading (20, 30 and 40 s after the start).
async function pausedRig(over = {}) {
  const r = rig(over);
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.run.state().phase, 'paused');
  return r;
}

// ---- reading pace ---------------------------------------------------------------

test('pace: a job with the gpu slot is read 20 s after the start and then every 10 s, from a fresh sample', async () => {
  const r = rig({ declared: true });
  r.w.others = [];
  r.run.start();
  await r.clock.advance(65 * S);
  const t0 = 1_000_000;
  assert.deepEqual(r.w.calls.read.map((c) => c.at - t0), [20 * S, 30 * S, 40 * S, 50 * S, 60 * S]);
  assert.ok(r.w.calls.read.every((c) => c.maxAgeMs === 5000));
});

test('pace: a job without the slot that holds little on the card is read once a minute, from the shared sample', async () => {
  const r = rig({ declared: false });
  r.w.others = [];
  r.w.jobMb = { 100: 100, 101: 50 };
  r.run.start();
  await r.clock.advance(3 * MIN + 30 * S);
  const t0 = 1_000_000;
  assert.deepEqual(r.w.calls.read.map((c) => c.at - t0), [20 * S, 80 * S, 140 * S, 200 * S]);
  assert.ok(r.w.calls.read.every((c) => c.maxAgeMs === 60 * S));
  assert.equal(r.run.state().undeclared, false);
});

test('pace: a job found using 1 GB or more without the slot is reported once and read every 10 s from then on', async () => {
  const seen = [];
  const r = rig({ declared: false, onUndeclared: (x) => seen.push(x) });
  r.w.others = [];
  r.w.jobMb = { 100: 1500, 101: 600 };
  r.run.start();
  await r.clock.advance(55 * S);
  const t0 = 1_000_000;
  assert.deepEqual(r.w.calls.read.map((c) => c.at - t0), [20 * S, 30 * S, 40 * S, 50 * S]);
  assert.deepEqual(seen, [{ memMb: 2100 }]);
  assert.equal(r.run.state().undeclared, true);
  assert.equal(r.side().undeclared, true);
});

test('pace: a job that once showed 1 GB keeps the fast pace after its memory drops', async () => {
  const r = rig({ declared: false, onUndeclared: () => {} });
  r.w.others = [];
  r.w.jobMb = { 100: 1500, 101: 0 };
  r.run.start();
  await r.clock.advance(25 * S);
  r.w.jobMb = { 100: 10, 101: 0 };
  await r.clock.advance(40 * S);
  assert.equal(r.w.calls.read.length, 5); // 20, 30, 40, 50, 60
});

// ---- two jobs, one sample ---------------------------------------------------------

test('two jobs on the slow pace share one sample: about one raw reading a minute for the whole PC', async () => {
  const clock = makeClock();
  const w = makeWorld(clock);
  w.others = [];
  w.jobMb = { 100: 10, 101: 10 };
  const shared = tmp();
  let raw = 0;
  const readCard = ({ maxAgeMs }) => takeSample({
    dir: shared, now: clock.now(), cfg: { maxAgeMs },
    read: async () => { raw += 1; return w.raw(); },
  });
  const mk = (id, dir) => createGpuRun({
    dir, leaseId: id, key: null, declared: false, readCard, ownProcesses: w.ownProcesses, suspend: w.suspend, resume: w.resume,
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {}, excludePids: [50, 51],
  });
  const a = mk('a', tmp());
  a.start();
  await clock.advance(5 * S); // the second job starts 5 s later
  const b = mk('b', tmp());
  b.start();
  await clock.advance(10 * MIN);
  await a.stop(); await b.stop();
  // 10 minutes: never more than one raw reading a minute for both jobs together (each job alone would read 10)
  assert.ok(raw >= 4 && raw <= 11, `raw readings: ${raw}`);
});

// ---- pause, quiet time, resume ---------------------------------------------------------

test('a program outside pauses the job at the second sighting, never the wrapper or the helper', async () => {
  const r = await pausedRig();
  assert.deepEqual(r.w.calls.suspend.map((c) => c.pids), [[100, 101]]);
  assert.equal(r.run.state().program, 'game');
  assert.match(r.run.state().text, /game is using the graphics card/);
  assert.equal(r.side().phase, 'paused');
});

test('paused: resumes after 2 quiet minutes once the missing memory fits, last paused first', async () => {
  const r = await pausedRig();
  const pausedAt = r.clock.now();
  r.w.evict(); // 4000 of 9000 MB left on the card: 5000 are missing, 11 GB are free
  r.w.others = [];
  await r.clock.advance(100 * S); // quiet, but not for 2 minutes yet
  assert.equal(r.w.calls.resume.length, 0);
  assert.equal(r.run.state().phase, 'paused');
  await r.clock.advance(40 * S);
  assert.equal(r.w.calls.resume.length, 1);
  assert.deepEqual(r.w.calls.resume[0].pids, [101, 100]);
  const st = r.run.state();
  assert.equal(st.phase, 'running');
  assert.equal(st.suspended, 0);
  assert.ok(st.pausedMs >= 120 * S && st.pausedMs <= 150 * S, `pausedMs ${st.pausedMs}`);
  assert.ok(r.clock.now() - pausedAt >= 120 * S);
  assert.equal(r.side().phase, 'running');
});

test('paused: the missing memory does not fit, so the job stays paused however long it is quiet', async () => {
  const r = await pausedRig();
  r.w.evict();
  r.w.others = [{ pid: 901, name: 'editor.exe', start: 6, memMb: 8000, usePct: 5 }]; // holds the card but is not busy
  await r.clock.advance(10 * MIN);
  assert.equal(r.w.calls.resume.length, 0);
  assert.equal(r.run.state().phase, 'paused');
  assert.match(r.run.state().text, /not enough free graphics memory/);
  r.w.others = [];
  await r.clock.advance(3 * MIN);
  assert.equal(r.w.calls.resume.length, 1);
});

test('a job holding under 1 GB on the card is not paused for an outside program', async () => {
  const r = rig({ declared: true });
  r.w.jobMb = { 100: 500, 101: 400 };
  r.run.start();
  await r.clock.advance(5 * MIN);
  assert.equal(r.w.calls.suspend.length, 0);
  assert.equal(r.run.state().phase, 'running');
});

test('another queue job on the card is not an outside program', async () => {
  const r = rig({ queuePids: () => [900] });
  r.run.start();
  await r.clock.advance(3 * MIN);
  assert.equal(r.w.calls.suspend.length, 0);
});

// ---- the faults ---------------------------------------------------------------------

test('a child started between two listing rounds is paused too; a quiet third round ends it', async () => {
  const r = rig();
  r.w.onSuspend = (entries) => {
    if (entries.some((e) => e.pid === 100)) { r.w.job.push({ pid: 102, start: 1002 }); r.w.jobMb[102] = 10; }
  };
  r.run.start();
  await r.clock.advance(40 * S);
  assert.deepEqual(r.w.calls.suspend.map((c) => c.pids), [[100, 101], [102]]);
  assert.equal(r.run.state().suspended, 3);
  r.w.others = [];
  r.w.evict();
  await r.clock.advance(3 * MIN);
  assert.deepEqual(r.w.calls.resume[0].pids, [102, 101, 100]);
});

test('listing rounds stop after three even when new processes keep appearing', async () => {
  const r = rig();
  let n = 200;
  r.w.onSuspend = () => { r.w.job.push({ pid: n++, start: n }); };
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.w.calls.suspend.length, 3);
});

test('a partly failed pause: what was paused is resumed, the job goes on, the next try is 60 s later at the earliest', async () => {
  const r = rig();
  r.w.suspendResult = (e) => (e.pid === 101 ? 'failed' : 'suspended');
  r.run.start();
  await r.clock.advance(40 * S);
  const first = r.w.calls.suspend[0].at;
  assert.deepEqual(r.w.calls.suspend.map((c) => c.pids), [[100, 101]]);
  assert.deepEqual(r.w.calls.resume.map((c) => c.pids), [[100]]);
  assert.equal(r.run.state().phase, 'running');
  assert.equal(r.run.state().suspended, 0);
  assert.match(r.run.state().text, /could not be paused/);
  await r.clock.advance(50 * S); // 10 s to 50 s after: no new try
  assert.equal(r.w.calls.suspend.length, 1);
  r.w.suspendResult = null;
  await r.clock.advance(40 * S);
  assert.equal(r.w.calls.suspend.length, 2);
  assert.ok(r.w.calls.suspend[1].at - first >= 60 * S);
  assert.equal(r.run.state().phase, 'paused');
});

test('a suspend that gets no answer counts as a failed pause', async () => {
  const r = rig({ suspend: async () => null });
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.run.state().phase, 'running');
  assert.equal(r.run.state().suspended, 0);
});

test('a process already suspended by someone else is left alone: refused is not ours to resume', async () => {
  const r = rig();
  r.w.suspendResult = (e) => (e.pid === 101 ? 'refused' : 'suspended');
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.run.state().phase, 'paused');
  r.w.others = [];
  r.w.evict();
  await r.clock.advance(3 * MIN);
  assert.deepEqual(r.w.calls.resume.map((c) => c.pids), [[100]]);
});

test('a failed resume stays listed and is tried again at every reading, with the time counted as paused', async () => {
  const r = await pausedRig();
  r.w.evict();
  r.w.others = [];
  let fails = 2;
  r.w.resumeResult = (e) => (e.pid === 101 && fails-- > 0 ? 'no_rights' : 'resumed');
  await r.clock.advance(130 * S);
  assert.equal(r.w.calls.resume.length, 1);
  assert.deepEqual(r.w.calls.resume[0].pids, [101, 100]);
  assert.equal(r.run.state().phase, 'paused'); // still frozen, and the side file says so
  assert.equal(r.side().phase, 'paused');
  await r.clock.advance(10 * S);
  assert.deepEqual(r.w.calls.resume[1].pids, [101]);
  await r.clock.advance(10 * S);
  assert.deepEqual(r.w.calls.resume[2].pids, [101]);
  assert.equal(r.run.state().phase, 'running');
  assert.ok(r.run.state().pausedMs >= 150 * S);
  await r.clock.advance(60 * S);
  assert.equal(r.w.calls.resume.length, 3); // nothing left: no more tries
});

// ---- stop ----------------------------------------------------------------------------------

test('stop() while paused resumes the job and writes the end note', async () => {
  const r = await pausedRig();
  await r.run.stop();
  assert.equal(r.w.calls.resume.length, 1);
  assert.equal(r.w.suspended.size, 0);
  assert.equal(r.side().phase, 'running');
  assert.equal(r.clock.timers.length, 0);
  assert.equal(gpuRecord(r.dir, 'proj|python|train.py').needMb, 9000);
});

test('stop({ending}) on a paused job does not resume it', async () => {
  const r = await pausedRig();
  const st = await r.run.stop({ ending: true });
  assert.equal(r.w.calls.resume.length, 0);
  assert.equal(st.phase, 'paused');
  assert.equal(r.side().phase, 'paused');
});

test('stop() has no timer left, and a stopped run does nothing more', async () => {
  const r = rig();
  r.w.others = [];
  r.run.start();
  await r.clock.advance(35 * S);
  await r.run.stop();
  const n = r.w.calls.read.length;
  await r.clock.advance(5 * MIN);
  assert.equal(r.w.calls.read.length, n);
  await r.run.stop(); // twice is fine
});

test('stop() waits for a reading in progress, which then does nothing', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const r = rig();
  const inner = r.w.readCard;
  let calls = 0;
  r.run = createGpuRun({ ...r.base, readCard: async (a) => { calls += 1; await gate; return inner(a); } });
  r.run.start();
  await r.clock.advance(25 * S); // the first reading is stuck, and still inside its time limit: no second step starts meanwhile
  assert.equal(calls, 1);
  let done = false;
  const stopping = r.run.stop().then(() => { done = true; });
  await settle();
  assert.equal(done, false);
  release();
  await stopping;
  assert.equal(r.clock.timers.length, 0);
  assert.equal(r.w.calls.suspend.length, 0);
});

// ---- the end note ----------------------------------------------------------------------------

test('end note: written with the peak when the job is declared', async () => {
  const r = rig();
  r.w.others = [];
  r.run.start();
  await r.clock.advance(35 * S);
  await r.run.stop();
  assert.equal(gpuRecord(r.dir, 'proj|python|train.py').needMb, 9000);
});

test('end note: not written when nothing was read, even for a declared job', async () => {
  const r = rig({ readCard: async () => null });
  r.run.start();
  await r.clock.advance(2 * MIN);
  await r.run.stop();
  assert.equal(fs.existsSync(path.join(r.dir, GPU_JOBS_FILE)), false);
});

test('end note: an undeclared job that never used the card and is not on record leaves none', async () => {
  const r = rig({ declared: false });
  r.w.others = [];
  r.w.jobMb = { 100: 50, 101: 20 };
  r.run.start();
  await r.clock.advance(100 * S);
  await r.run.stop();
  assert.equal(fs.existsSync(path.join(r.dir, GPU_JOBS_FILE)), false);
});

test('end note: an undeclared job already on record is noted again, and one that used the card is noted', async () => {
  const r = rig({ declared: false });
  noteGpuRun(r.dir, 'proj|python|train.py', { memMb: 3000, at: 5_000_000 });
  r.w.others = [];
  r.w.jobMb = { 100: 50, 101: 20 };
  r.run.start();
  await r.clock.advance(100 * S);
  await r.run.stop();
  assert.equal(gpuRecord(r.dir, 'proj|python|train.py').runs, 2);

  const q = rig({ declared: false, onUndeclared: () => {} });
  q.w.others = [];
  q.w.jobMb = { 100: 1800, 101: 0 };
  q.run.start();
  await q.clock.advance(100 * S);
  await q.run.stop();
  assert.equal(gpuRecord(q.dir, 'proj|python|train.py').needMb, 1800);
});

// ---- errors ----------------------------------------------------------------------------------------

test('reading errors for an hour: nothing thrown, one log line, the job is never paused, no end note', async () => {
  const r = rig();
  r.w.readFails = true;
  r.run.start();
  await r.clock.advance(60 * MIN);
  assert.ok(r.w.calls.read.length > 300);
  assert.equal(r.w.calls.suspend.length, 0);
  assert.equal(r.run.state().phase, 'running');
  assert.equal(r.logs.filter((l) => /could not be read/.test(l)).length, 1);
  await r.run.stop();
  assert.equal(fs.existsSync(path.join(r.dir, GPU_JOBS_FILE)), false);
});

test('a paused job whose card cannot be read for 30 minutes is resumed', async () => {
  const r = await pausedRig();
  const pausedAt = r.clock.now();
  r.w.readFails = true;
  await r.clock.advance(29 * MIN);
  assert.equal(r.w.calls.resume.length, 0);
  await r.clock.advance(3 * MIN);
  assert.equal(r.w.calls.resume.length, 1);
  assert.ok(r.w.calls.resume[0].at - pausedAt <= 31 * MIN);
  assert.equal(r.run.state().phase, 'running');
});

test('nothing is thrown whatever the injected functions do', async () => {
  const boom = () => { throw new Error('boom'); };
  const r = rig({ readCard: boom, ownProcesses: boom, suspend: boom, resume: boom, freeRamMb: boom, log: boom, onUndeclared: boom, queuePids: boom });
  r.run.start();
  await r.clock.advance(5 * MIN);
  assert.equal(r.run.state().phase, 'running');
  await r.run.stop();
  const bad = createGpuRun({});
  bad.start();
  await bad.stop();
  assert.ok(bad.state());
});

test('a suspend that throws is a failed pause, and a resume that throws is tried again', async () => {
  const r = rig();
  r.w.suspendResult = (e) => (e.pid === 101 ? 'failed' : 'suspended');
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.run.state().suspended, 0);

  const q = rig();
  let thrown = 1;
  const rq = createGpuRun({ ...q.base, resume: async (entries) => { if (thrown-- > 0) throw new Error('boom'); return q.w.resume(entries); } });
  rq.start();
  await q.clock.advance(40 * S);
  q.w.others = [];
  q.w.evict();
  await q.clock.advance(130 * S);
  assert.equal(rq.state().phase, 'paused');
  await q.clock.advance(20 * S);
  assert.equal(rq.state().phase, 'running');
});

// ---- timers and the side file ---------------------------------------------------------------------------

test('only the timer for the next reading is unref\'d; the time limits keep the process alive', async () => {
  const r = rig();
  const seen = [];
  const set = r.clock.setTimer;
  const cfg = { firstMs: 15_000, fastMs: 7_000, slowMs: 60_000 }; // distinct from the 10 s and 20 s limits
  r.run = createGpuRun({ ...r.base, cfg, setTimer: (fn, ms) => { const h = set(fn, ms); seen.push({ h, ms }); return h; } });
  r.run.start();
  await r.clock.advance(60 * S);
  const next = seen.filter((x) => x.ms === 15_000 || x.ms === 7_000);
  const limits = seen.filter((x) => x.ms === 10_000 || x.ms === 20_000);
  assert.ok(next.length >= 3 && limits.length >= 3, `next ${next.length}, limits ${limits.length}`);
  assert.ok(next.every((x) => x.h.unrefd), 'the next-reading timer is unref\'d');
  assert.ok(limits.every((x) => !x.h.unrefd), 'a time limit keeps the process alive');
});

test('side file: the fields while running, paused and after the resume', async () => {
  const r = rig();
  r.run.start();
  await r.clock.advance(30 * S);
  let s = r.side();
  assert.deepEqual(Object.keys(s).sort(), ['at', 'entries', 'memMb', 'pausedMs', 'pausedSince', 'peakMb', 'phase', 'pid', 'program', 'text', 'undeclared', 'v']);
  assert.equal(s.v, 1);
  assert.equal(s.phase, 'running');
  assert.equal(s.pausedSince, null);
  assert.equal(s.pausedMs, 0);
  assert.equal(s.memMb, 9000);
  await r.clock.advance(10 * S);
  s = r.side();
  assert.equal(s.phase, 'paused');
  assert.equal(s.program, 'game');
  assert.match(s.text, /game is using the graphics card/);
  assert.equal(s.pausedSince, r.w.calls.suspend[0].at);
  assert.equal(s.peakMb, 9000);
  r.w.evict();
  r.w.others = [];
  await r.clock.advance(3 * MIN);
  s = r.side();
  assert.equal(s.phase, 'running');
  assert.equal(s.pausedSince, null);
  assert.ok(s.pausedMs >= 120 * S);
  assert.equal(s.peakMb, 9000);
  assert.equal(s.undeclared, false);
  assert.deepEqual(fs.readdirSync(r.dir).filter((f) => f.endsWith('.tmp')), []);
});

test('side file: written on a change, and otherwise at most once a minute', async () => {
  const r = rig();
  r.w.others = [];
  r.run.start();
  await r.clock.advance(20 * S);
  const first = r.side().at;
  await r.clock.advance(30 * S); // readings at 30, 40, 50 s: nothing changed
  assert.equal(r.side().at, first);
  await r.clock.advance(40 * S); // more than a minute after the first write
  assert.ok(r.side().at > first);
  const second = r.side().at;
  r.w.others = [{ pid: 900, name: 'game.exe', start: 5, memMb: 9000, usePct: 80 }];
  await r.clock.advance(20 * S); // the program shows up: a change is written at once
  assert.ok(r.side().at > second);
  assert.equal(r.side().program, 'game');
});

test('side file: a folder that cannot be written is logged once and does not hurt the job', async () => {
  const dir = tmp();
  const blocker = path.join(dir, 'file');
  fs.writeFileSync(blocker, 'x');
  const r = rig({ dir: path.join(blocker, 'sub') });
  r.w.others = [];
  r.run.start();
  await r.clock.advance(2 * MIN);
  assert.equal(r.logs.filter((l) => /side file/.test(l)).length, 1);
  await r.run.stop();
});

// ---- time limits, unanswered contacts, new processes, thaw, several resume helpers (review fixes) ------------------------

const hang = () => new Promise(() => {});
// A run built from the rig with some of its contacts replaced, started and run to the third reading.
async function custom(over, ms = 40 * S) {
  const r = rig();
  r.run = createGpuRun({ ...r.base, ...(typeof over === 'function' ? over(r) : over) });
  r.run.start();
  await r.clock.advance(ms);
  return r;
}

test('time limit: a card reading that never answers counts as failed after 10 s, and the next reading runs', async () => {
  let calls = 0;
  const r = await custom({ readCard: () => { calls += 1; return hang(); } }, 65 * S);
  assert.ok(calls >= 3, `readings tried: ${calls}`); // 20 s, 40 s, 60 s
  assert.ok(r.logs.some((l) => /no answer within 10 s/.test(l)));
  assert.equal(r.run.state().phase, 'running');
});

test('time limit: a process list, a queue list and a RAM reading that never answer do not stop the readings', async () => {
  const r = await custom({ ownProcesses: hang, queuePids: hang, freeRamMb: hang }, 3 * MIN);
  assert.ok(r.run.state().readings >= 3, `readings: ${r.run.state().readings}`);
  const q = await custom({ queuePids: hang, freeRamMb: hang }, 3 * MIN);
  assert.ok(q.run.state().readings >= 3, `readings: ${q.run.state().readings}`);
});

test('time limit: stop() returns even when the resume never answers, and says how many are still frozen', async () => {
  const r = await custom({ resume: hang });
  assert.equal(r.run.state().phase, 'paused');
  let done = false;
  const stopping = r.run.stop().then((st) => { done = true; return st; });
  await settle(); // let stop() set its first limit
  await r.clock.advance(60 * S); // two tries of 20 s each
  assert.equal(done, true);
  assert.equal((await stopping).suspended, 2);
});

test('time limit: stop() returns when the card reading in progress never answers', async () => {
  const r = await custom({ readCard: hang }, 25 * S);
  let done = false;
  const stopping = r.run.stop().then(() => { done = true; });
  await r.clock.advance(15 * S);
  assert.equal(done, true);
  await stopping;
});

test('a suspend with no answer in time: every entry counts as possibly frozen and is resumed; a late "suspended" is resumed too', async () => {
  const r = await custom((x) => ({
    suspend: (entries) => new Promise((res) => { x.clock.setTimer(() => res(x.w.suspend(entries)), 30 * S); }),
  }), 41 * S);
  r.w.others = []; // the game leaves, so no second pause starts
  await r.clock.advance(19 * S + 1000); // 60 s: the limit of 20 s has passed
  assert.deepEqual(r.w.calls.resume[0].pids, [101, 100]);
  assert.equal(r.run.state().phase, 'running');
  await r.clock.advance(3 * MIN); // the late answer at 70 s froze both after that resume
  assert.equal(r.w.suspended.size, 0);
  assert.equal(r.run.state().suspended, 0);
  assert.ok(r.w.calls.resume.length >= 2);
});

test('a pause that suspended nothing (all gone) is a failed pause, not a paused job', async () => {
  const r = rig();
  r.w.suspendResult = () => 'gone';
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.w.calls.suspend.length, 1);
  assert.equal(r.run.state().phase, 'running');
  assert.equal(r.run.state().suspended, 0);
  assert.match(r.run.state().text, /could not be paused/);
  await r.clock.advance(40 * S);
  assert.equal(r.w.calls.suspend.length, 1, 'the next try is 60 s away');
});

test('a pause that finds an empty list is a failed pause, not a paused job', async () => {
  let lastReads = -1;
  let n = 0;
  const r = await custom((x) => ({
    ownProcesses: async () => { // the third reading lists the job, and the pause then finds nobody left
      const reads = x.w.calls.read.length;
      if (reads !== lastReads) { lastReads = reads; n = 0; }
      n += 1;
      return reads >= 3 && n >= 2 ? [...x.w.wrapper] : [...x.w.job, ...x.w.wrapper];
    },
  }));
  assert.equal(r.w.calls.suspend.length, 0);
  assert.equal(r.run.state().phase, 'running');
  assert.match(r.run.state().text, /could not be paused/);
});

test('while paused, a process new since the pause is suspended too at the next reading, once', async () => {
  const r = await pausedRig();
  r.w.job.push({ pid: 102, start: 1002 });
  r.w.jobMb[102] = 300;
  await r.clock.advance(10 * S);
  assert.deepEqual(r.w.calls.suspend.at(-1).pids, [102]);
  assert.equal(r.run.state().suspended, 3);
  assert.equal(r.run.state().phase, 'paused');
  const n = r.w.calls.suspend.length;
  await r.clock.advance(20 * S);
  assert.equal(r.w.calls.suspend.length, n);
});

test('while paused, a new process that cannot be suspended leaves the job paused as it is and is tried again', async () => {
  const r = await pausedRig();
  r.w.job.push({ pid: 103, start: 1003 });
  r.w.suspendResult = (e) => (e.pid === 103 ? 'failed' : 'suspended');
  const n = r.w.calls.suspend.length;
  await r.clock.advance(30 * S);
  assert.equal(r.w.calls.suspend.length, n + 3);
  assert.deepEqual(r.w.calls.suspend.at(-1).pids, [103]);
  assert.equal(r.w.calls.resume.length, 0);
  assert.equal(r.run.state().phase, 'paused');
  assert.equal(r.run.state().suspended, 2);
  r.w.suspendResult = null;
  await r.clock.advance(10 * S);
  assert.equal(r.run.state().suspended, 3);
});

test('while paused, a new process whose suspend gets no answer is resumed alone; the rest stay paused', async () => {
  const r = rig();
  let silent = false;
  r.run = createGpuRun({ ...r.base, suspend: (e) => (silent ? Promise.resolve(null) : r.w.suspend(e)) });
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.run.state().phase, 'paused');
  silent = true;
  r.w.job.push({ pid: 104, start: 1004 });
  await r.clock.advance(10 * S);
  assert.deepEqual(r.w.calls.resume.at(-1).pids, [104]);
  assert.equal(r.run.state().phase, 'paused');
  assert.equal(r.run.state().suspended, 2);
  assert.deepEqual([...r.w.suspended].sort(), [100, 101]);
});

test('thaw(): resumes what is still frozen after stop({ending}), more than once, and says how many are left', async () => {
  const r = await pausedRig();
  await r.run.stop({ ending: true });
  assert.equal(r.run.state().suspended, 2);
  const a = await r.run.thaw();
  assert.deepEqual(a, { frozen: 0, resumed: 2 });
  assert.equal(r.w.suspended.size, 0);
  assert.equal(r.side().phase, 'running');
  assert.deepEqual(await r.run.thaw(), { frozen: 0, resumed: 0 });
});

test('thaw(): a resume that fails or never answers leaves them counted as frozen, and a later thaw finishes', async () => {
  const r = await pausedRig();
  await r.run.stop({ ending: true });
  r.w.resumeResult = () => 'failed';
  assert.deepEqual(await r.run.thaw(), { frozen: 2, resumed: 0 });
  r.w.resumeResult = null;
  assert.deepEqual(await r.run.thaw(), { frozen: 0, resumed: 2 });

  const h = await custom({ resume: hang });
  await h.run.stop({ ending: true });
  let out = null;
  const waiting = h.run.thaw().then((x) => { out = x; });
  await settle();
  await h.clock.advance(25 * S);
  await waiting;
  assert.deepEqual(out, { frozen: 2, resumed: 0 });
});

test('thaw(): never throws, whatever the resume does, and works on a run that never paused', async () => {
  const r = await custom({ resume: () => { throw new Error('boom'); } });
  await r.run.stop({ ending: true });
  assert.equal((await r.run.thaw()).frozen, 2);
  const q = createGpuRun({});
  assert.deepEqual(await q.thaw(), { frozen: 0, resumed: 0 });
  const idle = rig();
  assert.deepEqual(await idle.run.thaw(), { frozen: 0, resumed: 0 });
});

test('resume as a list: the next function gets what the one before did not answer for or failed on', async () => {
  const first = [];
  const second = [];
  const r = await custom((x) => ({
    resume: [
      async (entries) => { first.push(entries.map((e) => e.pid)); return first.length === 1 ? null : entries.map((e) => ({ pid: e.pid, result: e.pid === 100 ? 'failed' : 'resumed' })); },
      async (entries) => { second.push(entries.map((e) => e.pid)); return x.w.resume(entries); },
    ],
  }));
  r.w.others = [];
  r.w.evict();
  await r.clock.advance(3 * MIN);
  assert.equal(r.run.state().phase, 'running');
  assert.deepEqual(first[0], [101, 100]);
  assert.deepEqual(second[0], [101, 100], 'no answer: all go on to the next');
  assert.equal(r.w.suspended.size, 0);

  const a = [];
  const b = [];
  const q = await custom((x) => ({
    resume: [
      async (entries) => { a.push(entries.map((e) => e.pid)); return entries.map((e) => ({ pid: e.pid, result: e.pid === 100 ? 'failed' : 'resumed' })); },
      async (entries) => { b.push(entries.map((e) => e.pid)); return x.w.resume(entries); },
    ],
  }));
  q.w.others = [];
  q.w.evict();
  await q.clock.advance(3 * MIN);
  assert.deepEqual(a[0], [101, 100]);
  assert.deepEqual(b[0], [100], 'only the failed one goes on');
  assert.equal(q.run.state().phase, 'running');
});

test('resume as a list: a first function that hangs costs 20 s and the second still runs', async () => {
  const seen = [];
  const r = await custom((x) => ({ resume: [hang, async (e) => { seen.push(e.length); return x.w.resume(e); }] }));
  const stopping = r.run.stop();
  await settle();
  await r.clock.advance(25 * S);
  const st = await stopping;
  assert.deepEqual(seen, [2]);
  assert.equal(st.suspended, 0);
});

test('stop() during a reading in progress: no pause, no top-up and no further contact except the resume', async () => {
  const r = rig();
  let hold = false;
  let release = null;
  r.run = createGpuRun({ ...r.base, readCard: (a) => (hold ? new Promise((res) => { release = () => res(r.w.readCard(a)); }) : r.w.readCard(a)) });
  r.run.start();
  await r.clock.advance(40 * S);
  assert.equal(r.run.state().phase, 'paused');
  hold = true;
  await r.clock.advance(10 * S); // the reading at 50 s is in progress
  r.w.job.push({ pid: 102, start: 1002 }); // a process new since the pause
  r.w.jobMb[102] = 100;
  const suspends = r.w.calls.suspend.length;
  const lists = r.w.calls.list;
  const stopping = r.run.stop();
  await settle();
  release();
  await settle();
  await r.clock.advance(5 * S);
  const st = await stopping;
  assert.equal(r.w.calls.suspend.length, suspends, 'no further suspend');
  assert.equal(r.w.calls.list, lists, 'no job listing after the stop');
  assert.equal(st.suspended, 0);
  assert.equal(r.w.suspended.size, 0, 'what was frozen is resumed');
});
