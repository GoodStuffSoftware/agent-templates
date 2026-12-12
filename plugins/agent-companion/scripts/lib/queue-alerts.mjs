// plugins/agent-companion/scripts/lib/queue-alerts.mjs: the resource queue raises its own alerts.
//
// Five kinds: freeze (a waiter is stuck with the box mostly free and no grants), long-wait, outside-load
// (sustained cpu that is neither ours nor admission's), lease-over-declared (a warm lease far over its declared size,
// ADR 0015) and reap (leftover processes stopped outside the normal release).
// Computed only inside work the queue already does (the waiter's announce tick, resourceStatus(), the reap log): no
// daemon, timer or loop, and nothing here spawns a process. Machine-wide, an evaluation runs at most once a minute,
// guarded by `checkedAt` in <ledger>/alerts-state.json.
//
// Files in the ledger folder (both advisory; a failure to read or write either never reaches the queue):
//   alerts.jsonl        one row per open, repeat (at most every repeatMs while still true) and resolve.
//   alerts-state.json   {v:1, checkedAt, cpuAt, streak, open: {<key>: {kind, firstAt, lastAt, lastWrittenAt, count, summary, expiresAt?, cls?, quiet?}}}
//   alerts-state.lock   held (exclusive create) while one process reads, evaluates, writes and appends; a process that finds it
//                       held skips its turn and never waits; a lock older than lockStaleMs (a crash) is broken.
// An over-declared alert for a run with a class (cls) while the machine is not overloaded is `quiet: true`: `status` lists it,
// the session line does not. Every row still goes to alerts.jsonl.
// The session-line hook (hooks/lib/resource-line.mjs) reads `open` directly, so `kind`, `firstAt`, `lastAt` and `summary`
// are a contract: the outside-load summary contains "outside ~N"; reap events hide 15 min after firstAt; a condition
// alert nobody re-checked for 2 h is hidden.
import {
  readFileSync, writeFileSync, renameSync, unlinkSync, statSync, openSync, readSync, closeSync, mkdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { appendRotatingJsonl } from './resource-rules.mjs';

export const ALERT_DEFAULTS = Object.freeze({
  checkMs: 60_000, // one evaluation per minute machine-wide
  freezeWaitMs: 10 * 60_000, freezeBoxShare: 0.5, freezeOutsideMax: 8, freezeNoGrantMs: 10 * 60_000,
  longWaitMs: 20 * 60_000,
  outsideCores: 12, outsideStreak: 2, outsideStreakGapMs: 50_000, outsideStreakMaxGapMs: 10 * 60_000,
  repeatMs: 30 * 60_000, // an open alert is written again at most this often
  eventTtlMs: 15 * 60_000, // reap alerts close by themselves after this
  staleMs: 2 * 3600_000, // an open condition nobody could re-check for this long is closed
  maxOpen: 20,
  lockStaleMs: 10_000, // alerts-state.lock older than this is a crashed holder's and is broken
});

export const alertsFile = (dir) => join(dir, 'alerts.jsonl');
export const alertsStateFile = (dir) => join(dir, 'alerts-state.json');
export const alertsLockFile = (dir) => join(dir, 'alerts-state.lock');

const RANK = { freeze: 0, 'outside-load': 1, 'long-wait': 2, 'lease-over-declared': 3, reap: 4 };
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}~` : t; };
const round1 = (n) => Math.round(num(n) * 10) / 10;
export function minText(ms) { return `${Math.max(0, Math.round(num(ms) / 60_000))}m`; }

export const emptyState = () => ({ v: 1, checkedAt: 0, cpuAt: 0, streak: {}, open: {} });

const FUTURE_SLACK_MS = 60_000; // a recorded time further ahead of the clock than this is a clock step or a corrupt value

/**
 * The state file, repaired: any missing, corrupt or odd content gives (the valid part of) an empty state. Never throws.
 * With `now`, a time more than a minute ahead of it is not trusted (a clock stepped back, a corrupt value): `checkedAt`,
 * `cpuAt` and a streak with such a time are dropped, an alert's `firstAt`, `lastAt` and `lastWrittenAt` are clamped to
 * `now`, and an `expiresAt` further out than an event can live is clamped to `now + eventTtlMs`. Without `now`, no check.
 */
export function readAlertsState(dir, now = null, cfg = ALERT_DEFAULTS) {
  const out = emptyState();
  const limit = Number.isFinite(now) ? now + FUTURE_SLACK_MS : Infinity;
  const past = (v) => (v > limit ? now : v);
  let d;
  try { d = JSON.parse(readFileSync(alertsStateFile(dir), 'utf8')); } catch { return out; }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return out;
  out.checkedAt = Math.max(0, num(d.checkedAt)); out.cpuAt = Math.max(0, num(d.cpuAt));
  if (out.checkedAt > limit) out.checkedAt = 0;
  if (out.cpuAt > limit) out.cpuAt = 0;
  if (d.streak && typeof d.streak === 'object' && !Array.isArray(d.streak)) {
    for (const [k, v] of Object.entries(d.streak)) if (v && typeof v === 'object' && num(v.n) > 0 && num(v.lastAt) <= limit) out.streak[k] = { n: Math.trunc(num(v.n)), lastAt: num(v.lastAt) };
  }
  if (d.open && typeof d.open === 'object' && !Array.isArray(d.open)) {
    for (const [k, a] of Object.entries(d.open)) {
      if (!a || typeof a !== 'object' || typeof a.kind !== 'string' || !a.kind) continue;
      const firstAt = past(num(a.firstAt));
      out.open[k] = {
        kind: a.kind, firstAt, lastAt: past(num(a.lastAt)) || firstAt, lastWrittenAt: past(num(a.lastWrittenAt)) || firstAt,
        count: Math.max(1, Math.trunc(num(a.count)) || 1), summary: String(a.summary ?? ''),
        ...(typeof a.cls === 'string' && a.cls ? { cls: clip(a.cls, 40) } : {}),
        ...(a.quiet === true ? { quiet: true } : {}),
        ...(num(a.expiresAt) > 0 ? { expiresAt: Number.isFinite(now) ? Math.min(num(a.expiresAt), now + cfg.eventTtlMs + FUTURE_SLACK_MS) : num(a.expiresAt) } : {}),
      };
    }
  }
  return out;
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait available */ } };

/** Write-temp-then-rename. A Windows reader can hold the target for a moment, so a rename is retried a few times. Never throws. */
export function writeAlertsState(dir, state) {
  const file = alertsStateFile(dir);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(state));
    for (let attempt = 0; ; attempt += 1) {
      try { renameSync(tmp, file); return true; } catch (err) {
        if (attempt >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        sleepSync(10 + attempt * 10);
      }
    }
  } catch {
    try { unlinkSync(tmp); } catch { /* not there */ }
    return false;
  }
}

/** Append one row to alerts.jsonl (512 KB, one rotated generation). Never throws. */
export function appendAlert(dir, rowObj) { appendRotatingJsonl(alertsFile(dir), rowObj); }

/** The `ts` of the newest row in grants.jsonl (its last 16 KB only), or null. Never throws. */
export function lastGrantAt(dir) {
  let fd = null;
  try {
    const file = join(dir, 'grants.jsonl');
    const size = statSync(file).size;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    fd = openSync(file, 'r');
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i]) continue;
      try { const ts = Number(JSON.parse(lines[i]).ts); if (Number.isFinite(ts) && ts > 0) return ts; } catch { /* torn first line or partial write */ }
    }
  } catch { /* none */ } finally { if (fd !== null) try { closeSync(fd); } catch { /* closed */ } }
  return null;
}

// ---------------------------------------------------------------- conditions

function conditions(input, cfg, state, now) {
  const queue = Array.isArray(input.queue) ? input.queue : [];
  const box = input.box ?? { held: 0, capacity: 0 };
  const cpu = input.cpu ?? null;
  const outside = cpu && cpu.outside !== null && cpu.outside !== undefined && Number.isFinite(Number(cpu.outside)) ? Number(cpu.outside) : null;
  const decided = new Set(['freeze', 'long-wait']);
  const active = {};
  const boxTxt = `box ${round1(box.held)}/${num(box.capacity)}`;

  const waiting = queue.filter((t) => !t.paused).sort((a, b) => num(b.waitedMs) - num(a.waitedMs));
  // freeze: the oldest box waiter has waited long, the box is at most half held, outside load is small or unknown, and nothing was granted lately.
  const head = waiting.find((t) => t.wantsBox !== false);
  const sinceGrant = input.lastGrantAt == null ? null : now - num(input.lastGrantAt);
  if (head && num(head.waitedMs) >= cfg.freezeWaitMs && num(box.held) <= cfg.freezeBoxShare * num(box.capacity)
    && (outside === null || outside < cfg.freezeOutsideMax) && (sinceGrant === null || sinceGrant >= cfg.freezeNoGrantMs)) {
    active.freeze = {
      kind: 'freeze',
      summary: `oldest waiter [${clip(head.label || head.id, 40)}] waited ${minText(head.waitedMs)} with ${boxTxt}, `
        + `${outside === null ? 'outside unknown' : `outside ~${round1(outside)}`}, ${sinceGrant === null ? 'no grant on record' : `no grant for ${minText(sinceGrant)}`}`,
      evidence: {
        id: head.id, label: clip(head.label, 60), waitedMs: num(head.waitedMs), box: { held: round1(box.held), capacity: num(box.capacity) }, outside,
        lastGrantAt: input.lastGrantAt ?? null, ...(head.why ? { why: clip(head.why, 200) } : {}),
      },
    };
  }
  // long-wait: any waiter that is not paused has waited the long-wait time.
  const longs = waiting.filter((t) => num(t.waitedMs) >= cfg.longWaitMs);
  if (longs.length) {
    const top = longs[0];
    active['long-wait'] = {
      kind: 'long-wait',
      summary: `${longs.length} waiting ${minText(cfg.longWaitMs)}+, longest ${minText(top.waitedMs)} [${clip(top.label || top.id, 40)}]${top.why ? `: ${clip(top.why, 120)}` : ''}`,
      evidence: { count: longs.length, id: top.id, label: clip(top.label, 60), waitedMs: num(top.waitedMs), ...(top.why ? { why: clip(top.why, 200) } : {}) },
    };
  }
  // outside-load: needs a known outside figure and a non-empty queue, on outsideStreak checks at least outsideStreakGapMs apart.
  const streak = { ...state.streak };
  if (outside !== null) {
    decided.add('outside-load');
    if (outside >= cfg.outsideCores && queue.length > 0) {
      const prev = streak['outside-load'];
      if (!prev || now - prev.lastAt > cfg.outsideStreakMaxGapMs) streak['outside-load'] = { n: 1, lastAt: now };
      else if (now - prev.lastAt >= cfg.outsideStreakGapMs) streak['outside-load'] = { n: prev.n + 1, lastAt: now };
    } else delete streak['outside-load'];
    const s = streak['outside-load'];
    if (s && s.n >= cfg.outsideStreak) {
      active['outside-load'] = {
        kind: 'outside-load',
        summary: `outside ~${round1(outside)} cores on ${s.n} checks, ${queue.length} waiting, ${boxTxt}`,
        evidence: {
          busy: round1(cpu.busy), ours: round1(cpu.ours), charged: round1(cpu.charged), overage: round1(cpu.overage), outside: round1(outside),
          sampleAgeMs: cpu.sampleAgeMs ?? null, queue: queue.length,
          top: (Array.isArray(cpu.top) ? cpu.top : []).slice(0, 3).map((l) => ({ id: l.id, label: clip(l.label, 40), declared: l.declared, measured: l.measured })),
        },
      };
    }
  }
  // lease-over-declared: one alert per lease the wrapper flagged (use.over), keyed over:<lease id>. It closes when the
  // lease comes back under (the wrapper clears the flag after two quiet ticks) or ends. Decided whenever the input lists leases.
  if (Array.isArray(input.over)) {
    for (const k of Object.keys(state.open ?? {})) if (k.startsWith('over:')) decided.add(k);
    const busy = cpu && Number.isFinite(Number(cpu.busy)) ? Number(cpu.busy) : null;
    const threshold = Number.isFinite(Number(input.overloadThreshold)) ? Number(input.overloadThreshold) : null;
    const overloaded = busy !== null && threshold !== null && busy > threshold;
    for (const l of input.over.slice(0, 10)) {
      const key = `over:${l.id}`;
      decided.add(key);
      const cls = typeof l.cls === 'string' && l.cls ? clip(l.cls, 40) : '';
      const quiet = cls !== '' && !overloaded; // a known run class on a machine that is not overloaded: status only
      active[key] = {
        kind: 'lease-over-declared', ...(cls ? { cls } : {}), ...(quiet ? { quiet: true } : {}),
        summary: Number.isFinite(l.triggered)
          ? `lease [${clip(l.label || l.id, 40)}] ran at ${round1(l.triggered)} cores (declared ${round1(l.declared)}), now ${round1(l.measured)}: ${l.action || 'flagged only'}`
          : `lease [${clip(l.label || l.id, 40)}] uses ${round1(l.measured)} cores, declared ${round1(l.declared)}: ${l.action || 'flagged only'}`,
        evidence: { id: l.id, label: clip(l.label, 60), declared: round1(l.declared), measured: round1(l.measured), ...(Number.isFinite(l.triggered) ? { triggered: round1(l.triggered) } : {}), action: l.action || 'flagged only', ...(cls ? { cls } : {}), ...(quiet ? { quiet: true } : {}) },
      };
    }
  }
  return { active, decided, streak };
}

// ---------------------------------------------------------------- evaluation

function mkRow(now, key, a, st, extra = {}) {
  return { v: 1, at: now, kind: a.kind, key, state: st, count: a.count ?? 1, firstAt: a.firstAt, summary: a.summary, ...extra };
}

/**
 * Pure: input = { now, box: {held, capacity}, queue: [{id, label, waitedMs, wantsBox, paused, why?}],
 *   cpu: {busy, ours, charged, overage, outside, sampleAgeMs, top: [{id, label, declared, measured}]} | null,
 *   lastGrantAt: ms | null }. Returns { state, rows } for the caller to persist; prevState is not changed.
 * An alert opens on the first evaluation it is true, is repeated at most every repeatMs while it stays true, and is
 * resolved on the first evaluation it is false. A condition the input cannot decide (outside load without a cpu figure)
 * keeps its state, until it has gone staleMs without a check.
 */
export function evaluateAlerts(input, prevState, cfg = ALERT_DEFAULTS) {
  const now = num(input.now);
  const prev = prevState ?? emptyState();
  const { active, decided, streak } = conditions(input, cfg, prev, now);
  const open = {}; const rows = [];
  for (const [key, a] of Object.entries(prev.open)) open[key] = { ...a };
  for (const key of new Set(['freeze', 'long-wait', 'outside-load', ...Object.keys(active), ...Object.keys(open).filter((k) => k.startsWith('over:'))])) {
    if (!decided.has(key)) continue;
    const cur = open[key]; const act = active[key];
    if (act && !cur) {
      open[key] = { kind: act.kind, firstAt: now, lastAt: now, lastWrittenAt: now, count: 1, summary: act.summary, ...(act.cls ? { cls: act.cls } : {}), ...(act.quiet ? { quiet: true } : {}) };
      rows.push(mkRow(now, key, open[key], 'open', { evidence: act.evidence }));
    } else if (act && cur) {
      cur.lastAt = now; cur.count += 1; cur.summary = act.summary;
      if (act.cls) cur.cls = act.cls; else delete cur.cls; // the class and the quiet flag follow the latest check: load can rise
      if (act.quiet) cur.quiet = true; else delete cur.quiet;
      if (now - cur.lastWrittenAt >= cfg.repeatMs) { cur.lastWrittenAt = now; rows.push(mkRow(now, key, cur, 'repeat', { evidence: act.evidence })); }
    } else if (!act && cur) {
      rows.push(mkRow(now, key, cur, 'resolved', { durationMs: Math.max(0, now - cur.firstAt) }));
      delete open[key];
    }
  }
  // Housekeeping: events past their TTL close by themselves; a condition nobody could re-check for staleMs is closed.
  for (const [key, a] of Object.entries(open)) {
    const isEvent = a.kind === 'reap';
    const expired = isEvent ? (num(a.expiresAt) > 0 ? now >= a.expiresAt : now - a.firstAt >= cfg.eventTtlMs)
      : (!decided.has(key) && now - a.lastAt >= cfg.staleMs);
    if (expired) { rows.push(mkRow(now, key, a, 'resolved', { durationMs: Math.max(0, now - a.firstAt), reason: isEvent ? 'expired' : 'stale' })); delete open[key]; }
  }
  // Cap: the oldest-checked entries go first.
  const keys = Object.keys(open);
  if (keys.length > cfg.maxOpen) {
    for (const key of keys.sort((x, y) => open[x].lastAt - open[y].lastAt).slice(0, keys.length - cfg.maxOpen)) {
      rows.push(mkRow(now, key, open[key], 'resolved', { reason: 'cap' })); delete open[key];
    }
  }
  return { state: { v: 1, checkedAt: now, cpuAt: input.cpu ? now : prev.cpuAt, streak, open }, rows };
}

/** Pure: record an event (a reap). Opens `key` once (its TTL starts then); the same key again only counts. Returns { state, rows }. */
export function noteEvent(prevState, { kind = 'reap', key, summary, evidence = null }, now, cfg = ALERT_DEFAULTS) {
  const prev = prevState ?? emptyState();
  const open = { ...prev.open };
  const rows = [];
  const cur = open[key];
  if (cur) { open[key] = { ...cur, lastAt: now, count: cur.count + 1, summary: clip(summary, 200) }; return { state: { ...prev, open }, rows }; }
  open[key] = { kind, firstAt: now, lastAt: now, lastWrittenAt: now, count: 1, summary: clip(summary, 200), expiresAt: now + cfg.eventTtlMs };
  rows.push(mkRow(now, key, open[key], 'open', { evidence }));
  const keys = Object.keys(open);
  if (keys.length > cfg.maxOpen) { // drop the oldest, never the one just opened
    const victim = keys.filter((k) => k !== key).sort((x, y) => open[x].lastAt - open[y].lastAt)[0];
    if (victim) { rows.push(mkRow(now, victim, open[victim], 'resolved', { reason: 'cap' })); delete open[victim]; }
  }
  return { state: { ...prev, open }, rows };
}

/** The open alerts that are still showing, most severe first, then oldest first: [{key, kind, since, lastAt, count, summary, cls?, quiet?}]. Pure. */
export function openAlerts(state, now, cfg = ALERT_DEFAULTS) {
  const out = [];
  for (const [key, a] of Object.entries(state?.open ?? {})) {
    if (!a || typeof a.kind !== 'string') continue;
    if (num(a.expiresAt) > 0 && now >= a.expiresAt) continue;
    if (a.kind === 'reap' && now - num(a.firstAt) >= cfg.eventTtlMs) continue;
    if (now - num(a.lastAt) >= cfg.staleMs) continue;
    out.push({ key, kind: a.kind, since: num(a.firstAt), lastAt: num(a.lastAt), count: num(a.count) || 1, summary: String(a.summary ?? ''), ...(a.cls ? { cls: String(a.cls) } : {}), ...(a.quiet === true ? { quiet: true } : {}) });
  }
  return out.sort((x, y) => (RANK[x.kind] ?? 9) - (RANK[y.kind] ?? 9) || x.since - y.since);
}

// ---------------------------------------------------------------- the persisted paths

/**
 * Take alerts-state.lock with an exclusive create. Returns true when held by us, false when another process holds it.
 * Never waits. A lock older than lockStaleMs (its holder crashed) is removed and taken once; a lock that cannot be
 * created for any other reason counts as held (the turn is skipped, nothing is written).
 */
export function takeAlertsLock(dir, cfg = ALERT_DEFAULTS) {
  const file = alertsLockFile(dir);
  try { mkdirSync(dir, { recursive: true }); } catch { /* the create below reports it */ }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { writeFileSync(file, `${process.pid} ${Date.now()}`, { flag: 'wx' }); return true; } catch (err) {
      if (err.code !== 'EEXIST') return false;
      let age = 0;
      try { age = Date.now() - statSync(file).mtimeMs; } catch { continue; } // vanished between the create and the stat: try again
      if (age < cfg.lockStaleMs) return false;
      try { unlinkSync(file); } catch { /* another process broke it first */ }
    }
  }
  return false;
}

export function releaseAlertsLock(dir) { try { unlinkSync(alertsLockFile(dir)); } catch { /* gone */ } }

/**
 * One guarded evaluation: skip when the last check is under checkMs old; else take the lock (a process that finds it
 * held skips its turn, it does not wait), read the state again under the lock, build the input, evaluate, write the
 * state (atomically) and append the rows. So two processes checking at the same moment write one opening row and one
 * resolved row. `build()` runs only when the check will happen, so a throttled call costs one small file read.
 * `withCpu` says the caller can supply a cpu figure: such a caller may run once more within the minute after a check
 * that had none (so a status call that saw no sample cannot starve outside-load detection).
 * Returns { ran, state, rows }. Throws only what `build` throws.
 */
export function runAlertCheck({ dir, now, build, withCpu = false, cfg = ALERT_DEFAULTS }) {
  const due = (st) => {
    const age = now - st.checkedAt; const cpuAge = now - st.cpuAt;
    const fresh = age >= 0 && age < cfg.checkMs; const cpuFresh = cpuAge >= 0 && cpuAge < cfg.checkMs;
    return !(fresh && (!withCpu || cpuFresh));
  };
  const first = readAlertsState(dir, now, cfg);
  if (!due(first)) return { ran: false, state: first, rows: [] };
  if (!takeAlertsLock(dir, cfg)) return { ran: false, state: first, rows: [] };
  try {
    const prev = readAlertsState(dir, now, cfg); // under the lock: nobody else writes between this read and our write
    if (!due(prev)) return { ran: false, state: prev, rows: [] }; // another process checked while we were taking the lock
    const input = build();
    if (!input) return { ran: false, state: prev, rows: [] };
    const { state, rows } = evaluateAlerts({ ...input, now }, prev, cfg);
    // A state that cannot be written would bring this evaluation back on every call and append the same rows each time: write nothing.
    if (!writeAlertsState(dir, state)) return { ran: false, state: prev, rows: [] };
    for (const r of rows) appendAlert(dir, r);
    return { ran: true, state, rows };
  } finally { releaseAlertsLock(dir); }
}

/**
 * Record an event (a reap) in both files. Not throttled: an event is rare and one-off. Never throws, never waits: when
 * the lock is held it tries once more at once, then gives up (a reap event is a hint; the reap itself is already logged).
 */
export function recordAlertEvent({ dir, now, event, cfg = ALERT_DEFAULTS }) {
  try {
    if (!takeAlertsLock(dir, cfg) && !takeAlertsLock(dir, cfg)) return { state: emptyState(), rows: [] };
    try {
      const { state, rows } = noteEvent(readAlertsState(dir, now, cfg), event, now, cfg);
      if (!writeAlertsState(dir, state)) return { state: emptyState(), rows: [] }; // a state that did not land must not leave rows behind
      for (const r of rows) appendAlert(dir, r);
      return { state, rows };
    } finally { releaseAlertsLock(dir); }
  } catch { return { state: emptyState(), rows: [] }; }
}
