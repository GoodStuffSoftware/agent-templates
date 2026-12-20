// The pause controller wired into the run command (scripts/lib/gpu-wire.mjs, used by runUnderQueue in scripts/resource-queue.mjs):
// a running job that uses the graphics card gives way to a program outside the queue and always goes on afterwards.
// Everything goes through runUnderQueue itself. Fake world (a pretend card, a pretend suspend and resume, a fake clock for the
// controller, a fake child and a fake helper), plus one live Windows test with a harmless counter script and a pretend card reading.
// No real graphics card is read or loaded. The live test suspends only the counter script it started.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { runUnderQueue } from '../scripts/resource-queue.mjs';
import { sideFile } from '../scripts/lib/gpu-run.mjs';
import { UNDECLARED_TEXT } from '../scripts/lib/gpu-wire.mjs';
import { parseReading } from '../scripts/lib/gpu-card.mjs';
import { cancelFile } from '../scripts/lib/run-control.mjs';
import { ensureHelper, snapOnce } from '../scripts/lib/win-proc.mjs';

const S = 1000;
const MB = 1024 * 1024;
const ID = 'abc123';
const OTHER_ID = 'def456';
const BORN = Date.now() - 3_600_000; // process start times of the fake table: built at run time
const settle = async (n = 25) => { for (let i = 0; i < n; i += 1) await new Promise((r) => { setImmediate(r); }); };
const REQ = (gpu = true) => ({ box: 1, resources: gpu ? { gpu: 1 } : {}, ramMb: 0, limits: {}, monitored: true, reapTree: true, probe: {} });
const row = (pid, ppid, name, cmd = name) => ({ pid, ppid, name, exe: '', cmd, creationTime: BORN + pid, memMb: 10, cpuMs: 1, ioBytes: 0 });

async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => { setTimeout(r, 5); });
  }
}

