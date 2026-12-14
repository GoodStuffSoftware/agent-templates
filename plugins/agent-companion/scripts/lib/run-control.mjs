// Control of one running queue job from outside: cancel it, or slow it down and set it back to normal speed.
// The wrapper creates one control per lease (createRunControl); the queue app writes the request files; the ledger
// reads the answer file. This module imports no ledger code: every outside thing is passed in, so it runs under a
// fake clock and fake processes. Spec: the "cancel" and "slow down" parts of the queue running-job plan.
//
// Pause (a held job with a freeze helper) is not built here. Room for it: the file list, the `can`/`why` pairs and
// the state names below take a second request kind without a change of shape.

import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { protectedReason, isDatabaseServer } from './reaper.mjs';

// ---------------------------------------------------------------- names shared with the ledger side

export const CTL_VERSION = 1;
export const CANCEL_EXIT = 79; // same value as resource-queue.mjs; kept here so the wrapper and tests read one number
export const CHECK_MS = 2000; // one timer for both request files
export const PASS_BURST = 3; // passes in a row, with no wait, while the last one still found targets
export const MAX_END_ARG_CHARS = 30_000; // the Windows command line limit is 32767; win-proc uses the same figure
const RENAME_RETRIES = 3;
const pauseSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait */ } };
export const CANCEL_WAIT_MAX_MS = 10 * 60_000; // the most a cancelled job's wrapper waits for processes it cannot end (the ledger's own limit)
export const MEMBERS_MAX_AGE_MS = 60_000; // last known members older than this are not used without the helper

export const cancelFile = (dir, id) => join(dir, `lease-${id}.cancel`);
export const slowFile = (dir, id) => join(dir, `lease-${id}.slow`);
export const ctlFile = (dir, id) => join(dir, `lease-${id}.ctl`);
/** Every file a lease's run control uses, for the ledger's one list of lease side files. Temp files are `<file>.tmp`. */
export const CONTROL_SIDE_EXTS = ['.cancel', '.slow', '.ctl'];

/** States the wrapper writes into `.ctl`. */
export const CTL_STATES = Object.freeze({ running: 'running', cancelling: 'cancelling', refused: 'refused' });

/** Codes in `.ctl` why.cancel / why.slow (null when it can). The page shows the sentence of the code. */
export const WHY = Object.freeze({
  noJob: 'no-job', // no helper or no job object: the queue cannot see all processes of the job
  notWindows: 'not-windows',
  noReading: 'no-reading', // the job's processes or the process table could not be read for a cancel
  noSlow: 'no-slow', // no way to set the speed (setSlow missing)
  slowRefused: 'slow-refused', // the helper refused the processor limit; no new try until the request is withdrawn
  nothingToEnd: 'nothing-to-end', // the job runs only shared services, or processes whose start time is unknown: nothing may be ended
});

export const WHY_SENTENCES = Object.freeze({
  [WHY.noJob]: "The queue can't see all processes of this job, so it can't be stopped or slowed down here.",
  [WHY.notWindows]: 'Stopping or slowing down a running job works only on Windows.',
  [WHY.noReading]: 'Its processes could not be read. Nothing was ended.',
  [WHY.noSlow]: "The queue can't change the speed of this job.",
  [WHY.nothingToEnd]: 'This job runs only services other jobs may use, or processes the queue cannot identify safely. Nothing was ended.',
  [WHY.slowRefused]: 'Windows refused the processor limit for this job, so it keeps running at full speed.',
});
export const whySentence = (code) => WHY_SENTENCES[code] ?? null;

/** The text on the cancelled job's stderr. `at` is the request's time (ms or ISO string). */
export function cancelMessage(at) {
  const t = timeOf(at);
  const when = t == null ? 'an unknown time' : new Date(t).toISOString();
  return `This job was cancelled by the operator at ${when} while it ran. It was stopped at once, so files it was writing may be incomplete. Do not queue it again without asking.`;
}
/** Shown on a spared member: `${name} keeps running; other jobs may use it.` */
export const sparedSentence = (name) => `${name} keeps running; other jobs may use it.`;

