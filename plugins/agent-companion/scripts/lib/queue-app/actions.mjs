// Queue app, stage 2: the controls for a waiting job (move up, move down, to the front, back to the normal place,
// pause, resume). More actions (cancel, and everything for running jobs) are added by one entry in ACTIONS below.
//
// A control is one small file next to the job's ticket, written through the queue's own exports (setTicketPause,
// clearTicketPause, setTicketOrder in scripts/ci-budget.mjs). The job's own wrapper reads it at its next poll and acts;
// this file never edits a ticket and never ends a process.
//
// Order of one action, always the same (run):
//   1. check the request against a FRESH reading: the job is still waiting, and it is the same wait the page showed
//      (same start of waiting), else "it has started already" or "it is gone";
//   2. check the rule of that action (a job of an older runner can only be paused; "already first"; ...);
//   3. write ONE row to control.jsonl (time, action, id, label), rotated like the queue's other jsonl files; if that
//      row cannot be written, nothing is changed;
//   4. call the export. A refusal from the queue ("no ticket": it left in the meantime) is turned into plain words.
// Actions run one at a time, so two clicks never work out their neighbours from the same reading.
//
// Pure parts (describeActions, decorateView, placeBetween) take plain objects; run() takes its seams from the caller.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  setTicketPause, clearTicketPause, setTicketOrder, setTicketCancel, setOperatorStop, clearOperatorStop, MAX_PAUSE_MS, CTL_VERSION, OPERATOR,
} from '../../ci-budget.mjs';
import { appendRotatingJsonl } from '../resource-rules.mjs';
import { minutesText } from './view.mjs';

export const DEFAULT_PAUSE_MIN = 60;
export const MAX_PAUSE_MIN = MAX_PAUSE_MS / 60_000; // the queue's own limit for a hold: 4 h
export const CONTROL_LOG = 'control.jsonl';

const ID_RE = /^[0-9a-f]{12}$/;
const GAP_MS = 1000; // room left before the first or after the last ticket of a line
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);

/** The key a ticket sorts by: where a move put it, else when it began to wait (as the queue itself sorts). */
export const sortKeyOf = (t) => (num(t.sortAt) > 0 ? num(t.sortAt) : num(t.createdAt));
const isFront = (t) => t.front === true;
const isMoved = (t) => isFront(t) || num(t.sortAt) > 0;
const isPaused = (t) => t.paused === true;
const hasCtl = (t) => num(t.ctl) >= CTL_VERSION;

/** A sort key strictly between lo and hi; either may be null (nothing on that side). null when there is no room. */
export function placeBetween(lo, hi) {
  if (lo === null && hi === null) return null;
  if (lo === null) return hi - GAP_MS;
  if (hi === null) return lo + GAP_MS;
  const mid = (lo + hi) / 2;
  return mid > lo && mid < hi ? mid : null;
}

// The tickets that compete with this one for a place: the ones at the front among themselves, the rest among themselves.
function lineOf(queue, entry) {
  return queue.filter((q) => isFront(q) === isFront(entry));
}
function neighbours(queue, entry, step) {
  const line = lineOf(queue, entry);
  const i = line.findIndex((q) => q.id === entry.id);
  if (i < 0) return null;
  const keyAt = (k) => (k >= 0 && k < line.length ? sortKeyOf(line[k]) : null);
  return step < 0 ? { i, last: line.length - 1, lo: keyAt(i - 2), hi: keyAt(i - 1) } : { i, last: line.length - 1, lo: keyAt(i + 1), hi: keyAt(i + 2) };
}

// Why a job cannot move further: one sentence, and the same one both ways when it is alone in its line.
function atEnd(entry, queue, which) {
  const front = isFront(entry);
  if (lineOf(queue, entry).length === 1) return front ? 'It is the only job at the front.' : 'It is the only job in line.';
  return front ? `It is already ${which} of the jobs at the front.` : `It is already ${which} in line.`;
}

const OLD_RUNNER = 'This job was started by an older version of the queue tool, so it can only be paused.';