// A fake clock with timers for the controller. advance() runs the timers that fall due, in order, and lets the work after each finish.
function makeClock(start = 1_000_000) {
  let t = start;
  const timers = [];
  return {
    now: () => t,
    setTimer(fn, ms) { const h = { at: t + ms, fn, unref() {} }; timers.push(h); return h; },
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
}

/**
 * One fake run. The job is three processes by default (a shell, a worker, a database the clean-up of a cancel spares). `opts.members`
 * and `opts.rows` change the job object's list and the process table. Returns the world, the pieces to look at and `go()`.
 */
function rig(opts = {}) {
  const clock = makeClock();
  const dir = mkdtempSync(join(tmpdir(), 'rq-gpu-run-'));
  const w = {
    dir, clock, events: [], lines: [], suspends: [], resumes: [], gone: new Set(), suspended: new Set(), recorded: [], readings: 0,
    others: [{ pid: 900, name: 'game.exe', start: 5, memMb: 9000, usePct: 80 }],
    jobMb: { 100: 6000, 101: 3000, 102: 100 },
    rows: opts.rows ?? [row(100, 1, 'cmd.exe'), row(101, 100, 'node.exe'), row(102, 100, 'postgres.exe')],
    members: opts.members ?? [100, 101, 102],
    gate: null, // a promise the pretend resume waits for, when set
    ticks: new Map(), lastAt: null, prev: null,
  };
  const live = () => w.rows.filter((r) => !w.gone.has(r.pid));
  const raw = () => {
    const t = clock.now();
    const dt = w.lastAt === null ? 0 : t - w.lastAt;
    w.lastAt = t;
    const procs = []; let used = 1000;
    for (const pid of Object.keys(w.jobMb).map(Number)) {
      if (w.gone.has(pid)) continue;
      used += w.jobMb[pid]; procs.push({ p: pid, n: 'job.exe', s: BORN + pid, m: w.jobMb[pid] * MB, e: { '3d': 0 } });
    }
    for (const o of w.others) {
      used += o.memMb;
      const next = (w.ticks.get(o.pid) ?? 0) + Math.round((o.usePct / 100) * dt * 10_000);
      w.ticks.set(o.pid, next);
      procs.push({ p: o.pid, n: o.name, s: o.start, m: o.memMb * MB, e: { '3d': next } });
    }
    return { card: true, t, total: (w.totalMb ?? 16384) * MB, used: used * MB, procs };
  };
  w.gpu = {
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, freeRamMb: () => 40_000,
    readCard: async () => { w.readings += 1; const cur = parseReading(raw(), clock.now()); const s = { cur, prev: w.prev }; w.prev = cur; return s; },
    table: async () => live().map((r) => ({ ...r })),
    jobPids: async () => w.members.filter((p) => !w.gone.has(p)),
    suspend: async (entries) => {
      w.suspends.push(entries.map((e) => e.pid)); w.events.push('suspend');
      return entries.map((e) => { w.suspended.add(e.pid); return { pid: e.pid, result: 'suspended' }; });
    },
    resume: async (entries) => {
      w.events.push('resume'); w.resumes.push(entries.map((e) => e.pid));
      if (w.gate) await w.gate;
      return entries.map((e) => { if (w.gone.has(e.pid)) return { pid: e.pid, result: 'gone' }; w.suspended.delete(e.pid); return { pid: e.pid, result: 'resumed' }; });
    },
    ...(opts.gpu ?? {}),
  };
  w.child = new EventEmitter();
  w.child.pid = 5;
  w.child.kill = (sig) => { w.events.push(`kill ${sig}`); for (const p of w.members) { w.gone.add(p); w.suspended.delete(p); } setImmediate(() => w.child.emit('exit', null, sig)); };
  w.helper = {
    pid: 60, snap: async () => live().map((r) => ({ ...r })), ports: async () => [], close() { w.events.push('close'); },
    jobCreate: async () => ({ ok: true, q: { cpuMs: 0, total: 1, active: 1, pids: w.members } }),
    jobQuery: async () => ({ ok: true, cpuMs: 0, total: 1, active: 1, pids: w.members.filter((p) => !w.gone.has(p)) }),
    jobRate: async () => ({ ok: true }),
  };
  writeFileSync(join(dir, `lease-${ID}.json`), JSON.stringify({ startedAt: Date.now() - 60_000, label: 'gpu job' }));
  w.lease = {
    id: ID, dir, file: join(dir, `lease-${ID}.json`), trackable: false, bound: false, off: false, cleared: false, released: false, track() {},
    release() { w.events.push('release'); if (opts.releaseThrows && !w.thrown) { w.thrown = true; throw new Error('the release broke'); } this.released = true; },
    checkCleared() { return this.cleared; }, recordActivity(at, activeAt) { w.recorded.push({ at, activeAt }); },
  };
  const ctlTimers = [];
  w.ctlTimers = ctlTimers;
  w.side = () => { try { return JSON.parse(readFileSync(sideFile(dir, ID), 'utf8')); } catch { return null; } };
  w.go = (more = {}) => {
    let spawned; const spawnedP = new Promise((r) => { spawned = r; });
    const io = {
      env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '' }, err: (l) => w.lines.push(l), platform: 'win32', rules: { cpu: {}, rules: [{ id: 'idle', sampleMs: 60_000 }] },
      startHelper: () => w.helper, probeMs: 60_000, leaseTmp: { on: false }, acquire: async () => w.lease,
      spawn: () => { spawned(); return w.child; }, ledger: { reap: { policy: 'off' } },
      controlSnapshot: async () => live().map((r) => ({ ...r })),
      endProcesses: async (list) => list.map((e) => { w.events.push(`end ${e.pid}`); w.gone.add(e.pid); w.suspended.delete(e.pid); return { pid: e.pid, result: 'ended' }; }),
      controlExit: () => {}, controlLog: () => {},
      controlTimers: { setTimer: (fn) => { const h = { fn }; ctlTimers.push(h); return h; }, clearTimer: (h) => { const i = ctlTimers.indexOf(h); if (i >= 0) ctlTimers.splice(i, 1); } },
      gpu: w.gpu, ...more,
    };
    w.run = runUnderQueue({ request: opts.request ?? REQ(true), label: 'gpu job', cmd: ['x'], gpuKey: 'proj|python|train.py', gpuMemMb: 9000 }, io);
    return spawnedP;
  };
  w.done = () => rmSync(dir, { recursive: true, force: true });
  w.sideLeft = () => existsSync(sideFile(dir, ID)) || readdirSync(dir).some((n) => n.startsWith(`lease-${ID}.gpu`));
  return w;
}

const PAUSE_LINE = /resource-queue: gpu run: game is using the graphics card, so the job is paused/;
const RESUME_LINE = /resource-queue: gpu run: game has stopped using the graphics card, so the job goes on/;
// The game runs from the start: the job is paused at the third reading (20, 30 and 40 s after the start).
const pauseIt = async (w) => { await w.clock.advance(40 * S); await until(() => w.suspended.size > 0, 'the job to be paused'); };

// ---------------------------------------------------------------- an ordinary job

