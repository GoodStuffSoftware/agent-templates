// A running graphics-card job gives way to a program outside the queue: reads the card, decides (gpu-yield.mjs), pauses and
// resumes the job's processes, keeps a small side file for the page, and notes the job's card use at the end.
//
//   createGpuRun({dir, leaseId, key, declared, needMb, readCard, ownProcesses, suspend, resume, freeRamMb, cfg, now,
//                 setTimer, clearTimer, log, onUndeclared, excludePids, queuePids}) -> {start(), stop({ending}), state()}
//
// Every outside contact is injected, so the whole thing runs on a fake clock in tests:
//   readCard({maxAgeMs})  async -> the shared sample {cur, prev} (gpu-card.mjs takeSample), or null; may throw
//   ownProcesses()        sync or async -> [{pid, start}] every process of the job now (the job object's list, else the tree)
//   suspend(entries) / resume(entries)   async -> [{pid, result}] as win-proc.mjs gives (suspended | resumed | gone |
//                         other_start | no_rights | failed | refused | bad_entry), or null when the helper did not answer
//   freeRamMb()           sync or async -> free RAM in MB, or null
//   now()                 -> epoch ms;  setTimer(fn, ms) -> handle (unref'd here);  clearTimer(handle);  log(text)
//   onUndeclared({memMb}) called once when the job holds 1 GB or more on the card without the gpu slot
//   excludePids           pids never suspended (the wrapper and the helper; this process is always among them)
//   queuePids()           optional: pids of other queue jobs, which never count as an outside program
// Nothing is thrown to the caller; any error is logged once and the next reading tries again.

import fs from 'node:fs';
import path from 'node:path';
import { yieldStep, initialYieldState, YIELD_DEFAULTS } from './gpu-yield.mjs';
import { outsideUser, fits as fitsCard, gpuConfig } from './gpu-card.mjs';
import { noteGpuRun, gpuRecord, USED_CARD_MB } from './gpu-jobs.mjs';

export const GPU_RUN_DEFAULTS = Object.freeze({
  firstMs: 20_000, // first reading after the start
  fastMs: 10_000, // reading pace while the job holds the gpu slot, has shown 1 GB on the card, or is paused
  slowMs: 60_000, // reading pace otherwise, from the shared sample
  writeEveryMs: 60_000, // the side file is written on a change, and otherwise at most this often
  retryPauseMs: 60_000, // after a partly failed pause: the next try is this far away at the earliest
  rounds: 3, // listing rounds for a pause (a child may start while we suspend)
  usedMb: USED_CARD_MB,
});

export const sideFile = (dir, leaseId) => path.join(dir, `lease-${leaseId}.gpu`);

const FAIL_SUSPEND = new Set(['no_rights', 'failed', 'bad_entry']);
const GONE = new Set(['gone', 'other_start']);
const idOf = (e) => `${e.pid}:${e.start ?? ''}`;
const startsAlike = (a, b) => a == null || b == null || Math.abs(a - b) <= 2000;

function defaultSetTimer(fn, ms) {
  return setTimeout(fn, ms);
}