// One entry per action. `shows(entry)`: the button belongs on this job at all. `why(entry, queue)`: why it can't be used now ('' when it can).
// `plan(entry, queue, now)`: { call(dir, id) -> {ok, code?}, detail } or { error } (no room to place it). `done`: the plain sentence after it worked.
export const ACTIONS = {
  'move-up': {
    label: 'Move up', needsCtl: true, shows: () => true,
    why: (e, q) => (!hasCtl(e) ? OLD_RUNNER : neighbours(q, e, -1)?.i === 0 ? atEnd(e, q, 'first') : ''),
    plan(e, q) {
      const n = neighbours(q, e, -1);
      const sortAt = n ? placeBetween(n.lo, n.hi) : null;
      return sortAt === null ? { error: 'There is no room between the two jobs above it to put it there. Try again in a moment.' } : { call: (dir, id) => setTicketOrder(dir, id, { sortAt }), detail: { sortAt } };
    },
    done: 'Moved up one place.',
  },
  'move-down': {
    label: 'Move down', needsCtl: true, shows: () => true,
    why: (e, q) => { const n = neighbours(q, e, 1); return !hasCtl(e) ? OLD_RUNNER : n && n.i === n.last ? atEnd(e, q, 'last') : ''; },
    plan(e, q) {
      const n = neighbours(q, e, 1);
      const sortAt = n ? placeBetween(n.lo, n.hi) : null;
      return sortAt === null ? { error: 'There is no room between the two jobs below it to put it there. Try again in a moment.' } : { call: (dir, id) => setTicketOrder(dir, id, { sortAt }), detail: { sortAt } };
    },
    done: 'Moved down one place.',
  },
  // Drag and drop: stand before the job whose id is body.before (null: last of its line). Has no button; the page's handle sends it.
  place: {
    label: 'Move', needsCtl: true, shows: () => false,
    why: (e) => (!hasCtl(e) ? OLD_RUNNER : ''),
    plan(e, q, now, body) {
      const line = lineOf(q, e).filter((x) => x.id !== e.id);
      const at = body?.before ? line.findIndex((x) => x.id === body.before) : line.length;
      if (at < 0) return { error: 'That place is among jobs of another kind (the ones at the front stay apart). Drop it among its own.' };
      const sortAt = placeBetween(at > 0 ? sortKeyOf(line[at - 1]) : null, at < line.length ? sortKeyOf(line[at]) : null);
      return sortAt === null ? { error: 'There is no room at that place. Try again in a moment.' } : { call: (dir, id) => setTicketOrder(dir, id, { sortAt }), detail: { sortAt } };
    },
    done: 'Moved.',
  },
  front: {
    label: 'To the front', needsCtl: true, shows: (e) => !isFront(e),
    why: (e) => (!hasCtl(e) ? OLD_RUNNER : ''),
    plan(e, q) {
      // Before the other jobs at the front, so it is the first of them. It still waits for slots, cores and memory like any job.
      const others = q.filter((x) => x.id !== e.id && isFront(x)).map(sortKeyOf);
      const opts = others.length ? { front: true, sortAt: Math.min(...others) - GAP_MS } : { front: true };
      return { call: (dir, id) => setTicketOrder(dir, id, opts), detail: opts };
    },
    done: 'Moved to the front. It starts next once the slots, cores and memory it needs are free.',
  },
  normal: {
    label: 'Normal place', needsCtl: true, shows: (e) => isMoved(e),
    why: (e) => (!hasCtl(e) ? OLD_RUNNER : ''),
    plan: () => ({ call: (dir, id) => setTicketOrder(dir, id, { sortAt: null, front: false }), detail: {} }),
    done: 'Back in its normal place in line.',
  },
  pause: {
    label: 'Pause', needsCtl: false, shows: (e) => !isPaused(e),
    why: () => '',
    plan(e, q, now, body) {
      const min = pauseMinutes(body?.minutes);
      return { call: (dir, id) => setTicketPause(dir, id, { until: now + min * 60_000 }), detail: { minutes: min }, min };
    },
    done: (plan) => `Paused for ${minutesText(plan.min * 60_000)}. It keeps its place and will not start until then or until you resume it.`,
  },
  resume: {
    label: 'Resume', needsCtl: false, shows: (e) => isPaused(e),
    why: () => '',
    plan: () => ({ call: (dir, id) => clearTicketPause(dir, id), detail: {} }),
    done: 'Resumed. It keeps its place in line.',
  },
  // Cancel: the job's wrapper ends it at its next poll, its command never runs, and its session is told. The queue refuses when the
  // job has started in the meantime (code 'started'); then nothing is cancelled.
  cancel: {
    label: 'Cancel', needsCtl: true, shows: () => true,
    why: (e) => (!hasCtl(e) ? OLD_RUNNER : e.kind && e.kind !== 'run' ? 'This kind of job cannot be cancelled here.' : ''),
    plan: () => ({ call: (dir, id) => setTicketCancel(dir, id), detail: {} }),
    done: 'Cancelling. Its command will not run, and the session that started it is told it was cancelled.',
  },
  // The two controls for the whole queue: no job, no button on a row. The page has its own place for each.
  stop: {
    label: 'Stop new jobs', global: true, shows: () => false, why: () => '',
    plan(e, q, now, body) {
      const min = stopMinutes(body?.minutes);
      return { call: (dir) => setOperatorStop(dir, { until: now + min * 60_000 }), detail: { minutes: min }, min };
    },
    done: (plan) => `New jobs are stopped for ${minutesText(plan.min * 60_000)}. Running jobs carry on.`,
  },
  unstop: {
    label: 'Let them start again', global: true, shows: () => false, why: () => '',
    plan: () => ({ call: (dir) => clearOperatorStop(dir), detail: {} }),
    done: 'New jobs can start again.',
  },
};