test('a job that never meets an outside program: same lines and exit code as with the pausing off, nothing suspended, no delay at the end', async () => {
  const off = rig(); const on = rig();
  try {
    off.others = []; on.others = [];
    await off.go({ gpu: { off: true } }); await on.go();
    await on.clock.advance(70 * S);
    assert.ok(on.readings > 0, 'positive control: the card was read');
    assert.equal(off.readings, 0, 'with the pausing off nothing reads the card');
    off.child.emit('exit', 7, null);
    const t0 = Date.now();
    on.child.emit('exit', 7, null);
    assert.equal(await on.run, 7);
    assert.ok(Date.now() - t0 < 3000, 'no wait at the end');
    assert.equal(await off.run, 7);
    assert.deepEqual(on.lines, off.lines, 'same lines on stderr');
    assert.deepEqual(on.suspends, []);
    assert.equal(on.sideLeft(), false, 'the side file is gone');
  } finally { off.done(); on.done(); }
});

test('the controller is not made off Windows, for a nested run, or for a lease bound to a pid', async () => {
  for (const [what, more, mod] of [['linux', { platform: 'linux' }, null], ['bound', {}, (w) => { w.lease.bound = true; }]]) {
    const w = rig(); w.others = [];
    try {
      mod?.(w);
      await w.go(more);
      await w.clock.advance(70 * S);
      assert.equal(w.readings, 0, what);
      w.child.emit('exit', 0, null);
      await w.run;
    } finally { w.done(); }
  }
});

// ---------------------------------------------------------------- pause, resume, exit code

test('paused for an outside program, one line on stderr; resumed when it is gone, one line; the job exits with its own code', async () => {
  const w = rig();
  try {
    await w.go();
    await pauseIt(w);
    assert.deepEqual(w.suspends.at(0)?.slice().sort(), [100, 101, 102]);
    assert.equal(w.lines.filter((l) => PAUSE_LINE.test(l)).length, 1, `one pause line: ${w.lines.join(' | ')}`);
    assert.deepEqual(w.side().entries.map((e) => e.pid).sort(), [100, 101, 102], 'the side file names what is frozen');
    assert.equal(w.side().phase, 'paused'); assert.equal(w.side().pid, process.pid);
    w.others = [];
    await w.clock.advance(200 * S);
    await until(() => w.suspended.size === 0, 'the job to go on');
    assert.equal(w.lines.filter((l) => RESUME_LINE.test(l)).length, 1, `one resume line: ${w.lines.join(' | ')}`);
    w.child.emit('exit', 3, null);
    assert.equal(await w.run, 3, 'the job exit code, unchanged');
    assert.equal(w.suspended.size, 0);
    assert.equal(w.sideLeft(), false);
  } finally { w.done(); }
});

test('the controller gets the free RAM from the machine by default: a pause that moves the job into RAM says the PC is short of memory', async () => {
  const note = /short of memory/;
  const huge = { jobMb: { 100: 4_000_000, 101: 4_000_000, 102: 100 } }; // far more than any machine has free; the pretend card is made large enough to hold it
  const dflt = rig(); const given = rig();
  try {
    Object.assign(dflt, { jobMb: huge.jobMb, totalMb: 20_000_000 }); Object.assign(given, { jobMb: huge.jobMb, totalMb: 20_000_000 });
    delete dflt.gpu.freeRamMb; // the default: the machine's free RAM
    given.gpu.freeRamMb = () => 1e12; // a figure that says there is plenty
    await dflt.go(); await given.go();
    await pauseIt(dflt); await pauseIt(given);
    assert.ok(dflt.lines.some((l) => PAUSE_LINE.test(l) && note.test(l)), `default: ${dflt.lines.join(' | ')}`);
    assert.ok(given.lines.some((l) => PAUSE_LINE.test(l)) && !given.lines.some((l) => note.test(l)), 'with plenty of RAM the note is absent');
    for (const x of [dflt, given]) { x.child.emit('exit', 0, null); await x.run; }
  } finally { dflt.done(); given.done(); }
});

// ---------------------------------------------------------------- cancel, signals, errors while paused