export function createGpuRun(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const c = { ...GPU_RUN_DEFAULTS, ...YIELD_DEFAULTS, ...gpuConfig(o.cfg), ...(o.cfg && typeof o.cfg === 'object' ? o.cfg : {}) };
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const setTimer = typeof o.setTimer === 'function' ? o.setTimer : defaultSetTimer;
  const clearTimer = typeof o.clearTimer === 'function' ? o.clearTimer : clearTimeout;
  const exclude = new Set([process.pid, ...(Array.isArray(o.excludePids) ? o.excludePids : [])].map(Number));
  const declared = !!o.declared;
  const needMb = typeof o.needMb === 'number' && o.needMb > 0 ? o.needMb : 0;

  let ys = initialYieldState();
  let timer = null;
  let started = false;
  let stopped = false;
  let chain = Promise.resolve();
  let paused = []; // entries we suspended and have not resumed, in the order suspended
  let frozenSince = null;
  let frozenMs = 0;
  let retryAt = 0;
  let readings = 0;
  let memMb = 0;
  let peakMb = 0;
  let undeclared = false;
  let text = '';
  let lastReadAt = null;
  let lastWrite = { at: -Infinity, sig: null };
  const logged = new Set();

  const say = (msg) => { try { if (typeof o.log === 'function') o.log(msg); } catch { /* the log is never a reason to fail */ } };
  const sayOnce = (msg) => { if (logged.size < 8 && !logged.has(msg)) { logged.add(msg); say(msg); } };
  const failText = (what, err) => `gpu run: ${what}${err ? ` (${String(err?.message ?? err).slice(0, 80)})` : ''}; the job goes on and the next reading tries again`;

  // ---- the side file ------------------------------------------------------

  const phase = () => (paused.length ? 'paused' : 'running');
  const frozenNow = (t) => frozenMs + (frozenSince === null ? 0 : Math.max(0, t - frozenSince));

  function writeSide(force = false) {
    if (!o.dir || o.leaseId == null) return;
    const t = now();
    const body = {
      v: 1, at: t, phase: phase(), program: ys.program ?? null, text, pausedSince: frozenSince,
      pausedMs: Math.round(frozenNow(t)), memMb: Math.round(memMb), peakMb: Math.round(peakMb), undeclared,
    };
    const sig = [body.phase, body.program, body.text, body.undeclared, body.pausedSince].join('|');
    if (!force && sig === lastWrite.sig && t - lastWrite.at < c.writeEveryMs) return;
    const file = sideFile(o.dir, o.leaseId);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.mkdirSync(o.dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(body));
      fs.renameSync(tmp, file);
      lastWrite = { at: t, sig };
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* none */ }
      sayOnce(failText('the side file could not be written', err));
    }
  }

  // ---- pausing and resuming ------------------------------------------------

  async function listJob() {
    let list;
    try { list = await o.ownProcesses(); } catch (err) { sayOnce(failText('the job\'s processes could not be listed', err)); return null; }
    if (!Array.isArray(list)) return null;
    return list.filter((e) => e && Number.isInteger(e.pid) && e.pid > 4 && !exclude.has(e.pid));
  }

  function markFrozen(t) { if (paused.length && frozenSince === null) frozenSince = t; }
  function markThawed(t) { if (!paused.length && frozenSince !== null) { frozenMs += Math.max(0, t - frozenSince); frozenSince = null; } }

  /** Suspend the job. True when nothing failed; on a failure what was paused is resumed and false is returned. */
  async function pauseJob() {
    const seen = new Set(paused.map(idOf));
    let failed = false;
    for (let round = 0; round < c.rounds; round++) {
      const list = await listJob();
      if (list === null) { failed = true; break; }
      const fresh = list.filter((e) => !seen.has(idOf(e)));
      if (!fresh.length) break;
      for (const e of fresh) seen.add(idOf(e));
      let rows = null;
      try { rows = await o.suspend(fresh); } catch (err) { sayOnce(failText('the pause failed', err)); }
      if (!Array.isArray(rows)) { failed = true; break; }
      fresh.forEach((e, i) => {
        const r = rows[i]?.result;
        if (r === 'suspended') paused.push(e);
        else if (!r || FAIL_SUSPEND.has(r)) failed = true; // refused: already suspended by someone else, not ours to resume
      });
      markFrozen(now());
      if (failed) break;
    }
    if (failed) {
      await resumeJob();
      return false;
    }
    return true;
  }

  /** Resume what is paused, last first. What cannot be resumed stays on the list and is tried again at the next reading. */
  async function resumeJob() {
    if (!paused.length) return true;
    const order = [...paused].reverse();
    let rows = null;
    try { rows = await o.resume(order); } catch (err) { sayOnce(failText('the resume failed', err)); }
    if (Array.isArray(rows)) {
      const keep = new Set();
      order.forEach((e, i) => {
        const r = rows[i]?.result;
        if (r === 'resumed' || GONE.has(r)) return;
        keep.add(idOf(e));
      });
      paused = paused.filter((e) => keep.has(idOf(e)));
    }
    markThawed(now());
    if (paused.length) sayOnce(failText('the job could not be resumed yet', null));
    return paused.length === 0;
  }

  // ---- one reading ----------------------------------------------------------

  const fastPace = () => declared || undeclared || peakMb >= c.usedMb || paused.length > 0 || ys.phase === 'paused';

  function ownMemoryMb(sample, entries) {
    let sum = 0;
    for (const p of sample.cur.procs) {
      if (p.memB === null || p.memB === undefined) continue;
      if (entries.some((e) => e.pid === p.pid && startsAlike(e.start, p.start))) sum += p.memB / (1024 * 1024);
    }
    return sum;
  }

  async function tick() {
    if (stopped) return;
    const t = now();
    let sample = null;
    try { sample = await o.readCard({ maxAgeMs: fastPace() ? c.maxAgeMs : c.slowMs }); } catch (err) { sayOnce(failText('the graphics card could not be read', err)); }
    if (!sample?.cur) sample = null;
    const entries = (await listJob()) ?? [];
    let outside = 'unknown';
    let fit = null;
    if (sample) {
      readings += 1;
      lastReadAt = t;
      memMb = ownMemoryMb(sample, entries);
      peakMb = Math.max(peakMb, memMb);
      let queue = [];
      try { queue = typeof o.queuePids === 'function' ? (o.queuePids() || []) : []; } catch { queue = []; }
      outside = outsideUser(sample, { ownPids: [...entries.map((e) => e.pid), ...queue], cfg: c, now: t });
      const need = Math.max(needMb, peakMb);
      const missing = need > 0 ? Math.max(1, need - memMb) : undefined; // memory the job still holds on the card is not missing
      fit = fitsCard(sample, missing, c, t).fits;
    }
    if (!declared && !undeclared && memMb >= c.usedMb) {
      undeclared = true;
      try { if (typeof o.onUndeclared === 'function') o.onUndeclared({ memMb: Math.round(memMb) }); } catch (err) { sayOnce(failText('the undeclared-use note failed', err)); }
    }
    let ramFreeMb;
    try { const v = typeof o.freeRamMb === 'function' ? await o.freeRamMb() : undefined; ramFreeMb = typeof v === 'number' ? v : undefined; } catch { ramFreeMb = undefined; }

    const res = yieldStep(ys, {
      now: t, outside, fits: fit, ramFreeMb, jobMemMb: ys.phase === 'paused' ? Math.max(peakMb, memMb) : memMb, jobEnded: false,
    }, c);
    ys = res.state;
    text = res.text || '';

    if (res.action === 'pause') {
      if (t < retryAt || !(await pauseJob())) {
        ys = { ...ys, phase: 'running', pausedAt: null, pausedMs: ys.pausedBeforeMs, quietSince: null, unreadableSince: null, count: 1, lastCountAt: null };
        if (t >= retryAt) retryAt = t + c.retryPauseMs;
        text = 'The job could not be paused for the program using the graphics card, so it goes on; another try follows later.';
        sayOnce(failText('the job could not be paused', null));
      } else say(`gpu run: ${res.text}`);
    } else if (res.action === 'resume') {
      if (await resumeJob()) say(`gpu run: ${res.text}`);
    } else if (paused.length && ys.phase === 'running') {
      await resumeJob(); // an earlier resume failed: again at every reading
    }
    writeSide();
  }

  function schedule(ms) {
    if (stopped) return;
    let h;
    try {
      h = setTimer(() => { timer = null; run(); }, ms);
      h?.unref?.();
    } catch (err) { sayOnce(failText('the timer could not be set', err)); return; }
    timer = h;
  }

  function run() {
    chain = chain.then(async () => {
      try { await tick(); } catch (err) { sayOnce(failText('a step failed', err)); }
      schedule(fastPace() ? c.fastMs : c.slowMs);
    });
    return chain;
  }

  // ---- the public part -------------------------------------------------------

  function snapshot() {
    const t = now();
    return {
      phase: phase(), program: ys.program ?? null, text, memMb: Math.round(memMb), peakMb: Math.round(peakMb), undeclared,
      pausedSince: frozenSince, pausedMs: Math.round(frozenNow(t)), readings, lastReadAt, stopped, suspended: paused.length,
    };
  }

  return {
    start() {
      try { if (!started && !stopped) { started = true; schedule(c.firstMs); } } catch (err) { sayOnce(failText('start failed', err)); }
    },
    async stop({ ending = false } = {}) {
      try {
        stopped = true;
        if (timer !== null) { try { clearTimer(timer); } catch { /* gone */ } timer = null; }
        await chain.catch(() => {});
        if (!ending && paused.length) { if (!(await resumeJob())) await resumeJob(); }
        text = paused.length ? text : '';
        writeSide(true);
        const onRecord = !!o.key && !!o.dir && gpuRecord(o.dir, o.key) !== null;
        if (o.key && o.dir && readings > 0 && (declared || peakMb >= c.usedMb || onRecord)) noteGpuRun(o.dir, o.key, { memMb: Math.round(peakMb), at: now() });
      } catch (err) { sayOnce(failText('stop failed', err)); }
      return snapshot();
    },
    state() {
      try { return snapshot(); } catch { return { phase: 'running', stopped }; }
    },
  };
}