export const DEFAULT_STOP_MIN = 60;
function stopMinutes(m) {
  const n = Number(m);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_STOP_MIN;
  return Math.max(1, Math.min(MAX_PAUSE_MIN, Math.round(n))); // the queue caps a stop at the same 4 h
}

// The plain words for a refusal from the queue, by its code. An unknown code shows the queue's own text, never nothing.
function refusalWords(res, label) {
  const own = (s) => (typeof s === 'string' ? s.split(/\r?\n/)[0].trim().slice(0, 200) : '');
  switch (res.code) {
    case 'busy': return { code: 'busy', message: 'The queue is busy. Try again.' };
    case 'started': return { code: 'started', message: 'It has started already, so it was not cancelled.' };
    case 'no-ctl': return { code: 'not-possible', message: OLD_RUNNER };
    case 'old-neighbour': {
      const who = own(res.label) || own(res.neighbour) || own(res.behind) || label || 'that job';
      return { code: 'not-possible', message: `It cannot go behind ${who}, which an older version queued.` };
    }
    case 'bad-id': return { code: 'bad-request', message: 'That job number is not valid.' };
    default: return { code: 'failed', message: own(res.error) || 'The queue did not accept the change. Nothing was changed.' };
  }
}

function pauseMinutes(m) {
  const n = Number(m);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PAUSE_MIN;
  return Math.max(1, Math.min(MAX_PAUSE_MIN, Math.round(n)));
}

/** What can be done to one waiting job now: { name: { label, ok, why } } for the actions that belong on it. */
export function describeActions(entry, queue) {
  const out = {};
  for (const [name, a] of Object.entries(ACTIONS)) {
    if (!a.shows(entry)) continue;
    const why = a.why(entry, queue);
    out[name] = why ? { label: a.label, ok: false, why } : { label: a.label, ok: true };
  }
  return out;
}

/**
 * Add what the page needs to the waiting jobs of a view (in place): ctl, front, moved, pausedBy ('you' for the operator, 'session'
 * for a hold a session made) and, when controls are on, the actions list. `status` is the reading the view was built from.
 */
export function decorateView(view, status, { enabled }) {
  if (!view || !Array.isArray(view.waiting)) return view;
  const queue = Array.isArray(status?.queue) ? status.queue : [];
  const byId = new Map(queue.map((q) => [q.id, q]));
  for (const job of view.waiting) {
    const e = byId.get(job.id);
    if (!e) continue;
    job.ctl = hasCtl(e);
    job.front = isFront(e);
    job.moved = isMoved(e);
    job.pausedBy = !isPaused(e) ? '' : e.pausedBy === OPERATOR ? 'you' : 'session';
    job.pausedUntil = typeof e.pausedUntil === 'number' ? e.pausedUntil : null;
    job.actions = enabled ? describeActions(e, queue) : {};
    job.canDrag = enabled && hasCtl(e) && lineOf(queue, e).length > 1;
  }
  return view;
}

/**
 * Whether the page may carry controls. View only when an agent session started the app, so an agent cannot move jobs in the real
 * queue; the exception is a queue of its own (CI_BUDGET_DIR pointing away from the default folder). A normal terminal has them.
 */
export function controlMode(env, defaultDir, dir) {
  const agent = Boolean(env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID);
  const own = Boolean(env.CI_BUDGET_DIR) && String(dir) !== String(defaultDir);
  if (!agent) return { enabled: true, why: '' };
  if (own) return { enabled: true, why: '' };
  return { enabled: false, why: 'View only: this window was started from inside an agent session, so it cannot change the real queue. Start the app from a normal terminal to get the controls.' };
}

/**
 * The runner of actions. seams: dir (the ledger folder), readStatus() -> a fresh status, now(), log(row) -> true when written.
 * run(body) -> { ok: true, action, id, message } or { ok: false, code, message }; never throws.
 */