/** Windows' own console helper means nothing to a person: it is never named among the spared programs (record and page). */
const UNNAMED_SPARED = new Set(['conhost', 'conhost.exe']);
export const isNameableSpared = (name) => typeof name === 'string' && name.trim() !== '' && !UNNAMED_SPARED.has(name.trim().toLowerCase());

function timeOf(at) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  if (typeof at === 'string') { const t = Date.parse(at); return Number.isNaN(t) ? null : t; }
  return null;
}

// ---------------------------------------------------------------- planCancel

// A child cannot have started before its parent (guards against a reused pid).
const parentLink = (parent, child) => child.ppid === parent.pid && child.pid !== parent.pid
  && !(parent.creationTime != null && child.creationTime != null && child.creationTime < parent.creationTime);

/**
 * Which members of a job to end and which to leave. rows = process table rows {pid, ppid, name, exe, cmd, creationTime};
 * memberPids = pids the job reports; never = parsed reap_never list (see reaper.parseNever). Targets are oldest first,
 * so a shell ends before it can start its next step. Never a target: the wrapper, the helper and what runs under it
 * (its console), a protected process, a database server, anything below one of those (the walk up stops at the wrapper).
 * A member not in the table is gone and is left out. A member without a start time cannot be matched safely: spared.
 */
export function planCancel({ rows, memberPids, wrapperPid, helperPid, never = [] } = {}) {
  const table = Array.isArray(rows) ? rows : [];
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const members = new Set([...(memberPids ?? [])].filter((p) => Number.isInteger(p)));
  const parentOf = (r) => { const p = byPid.get(r.ppid); return p && parentLink(p, r) ? p : null; };
  const why = new Map(); // pid -> own reason to spare (null when none)
  const ownReason = (r) => {
    if (why.has(r.pid)) return why.get(r.pid);
    const w = protectedReason(r, never) ?? (isDatabaseServer(r) ? 'database' : null);
    why.set(r.pid, w);
    return w;
  };
  const underHelper = (r) => {
    let cur = r;
    for (let i = 0; cur && i < 128; i += 1) { if (cur.pid === helperPid) return true; cur = parentOf(cur); }
    return false;
  };
  const targets = []; const spared = [];
  for (const pid of members) {
    if (pid === wrapperPid || pid === helperPid) continue;
    const r = byPid.get(pid);
    if (!r || underHelper(r)) continue;
    let reason = ownReason(r);
    if (!reason) {
      let cur = parentOf(r);
      for (let i = 0; cur && i < 128 && cur.pid !== wrapperPid; i += 1) {
        const w = ownReason(cur);
        if (w) { reason = `below:${w}`; break; }
        cur = parentOf(cur);
      }
    }
    if (!reason && !Number.isFinite(r.creationTime)) reason = 'start-unknown';
    if (reason) spared.push({ pid, name: String(r.name ?? ''), why: reason, start: Number.isFinite(r.creationTime) ? r.creationTime : null });
    else targets.push({ pid, start: r.creationTime, name: String(r.name ?? '') });
  }
  targets.sort((a, b) => a.start - b.start || a.pid - b.pid);
  return { targets, spared };
}