test('cancel while paused: the job is ended and not started again to be ended; the program the clean-up spares is resumed after', async () => {
  const w = rig();
  try {
    await w.go();
    await pauseIt(w);
    writeFileSync(cancelFile(w.dir, ID), JSON.stringify({ at: Date.now(), by: 'operator' }));
    w.ctlTimers.shift().fn();
    await until(() => w.gone.has(100) && w.gone.has(101), 'the shell and the worker to be ended');
    assert.equal(w.gone.has(102), false, 'the database is spared');
    await w.clock.advance(30 * S); // a reading after the cancel: the controller makes no further contact
    assert.deepEqual(w.resumes, [], 'nothing was resumed before the job is gone');
    assert.ok(w.suspended.has(102), 'the spared database is still frozen here');
    w.child.emit('exit', 1, null);
    await w.run;
    const firstResume = w.events.indexOf('resume');
    assert.ok(firstResume > w.events.indexOf('end 101'), `the resume came after the ends: ${w.events.join(',')}`);
    assert.equal(w.suspended.size, 0, 'the spared program is not left frozen');
    assert.ok(w.resumes.flat().includes(102));
    assert.ok(w.events.indexOf('resume') < w.events.indexOf('release'), 'resumed before the lease went');
    assert.equal(w.sideLeft(), false);
  } finally { w.done(); }
});

test('Ctrl-C while paused: the signal ends the job, nothing is started again to be ended, nothing is left frozen', async () => {
  const handlers = new Map();
  const realOn = process.on; const realOff = process.off;
  process.on = function on(sig, fn) { if (['SIGINT', 'SIGTERM', 'SIGHUP'].includes(sig)) { handlers.set(sig, [...(handlers.get(sig) ?? []), fn]); return process; } return realOn.call(process, sig, fn); };
  process.off = function off(sig, fn) { if (handlers.has(sig)) { handlers.set(sig, handlers.get(sig).filter((f) => f !== fn)); return process; } return realOff.call(process, sig, fn); };
  const w = rig();
  try {
    await w.go();
    await pauseIt(w);
    assert.ok((handlers.get('SIGINT') ?? []).length > 0, 'the wrapper listens for the signal');
    for (const f of handlers.get('SIGINT')) f();
    assert.equal(await w.run, 130);
    assert.equal(w.suspended.size, 0, 'nothing left frozen');
    assert.ok(w.events.indexOf('kill SIGINT') < (w.events.indexOf('resume') === -1 ? Infinity : w.events.indexOf('resume')), 'the job was ended before any resume');
    assert.equal(w.sideLeft(), false);
  } finally { process.on = realOn; process.off = realOff; w.done(); }
});

test('the wrapper error path while paused: the error goes on, the exit code is not touched, nothing is left frozen', async () => {
  const w = rig({ releaseThrows: true });
  try {
    await w.go();
    await pauseIt(w);
    w.child.emit('exit', 4, null);
    await assert.rejects(w.run, /the release broke/);
    assert.equal(w.suspended.size, 0, 'nothing left frozen');
    assert.equal(w.sideLeft(), false);
  } finally { w.done(); }
});