export function createActions({ dir, readStatus, now = Date.now, log = null, ops = null, ender = null } = {}) {
  const writeLog = log ?? ((row) => {
    const file = join(dir, CONTROL_LOG);
    appendRotatingJsonl(file, row);
    return existsSync(file);
  });
  let chain = Promise.resolve();

  function wasStarted(status, id, label, queuedAt) {
    for (const r of Array.isArray(status?.resources) ? status.resources : []) {
      for (const h of Array.isArray(r?.holders) ? r.holders : []) {
        if (h?.tid === id) return true;
        if (label && h?.label === label && num(h.startedAt) >= queuedAt) return true; // older readings carry no tid
      }
    }
    return false;
  }
  const goneWords = (started) => (started ? 'It has started already, so it can no longer be changed here.' : 'It is gone: it ended or was cancelled, so there is nothing to change.');

  // End programs outside the queue (end.mjs): a fresh reading, the same one row in the log, then the processes. Nothing is
  // ended when the row cannot be written.
  async function doEnd(b) {
    if (!ender) return { ok: false, code: 'not-possible', message: 'Ending programs is not available here.' };
    const prep = await ender.prepare(b);
    if (!prep.ok) return prep;
    if (prep.targets.length) {
      const written = writeLog({
        at: now(), action: 'end', id: null, label: String(prep.targets[0].groupName || '').slice(0, 160), group: prep.group,
        asked: prep.asked, targets: prep.targets.map((t) => ({ pid: t.pid, start: t.start, name: t.name })),
        leftAlone: prep.leftAlone.length, gone: prep.gone.length,
      });
      if (!written) return { ok: false, code: 'log-failed', message: 'The action log could not be written, so nothing was changed.' };
    }
    return ender.execute(prep);
  }

  async function doRun(body) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (b.action === 'end') return doEnd(b);
    const action = ACTIONS[b.action] ? b.action : null;
    if (!action) return { ok: false, code: 'bad-request', message: 'That action is not known.' };
    if (ACTIONS[action].global) return doGlobal(action, b);
    if (typeof b.id !== 'string' || !ID_RE.test(b.id)) return { ok: false, code: 'bad-request', message: 'That job number is not valid.' };
    if (!Number.isFinite(b.queuedAt)) return { ok: false, code: 'bad-request', message: 'The request did not say which wait it was for.' };
    let status;
    try { status = await readStatus(); } catch (e) { status = null; }
    if (!status || status.ok === false || !Array.isArray(status.queue)) return { ok: false, code: 'unreadable', message: 'The queue could not be read just now, so nothing was changed.' };
    const label = typeof b.label === 'string' ? b.label.slice(0, 160) : '';
    const entry = status.queue.find((q) => q.id === b.id);
    if (!entry) return { ok: false, code: 'gone', message: goneWords(wasStarted(status, b.id, label, b.queuedAt)) };
    if (num(entry.createdAt) !== b.queuedAt) return { ok: false, code: 'gone', message: goneWords(false) };
    const a = ACTIONS[action];
    const why = a.why(entry, status.queue);
    if (why) return { ok: false, code: 'not-possible', message: why };
    const plan = a.plan(entry, status.queue, now(), b);
    if (plan.error) return { ok: false, code: 'no-room', message: plan.error };
    const at = now();
    const written = writeLog({ at, action, id: b.id, label: String(entry.label || label || '').slice(0, 160), ...plan.detail });
    if (!written) return { ok: false, code: 'log-failed', message: 'The action log could not be written, so nothing was changed.' };
    const call = ops?.[action] ?? plan.call;
    const res = call(dir, b.id) ?? { ok: false, code: 'io' };
    if (res.ok) return { ok: true, action, id: b.id, message: typeof a.done === 'function' ? a.done(plan) : a.done };
    if (res.code === 'no-ticket') {
      let again = null;
      try { again = await readStatus(); } catch { /* the plain words below still hold */ }
      return { ok: false, code: 'gone', message: goneWords(wasStarted(again, b.id, label, b.queuedAt)) };
    }
    return { ok: false, ...refusalWords(res, '') };
  }

  // Stop new jobs / let them start again: no job and no wait to check, only the same log row first and the same plain refusals.
  function doGlobal(action, b) {
    const a = ACTIONS[action];
    const plan = a.plan(null, [], now(), b);
    const written = writeLog({ at: now(), action, id: null, label: '', ...plan.detail });
    if (!written) return { ok: false, code: 'log-failed', message: 'The action log could not be written, so nothing was changed.' };
    const call = ops?.[action] ?? plan.call;
    const res = call(dir) ?? { ok: false, code: 'io' };
    if (res.ok) return { ok: true, action, id: null, message: typeof a.done === 'function' ? a.done(plan) : a.done };
    return { ok: false, ...refusalWords(res, '') };
  }

  return {
    run(body) {
      const next = chain.then(() => doRun(body), () => doRun(body));
      chain = next.catch(() => {});
      return next.catch(() => ({ ok: false, code: 'failed', message: 'The change could not be made. Nothing was changed.' }));
    },
  };
}