/** Split entries so each call's joined arguments stay under maxChars. Order is kept. */
export function chunkEntries(entries, maxChars = MAX_END_ARG_CHARS) {
  const out = []; let cur = []; let len = 0;
  for (const e of entries) {
    const n = `${e.pid}:${Math.round(e.start)}${e.job != null ? `:${e.job}` : ''}`.length + 1;
    if (cur.length && len + n > maxChars) { out.push(cur); cur = []; len = 0; }
    cur.push(e); len += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ---------------------------------------------------------------- createRunControl

const readJson = (file) => {
  try { const v = JSON.parse(readFileSync(file, 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; }
};
const DONE = new Set(['ended', 'gone', 'other_start', 'not_in_job']); // the process is not there any more

/**
 * One control per lease. Seams (all passed in):
 *   dir, id, startedAt  the queue folder, the lease id, the lease's start (ms); a request older than the start is stale
 *   helper              {pid, dead?, jobQuery()} the wrapper's native helper, or null
 *   job                 {name} the lease's job object name, or null
 *   snapshot()          -> process table rows (reaper shape) or null
 *   endProcesses(list)  -> [{pid, result}] or null; list = [{pid, start, job?}] (win-proc endProcessesOnce)
 *   setSlow(bool)       -> true | {ok:true} on success; false | {ok:false} or a throw means it did not take
 *   never, wrapperPid, platform, now, setTimer(fn, ms) -> handle, clearTimer(handle), log(text)
 * Wrapper calls: start() once the job meter runs; checkBeforeSpawn() right before the command starts (true = do not
 * start it: release and exit CANCEL_EXIT); read quiet in the probe and track ticks; childGone() on the child's exit;
 * `await settled()` before the job is dropped and the lease released; stop() at the very end.
 */
export function createRunControl({
  dir, id, startedAt = 0, helper = null, job = null, snapshot, endProcesses, setSlow = null, slowCores = null, never = [],
  wrapperPid = process.pid, platform = process.platform, now = Date.now, waitMaxMs = CANCEL_WAIT_MAX_MS,
  setTimer = (fn, ms, o) => { const t = setTimeout(fn, ms); if (o?.ref !== true) t.unref?.(); return t; }, clearTimer = (t) => clearTimeout(t),
  log = () => {},
} = {}) {
  const files = { cancel: cancelFile(dir, id), slow: slowFile(dir, id), ctl: ctlFile(dir, id) };
  let state = CTL_STATES.running;
  let req = null; // the `at` of the last cancel request answered
  let answered = null; // same, compared as text
  let slowOn = false; // what `.ctl` says and what setSlow last accepted
  let slowBusy = false;
  let slowRefused = false; // the helper said no to the last slow request: can.slow stays false until the request is withdrawn
  let ended = 0;
  let left = [];
  let spared = [];
  let cancelled = false;
  let preSpawn = false;
  let cancelAt = null;
  let childDone = false;
  let stopped = false;
  let timer = null;
  let passing = false;
  let burst = 0;
  let lastMembers = null; // {at, pids, starts?: Map pid -> start time as the table showed it with the job reading}
  let waiters = [];
  let lastCtl = '';
  let everTargeted = false; // a pass has found something to end in this cancel
  let settledOnce = false; // the last pass found no target: settled() resolves at once until a pass finds one again
  let refusal = null; // the code of the last refusal, shown in .ctl
  let acceptedAt = 0; // when the cancel was accepted: the wait for processes that will not end is bounded from here
  let gaveUp = false; // the wait hit its limit: what is left is reported in .ctl, settled() resolves, no more passes

  const whyCancel = () => (platform !== 'win32' ? WHY.notWindows : (!helper || !job?.name) ? WHY.noJob : null);
  const whySlow = () => (platform !== 'win32' ? WHY.notWindows : (!helper || !job?.name) ? WHY.noJob : typeof setSlow !== 'function' ? WHY.noSlow : slowRefused ? WHY.slowRefused : null);

  function writeCtl() {
    const wc = whyCancel(); const ws = whySlow();
    const body = {
      v: CTL_VERSION, at: now(), pid: wrapperPid, state, req, refusal,
      can: { cancel: wc == null, slow: ws == null }, why: { cancel: wc, slow: ws },
      slow: slowOn, slowCores: Number.isFinite(slowCores) && slowCores > 0 ? slowCores : null, ended, left, spared,
    };
    const { at, ...rest } = body;
    const text = JSON.stringify(rest);
    if (text === lastCtl) return; // nothing changed: no write, no new time
    try {
      writeFileSync(`${files.ctl}.tmp`, JSON.stringify(body));
      for (let attempt = 0; ; attempt += 1) { // Windows: a reader may hold the target for a moment (the ledger's writer retries the same way)
        try { renameSync(`${files.ctl}.tmp`, files.ctl); break; } catch (e) {
          if (attempt >= RENAME_RETRIES) throw e;
          pauseSync(10 + attempt * 10);
        }
      }
      lastCtl = text; // only a write that took counts: a failed one is made good at the next check
    } catch (e) { log(`run-control: could not write ${files.ctl}: ${e?.code ?? e?.message ?? e}`); try { rmSync(`${files.ctl}.tmp`, { force: true }); } catch { /* gone */ } }
  }

  const resolveWaiters = () => { const w = waiters; waiters = []; for (const r of w) r(); };

  // A cancel request not answered yet, or null. Unreadable, stale (older than the lease) and answered ones count as absent.
  function pendingCancel() {
    if (!existsSync(files.cancel)) return null;
    const v = readJson(files.cancel);
    if (!v) return null;
    const t = timeOf(v.at);
    if (t != null && t < startedAt) return null;
    if (answered != null && String(v.at) === answered) return null;
    return v;
  }

  async function applySlow(want) {
    if (slowBusy || typeof setSlow !== 'function' || whySlow()) return;
    slowBusy = true;
    let ok = false;
    try { const r = await setSlow(want); ok = r === true || (r && typeof r === 'object' && r.ok !== false && r !== false); } catch (e) { log(`run-control: setSlow failed: ${e?.message ?? e}`); }
    slowBusy = false;
    if (stopped) return;
    if (ok) { slowOn = want; } else if (want) slowRefused = true;
    writeCtl();
  }

  // The slow file decides the wanted speed; setSlow is called once per change (again only after a refusal).
  function checkSlow() {
    if (cancelled || typeof setSlow !== 'function') return Promise.resolve();
    const want = existsSync(files.slow);
    if (!want && slowRefused) { slowRefused = false; writeCtl(); } // the request is withdrawn: the next one is tried afresh
    else if (slowRefused) return Promise.resolve();
    if (want === slowOn) return Promise.resolve();
    return applySlow(want); // a refused change is tried again at the next check
  }

  function accept(v) {
    cancelled = true; cancelAt = v.at; req = v.at; answered = String(v.at);
    state = CTL_STATES.cancelling; left = []; refusal = null; everTargeted = false; settledOnce = false; acceptedAt = now(); gaveUp = false;
    writeCtl();
  }

  // Removes the request just answered (not a newer one written since): the next click is a new request, not "already being cancelled".
  function dropRequest(at) {
    try { const v = readJson(files.cancel); if (v && String(v.at) === String(at)) rmSync(files.cancel, { force: true }); } catch { /* gone */ }
  }

  function refuse(v, code) {
    req = v.at; answered = String(v.at); state = CTL_STATES.refused; refusal = code;
    // the reason of this answer is the request's own; why.cancel keeps saying what is possible in general
    log(`run-control: cancel refused (${code})`);
    dropRequest(v.at);
    writeCtl();
  }

  async function members() {
    let q = null;
    try { q = helper && !helper.dead ? await helper.jobQuery() : null; } catch { q = null; }
    const body = q && q.ok !== false ? (q.q ?? q) : null;
    if (body && Array.isArray(body.pids)) {
      const pids = body.pids.filter((p) => Number.isInteger(p) && p > 0);
      lastMembers = { at: now(), pids, starts: null };
      return { pids, checkJob: true };
    }
    // Without the helper only a remembered pid whose start time was seen counts (see pass): a pid that was reused is not the job's.
    if (lastMembers?.starts && now() - lastMembers.at <= MEMBERS_MAX_AGE_MS) return { pids: lastMembers.pids, starts: lastMembers.starts, checkJob: false, rows: true };
    return null;
  }

  // The children of the known pids in the table are members too when the job cannot be read (helper gone).
  function withDescendants(rows, pids) {
    const by = new Map(rows.map((r) => [r.pid, r]));
    const kids = new Map();
    for (const r of rows) { const p = by.get(r.ppid); if (p && parentLink(p, r)) { if (!kids.has(p.pid)) kids.set(p.pid, []); kids.get(p.pid).push(r.pid); } }
    const out = new Set(pids); const stack = [...pids];
    while (stack.length) { for (const c of kids.get(stack.pop()) ?? []) { if (!out.has(c)) { out.add(c); stack.push(c); } } }
    return out;
  }

  // One pass: fresh members, fresh table, end the targets. Returns the number of targets found (-1: could not read).
  async function pass() {
    const m = await members();
    let rows = null;
    try { rows = m ? await snapshot() : null; } catch { rows = null; }
    if (!m || !Array.isArray(rows)) return -1;
    if (m.checkJob) { // remember each member with the start time it has now (the job reading just vouched for it)
      const want = new Set(m.pids);
      lastMembers.starts = new Map(rows.filter((r) => want.has(r.pid) && r.creationTime != null).map((r) => [r.pid, r.creationTime]));
    }
    const kept = m.checkJob ? m.pids : m.pids.filter((p) => { const r = rows.find((x) => x.pid === p); return r != null && m.starts.get(p) != null && timeOf(r.creationTime) === timeOf(m.starts.get(p)); });
    const memberPids = m.checkJob ? m.pids : withDescendants(rows, kept);
    const plan = planCancel({ rows, memberPids, wrapperPid, helperPid: helper?.pid, never });
    spared = plan.spared.map(({ pid, name, why, start }) => ({ pid, name, why, start }));
    if (plan.targets.length === 0) { left = []; return 0; }
    everTargeted = true;
    const list = plan.targets.map((t) => ({ pid: t.pid, start: t.start, ...(m.checkJob ? { job: job.name } : {}) }));
    const stillThere = new Set(plan.targets.map((t) => t.pid));
    for (const chunk of chunkEntries(list)) {
      let res = null;
      try { res = await endProcesses(chunk); } catch (e) { log(`run-control: end failed: ${e?.message ?? e}`); res = null; }
      if (!Array.isArray(res)) continue;
      for (const r of res) if (DONE.has(r?.result)) { stillThere.delete(r.pid); if (r.result === 'ended') ended += 1; }
    }
    left = plan.targets.filter((t) => stillThere.has(t.pid)).map((t) => ({ pid: t.pid, name: t.name }));
    return plan.targets.length;
  }

  function disarm() { if (timer != null) { clearTimer(timer); timer = null; } }

  async function runPasses() {
    if (passing || stopped) return;
    passing = true;
    let n = -1;
    try { n = await pass(); } catch (e) { log(`run-control: pass failed: ${e?.message ?? e}`); }
    passing = false;
    if (stopped) return;
    if (n === 0) {
      burst = 0;
      if (!everTargeted && spared.length > 0) { // nothing it may end: the cancel is refused and the job stays controllable
        dropRequest(cancelAt);
        disarm(); cancelled = false; cancelAt = null; state = CTL_STATES.refused; refusal = WHY.nothingToEnd; left = [];
        log('run-control: cancel refused (' + WHY.nothingToEnd + ')');
        writeCtl(); resolveWaiters(); arm();
        return;
      }
      disarm(); settledOnce = true; writeCtl(); resolveWaiters(); return;
    }
    settledOnce = false;
    if (now() - acceptedAt >= waitMaxMs) { // never kept for ever: report what is left and let the wrapper release
      disarm(); gaveUp = true; settledOnce = true;
      log(`run-control: gave up waiting after ${Math.round(waitMaxMs / 1000)} s; ${left.length} process(es) left`);
      writeCtl(); resolveWaiters(); return;
    }
    if (n < 0) log('run-control: processes could not be read; trying again');
    writeCtl();
    if (n > 0 && burst + 1 < PASS_BURST) { burst += 1; await runPasses(); return; }
    burst = 0;
    arm();
  }

  async function beginCancel() {
    if (slowOn) { // back to normal before the processes are ended: ending them needs CPU
      try { await setSlow?.(false); } catch { /* the ending goes on */ }
      slowOn = false; writeCtl();
    }
    await runPasses();
  }

  async function tick() {
    timer = null;
    if (stopped) return;
    try {
      writeCtl(); // a no-op while nothing changed; after a failed write it makes good what the page missed
      if (cancelled) { if (passing) arm(); else await runPasses(); return; } // a pass still going: its end arms, but until then this timer is the only thing keeping the wrapper alive
      const v = pendingCancel();
      if (v) {
        const why = whyCancel();
        if (why) refuse(v, why);
        else {
          // The first reading decides whether anything can be done at all: no reading, nothing ended, state refused.
          const probe = await members();
          if (!probe) refuse(v, WHY.noReading);
          else { accept(v); arm(); await beginCancel(); return; } // the timer runs through the first pass too
        }
      }
      await checkSlow();
    } catch (e) { log(`run-control: check failed: ${e?.message ?? e}`); }
    arm();
  }

  function arm() {
    if (stopped || timer != null) return;
    if (childDone && !cancelled) return; // the job is over: nothing left to watch
    timer = setTimer(() => { tick(); }, CHECK_MS, { ref: cancelled }); // a cancelling wrapper has no other work: its timer keeps it alive
  }

  return {
    /** Write `.ctl` (the sign that controls work) and start the 2 s check. */
    start() { if (stopped) return; writeCtl(); arm(); },
    /**
     * Right before the command starts. true = a cancel is waiting: do not start it. The control then answers
     * `cancelling` with nothing left, settled() resolves at once; release and exit CANCEL_EXIT.
     */
    checkBeforeSpawn() {
      if (cancelled) return true;
      const v = pendingCancel();
      if (!v) return false;
      accept(v);
      preSpawn = true;
      if (timer != null) { clearTimer(timer); timer = null; }
      return true;
    },
    /** True from the moment a cancel is accepted: the wrapper stops its probe and tracking ticks. */
    get quiet() { return cancelled; },
    get cancelled() { return cancelled; },
    /** The `at` of the accepted request (for cancelMessage), or null. */
    get cancelAt() { return cancelAt; },
    /** True when the wait hit its limit with processes left; `left` then names them. */
    get gaveUp() { return gaveUp; },
    get left() { return left.map((l) => ({ ...l })); },
    /** Resolves when a fresh reading shows no target left, or at once when nothing was cancelled. */
    settled() {
      if (!cancelled || stopped) return Promise.resolve();
      if (preSpawn) return Promise.resolve(); // cancelled before the command started: nothing ran
      if (settledOnce) return Promise.resolve();
      const p = new Promise((r) => { waiters.push(r); });
      arm(); // the passes go on even if the last one ran before anyone asked
      return p;
    },
    /**
     * One fresh reading of the process table, right before the cancel record is written: the spared programs of the last pass that
     * still run (same pid AND same start time). Null when the reading fails (the caller keeps the last pass). One reading, no retry, never throws.
     */
    async sparedStillRunning() {
      if (spared.length === 0) return [];
      try {
        const rows = await snapshot();
        if (!Array.isArray(rows)) return null;
        const byPid = new Map(rows.map((r) => [r?.pid, r]));
        return spared.filter((s) => { const r = byPid.get(s.pid); return r != null && timeOf(r.creationTime) === timeOf(s.start); }).map((s) => ({ ...s }));
      } catch { return null; }
    },
    /** The child (the shell) has exited. Without a cancel the check stops; with one the passes go on. */
    childGone() { childDone = true; if (!cancelled && timer != null) { clearTimer(timer); timer = null; } },
    /** End of the run: stops the timer and frees anyone still waiting in settled(). Leaves the files to the ledger. */
    stop() { stopped = true; if (timer != null) { clearTimer(timer); timer = null; } resolveWaiters(); },
  };
}
