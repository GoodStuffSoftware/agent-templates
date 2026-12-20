// A running graphics-card job gives way to a program outside the queue: reads the card, decides (gpu-yield.mjs), pauses and
// resumes the job's processes, keeps a small side file for the page, and notes the job's card use at the end.
//
//   createGpuRun({dir, leaseId, key, declared, needMb, readCard, ownProcesses, suspend, resume, freeRamMb, cfg, now,
//                 setTimer, clearTimer, log, onUndeclared, excludePids, queuePids}) -> {start(), stop({ending}), thaw(), state()}
//
// Every outside contact is injected, so the whole thing runs on a fake clock in tests:
//   readCard({maxAgeMs})  async -> the shared sample {cur, prev} (gpu-card.mjs takeSample), or null; may throw
//   ownProcesses()        sync or async -> [{pid, start}] every process of the job now (the job object's list, else the tree)
//   suspend(entries) / resume(entries)   async -> [{pid, result}] as win-proc.mjs gives (suspended | resumed | gone |
//                         other_start | no_rights | failed | refused | bad_entry), or null when the helper did not answer.
//                         resume may be a list of such functions, tried in order: the next one gets the entries the one
//                         before did not answer for or failed on (the running helper, then a one-shot helper)
// Time limits: a contact that does not answer counts as failed after cfg.callMs (10 s; cfg.pauseCallMs, 20 s, for suspend
// and resume) and the next step runs, so stop() and thaw() always return. A suspend with no answer, or an entry without a
// row, is treated as possibly frozen: it is listed and resumed. A late answer that says "suspended" is listed again.
// thaw() resumes whatever this code froze and has not resumed yet, also after stop({ending: true}); never throws; says how many
// are still frozen: {frozen, resumed}. Call it again when frozen is not 0.
//   freeRamMb()           sync or async -> free RAM in MB, or null
//   now()                 -> epoch ms;  setTimer(fn, ms) -> handle (unref'd here);  clearTimer(handle);  log(text)
//   onUndeclared({memMb}) called once when the job holds 1 GB or more on the card without the gpu slot
//   excludePids           pids never suspended (the wrapper and the helper; this process is always among them)
//   queuePids()           optional: pids of other queue jobs, which never count as an outside program
// After stop() the step in progress makes no new contact except resuming (no pause, no top-up, no further reading), so stop()
// takes at most: the contact in progress (callMs, or pauseCallMs for a suspend) + two resume rounds of pauseCallMs for each
// resume function. With the default limits and two resume functions that is 20 s + 2 x 2 x 20 s = 100 s; usually far less.
// The side file lease-<id>.gpu carries `pid` (the wrapper's own) and `entries`: [{pid, start}] every process frozen and not yet resumed. It is written BEFORE
// a suspend call (listing what is about to be frozen), so a wrapper killed hard at any moment leaves a file that names every
// process that may be frozen. When that write fails, nothing is frozen and the pause counts as failed.
// Nothing is thrown to the caller; any error is logged once and the next reading tries again.

import fs from 'node:fs';
import path from 'node:path';
import { yieldStep, initialYieldState, awaitingConfirm, YIELD_DEFAULTS } from './gpu-yield.mjs';
import { outsideUser, fits as fitsCard, gpuConfig, renameRetry } from './gpu-card.mjs';
import { noteGpuRun, gpuRecord, USED_CARD_MB } from './gpu-jobs.mjs';

export const GPU_RUN_DEFAULTS = Object.freeze({
  firstMs: 20_000, // first reading after the start
  fastMs: 10_000, // reading pace while the job holds the gpu slot, has shown 1 GB on the card, or is paused
  confirmMs: 6000, // next reading while one outside reading is counted and the job is not paused (at least minGapMs)
  slowMs: 60_000, // reading pace otherwise, from the shared sample
  writeEveryMs: 60_000, // the side file is written on a change, and otherwise at most this often
  retryPauseMs: 60_000, // after a partly failed pause: the next try is this far away at the earliest
  rounds: 3, // listing rounds for a pause (a child may start while we suspend)
  callMs: 10_000, // an outside contact (card, process list, free RAM, queue pids) that does not answer counts as failed after this
  pauseCallMs: 20_000, // the same for suspend and resume
  usedMb: USED_CARD_MB,
});