test('a lease taken away while paused: the job goes on at the next reading', async () => {
  const w = rig();
  try {
    await w.go();
    await pauseIt(w);
    w.lease.cleared = true;
    await w.clock.advance(15 * S);
    await until(() => w.suspended.size === 0, 'the job to go on');
    assert.ok(w.resumes.length >= 1);
    const readingsThen = w.readings;
    await w.clock.advance(60 * S);
    assert.equal(w.readings, readingsThen, 'no further contact with the card');
    w.child.emit('exit', 0, null);
    assert.equal(await w.run, 0);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- who is frozen

test('this wrapper, a nested queue wrapper, another job\'s wrapper from the ledger and the native helpers are never in the suspend list', async () => {
  const members = [100, 101, 200, 50, 51, 300, process.pid, 60];
  const rows = [
    row(100, 1, 'cmd.exe'), row(101, 100, 'node.exe'),
    row(200, 100, 'node.exe', 'node C:\\x\\resource-queue.mjs run --label inner -- build'), // a job that runs the queue itself
    row(50, 100, 'ac-proc.exe'), row(51, 50, 'conhost.exe'), // a native helper and its console host
    row(300, 1, 'node.exe', 'node something'), // a wrapper known only from the ledger
    row(process.pid, 1, 'node.exe'), row(60, 1, 'ac-proc.exe'),
  ];
  const w = rig({ members, rows });
  try {
    w.jobMb = { 100: 6000, 101: 3000 };
    writeFileSync(join(w.dir, `lease-${OTHER_ID}.json`), JSON.stringify({ pid: 300 }));
    await w.go();
    await pauseIt(w);
    assert.deepEqual(w.suspends.flat().sort(), [100, 101], `suspended: ${JSON.stringify(w.suspends)}`);
    w.child.emit('exit', 0, null);
    await w.run;
  } finally { w.done(); }
});

// ---------------------------------------------------------------- activity, the undeclared line

test('the paused job\'s activity mark moves on; a running idle job\'s does not', async () => {
  const w = rig(); const q = rig(); q.others = [];
  const probe = () => ({ at: Date.now(), active: false, ev: {} });
  try {
    await w.go({ probe, probeMs: 10 }); await q.go({ probe, probeMs: 10 });
    await until(() => w.recorded.length >= 2 && q.recorded.length >= 2, 'the first activity records');
    const firstQ = q.recorded[0].activeAt;
    assert.ok(q.recorded.every((r) => r.activeAt === firstQ), 'an idle job: the mark stays');
    assert.ok(w.recorded.every((r) => r.activeAt === w.recorded[0].activeAt), 'before the pause the mark stays');
    await pauseIt(w);
    const n = w.recorded.length;
    await until(() => w.recorded.length >= n + 2, 'records while paused');
    assert.ok(w.recorded.slice(n).every((r) => r.activeAt === r.at), 'paused: the mark is the time of the reading');
    assert.ok(w.recorded.at(-1).activeAt > w.recorded[0].activeAt);
    for (const x of [w, q]) { x.child.emit('exit', 0, null); await x.run; }
  } finally { w.done(); q.done(); }
});

test('a job that uses the card without the slot gets one plain line, once; a job with the slot gets none', async () => {
  const u = rig({ request: REQ(false) }); const d = rig();
  try {
    u.others = []; d.others = [];
    await u.go(); await d.go();
    await u.clock.advance(120 * S); await d.clock.advance(120 * S);
    assert.deepEqual(u.lines.filter((l) => l === UNDECLARED_TEXT), [UNDECLARED_TEXT], 'once, after many readings');
    assert.match(UNDECLARED_TEXT, /gpu slot/);
    assert.equal(d.lines.filter((l) => /gpu slot/.test(l)).length, 0);
    for (const x of [u, d]) { x.child.emit('exit', 0, null); await x.run; }
  } finally { u.done(); d.done(); }
});

// ---------------------------------------------------------------- the order at the end

test('stop() resumes before the lease is released and before the helper closes', async () => {
  const w = rig();
  try {
    await w.go();
    await pauseIt(w);
    w.child.emit('exit', 0, null);
    await w.run;
    const at = (e) => w.events.indexOf(e);
    assert.ok(at('resume') > -1 && at('resume') < at('release') && at('release') < at('close'), w.events.join(','));
  } finally { w.done(); }
});

test('the controller stopped itself earlier (lease gone), and the end still waits for a resume in progress before release and close; the second stop adds no contact', async () => {
  const w = rig();
  try {
    let open; w.gate = new Promise((r) => { open = r; });
    await w.go();
    await pauseIt(w);
    w.lease.cleared = true;
    await w.clock.advance(15 * S); // the reading finds the lease gone: the first stop starts its resume, which waits for the gate
    await until(() => w.resumes.length === 1, 'the first resume to start');
    w.child.emit('exit', 0, null);
    await settle();
    assert.equal(w.events.includes('close'), false, 'the helper stays open while the resume is in progress');
    assert.equal(w.events.includes('release'), false, 'the lease stays while the resume is in progress');
    w.events.push('gate opens'); open();
    assert.equal(await w.run, 0);
    const at = (e) => w.events.indexOf(e);
    assert.ok(at('gate opens') < at('release') && at('release') < at('close'), w.events.join(','));
    assert.equal(w.suspended.size, 0);
    assert.equal(w.resumes.length, 1, 'no second resume: nothing was left to resume');
  } finally { w.done(); }
});

test('the side file is kept while something is still frozen, and removed when nothing is', async () => {
  const stuck = rig({ gpu: {} });
  try {
    stuck.gpu.resume = async (entries) => { stuck.events.push('resume'); return entries.map((e) => ({ pid: e.pid, result: 'failed' })); }; // it cannot be resumed
    await stuck.go();
    await pauseIt(stuck);
    stuck.child.emit('exit', 0, null);
    await stuck.run;
    assert.ok(stuck.side(), 'the file is the only record of who is frozen');
    assert.equal(stuck.side().entries.length, 3);
  } finally { stuck.done(); }
});

// ---------------------------------------------------------------- live (Windows): a counter script, a pretend card, real suspend and resume

const HELPER = process.platform === 'win32' ? ensureHelper({ env: process.env }) : null;

test('live: a counter script run by the queue stands still while an outside program is on the pretend card, goes on after, and ends with its own exit code', { skip: HELPER ? false : 'needs Windows and the compiled native helper' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-gpu-live-'));
  const counter = join(dir, 'count.txt'); const stopFile = join(dir, 'stop.txt'); const script = join(dir, 'count.cjs');
  writeFileSync(script, [
    "const fs = require('fs');",
    'let n = 0; const born = Date.now();',
    'setInterval(() => {',
    '  n += 1; fs.writeFileSync(process.argv[2], String(n));',
    '  if (fs.existsSync(process.argv[3]) || Date.now() - born > 90000) process.exit(5);',
    '}, 50);',
  ].join(' '));
  const count = () => { try { return Number(readFileSync(counter, 'utf8')) || 0; } catch { return 0; } };
  writeFileSync(join(dir, `lease-${ID}.json`), JSON.stringify({ startedAt: Date.now() - 60_000, label: 'live gpu job' }));
  const lines = []; let kidPid = 0; let outside = true; let ticks = 0; let last = Date.now(); let prev = null; let kidStart = 0;
  const lease = { id: ID, dir, file: join(dir, `lease-${ID}.json`), trackable: false, bound: false, off: false, released: false, track() {}, release() { this.released = true; }, checkCleared: () => false, recordActivity() {} };
  const pace = { firstMs: 100, fastMs: 100, slowMs: 100, quietMs: 600, minGapMs: 50, maxSpanMs: 600_000, maxAgeMs: 0, retryPauseMs: 100 };
  let run = null; let finished = false;
  try {
    run = runUnderQueue({ request: REQ(true), label: 'live gpu job', cmd: [process.execPath, script, counter, stopFile], gpuKey: 'proj|python|train.py', gpuMemMb: 3000 }, {
      env: { RESOURCE_QUEUE: '', CI_LOCAL_LOCK: '', USERPROFILE: process.env.USERPROFILE }, err: (l) => lines.push(l), leaseTmp: { on: false }, acquire: async () => lease,
      rules: { cpu: { jobTree: false }, rules: [{ id: 'idle', sampleMs: 60_000 }] }, probeMs: 60_000, ledger: { reap: { policy: 'off' } },
      spawn: (file, args, o) => { const c = spawn(file, args, { ...o, stdio: 'ignore', windowsHide: true }); kidPid = c.pid; return c; },
      gpu: {
        cfg: pace,
        jobPids: async () => (kidPid ? [kidPid] : null), // only the counter script is ever named
        readCard: async () => {
          const t0 = Date.now();
          if (outside) ticks += Math.round((t0 - last) * 10_000);
          last = t0;
          if (!kidStart) kidStart = snapOnce()?.find((r) => r.pid === kidPid)?.creationTime ?? 0;
          const procs = [{ p: kidPid, n: 'counter.exe', s: kidStart, m: 3000 * MB, e: { '3d': 0 } }];
          if (outside) procs.push({ p: 2_147_480_000, n: 'outsider.exe', s: 5, m: 9000 * MB, e: { '3d': ticks } });
          const cur = parseReading({ card: true, t: t0, total: 16384 * MB, used: (outside ? 12000 : 3000) * MB, procs }, t0);
          const s = { cur, prev }; prev = cur; return s;
        },
      },
    });
    await until(() => count() > 2, 'the counter to run', 20_000);
    await until(() => { try { return JSON.parse(readFileSync(sideFile(dir, ID), 'utf8')).phase === 'paused'; } catch { return false; } }, 'the pause', 30_000);
    const a = count();
    await new Promise((r) => { setTimeout(r, 500); }); // the counter would add about ten in this time
    assert.equal(count(), a, 'the counter stands still while the job is paused');
    assert.ok(lines.some((l) => /outsider is using the graphics card, so the job is paused/.test(l)), lines.join(' | '));
    outside = false;
    await until(() => count() > a, 'the counter to go on', 30_000);
    assert.ok(lines.some((l) => /outsider has stopped using the graphics card, so the job goes on/.test(l)), lines.join(' | '));
    writeFileSync(stopFile, 'x');
    assert.equal(await run, 5, 'the script\'s own exit code');
    finished = true;
    assert.equal(existsSync(sideFile(dir, ID)), false, 'nothing frozen, the side file is gone');
  } finally {
    writeFileSync(stopFile, 'x');
    try { if (kidPid && !finished) process.kill(kidPid); } catch { /* gone */ }
    await run?.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  t.diagnostic(`lines: ${lines.length}`);
});