export const sideFile = (dir, leaseId) => path.join(dir, `lease-${leaseId}.gpu`);

const FAIL_SUSPEND = new Set(['no_rights', 'failed', 'bad_entry']);
const RESUMED = new Set(['resumed', 'gone', 'other_start']); // a resume that is done: the process is going or gone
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
  let stopEnding = false;
  const leave = new Set(); // entries refused by a suspend: paused by someone else, never ours to touch
  let chain = Promise.resolve();
  let paused = []; // entries we suspended and have not resumed, in the order suspended
  let pending = []; // entries a suspend call in progress is about to freeze (on disk before the call)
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
  // Every process this code has frozen and not resumed, plus the ones a suspend call in progress is about to freeze (listed on
  // disk BEFORE the call, so a wrapper killed hard at any moment leaves a file that names everything that may be frozen).
  const heldEntries = () => {
    const seen = new Set();
    const out = [];
    for (const e of [...paused, ...pending]) { if (!seen.has(idOf(e))) { seen.add(idOf(e)); out.push({ pid: e.pid, start: e.start ?? null }); } }
    return out;
  };

  /** Writes the side file (on a change, and at most every writeEveryMs otherwise). False when it was due and could not be written. */
  function writeSide(force = false) {
    if (!o.dir || o.leaseId == null) return true;
    const t = now();
    const entries = heldEntries();
    const body = {
      v: 1, at: t, pid: process.pid, phase: phase(), program: ys.program ?? null, text, pausedSince: frozenSince,
      pausedMs: Math.round(frozenNow(t)), memMb: Math.round(memMb), peakMb: Math.round(peakMb), undeclared, entries,
    };
    const sig = [body.phase, body.program, body.text, body.undeclared, body.pausedSince, entries.map(idOf).join(',')].join('|');
    if (!force && sig === lastWrite.sig && t - lastWrite.at < c.writeEveryMs) return true;
    const file = sideFile(o.dir, o.leaseId);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.mkdirSync(o.dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(body));
      renameRetry(tmp, file, { rename: (a, b) => fs.renameSync(a, b) });
      lastWrite = { at: t, sig };
      return true;
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* none */ }
      sayOnce(failText('the side file could not be written', err));
      return false;
    }
  }

  // ---- pausing and resuming ------------------------------------------------

  /** One outside contact with a time limit: its value, or null when it threw, answered null or did not answer in time.
   *  onLate(value) runs when an answer comes after the limit. */
  function bounded(what, fn, ms, onLate) {
    return new Promise((resolve) => {
      let done = false;
      let h = null;
      const finish = (v) => { if (done) return false; done = true; try { if (h) clearTimer(h); } catch { /* gone */ } resolve(v); return true; };
      try {
        h = setTimer(() => { if (finish(null)) sayOnce(failText(`${what} (no answer within ${Math.round(ms / 1000)} s)`, null)); }, ms);
        // Not unref'd: when the job has ended and nothing else keeps Node alive, a contact that hangs must not let the
        // wrapper's process exit in the middle of stop(), before the lease is released. It is cleared as soon as the contact answers.
      } catch { h = null; }
      let p;
      try { p = Promise.resolve(fn()); } catch (err) { if (finish(null)) sayOnce(failText(what, err)); return; }
      p.then(
        (v) => { if (!finish(v ?? null) && onLate) { try { onLate(v); } catch { /* none */ } } },
        (err) => { if (finish(null)) sayOnce(failText(what, err)); },
      );
    });
  }

  async function listJob() {
    if (typeof o.ownProcesses !== 'function') return null;
    const list = await bounded('the job\'s processes could not be listed', () => o.ownProcesses(), c.callMs);
    if (!Array.isArray(list)) return null;
    return list.filter((e) => e && Number.isInteger(e.pid) && e.pid > 4 && !exclude.has(e.pid));
  }

  function markFrozen(t) { if (paused.length && frozenSince === null) frozenSince = t; }
  function markThawed(t) { if (!paused.length && frozenSince !== null) { frozenMs += Math.max(0, t - frozenSince); frozenSince = null; } }
  function addPaused(e) { if (!paused.some((x) => idOf(x) === idOf(e))) paused.push(e); }

  // A suspend that answers after its limit: what it froze is listed again (an earlier resume may have found nothing to resume).
  function lateSuspend(fresh, rows) {
    if (!Array.isArray(rows)) return;
    fresh.forEach((e, i) => { if (rows[i]?.result === 'suspended') addPaused(e); });
    markFrozen(now());
    if (stopped && !stopEnding && paused.length) chain = chain.then(() => resumeJob()).catch(() => {});
  }

  /**
   * One suspend call for the entries. Every entry the answer does not cover is treated as possibly frozen: it is listed.
   * Returns {failed, got, unanswered}: unanswered = the entries to resume right away (all of them when there was no answer).
   */
  async function suspendBatch(fresh) {
    pending = fresh;
    if (!writeSide(true)) { pending = []; return { failed: true, got: 0, unanswered: [] }; } // the list could not be put on disk: nothing is frozen
    const rows = await bounded('the pause failed', () => o.suspend(fresh), c.pauseCallMs, (late) => lateSuspend(fresh, late));
    pending = [];
    if (!Array.isArray(rows)) {
      fresh.forEach(addPaused);
      markFrozen(now());
      return { failed: true, got: 0, unanswered: fresh };
    }
    let failed = false;
    let got = 0;
    const unanswered = [];
    fresh.forEach((e, i) => {
      const r = rows[i]?.result;
      if (r === 'suspended') { addPaused(e); got += 1; } else if (r === 'refused') leave.add(idOf(e)); // someone else's pause: not ours to resume
      else if (!r) { addPaused(e); unanswered.push(e); failed = true; } else if (FAIL_SUSPEND.has(r)) failed = true;
    });
    markFrozen(now());
    return { failed, got, unanswered };
  }

  /** Suspend the job. True when something was paused and nothing failed; otherwise what was paused is resumed and false is returned. */
  async function pauseJob() {
    const seen = new Set(paused.map(idOf));
    let failed = false;
    let got = 0;
    for (let round = 0; round < c.rounds; round++) {
      if (stopped) break; // stop() was called: no new suspend; stop() resumes what is listed
      const list = await listJob();
      if (stopped) break;
      if (list === null) { failed = true; break; }
      const fresh = list.filter((e) => !seen.has(idOf(e)) && !leave.has(idOf(e)));
      if (!fresh.length) break;
      for (const e of fresh) seen.add(idOf(e));
      const r = await suspendBatch(fresh);
      got += r.got;
      if (r.failed) { failed = true; break; }
    }
    if (stopped) return false; // stop() (or thaw) resumes whatever is listed; no second resume here
    if (!failed && got === 0 && !paused.length) { failed = true; sayOnce(failText('a pause suspended nothing', null)); }
    if (failed) {
      await resumeJob();
      return false;
    }
    return true;
  }

  /** While paused: a process of the job that is new since the pause is suspended too. A failure leaves the job paused as it is. */
  async function topUp(list) {
    if (stopped) return;
    const fresh = list.filter((e) => !paused.some((x) => idOf(x) === idOf(e)) && !leave.has(idOf(e)));
    if (!fresh.length) return;
    const r = await suspendBatch(fresh);
    if (r.unanswered.length) await resumeSome(r.unanswered);
    if (r.failed) sayOnce(failText('a new process of the paused job could not be paused', null));
  }

  /** The results of resuming the entries, one per entry (null = no answer), trying each resume function for what the one before missed. */
  async function resumeRows(entries) {
    const fns = (Array.isArray(o.resume) ? o.resume : [o.resume]).filter((f) => typeof f === 'function');
    const result = new Array(entries.length).fill(null);
    let todo = entries.map((_, i) => i);
    for (const fn of fns) {
      if (!todo.length) break;
      const sub = todo.map((i) => entries[i]);
      const rows = await bounded('the resume failed', () => fn(sub), c.pauseCallMs);
      const next = [];
      todo.forEach((idx, j) => {
        const r = Array.isArray(rows) ? rows[j]?.result : null;
        if (r) result[idx] = r;
        if (!RESUMED.has(r)) next.push(idx);
      });
      todo = next;
    }
    if (!fns.length) sayOnce(failText('there is no way to resume', null));
    return result;
  }

  /** Resume these entries, last first. What cannot be resumed stays on the list and is tried again at the next reading. */
  async function resumeSome(entries) {
    const order = [...entries].reverse();
    const rows = await resumeRows(order);
    const done = new Set(order.filter((e, i) => RESUMED.has(rows[i])).map(idOf));
    paused = paused.filter((e) => !done.has(idOf(e)));
    markThawed(now());
    return rows;
  }

  // One resume at a time: a stop that comes while an earlier resume is still waiting for its answer joins it, so the helper is not
  // asked to resume the same processes twice at once.
  let resuming = null;
  function resumeJob() {
    if (!paused.length) return Promise.resolve(true);
    if (resuming) return resuming;
    resuming = (async () => {
      try {
        await resumeSome([...paused]);
        if (paused.length) sayOnce(failText('the job could not be resumed yet', null));
        return paused.length === 0;
      } finally { resuming = null; }
    })();
    return resuming;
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
    if (typeof o.readCard === 'function') sample = await bounded('the graphics card could not be read', () => o.readCard({ maxAgeMs: fastPace() || awaitingConfirm(ys) ? c.maxAgeMs : c.slowMs }), c.callMs);
    if (stopped) return; // stop() was called while the card was read: the step makes no further contact
    if (!sample?.cur) sample = null;
    const listed = await listJob();
    if (stopped) return;
    const entries = listed ?? [];
    let outside = 'unknown';
    let fit = null;
    if (sample) {
      readings += 1;
      lastReadAt = t;
      memMb = ownMemoryMb(sample, entries);
      peakMb = Math.max(peakMb, memMb);
      let queue = [];
      if (typeof o.queuePids === 'function') { const q = await bounded('the queue jobs could not be listed', () => o.queuePids(), c.callMs); queue = Array.isArray(q) ? q : []; if (stopped) return; }
      outside = outsideUser(sample, { ownPids: [...entries.map((e) => e.pid), ...queue], cfg: c, now: t });
      const need = Math.max(needMb, peakMb);
      const missing = need > 0 ? Math.max(1, need - memMb) : undefined; // memory the job still holds on the card is not missing
      fit = fitsCard(sample, missing, c, t, { ownPids: entries.map((e) => e.pid) }).fits;
    }
    if (!declared && !undeclared && memMb >= c.usedMb) {
      undeclared = true;
      try { if (typeof o.onUndeclared === 'function') o.onUndeclared({ memMb: Math.round(memMb) }); } catch (err) { sayOnce(failText('the undeclared-use note failed', err)); }
    }
    let ramFreeMb;
    if (typeof o.freeRamMb === 'function') { const v = await bounded('the free RAM could not be read', () => o.freeRamMb(), c.callMs); ramFreeMb = typeof v === 'number' ? v : undefined; if (stopped) return; }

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
    } else if (ys.phase === 'paused' && listed) {
      await topUp(listed); // a process new since the pause is paused too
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
      // One outside reading counted: the second one decides, so it comes soon (never closer than the minimum gap).
      const confirming = awaitingConfirm(ys) && !paused.length && now() >= retryAt;
      schedule(confirming ? Math.max(c.confirmMs, c.minGapMs) : fastPace() ? c.fastMs : c.slowMs);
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
        stopEnding = !!ending;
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
    /** Resume whatever this code froze and has not resumed yet, also after stop({ending: true}). Never throws: {frozen, resumed}. */
    thaw() {
      const job = chain.then(async () => {
        const before = paused.length;
        try { await resumeJob(); writeSide(true); } catch (err) { sayOnce(failText('thaw failed', err)); }
        return { frozen: paused.length, resumed: Math.max(0, before - paused.length) };
      }).catch(() => ({ frozen: paused.length, resumed: 0 }));
      chain = job.then(() => {});
      return job;
    },
    state() {
      try { return snapshot(); } catch { return { phase: 'running', stopped }; }
    },
  };
}
