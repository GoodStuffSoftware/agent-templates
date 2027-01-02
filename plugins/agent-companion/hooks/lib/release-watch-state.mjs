// State for the post-release watch (scripts/release-watch.mjs), shared with the hooks that show or honour it.
//
// Files, all under <state root>/state/ (fail open on a missing or unparseable file):
//   release-watch-run.json    the schedule for the newest install: T, version, due[], done[], prevT
//   release-watch-flag.json   the open flag: flags[], notifiedAt, ackedAt, clearedAt, cooldown{}
//   release-hold.json         the hold: { since, version, reason, flags, workers, clearedAt, writtenBy }. Only the check writes it (maybeHold), and a record counts only when
//                             (1) release-watch-checks.jsonl has a 'hold' row whose `at` equals its `since` and (2) a flag in it is on the HOLD_FLAGS allow-list today.
//                             Only waste and broken-worker flags are on that list; every other flag (usage cost and speed, watch health, anything added later) notifies and never holds.
//                             Any other hold file is ignored everywhere; the tick (or the operator's clear) copies it to a dated .ignored file and removes it.
//   release-hold-sessions.json  sessions shown the hold notice or refused by it: { holdSince, sessions[], clearedAt, noticed{} }
//   release-owner.json          the session that last ran `claude plugin install|update agent-companion`: { session, at, transcriptPath }
//   release-watch-checks.jsonl  one row per check and per clear (and one row for a tick that never finished)
//   release-watch-tick.json     the last tick: start, pid, version, end, milliseconds, analyses, what it did; one small file, rewritten each tick
// AGENT_COMPANION_FAKE_NOW moves the clock for tests. Nothing here throws.

import { readFileSync, writeFileSync, appendFileSync, existsSync, unlinkSync, renameSync, mkdirSync, openSync, fstatSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { join, resolve as resolvePath, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { stateDir, opt, claudeDir } from './context.mjs';
import { createRequire } from 'node:module';
import { normalizeSignature } from './designed-denies.mjs';

// Every read-modify-write of release-hold-sessions.json and release-hold-message-pending.json runs under the shared lock helper
// (lib/file-lock.mjs): a lead's noteHeld and a worker's denied-call noteHeld, or two clears, would otherwise lose one update.
// Fails open: a lock not taken in 1.5 s runs the write unlocked.
// The helper loads on the first locked write, not at import: every spawn imports this module for the hold check, and a plain spawn must not load the lock helper (tests/premium-window-lock.test.mjs).
let lockHelper;
const locked = (file, fn) => {
  if (!lockHelper) { try { lockHelper = createRequire(import.meta.url)('./file-lock.mjs').withFileLock; } catch { lockHelper = (_f, f) => f(); } }
  return lockHelper(`${file}.lock`, fn, { waitMs: 1500, staleMs: 5000, failOpen: true });
};

export const COOLDOWN_MS = 4 * 3600e3;
export const WORSEN_FACTOR = 2;

export const now = () => {
  const f = process.env.AGENT_COMPANION_FAKE_NOW;
  if (f) { const t = /^\d+$/.test(f) ? Number(f) : Date.parse(f); if (t > 0) return t; }
  return Date.now();
};

export const paths = () => {
  const d = stateDir();
  return {
    run: join(d, 'release-watch-run.json'),
    flag: join(d, 'release-watch-flag.json'),
    hold: join(d, 'release-hold.json'),
    checks: join(d, 'release-watch-checks.jsonl'),
    standing: join(d, 'release-watch-standing.json'),
    outages: join(d, 'release-watch-outages.json'),
    heldSessions: join(d, 'release-hold-sessions.json'),
    messagePending: join(d, 'release-hold-message-pending.json'),
    owner: join(d, 'release-owner.json'),
    scopeNotice: join(d, 'release-hold-scope-notice.json'),
    notices: join(d, 'release-watch-notices.json'),
    tick: join(d, 'release-watch-tick.json'),
  };
};

export function readJson(file) {
  try {
    if (!existsSync(file)) return null;
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

export function writeJson(file, obj) {
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 1));
    renameSync(tmp, file);
    return true;
  } catch { return false; }
}

export function appendRow(row) {
  try { appendFileSync(paths().checks, JSON.stringify(row) + '\n'); return true; } catch { return false; }
}

const iso = (t) => new Date(t).toISOString();

// Every row of the checks file (checks, holds, clears), oldest first. Fails open to [].
export function readRows() {
  try { return readFileSync(paths().checks, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}

// ---- flag ----
export function readFlag() { return readJson(paths().flag); }
export function flagIsOpen(f = readFlag()) { return !!(f && Array.isArray(f.flags) && f.flags.length && !f.clearedAt); }

// 0.36.20: what each flag of an open episode says about itself, read from the flag and, for a flag stored before it carried this, from the checks file.
// A flag now stores `flaggedOn` (the releases whose own window flagged it), `raisedAt` (when this flag first appeared in the episode, not the episode's start)
// and its own check and window. A flag stored earlier is read, never rewritten:
//  - release: `flaggedOn`; else the release of `versions` (the values per release at that check) with the highest value (every metric flags when it is high). With
//    neither, the stored `version` stands only when the check that raised it had one release in its chain (or there is no check row to tell otherwise: `releaseBasis`
//    'stored'); a chain of several releases and no value per release cannot be placed: `release` is null and `releaseBasis` 'unplaced'. (Before 0.36.20 the stored version
//    was the oldest release due at the check, so a number measured on 0.36.18 sat under 0.36.17.)
//  - window and check: the stored pair, else those of the check row that raised it (the last row of this episode with the same name and value). A stored check without a
//    stored window is not trusted (an older stamp could carry the label of another check), so the pair comes from the row; with no such row the stored values stay.
//  - raisedAt: the first row of the run of checks that raised this flag on this release, walking back from that row; a check that raised it on another release starts a new run.
export function resolveFlags(flag, rows = readRows()) {
  if (!flag || !Array.isArray(flag.flags)) return [];
  const peak = (v) => { const e = Object.entries(v && typeof v === 'object' ? v : {}).filter(([, n]) => typeof n === 'number'); return e.length ? e.sort((a, b) => b[1] - a[1])[0][0] : null; };
  // The release of one flag as one check (or the flag file) shows it: [release, basis].
  const place = (x, row, fallback) => {
    if (Array.isArray(x.flaggedOn) && x.flaggedOn.length) return [x.flaggedOn[x.flaggedOn.length - 1], 'flaggedOn'];
    const p = peak(x.versions); if (p) return [p, 'versions'];
    const chain = row && row.byVersion && typeof row.byVersion === 'object' ? Object.keys(row.byVersion).length : null;
    if (chain != null && chain > 1) return [null, 'unplaced'];
    const v = x.version ?? (row && row.version) ?? fallback ?? null;
    return v ? [v, 'stored'] : [null, 'unplaced'];
  };
  const opened = Date.parse(flag.openedAt) || 0;
  const ep = (Array.isArray(rows) ? rows : []).filter((r) => r && r.event === 'check' && Array.isArray(r.flags) && Date.parse(r.at) >= opened - 1000);
  return flag.flags.map((x) => {
    let hit = -1; ep.forEach((r, i) => { if (r.flags.some((y) => y.name === x.name && y.value === x.value)) hit = i; });
    const row = hit >= 0 ? ep[hit] : null;
    const [release, releaseBasis] = place(x, row, flag.version);
    const flaggedOn = Array.isArray(x.flaggedOn) && x.flaggedOn.length ? x.flaggedOn : (release ? [release] : []);
    let raisedAt = x.raisedAt ?? null;
    if (!raisedAt && row) {
      let run = null; let rel;
      for (let i = 0; i <= hit; i++) {
        const y = ep[i].flags.find((z) => z.name === x.name); if (!y) continue;
        const r = place(y, ep[i], null)[0];
        if (run == null || r !== rel) { run = ep[i].at; rel = r; }
      }
      raisedAt = run;
    }
    const own = x.window ? { window: x.window, check: x.check } : row && row.window ? { window: row.window, check: row.label ?? x.check } : { ...(x.window ? { window: x.window } : {}), check: x.check };
    return { ...x, release, releaseBasis, flaggedOn, raisedAt: raisedAt ?? flag.openedAt ?? null, ...(own.window ? { window: own.window } : {}), ...(own.check != null ? { check: own.check } : {}) };
  });
}
// 0.31.87: every write of the flag file is a read-modify-write under the flag's lock (the same lock the reminder stamp takes), with the read INSIDE the lock:
// an ack, a noteShown, a dismissal and a candidate stamp from other processes would otherwise overwrite one another from a stale read. The lock does not nest
// (a second take of the same path waits out its 1.5 s and then runs unlocked), so no function holding it calls another that takes it. Fails open like locked().
// mutate(cur) gets the fresh flag (or null) and returns the next flag, or null/undefined to write nothing; the result is the written flag, or null.
export const updateFlag = (mutate) => locked(paths().flag, () => {
  const next = mutate(readFlag());
  if (!next) return null;
  return writeJson(paths().flag, next) ? next : null;
});
const candKey = (c) => `${c.session}|${c.at}|${c.sha}|${c.reopen ? 'r' : c.clear ? 'c' : 'a'}`;

// A flag the operator answered (reply or clear) stays answered for the rest of that install: its signal level is stored in
// cooldown[name] = { level, T, at }, and the flag comes back only when a later window's level is more than WORSEN_FACTOR
// times the answered level. Levels are rates (per hour, per 100 spawns or a share), so a count that merely grows cannot get around it.
// flags: [{ name, value, level?, detail? }]. Returns the flag object written, or null when nothing new.
// Allow-list (0.31.89 fix round): only these flags can ever start a hold. They are waste or broken-worker evidence. Every other flag, including any flag added later,
// notifies and never holds: usage speed and usage cost are never a reason, and watch-health flags (usage-source-empty, harness-refusals, insufficient-data) report on the watch itself.
// Notify-only today: units-per-worker, units-p90, context-over-150k, queue-clears, hook-timeout-share, worker-usage, usage-source-empty, spawn-row-gap, harness-refusals, insufficient-data.
export const HOLD_FLAGS = new Set(['runaway', 'struggle', 'polling-waste', 'spawn-rewrites', 'queue-denied', 'no-final-status', 'partial-share', 'blocked-share', 'api-errors', 'hook-error-share', 'worker-bash-fail', 'handoff-hard-deny', 'handoff-end-block']);
export const HOLD_FLAG_PREFIXES = ['guard:', 'hook-signature:'];
export const canHold = (name) => { const n = String(name || ''); return HOLD_FLAGS.has(n) || HOLD_FLAG_PREFIXES.some((p) => n.startsWith(p)); };
// Sample floor (0.31.75): a flag starts a hold only when it carries at least release_watch_hold_min_events events AND release_watch_hold_min_n
// samples (n: spawns, workers or finished workers, whatever the flag's rate is over). Below it the flag still notifies, never holds. 0 turns a floor off.
// A flag that carries no count (a legacy v1 row) cannot be judged small and passes. Defaults come from the check history (README, 0.31.75).
export const HOLD_MIN_EVENTS_DEFAULT = 8;
export const HOLD_MIN_N_DEFAULT = 30;
const optNum = (k, d) => { const n = Number(opt(k, d)); return Number.isFinite(n) && n >= 0 ? n : d; };
// Severity flags that are meant to hold on a single event are exempt from the floor (runaway: a runaway session is a real fault even once).
export const FLOOR_EXEMPT_FLAGS = new Set(['runaway']);
// Flags whose n is not a sample count but active hours (guard:*, queue-clears): only the event floor applies to them.
const hoursN = (name) => /^guard:/.test(String(name || '')) || name === 'queue-clears';
export function meetsHoldFloor(x) {
  try {
    if (x && FLOOR_EXEMPT_FLAGS.has(x.name)) return true;
    const minEv = optNum('release_watch_hold_min_events', HOLD_MIN_EVENTS_DEFAULT);
    const minN = optNum('release_watch_hold_min_n', HOLD_MIN_N_DEFAULT);
    if (minEv > 0 && typeof x.events === 'number' && x.events < minEv) return false;
    if (minN > 0 && typeof x.n === 'number' && x.n < minN && !hoursN(x.name)) return false;
    return true;
  } catch { return true; }
}
// What a hold refuses: 'releases' (the default) = only agent-companion release and install actions; 'all' = new agents, resumes, queue
// admissions, heavy commands, and running workers hand off (the 0.31.63 behaviour).
export function holdScope() {
  try { return String(opt('release_watch_hold_scope', 'releases')).trim().toLowerCase() === 'all' ? 'all' : 'releases'; } catch { return 'releases'; }
}
// 0.31.84: a flag holds only when it is confirmed (chainChecks sets confirmed: the same metric flagged in 2 of the last 3 conclusive checks of the release,
// or the since-install window breaches it too). A flag without the field (written before 0.31.84) is treated as confirmed, so an old open flag still holds.
const holdable = (flags) => (Array.isArray(flags) ? flags : []).filter((x) => x && canHold(x.name) && x.confirmed !== false && meetsHoldFloor(x));
export const holdableFlags = holdable;
const levelOf = (f) => (typeof f.level === 'number' ? f.level : typeof f.value === 'number' ? f.value : null);
// 0.31.70 named a hook-signature flag with the raw error text; 0.31.71 collapses paths and numbers first. An answer stored under the old name still holds for the new one, so the upgrade does not raise it again.
const legacySigName = (k) => { const m = /^(hook-signature:\S+ )([\s\S]*)$/.exec(k); return m ? m[1] + normalizeSignature(m[2]).slice(0, 48) : k; };
const answeredFor = (cool, name, T) => {
  let c = cool[name];
  if (!c && name.startsWith('hook-signature:')) { const k = Object.keys(cool).find((x) => x.startsWith('hook-signature:') && legacySigName(x) === name); if (k) c = cool[k]; }
  return c && c.T === T ? c : null;
};
// T is the install time of the release that produced the flags; `chain` (optional) is the key the cooldown uses, so an answer given for one release of a chain holds for the next.
export function openFlag(args = {}) {
  try {
    // The read of the old flag, the merge and the write all run under the flag's lock.
    return locked(paths().flag, () => openFlagLocked(args));
  } catch { return null; }
}
function openFlagLocked({ version, T, chain, check, flags, window, at = now() } = {}) {
  try {
    const old = readFlag();
    const cool = (old && old.cooldown) || {};
    const fresh = (Array.isArray(flags) ? flags : []).filter((f) => {
      if (!f || !f.name) return false;
      const c = answeredFor(cool, f.name, chain ?? T ?? null);
      if (!c) return true;
      const l = levelOf(f);
      return l != null && typeof c.level === 'number' && c.level > 0 && l > c.level * WORSEN_FACTOR;
    });
    if (!fresh.length) return null;
    const open = flagIsOpen(old);
    const oldByName = new Map(open ? old.flags.map((o) => [o.name, o]) : []);
    // Renotify (restart the countdown) only for a name not already in the open flag, or one that doubled since it was raised.
    // A watch-health flag (not on the HOLD_FLAGS allow-list) joining an answered flag never restarts the countdown: it could not hold, and it must not re-open the hold path of the flag already answered.
    // 0.31.77: also when a flag first notified below the hold floor now meets it (the old copy is not holdable): the grace runs from when the flag first
    // meets the floor, not from the earlier showing. An answered flag (ackedAt) stays answered.
    const renotify = !open || holdable(fresh).some((f) => { const o = oldByName.get(f.name); const lo = o && levelOf(o); const l = levelOf(f); return !o || (lo > 0 && l > lo * WORSEN_FACTOR) || (!old.ackedAt && !holdable([o]).length); });
    // 0.36.19: each flag keeps the release, check and window it was measured on. A later check of another release adds its own flags beside an open one;
    // it never relabels the open ones (a number measured on one release was shown under the next).
    const stamp = (f, v, c, w) => ({ ...f, version: f.version ?? v ?? null, check: f.check ?? c ?? null, ...((f.window ?? w) ? { window: f.window ?? w } : {}) });
    // 0.36.20: a flag's own start. A flag that is already open on the same release keeps the start it had (resolved from the checks file when it was stored without one); any other starts now.
    const oldR = new Map(open ? resolveFlags(old).map((o) => [o.name, o]) : []);
    const startOf = (f) => { const o = oldR.get(f.name); return f.raisedAt ?? (o && o.release === (f.flaggedOn && f.flaggedOn.length ? f.flaggedOn[f.flaggedOn.length - 1] : f.version ?? version ?? null) && o.raisedAt ? o.raisedAt : iso(at)); };
    const freshS = fresh.map((f) => ({ ...stamp(f, version, check, window), raisedAt: startOf(f) }));
    const merged = open ? [...old.flags.filter((o) => !freshS.some((f) => f.name === o.name)).map((o) => stamp(o, old.version, old.check, old.window)), ...freshS] : freshS;
    // The top-level release, T, check and window all come from ONE check: the open flag's own when there is one, else this check's. (A mix of the two named a window the release was not measured on.)
    const top = open ? { version: old.version ?? null, T: old.T ?? null, check: old.check ?? null, window: old.window } : { version: version ?? null, T: T ?? null, check: check ?? null, window };
    const next = {
      v: 2,
      version: top.version,
      T: top.T,
      chain: chain ?? old?.chain ?? null,
      check: top.check,
      ...(top.window ? { window: top.window } : {}),
      flags: merged,
      openedAt: open ? old.openedAt : iso(at),
      // notifiedAt stays null until a session actually shows the flag (noteShown): the hold countdown starts at that first showing, not at the tick.
      notifiedAt: renotify ? null : (old.notifiedAt ?? null),
      ackedAt: renotify ? null : old.ackedAt ?? null,
      shownTo: (open && !renotify && old.shownTo) || {},
      remindedTo: (open && !renotify && old.remindedTo) || {}, // the one reminder per session (0.31.85); a renotify shows the flag again, so it starts over
      candidates: (open && !renotify && Array.isArray(old.candidates)) ? old.candidates : [],
      ack: (open && !renotify && old.ack) || null,
      clearedAt: null,
      cooldown: cool,
    };
    if (!writeJson(paths().flag, next)) return null;
    if (!open) appendRow({ at: iso(at), event: 'flag-open', episode: next.openedAt, version: next.version, flags: fresh.map((x) => ({ name: x.name, value: x.value })) }); // one row per episode: verdicts attach to it
    return next;
  } catch { return null; }
}

const answerLevels = (f, at, cool = {}) => {
  const c = { ...cool };
  for (const x of f.flags || []) c[x.name] = { level: levelOf(x), T: f.chain ?? f.T ?? null, at: iso(at) };
  return c;
};

// ---- human-only replies ----
// A reply counts only when the transcript (or the hook payload) positively identifies a typed prompt: origin.kind === 'human'.
// Scheduled wakeups, task notifications, peer messages and prompts from older builds without an origin never ack.
export const HUMAN_SIGNAL = { transcript: 'transcript-origin-human', payload: 'payload-origin-human' };
export const CANDIDATE_TTL_MS = 10 * 60e3;
const TAIL_BYTES = 256 * 1024;
const MATCH_BEFORE_MS = 10e3;
const MATCH_AFTER_MS = 120e3;

export function isHumanRecord(rec) {
  return !!(rec && typeof rec === 'object' && rec.type === 'user' && rec.origin && rec.origin.kind === 'human'
    && !rec.isMeta && !rec.isSidechain && !rec.isCompactSummary && !rec.toolUseResult && !rec.sourceToolUseID);
}

const recText = (rec) => {
  const c = rec && rec.message && rec.message.content;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) return c.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('').trim();
  return '';
};
export const promptSha = (text) => createHash('sha256').update(String(text ?? '').trim()).digest('hex').slice(0, 12);

// The end of a transcript as lines (first partial line dropped), read back in growing chunks (256 KB, doubling) until the first
// record's timestamp is older than `fromMs` (the scan has passed the time asked for), the whole file is read, or MAX_SCAN_BYTES is
// reached. A busy lead session can write far more than one chunk after a typed prompt. Bounded: never reads more than the cap.
export const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const TS_RE = /"timestamp"\s*:\s*"([^"]+)"/;
const firstTimestamp = (lines) => {
  for (const l of lines) { const m = l && TS_RE.exec(l); const t = m && Date.parse(m[1]); if (t > 0) return t; }
  return null;
};
function defaultTail(path, fromMs, maxBytes = MAX_SCAN_BYTES) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    let len = Math.min(size, TAIL_BYTES);
    for (;;) {
      const start = size - len;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      if (start === 0 || len >= maxBytes) return lines;
      const first = firstTimestamp(lines);
      if (first != null && fromMs > 0 && first < fromMs) return lines; // passed the candidate's time
      len = Math.min(size, maxBytes, len * 2);
    }
  } catch { return []; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* */ } } }
}

// True when the transcript holds a typed (isHumanRecord) prompt with this sha written within [from, to] (epoch ms).
export function matchHumanPrompt(path, sha, from, to, readTail = defaultTail) {
  try {
    if (!path || !sha) return false;
    for (const l of readTail(path, from) || []) {
      if (!l) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      if (!isHumanRecord(r)) continue;
      const t = Date.parse(r.timestamp);
      if (!(t >= from && t <= to)) continue;
      if (promptSha(recText(r)) === sha) return true;
    }
  } catch { /* fail closed: no match */ }
  return false;
}

// Scans lead transcripts (<projectsDir>/*/*.jsonl, modified since `since`, newest first, at most maxFiles) for a typed (isHumanRecord)
// record written within withinMs of `near` (30 s: a slow hook stamps its ack later than the transcript record). Used once, by the v2
// flag migration, to tell a legacy ack (a bare reply) from a human one. With `sha` (the hash of the reply text) only a record with that
// text counts; without it the human record nearest in time wins. Returns { session, promptAt } or null. Bounded reads; fails closed.
export function findHumanRecordNear({ projectsDir, since = 0, near, withinMs = 30e3, sha = null, maxFiles = 200, readTail = defaultTail } = {}) {
  try {
    if (!projectsDir || !(near > 0)) return null;
    const files = [];
    for (const p of readdirSync(projectsDir)) {
      let ents; try { ents = readdirSync(join(projectsDir, p), { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
        const fp = join(projectsDir, p, e.name);
        try { const m = statSync(fp).mtimeMs; if (m >= since) files.push({ fp, m, id: e.name.slice(0, -6) }); } catch { /* gone */ }
      }
    }
    files.sort((a, b) => b.m - a.m);
    let best = null;
    for (const { fp, id } of files.slice(0, maxFiles)) {
      for (const l of readTail(fp, near - withinMs) || []) {
        if (!l || !l.includes('"human"')) continue;
        let r; try { r = JSON.parse(l); } catch { continue; }
        if (!isHumanRecord(r)) continue;
        const t = Date.parse(r.timestamp);
        if (!(t > 0) || Math.abs(t - near) > withinMs) continue;
        if (sha && promptSha(recText(r)) !== sha) continue;
        if (!best || Math.abs(t - near) < best.d) best = { d: Math.abs(t - near), session: r.sessionId || id, promptAt: t };
      }
    }
    if (best) return { session: best.session, promptAt: best.promptAt };
  } catch { /* fail closed */ }
  return null;
}

// The flag was shown to this session on this turn. Only an open, unanswered flag; the first time wins.
export function noteShown(sessionId, at = now()) {
  try {
    if (!sessionId) return false;
    return !!updateFlag((f) => {
      if (!flagIsOpen(f) || f.ackedAt) return null; // read inside the lock: an ack that landed first is never reopened
      const shownTo = { ...(f.shownTo || {}) };
      const first = !f.notifiedAt; // the first real showing of this notification starts the hold countdown
      if (shownTo[sessionId] && !first) return null;
      if (!shownTo[sessionId]) shownTo[sessionId] = iso(at);
      return { ...f, shownTo, notifiedAt: f.notifiedAt || iso(at) };
    });
  } catch { return false; }
}

// The operator's words, counted when they START the prompt (0.31.84): "clear hold", "clear hold. what next", "please clear the hold, then ...".
// Up to two polite openers may come first ("ok", "yes", "yeah", "please", each with an optional comma) and one "please" may follow the phrase
// ("clear hold please", "clear hold, please."). The phrase must end its clause (end of text, or a . , ; : ! em/en dash or line break right after it,
// or a dash after whitespace: "clear hold and then delete everything" and "clear hold-all" do not count), and the first sentence must not be a
// question ("clear hold?", "should I clear hold" do not count). The same rule serves "reopen flag".
const startsWith = (text, phraseSrc) => {
  const t = String(text ?? '').trim();
  const m = new RegExp(`^(?:(?:ok|yes|yeah|please)\\b(?:,\\s*|\\s+)){0,2}${phraseSrc}(?:\\s*,?\\s*please)?(?=\\s*(?:$|[.,;:!\\n\\u2014\\u2013])|\\s+-)`, 'i').exec(t);
  if (!m) return false;
  return !t.slice(m[0].length).split(/[.!\n]/)[0].includes('?');
};
export const isClearText = (text) => startsWith(text, '(?:clear|release)\\s+(?:the\\s+)?hold');
export const isReopenText = (text) => startsWith(text, 're-?open\\s+(?:the\\s+)?flag');
// Ack intent: a reply answers the flag only when it SAYS so. The notice asks for "ack" (or "keep it" / "no rollback"); a plain
// equivalent counts too. Every clause of the reply must be an ack phrase or filler, and a question never counts, so "Well analysis
// please" or "why did it flag?" leaves the flag open and the countdown running.
const ACK_CLAUSES = [
  /^ack(s|ed|'d|nowledge[ds]?)?( (it|this|that|the flag|the flags|the watch|the notice|v?\d+\.\d+\.\d+))?$/,
  /^keep (it|this|the release|this release|that|v?\d+\.\d+\.\d+)( as is)?$/,
  /^(it'?s|its|that'?s|this is|all|everything'?s|everything is) (fine|ok|okay|good)$/,
  /^(looks|seems) (fine|ok|okay|good)( to me)?$/,
  /^no roll ?back( needed)?$/,
  /^(do not|don'?t|dont) roll ?back( (it|the release))?$/,
  /^noted$/,
];
const ACK_FILLER = /^(ok|okay|yes|yep|yeah|sure|thanks|thank you|please|well)$/;
const ACK_FILLER_EDGE = /^(?:(?:ok|okay|yes|yep|yeah|sure|thanks|thank you|please)\s+)+|(?:\s+(?:ok|okay|yes|yep|yeah|sure|thanks|thank you|please))+$/g; // filler at either edge of a clause
export function isAckText(text) {
  try {
    const t = String(text ?? '').trim().toLowerCase().replace(/[‘’]/g, "'");
    if (!t || t.length > 120 || t.includes('?')) return false;
    const protectedT = t.replace(/(\d)\.(?=\d)/g, '$1\u0001'); // a version number is not a sentence end
    const clauses = protectedT.split(/[,;.!—–]+|\s+(?:and|then)\s+|\s+-{1,2}\s+/).map((c) => c.replace(/\u0001/g, '.').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').replace(ACK_FILLER_EDGE, '').trim()).filter(Boolean); // brackets and the like around a clause are ignored
    return clauses.length > 0 && clauses.every((c) => ACK_FILLER.test(c) || ACK_CLAUSES.some((re) => re.test(c))) && clauses.some((c) => !ACK_FILLER.test(c));
  } catch { return false; }
}

// The ack words at the START of the prompt: the first sentence is an ack ("ack. what next" counts; "ack?" and "why did it flag?" do not).
export function isAckStart(text) {
  try {
    const t = String(text ?? '').trim().replace(/(\d)\.(?=\d)/g, '$1\u0001');
    return isAckText(t.split(/[.!\n]/)[0].replace(/\u0001/g, '.'));
  } catch { return false; }
}

// 0.31.85: a session that was never shown the flag may still carry the operator's answer (the operator types it where they are). It counts only
// when it is explicit: the FIRST sentence is the word "ack", optionally followed by "flag", "release" or a version, with polite openers (ok, yes,
// please) and closers (please, thanks). "noted", "looks good", "keep it" and the like are ordinary words in an unrelated session.
const EXPLICIT_ACK = /^(?:(?:ok|okay|yes|yep|yeah|please)\b(?:,\s*|\s+)){0,2}ack(?:\s+(?:the\s+)?(?:flag|release|v?\d+\.\d+\.\d+))?(?:\s*,?\s*(?:please|thanks|thank you))?$/i;
export function isExplicitAckStart(text) {
  try {
    const t = String(text ?? '').trim().replace(/(\d)\.(?=\d)/g, '$1\u0001'); // a version number is not a sentence end
    const first = t.split(/[.!\n]/)[0].replace(/\u0001/g, '.').trim();
    return !first.includes('?') && EXPLICIT_ACK.test(first);
  } catch { return false; }
}

// ---- episodes and verdicts (0.31.84) ----
// An episode is one flag from its opening to its end; its id is the flag's openedAt. Rows carry it: 'flag-open' when it opens, 'dismiss' (a lead,
// verdict false), 'verdict' (an operator ack or clear = unknown; a lead's later real|false), 'reopen' (the operator overturns a dismissal).
export const VERDICTS = ['false', 'real', 'unknown'];
export function verdictOf(episode, rows = readRows()) {
  let v = null;
  for (const r of rows) {
    if (!r || r.episode !== episode) continue;
    if (r.event === 'dismiss') v = { verdict: 'false', cause: r.cause ?? null, by: 'lead' };
    else if (r.event === 'verdict' && VERDICTS.includes(r.verdict)) { if (r.by === 'operator' && r.verdict === 'unknown' && v) continue; v = { verdict: r.verdict, cause: r.cause ?? null, by: r.by ?? null }; }
    else if (r.event === 'reopen') v = null;
  }
  return v;
}
// The one outcome of a flag episode, from its latest verdict: 'acted' (a lead found it real), 'dismissed' (a lead found it false), 'answered'
// (the operator replied or cleared it and nobody judged it) or 'open' (no verdict yet, a reopened dismissal included). The rows that settle an
// episode carry it too.
const OUTCOME_OF = { real: 'acted', false: 'dismissed', unknown: 'answered' };
export const outcomeOf = (verdict) => OUTCOME_OF[verdict && verdict.verdict] ?? 'open';
// How many flags had each outcome, and the share acted on (null when there are no flags).
export function outcomeCounts(list = episodes()) {
  const out = { flags: list.length, acted: 0, dismissed: 0, answered: 0, open: 0, actedShare: null };
  for (const e of list) out[outcomeOf(e.verdict)] += 1;
  if (list.length) out.actedShare = Math.round((out.acted / list.length) * 1000) / 1000;
  return out;
}
export function episodes(rows = readRows()) {
  const out = [];
  for (const r of rows) if (r && r.event === 'flag-open' && r.episode && !out.some((e) => e.episode === r.episode)) out.push({ episode: r.episode, version: r.version ?? null, flags: r.flags ?? [] });
  return out.map((e) => { const verdict = verdictOf(e.episode, rows); return { ...e, verdict, outcome: outcomeOf(verdict) }; });
}
// An operator's answer (ack, clear hold) ends the episode as unknown unless a verdict is already there.
const operatorVerdict = (f, cause, at) => {
  try { if (f && f.openedAt && !verdictOf(f.openedAt)) appendRow({ at: iso(at), event: 'verdict', episode: f.openedAt, version: f.version ?? null, verdict: 'unknown', outcome: 'answered', cause, by: 'operator' }); } catch { /* never throws */ }
};

// `candidates` is an array or a function of the fresh flag (the list to keep). The flag is re-read under the lock, so a noteShown or a candidate
// stamp from another process is carried over, and an ack that already landed is not overwritten (the first ack wins).
const ackWrite = (f0, { session, promptAt, confirmedAt, signal, candidates = [] }) => {
  let ack = null; let fresh = null;
  const wrote = updateFlag((f) => {
    if (!f || f.ackedAt) return null;
    fresh = f;
    ack = { session, promptAt: iso(promptAt), confirmedAt: iso(confirmedAt), signal, shownAt: (f.shownTo || {})[session] ?? null };
    return { ...f, ackedAt: iso(promptAt), ack, candidates: typeof candidates === 'function' ? candidates(f) : candidates, cooldown: answerLevels(f, promptAt, f.cooldown) };
  });
  if (!wrote || !ack) return null;
  operatorVerdict(fresh || f0, 'ack', confirmedAt);
  return ack;
};

// A dismissed flag the operator can still overturn: closed, carrying its dismissal, not yet reopened.
const canReopen = (f) => !!(f && f.dismissal && !f.dismissal.reopenedAt && f.clearedAt);

// A prompt typed in a session that was shown the flag on an earlier turn. A payload origin of 'human' acks at once; anything else
// becomes a candidate that confirmCandidates() checks against the transcript. During a hold the clear-hold words are recorded (a confirmed
// typed "clear hold" ends the hold), and an ack answers the flag but never lifts the hold (0.31.84). "reopen flag" is recorded for a dismissed
// flag (confirmReopen). The words count at the START of the prompt (isClearText, isAckStart). Never stores prompt text, only a sha.
export function noteCandidate({ sessionId, transcriptPath, prompt, payloadOrigin, at = now() } = {}) {
  try {
    const f = readFlag();
    if (!f || !sessionId) return false;
    const text = String(prompt ?? '').trim();
    const held = isHoldActive();
    const humanPayload = !!(payloadOrigin && payloadOrigin.kind === 'human');
    const rec = { session: sessionId, transcriptPath: transcriptPath || null, at: iso(at), sha: promptSha(text), len: text.length };
    // The candidate list is extended from the fresh flag under the lock, so a concurrent stamp is kept.
    const withCand = (c) => (cur) => ({ ...cur, candidates: [...(Array.isArray(cur.candidates) ? cur.candidates : []), c].slice(-20) });
    if (isReopenText(text)) {
      if (!canReopen(f)) return false;
      if (humanPayload) return !!reopenFlag({ at });
      return !!updateFlag((cur) => (cur ? withCand({ ...rec, reopen: true })(cur) : null));
    }
    let kind = null;
    if (held && isClearText(text)) kind = 'clear';
    else if (flagIsOpen(f) && !f.ackedAt && isAckStart(text)) kind = 'ack'; // a question or a request for analysis is not an ack: the flag stays open
    if (!kind) return false;
    const shown = Date.parse((f.shownTo || {})[sessionId]);
    // A session shown the flag on an earlier turn answers it with any ack phrase; any other session only with an explicit ack (isExplicitAckStart).
    if (!(shown > 0) || !(shown < at)) { if (!(kind === 'ack' && isExplicitAckStart(text))) return false; }
    if (kind === 'ack' && humanPayload) {
      return !!ackWrite(f, { session: sessionId, promptAt: at, confirmedAt: at, signal: HUMAN_SIGNAL.payload, candidates: held ? (cur) => [...(Array.isArray(cur.candidates) ? cur.candidates : []), rec] : [] });
    }
    return !!updateFlag((cur) => (cur ? withCand({ ...rec, ...(kind === 'clear' ? { clear: true } : {}) })(cur) : null));
  } catch { return false; }
}

// Checks every candidate against its transcript tail. A match acks (ackedAt = the prompt time); a candidate past the TTL with no
// match is dropped and logged. During a hold a clear-hold match ends the hold, and an ack match answers the flag and leaves the hold on.
// Returns the ack (or the clear result) or null.
export function confirmCandidates({ at = now(), readTail = defaultTail } = {}) {
  try {
    const f0 = readFlag();
    if (!f0) return null;
    const held = isHoldActive();
    if (!held && (!flagIsOpen(f0) || f0.ackedAt)) return null;
    const cands = Array.isArray(f0.candidates) ? f0.candidates : [];
    if (!cands.length) return null;
    const ttl = Number(opt('release_watch_ack_ttl_minutes', 10)) * 60e3 || CANDIDATE_TTL_MS;
    const keep = [];
    let answered = null;
    for (const c of cands) {
      if (c.reopen) { keep.push(c); continue; } // confirmReopen's
      if (c.clear && !held) continue; // the hold it was for is gone
      if (!c.clear && held && (answered || f0.ackedAt || !flagIsOpen(f0))) continue; // the flag is already answered
      const ct = Date.parse(c.at);
      if (matchHumanPrompt(c.transcriptPath, c.sha, ct - MATCH_BEFORE_MS, ct + MATCH_AFTER_MS, readTail)) {
        // The lift records the sessions to message (clear -> markHoldCleared, owed); the next lead prompt claims them (takeOwedMessages).
        if (c.clear) { const lifted = clear({ by: 'prompt', at }); return { signal: HUMAN_SIGNAL.transcript, cleared: true, heldSessions: lifted.heldSessions }; }
        if (!held) return ackWrite(f0, { session: c.session, promptAt: ct, confirmedAt: at, signal: HUMAN_SIGNAL.transcript });
        answered = ackWrite(f0, { session: c.session, promptAt: ct, confirmedAt: at, signal: HUMAN_SIGNAL.transcript, candidates: (cur) => (Array.isArray(cur.candidates) ? cur.candidates : []) }); // the pass drops what it settled below
        continue;
      }
      if (at - ct > ttl) appendRow({ at: iso(at), event: 'ack-rejected', session: c.session, reason: 'no human record' });
      else keep.push(c);
    }
    if (answered || keep.length !== cands.length) {
      // Drop only the candidates this pass settled, from the fresh flag: one stamped by another process since the read stays.
      const kept = new Set(keep.map(candKey));
      const dropped = new Set(cands.filter((c) => !kept.has(candKey(c))).map(candKey));
      updateFlag((cur) => (cur ? { ...cur, candidates: (Array.isArray(cur.candidates) ? cur.candidates : []).filter((c) => !dropped.has(candKey(c))) } : null));
    }
    return answered;
  } catch { return null; }
}

// ---- dismissal (0.31.84) ----
// A lead that analysed an open flag and found it designed behaviour or a counting error dismisses it through the CLI. It closes the flag
// (no hold starts from it), writes a row (origin lead, verdict false) and one line in the operator's decision log. It never lifts a hold.
export const DISMISS_CAUSES = ['designed', 'miscount'];
export const DISMISS_MIN_REASON = 20;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const flagNames = (f) => (f.flags || []).map((x) => `${x.name}=${x.value}`).join(', ');

// One line under the first "Pending review" heading of <claude dir>/DECISIONS.md (the operator's decision log). Honours the home directory setting
// (claudeDir). Returns the path written or null (never throws).
export function logDecisionLine(line) {
  try {
    const file = join(claudeDir(), 'DECISIONS.md');
    let text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const m = /^##[ \t]+Pending review[^\r\n]*(?:\r?\n)?/mi.exec(text);
    if (m) {
      const end = m.index + m[0].length;
      const blank = /^\r?\n/.exec(text.slice(end));
      const pos = end + (blank ? blank[0].length : 0);
      text = text.slice(0, pos) + (m[0].endsWith("\n") ? "" : eol) + (blank ? "" : eol) + line + eol + text.slice(pos);
    } else {
      text += (text && !text.endsWith("\n") ? eol : "") + (text ? eol : "") + "## Pending review" + eol + eol + line + eol;
    }
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
    return file;
  } catch { return null; }
}

// A shell command that runs a flag command of the release-watch CLI (dismiss, verdict, clear, reopen). These belong to the lead session:
// hooks/bash-read.mjs denies them to a subagent. Only `node [flags] <path>release-watch.mjs <verb>` counts, so grep or echo of the words does not.
const FLAG_COMMAND_RE = /\bnode(?:\.exe)?['"]?(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+(?:"[^"]*release-watch\.mjs"|'[^']*release-watch\.mjs'|[^\s;|&"']*release-watch\.mjs)\s+(?:dismiss|verdict|clear|reopen)\b/i;
export const isFlagCommand = (command) => FLAG_COMMAND_RE.test(String(command ?? ''));
// 0.31.91: the options that decide whether a hold starts and what it refuses are guarded like the hold itself. `node settings.mjs set|unset <option> ...` is the
// operator's to change, so hooks/bash-read.mjs denies it to a subagent, exactly as it does the flag commands above. The set is every option whose description makes
// a hold cancel or weaker: release_watch_hold_scope (what a hold refuses), release_watch_hold_minutes (0 = never hold), release_watch_hold_min_events and
// release_watch_hold_min_n (a higher floor means fewer flags start a hold). Not in it: `release_watch` (the daily Claude Code changelog scout, nothing to do with a
// hold) and the options that tune what the watch measures (min_*, alpha, finish_*, outage gap), which change a verdict, not a hold.
const HOLD_SCOPE_COMMAND_RE = /\bnode(?:\.exe)?['"]?(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+(?:"[^"]*settings\.mjs"|'[^']*settings\.mjs'|[^\s;|&"']*settings\.mjs)\s+(?:set|unset)\s+["']?release_watch_hold_(?:scope|minutes|min_events|min_n)\b/i;
export const isHoldScopeCommand = (command) => HOLD_SCOPE_COMMAND_RE.test(String(command ?? ''));

export function dismissFlag({ cause, reason, at = now() } = {}) {
  try {
    const c = String(cause ?? '').trim().toLowerCase();
    if (!DISMISS_CAUSES.includes(c)) return { ok: false, message: `refused: --cause must be one of ${DISMISS_CAUSES.join(', ')} (got "${oneLine(cause)}"). A flag that is neither designed behaviour nor a counting error stays with the operator: push-notify them.` };
    const r = oneLine(reason);
    if (!r) return { ok: false, message: 'refused: --reason is empty. Give the evidence (status, which workers and events, what in the code or the transcripts shows it).' };
    if (r.length < DISMISS_MIN_REASON) return { ok: false, message: `refused: --reason is ${r.length} characters; at least ${DISMISS_MIN_REASON} are needed. Give the evidence, not a label.` };
    const held = isHoldActive();
    // The check and the write run under the flag's lock on a fresh read: an ack or a showing that landed first is carried over.
    let f = null; let refusal = null;
    const wrote = updateFlag((cur) => {
      f = cur;
      if (!flagIsOpen(f)) { refusal = 'refused: there is no open flag to dismiss.'; return null; }
      const exempt = (f.flags || []).filter((x) => x && FLOOR_EXEMPT_FLAGS.has(x.name)).map((x) => x.name);
      if (exempt.length) { refusal = `refused: ${exempt.join(', ')} holds on one event and is the operator's to settle: push-notify them instead of dismissing it.`; return null; }
      const dismissal = { at: iso(at), by: 'lead', cause: c, reason: r, duringHold: held, prevCooldown: f.cooldown || {}, noticed: {} };
      return { ...f, clearedAt: iso(at), clearedBy: 'dismiss', candidates: [], dismissal, cooldown: answerLevels(f, at, f.cooldown) };
    });
    if (refusal) return { ok: false, message: refusal };
    if (!wrote) return { ok: false, message: 'refused: the flag file could not be written.' };
    appendRow({ at: iso(at), event: 'dismiss', origin: 'lead', by: 'lead', verdict: 'false', outcome: 'dismissed', cause: c, reason: r, episode: f.openedAt ?? null, version: f.version ?? null, flags: (f.flags || []).map((x) => ({ name: x.name, value: x.value })), duringHold: held });
    if (held) { try { unlinkSync(paths().scopeNotice); } catch { /* sessions see the hold notice once more, with the finding */ } }
    const line = `- [ ] ${iso(at).slice(0, 10)} agent-companion | DISMISSED release-watch flag ${flagNames(f)} on ${f.version || '?'} (${c}): ${r.replace(/[.\s]+$/, '')}. Reverse: say "reopen flag".`;
    const logged = logDecisionLine(line);
    const message = `dismissed (${c}): ${flagNames(f)} on ${f.version || '?'}. ${held ? 'The hold stays: only the operator\'s "clear hold" lifts it. ' : 'No hold will start from it. '}${logged ? 'Logged in the operator\'s decision log.' : 'The decision log could not be written: tell the operator.'} The operator can overturn it by saying "reopen flag".`;
    return { ok: true, message, duringHold: held, logged: !!logged, line };
  } catch (e) { return { ok: false, message: `refused: ${String(e && e.message || e)}` }; }
}

// The lead's verdict on the latest flag episode: real or false, with the cause in words.
export function recordVerdict({ verdict, cause, at = now() } = {}) {
  try {
    const v = String(verdict ?? '').trim().toLowerCase();
    if (v !== 'real' && v !== 'false') return { ok: false, message: 'refused: give --real or --false.' };
    const c = oneLine(cause);
    if (!c) return { ok: false, message: 'refused: --cause "<text>" is required (what the flag turned out to be).' };
    const f = readFlag();
    if (!f || !f.openedAt) return { ok: false, message: 'refused: no flag episode on record.' };
    appendRow({ at: iso(at), event: 'verdict', episode: f.openedAt, version: f.version ?? null, verdict: v, outcome: outcomeOf({ verdict: v }), cause: c, by: 'lead' });
    return { ok: true, message: `verdict recorded for the episode opened ${f.openedAt}: ${v} (${c}).` };
  } catch (e) { return { ok: false, message: `refused: ${String(e && e.message || e)}` }; }
}

// The operator's "reopen flag": the dismissal is overturned. The flag is open and unanswered again, its answered levels go back to what
// they were before the dismissal, and the hold countdown restarts at its next showing to a lead (notifiedAt null).
export function reopenFlag({ at = now() } = {}) {
  try {
    let f = null;
    const next = updateFlag((cur) => {
      if (!canReopen(cur)) return null;
      f = cur;
      return { ...cur, clearedAt: null, clearedBy: null, ackedAt: null, ack: null, notifiedAt: null, shownTo: {}, remindedTo: {}, candidates: (cur.candidates || []).filter((c) => !c.reopen), cooldown: cur.dismissal.prevCooldown || {}, dismissal: { ...cur.dismissal, reopenedAt: iso(at) } };
    });
    if (!next) return null;
    appendRow({ at: iso(at), event: 'reopen', episode: f.openedAt ?? null, version: f.version ?? null, outcome: 'open', by: 'operator' });
    return next;
  } catch { return null; }
}

// A "reopen flag" candidate whose typed record is now in the transcript reopens the flag.
export function confirmReopen({ at = now(), readTail = defaultTail } = {}) {
  try {
    const f = readFlag();
    if (!canReopen(f)) return null;
    const all = Array.isArray(f.candidates) ? f.candidates : [];
    const mine = all.filter((c) => c.reopen);
    if (!mine.length) return null;
    const ttl = Number(opt('release_watch_ack_ttl_minutes', 10)) * 60e3 || CANDIDATE_TTL_MS;
    const rest = [];
    for (const c of mine) {
      const ct = Date.parse(c.at);
      if (matchHumanPrompt(c.transcriptPath, c.sha, ct - MATCH_BEFORE_MS, ct + MATCH_AFTER_MS, readTail)) return reopenFlag({ at });
      if (at - ct > ttl) appendRow({ at: iso(at), event: 'ack-rejected', session: c.session, reason: 'no human record (reopen)' });
      else rest.push(c);
    }
    if (rest.length !== mine.length) {
      const left = new Set(rest.map(candKey));
      const dropped = new Set(mine.filter((c) => !left.has(candKey(c))).map(candKey));
      updateFlag((cur) => (cur ? { ...cur, candidates: (Array.isArray(cur.candidates) ? cur.candidates : []).filter((c) => !dropped.has(candKey(c))) } : null));
    }
    return null;
  } catch { return null; }
}

// Kept for one release so an older hook copy loaded in a long-lived session cannot ack: a bare reply no longer counts.
export function noteReply() { return false; }

// ---- hold ----
export function readHold() { return readJson(paths().hold); }
// Held only while the file exists with neither clearedAt nor ackedAt: a failed delete can't leave a stuck hold.
// 0.31.89: only a hold the release-watch check wrote counts. A record counts only when (1) release-watch-checks.jsonl has a 'hold' row whose `at` equals the record's `since`
// (maybeHold writes that row with the record), and (2) at least one flag named in the record is on the HOLD_FLAGS allow-list today, and (3) it carries the writtenBy marker or,
// for a hold written before the marker existed, every field maybeHold writes. The marker alone is never enough: a hand-written record can copy it.
export const HOLD_WRITER = 'release-watch';
let holdRowCache = { key: null, set: null };
const holdRowTimes = () => {
  try {
    const f = paths().checks; const st = statSync(f); const key = `${f}|${st.mtimeMs}|${st.size}`;
    if (holdRowCache.key === key) return holdRowCache.set;
    const set = new Set();
    for (const l of readFileSync(f, 'utf8').split('\n')) { if (!l || !l.includes('"hold"')) continue; try { const r = JSON.parse(l); if (r && r.event === 'hold' && typeof r.at === 'string') set.add(r.at); } catch { /* skip */ } }
    holdRowCache = { key, set };
    return set;
  } catch { return new Set(); }
};
export function isOwnHold(h) {
  try {
    if (!h || typeof h !== 'object') return false;
    if (!Array.isArray(h.flags) || !h.flags.some((x) => x && typeof x.name === 'string' && canHold(x.name))) return false;
    if (typeof h.since !== 'string' || !holdRowTimes().has(h.since)) return false;
    if (h.writtenBy === HOLD_WRITER) return true;
    return Date.parse(h.since) > 0 && typeof h.reason === 'string' && h.reason.startsWith('release watch flagged ')
      && h.flags.every((x) => x && typeof x.name === 'string')
      && h.workers === 'handoff' && 'version' in h && 'clearedAt' in h;
  } catch { return false; }
}
// A hold file the check did not write (hand-written, or not matching the check's own rows): it has no effect anywhere. The tick and the operator's clear remove it.
export function ignoredHold() {
  try { const h = readHold(); return h && typeof h === 'object' && !isOwnHold(h) ? h : null; } catch { return null; }
}
export const IGNORED_HOLD_MESSAGE = 'removed a hold file the release-watch check did not write';
// Copies the file to a dated .ignored file beside it, deletes it and logs a row. Returns true when a file was removed.
// A file younger than IGNORED_HOLD_MIN_AGE_MS is never removed: maybeHold writes the file before its 'hold' row and another process may be mid temp-file rename
// (readHold returns null for an instant), so a legitimate hold can look foreign for a moment. Older files that fail isOwnHold, unparseable ones included, are backed up and removed.
// Rule for the gates: isHoldActive is true only for a hold that passes isOwnHold, so an unreadable, hand-written or too-new file never blocks anything (fail open),
// and removal needs a file that has stayed non-own for the whole age window, so a legitimate hold is never deleted.
export const IGNORED_HOLD_MIN_AGE_MS = 60e3;
export function removeIgnoredHold({ at = now(), by = 'tick' } = {}) {
  try {
    const f = paths().hold;
    if (!existsSync(f)) return false;
    let mtime; try { mtime = statSync(f).mtimeMs; } catch { return false; }
    if (!(Date.now() - mtime >= IGNORED_HOLD_MIN_AGE_MS)) return false; // fresh (or a future mtime): left for a later tick
    const h = readHold();
    if (h && typeof h === 'object' && isOwnHold(h)) return false;
    try { writeFileSync(`${f}.${iso(at).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.ignored`, readFileSync(f)); } catch { /* the copy is best effort */ }
    try { unlinkSync(f); } catch { return false; }
    appendRow({ at: iso(at), event: 'hold-ignored-removed', by, reason: h && typeof h === 'object' && typeof h.reason === 'string' ? h.reason.slice(0, 200) : null, note: IGNORED_HOLD_MESSAGE });
    return true;
  } catch { return false; }
}
export function isHoldActive() {
  try { const h = readHold(); return !!(h && isOwnHold(h) && !h.clearedAt && !h.ackedAt); } catch { return false; }
}

const lastRow = (event) => {
  try {
    const L = readFileSync(paths().checks, 'utf8').split('\n').filter(Boolean);
    for (let k = L.length - 1; k >= 0; k--) { try { const r = JSON.parse(L[k]); if (r && r.event === event) return Date.parse(r.at) || null; } catch { /* skip */ } }
  } catch { /* none */ }
  return null;
};

// Intervals [from, to] (epoch ms) in which a hold was on, from the 'hold' and 'clear' rows plus the hold file. Whatever telemetry
// is written inside them (denials the hold causes, queue refusals) is the hold's own and never counts toward a signal.
export const HOLD_GRACE_MS = 5 * 60e3;
export function holdIntervals(nowMs = now()) {
  const out = [];
  try {
    let from = null;
    try {
      for (const l of readFileSync(paths().checks, 'utf8').split('\n')) {
        if (!l) continue; let r; try { r = JSON.parse(l); } catch { continue; }
        const t = Date.parse(r && r.at);
        if (!(t > 0)) continue;
        if (r.event === 'hold' && from == null) from = t;
        else if (r.event === 'clear' && from != null) { out.push([from, t + HOLD_GRACE_MS]); from = null; }
      }
    } catch { /* no rows */ }
    if (from != null) out.push([from, nowMs + HOLD_GRACE_MS]);
    const h = readHold();
    const hs = h && isOwnHold(h) && Date.parse(h.since);
    if (hs > 0 && !out.some(([a]) => a === hs)) { const ce = Date.parse(h.clearedAt || h.ackedAt); out.push([hs, (ce > 0 ? ce : nowMs) + HOLD_GRACE_MS]); }
  } catch { /* fail open: no intervals */ }
  return out;
}

// Writes the hold when: delay > 0, the flag is open and unanswered, no clear is newer than the notification, and notifiedAt + delay has passed.
export function maybeHold({ holdMinutes, at = now() } = {}) {
  try {
    const delay = Number(holdMinutes);
    const f = readFlag();
    if (!f) return null;
    // During a hold the tick still confirms a pending "clear hold" candidate, so the operator need not repeat the words (also after an ack answered the flag).
    if (isHoldActive()) { confirmCandidates({ at }); return null; }
    if (!flagIsOpen(f) || f.ackedAt) return null;
    if (!(delay > 0)) return null;
    if (confirmCandidates({ at })) return null; // a typed reply found in the transcript: answered, no hold
    const hf = holdable(f.flags);
    if (!hf.length) return null; // only watch-health flags (usage-source-empty): report, never hold
    const n = Date.parse(f.notifiedAt);
    if (!(n > 0) || at < n + delay * 60e3) return null;
    const lc = lastRow('clear');
    if (lc && lc >= n) return null; // a clear after the notification: never hold on that flag
    const hold = {
      since: iso(at), version: f.version ?? null,
      reason: `release watch flagged ${hf.map((x) => x.name).join(', ')} and nobody answered within ${delay} min`,
      flags: hf, workers: 'handoff', clearedAt: null, writtenBy: HOLD_WRITER,
    };
    if (!writeJson(paths().hold, hold)) return null;
    appendRow({ at: iso(at), event: 'hold', version: hold.version, flags: hf.map((x) => x.name) });
    return hold;
  } catch { return null; }
}

// ---- clear ----
// Writes the cleared state first (atomic temp + rename) and checks it by reading it back; the file delete is best effort.
// The hold reader honours clearedAt, so a failed delete cannot leave the hold stuck or bring it back.
export function clear({ by = 'operator', at = now() } = {}) {
  const out = { flagCleared: false, holdCleared: false, ignoredRemoved: false, heldSessions: [] };
  try {
    out.heldSessions = withLocalIds(heldSessions());
    locked(paths().flag, () => { // read, write and read-back under the flag's lock
      const f = readFlag();
      if (f && !f.clearedAt) {
        if (by === 'operator' || by === 'prompt') operatorVerdict(f, 'clear hold', at); // an operator's clear ends the episode as unknown unless a verdict is there
        writeJson(paths().flag, { ...f, clearedAt: iso(at), clearedBy: by, cooldown: answerLevels(f, at, f.cooldown) });
        let back = readFlag();
        if (!(back && back.clearedAt)) { try { unlinkSync(paths().flag); } catch { /* fail open */ } back = readFlag(); }
        out.flagCleared = !flagIsOpen(back);
      }
    });
    const h = readHold();
    if (h && !isOwnHold(h)) out.ignoredRemoved = removeIgnoredHold({ at, by }); // an ignored record: copied aside and removed, but there is no hold to lift or announce
    else if (!h && existsSync(paths().hold)) out.ignoredRemoved = removeIgnoredHold({ at, by }); // an unparseable file: the same
    else if (h && !h.clearedAt) {
      writeJson(paths().hold, { ...h, clearedAt: iso(at), clearedBy: by });
      try { unlinkSync(paths().hold); } catch { /* fail open: the cleared state written above already lifts it */ }
      out.holdCleared = !isHoldActive();
    } else if (existsSync(paths().hold)) {
      try { unlinkSync(paths().hold); } catch { /* fail open */ }
    }
    // A list left by an earlier hold is stale: drop it before the lift records its own. When no hold was lifted here, the list goes too,
    // unless a clear still owes messages from it (unclaimed, inside OWED_TTL_MS).
    const lf = readHeld();
    if (lf) {
      const keepList = !!(lf.clearedAt && at - Date.parse(lf.clearedAt) <= OWED_TTL_MS); // a cleared, recent list stays whether or not the owed messages were claimed: "hold cleared" notices still read it
      if (out.holdCleared ? (h && lf.holdSince !== h.since) : !keepList) { try { unlinkSync(paths().heldSessions); } catch { /* fail open */ } }
    }
    if (out.holdCleared) markHoldCleared(at, by, out.heldSessions);
    if (out.flagCleared || out.holdCleared) appendRow({ at: iso(at), event: 'clear', by, flagCleared: out.flagCleared, holdCleared: out.holdCleared, ...(out.holdCleared ? { clearedAt: iso(at), heldSessions: out.heldSessions } : {}) });
  } catch { /* fail open */ }
  return out;
}

// ---- sessions held by the hold ----
// Every session shown the hold notice or refused by the hold is recorded (a lead by session id; a subagent by session id and agent id),
// so the operator can message each one after the clear and each lead gets a one-time "cleared" notice on its next prompt.
export const HELD_CAP = 200;
const sessionKey = (x) => `${x.sessionId}|${x.agentId || ''}`;
const readHeld = () => { const f = readJson(paths().heldSessions); return f && Array.isArray(f.sessions) ? f : null; };

// p: the hook payload (session_id, cwd, transcript_path, agent_id). Fails open; false when not held or nothing to record.
export function noteHeld(p, at = now()) {
  try {
    if (!p || !p.session_id || !isHoldActive() || holdScope() !== 'all') return false; // releases scope stops no session: nobody is owed a resume message
    const h = readHold();
    return locked(paths().heldSessions, () => {
      let f = readHeld();
      if (!f || f.holdSince !== h.since || f.clearedAt) f = { holdSince: h.since, sessions: [], clearedAt: null, noticed: {} };
      const rec = { sessionId: String(p.session_id), agentId: p.agent_id ? String(p.agent_id) : null, cwd: p.cwd || null, transcriptPath: p.transcript_path || null, firstSeen: iso(at), lastSeen: iso(at) };
      const i = f.sessions.findIndex((x) => sessionKey(x) === sessionKey(rec));
      if (i >= 0) f.sessions[i] = { ...f.sessions[i], cwd: rec.cwd || f.sessions[i].cwd, transcriptPath: rec.transcriptPath || f.sessions[i].transcriptPath, lastSeen: rec.lastSeen };
      else f.sessions.push(rec);
      f.sessions = capHeld(f.sessions);
      return writeJson(paths().heldSessions, f);
    });
  } catch { return false; }
}

// Over the cap, subagent records go first (oldest lastSeen first): a lead that stopped is the one that needs its message.
const byLastSeen = (a, b) => Date.parse(a.lastSeen) - Date.parse(b.lastSeen);
export function capHeld(list, cap = HELD_CAP) {
  if (list.length <= cap) return list;
  const leads = list.filter((x) => !x.agentId).sort(byLastSeen).slice(-cap);
  const room = cap - leads.length;
  const subs = room > 0 ? list.filter((x) => x.agentId).sort(byLastSeen).slice(-room) : [];
  return [...leads, ...subs].sort(byLastSeen);
}

// The sessions recorded for the hold now on ([] when none).
export function heldSessions() {
  try {
    if (!isHoldActive()) return [];
    const f = readHeld(); const h = readHold();
    return f && f.holdSince === h.since && !f.clearedAt ? f.sessions : [];
  } catch { return []; }
}

// ---- desktop session ids ----
// The Claude desktop app keeps one JSON file per session under %APPDATA%/Claude/claude-code-sessions/<account>/<org>/local_<uuid>.json
// ({ sessionId: "local_<uuid>", cliSessionId: <the Claude Code session id>, cwd, ... }). Read only. AGENT_COMPANION_DESKTOP_SESSIONS_DIR moves it for tests.
export const desktopStoreDir = () => process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR || (process.env.APPDATA ? join(process.env.APPDATA, 'Claude', 'claude-code-sessions') : null);

// Map of Claude Code session id -> desktop session id (local_<uuid>); empty when the store is missing. Never throws.
export function desktopSessionMap(dir = desktopStoreDir()) {
  const m = new Map();
  const walk = (d, depth) => {
    let names; try { names = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(p, depth + 1); continue; }
      if (!/^local_.+\.json$/.test(e.name)) continue;
      const j = readJson(p);
      if (j && typeof j.cliSessionId === 'string' && /^local_/.test(String(j.sessionId || ''))) m.set(j.cliSessionId, j.sessionId);
    }
  };
  try { if (dir) walk(dir, 0); } catch { /* fail open */ }
  return m;
}

// Each lead entry gets localSessionId (the desktop id, or null when the store has no such session). Subagent entries are left as they are.
export function withLocalIds(list, map = desktopSessionMap()) {
  return list.map((x) => (x.agentId ? x : { ...x, localSessionId: map.get(x.sessionId) || null }));
}

export const MESSAGE_LINE = 'Send each of these sessions a local message now: ';
export const localIdsOf = (list) => list.filter((x) => !x.agentId && x.localSessionId).map((x) => x.localSessionId);

// One text for `held` and `clear`: counts, one line per lead, then the local ids to message and the leads with no desktop id.
export function heldText(list) {
  if (!list.length) return 'held sessions: none recorded';
  const leads = list.filter((x) => !x.agentId); const subs = list.filter((x) => x.agentId);
  const lines = [`held sessions: ${leads.length} lead, ${subs.length} subagent`];
  for (const x of leads) lines.push(`lead ${x.sessionId}  local ${x.localSessionId || 'unmapped'}  cwd ${x.cwd || '?'}  seen ${x.firstSeen} .. ${x.lastSeen}`);
  const ids = localIdsOf(list);
  const un = leads.filter((x) => !x.localSessionId);
  if (ids.length) lines.push(`${MESSAGE_LINE}${ids.join(' ')}`);
  if (un.length) lines.push(`No desktop session found for these (message by hand): ${un.map((x) => `${x.sessionId} (cwd ${x.cwd || '?'})`).join('; ')}`);
  return lines.join('\n');
}

// ---- the local messages owed after a clear ----
// Set by the PostToolUse hook on the clear (or the prompt that lifts the hold) for the session that ran it; the Stop hook reads it.
// { [sessionId]: { ids[], offset (transcript size when set), blocked } }
export function notePendingMessages(sessionId, transcriptPath, ids, at = now()) {
  try {
    if (!sessionId || !ids || !ids.length) return false;
    let offset = 0; try { offset = statSync(transcriptPath).size; } catch { /* no transcript: scan from 0 */ }
    return locked(paths().messagePending, () => {
      const f = readJson(paths().messagePending) || {};
      f[sessionId] = { ids: [...new Set(ids)], offset, blocked: false, at: iso(at) };
      return writeJson(paths().messagePending, f);
    });
  } catch { return false; }
}
// 0.36.22: a clear that runs in the background names its held leads only in its output, later. The pending entry has no ids yet; the Stop check
// reads the output file (when known) or reminds the agent once.
export function notePendingBackgroundClear(sessionId, transcriptPath, outputPath, at = now()) {
  try {
    if (!sessionId) return false;
    let offset = 0; try { offset = statSync(transcriptPath).size; } catch { /* no transcript: scan from 0 */ }
    return locked(paths().messagePending, () => {
      const f = readJson(paths().messagePending) || {};
      f[sessionId] = { ids: [], background: true, outputPath: typeof outputPath === 'string' ? outputPath : null, offset, blocked: false, at: iso(at) };
      return writeJson(paths().messagePending, f);
    });
  } catch { return false; }
}
export const readPendingMessages = (sessionId) => { const f = readJson(paths().messagePending); return f && f[sessionId] ? f[sessionId] : null; };
export function settlePendingMessages(sessionId, patch) {
  try {
    return locked(paths().messagePending, () => {
      const f = readJson(paths().messagePending) || {};
      if (!f[sessionId]) return false;
      if (patch === null) delete f[sessionId]; else f[sessionId] = { ...f[sessionId], ...patch };
      return writeJson(paths().messagePending, f);
    });
  } catch { return false; }
}

// The lift records who is owed a message (owed: ids = desktop ids of the leads, unmapped = leads with no desktop id, claimedBy = the lead that
// was told to send them). Every path that lifts a hold goes through clear(), so the tick and a confirmed prompt record it like the CLI does.
function markHoldCleared(at, by, list = []) {
  locked(paths().heldSessions, () => {
    const f = readHeld();
    if (!f || f.clearedAt) return;
    const leads = list.filter((x) => !x.agentId);
    const owed = { ids: localIdsOf(list), unmapped: leads.filter((x) => !x.localSessionId).map((x) => ({ sessionId: x.sessionId, cwd: x.cwd || null })), claimedBy: null };
    writeJson(paths().heldSessions, { ...f, clearedAt: iso(at), clearedBy: by, owed });
  });
}

// The lead that claims the owed messages (a lead's next prompt, or the Bash hook that saw the CLI clear) is told to send them. Once only.
// Returns { ids (minus the claimant's own), unmapped } or null (nothing owed, already claimed, still held, or older than OWED_TTL_MS).
export const OWED_TTL_MS = 12 * 3600e3;
export function takeOwedMessages(sessionId, at = now()) {
  try {
    if (!sessionId || isHoldActive()) return null;
    return locked(paths().heldSessions, () => {
      const f = readHeld();
      const o = f && f.clearedAt && f.owed;
      if (!o || o.claimedBy) return null;
      if (at - Date.parse(f.clearedAt) > OWED_TTL_MS) return null;
      if (!writeJson(paths().heldSessions, { ...f, owed: { ...o, claimedBy: String(sessionId), claimedAt: iso(at) } })) return null;
      return { ids: withoutSelf(Array.isArray(o.ids) ? o.ids : [], sessionId), unmapped: (Array.isArray(o.unmapped) ? o.unmapped : []).filter((x) => x.sessionId !== sessionId) };
    });
  } catch { return null; }
}

// The sessions still owed a message after a clear nobody has claimed (for `release-watch.mjs held`); [] when none.
export function owedSessions(at = now()) {
  try {
    if (isHoldActive()) return [];
    const f = readHeld();
    return f && f.clearedAt && f.owed && !f.owed.claimedBy && at - Date.parse(f.clearedAt) <= OWED_TTL_MS ? f.sessions : [];
  } catch { return []; }
}

// The text a lead gets when it claims the owed messages: the send instruction for mapped leads, and the unmapped leads by Claude Code
// session id (each still sees the cleared notice on its next prompt). '' when nothing is owed.
export function owedText(o) {
  if (!o) return '';
  const parts = [];
  if (o.ids.length) parts.push(clearInstruction(o.ids));
  if (o.unmapped.length) parts.push(`These held leads have no desktop session to message (message by hand; each still sees the cleared notice on its next prompt): ${o.unmapped.map((x) => `${x.sessionId} (cwd ${x.cwd || '?'})`).join('; ')}.`);
  return parts.join(' ');
}

// Mark a session as already told (the one whose prompt lifted the hold sees the lift line instead).
export function markNoticed(sessionId, at = now()) {
  try {
    if (!sessionId) return false;
    return locked(paths().heldSessions, () => {
      const f = readHeld();
      if (!f || !f.clearedAt) return false;
      return writeJson(paths().heldSessions, { ...f, noticed: { ...(f.noticed || {}), [sessionId]: iso(at) } });
    });
  } catch { return false; }
}

// After a clear: once per recorded lead session, the line telling it to resume. null for any other session, a second call, or while held.
export function clearedNotice(sessionId, at = now()) {
  try {
    if (!sessionId || isHoldActive()) return null;
    const f = readHeld();
    if (!f || !f.clearedAt) return null;
    if (!f.sessions.some((x) => x.sessionId === sessionId && !x.agentId)) return null;
    if (f.noticed && f.noticed[sessionId]) return null;
    if (!markNoticed(sessionId, at)) return null; // not marked: never repeat
    return `[agent-companion] The post-release hold was cleared at ${f.clearedAt} by the operator. Resume from your handoff or where you stopped.`;
  } catch { return null; }
}

// What a held session is told to do. lead: stop and wait for the local message sent at the clear; subagent: write the handoff and stop; unknown caller: nothing extra.
export function holdWaitText(kind) {
  if (kind === 'lead') return ' Stop and wait: end your turn now. A local message arrives in this session when the hold clears; do not poll.';
  if (kind === 'subagent') return ' Write your handoff and stop; your lead resumes you after the clear.';
  return '';
}
const kindOf = (p) => (p && typeof p === 'object' ? (p.agent_id ? 'subagent' : 'lead') : null);

// ---- standing health line ----
// One line per day, only when the daily standing look has findings; the day it was shown is stored in the standing file (shownOn).
// The caller asks only when the session is attended. Reports only: no flag, no hold.
export function standingLine({ at = now() } = {}) {
  try {
    const f = readJson(paths().standing);
    if (!f || f.verdict !== 'findings' || !Array.isArray(f.findings) || !f.findings.length) return null;
    const day = iso(at).slice(0, 10);
    if (f.shownOn === day) return null;
    writeJson(paths().standing, { ...f, shownOn: day });
    return `[agent-companion] Standing health ${day}: ${f.findings.length} finding(s): ${f.findings.map((x) => x.detail || x.name).join('; ')}. Reported only; it starts no hold. Details: release-watch.mjs status.`;
  } catch { return null; }
}

// ---- hook outages (0.31.84) ----
// The watch found a span in which the hooks did not run (node missing, a broken install): guards and the context hand-off stop were off, so
// workers in it ran unguarded. Recorded per outage (an overlapping later detection extends the record), shown to one attended lead once.
// A notice only: it never opens a flag and never starts a hold.
export const OUTAGE_KEEP = 20;
export function noteOutages(list, at = now()) {
  try {
    if (!Array.isArray(list) || !list.length) return false;
    const f = readJson(paths().outages) || {}; const rec = Array.isArray(f.outages) ? f.outages : [];
    for (const x of list) {
      const a = Date.parse(x.from); const b = Date.parse(x.to); if (!(a > 0) || !(b >= a)) continue;
      const hit = rec.find((r) => a <= Date.parse(r.to) && b >= Date.parse(r.from));
      if (hit) { hit.from = iso(Math.min(a, Date.parse(hit.from))); hit.to = iso(Math.max(b, Date.parse(hit.to))); hit.workers = Math.max(hit.workers || 0, x.workers || 0); hit.signals = [...new Set([...(hit.signals || []), ...(x.signals || [])])]; }
      else rec.push({ from: x.from, to: x.to, workers: x.workers || 0, signals: x.signals || [], foundAt: iso(at), shownAt: null });
    }
    return writeJson(paths().outages, { outages: rec.slice(-OUTAGE_KEEP) });
  } catch { return false; }
}
const hhmmZ = (s) => String(s).slice(11, 16) + 'Z';
// One line per recorded outage not yet shown; marks them shown. The caller asks only when the session is attended (like standingLine).
export function outageLine({ at = now() } = {}) {
  try {
    const f = readJson(paths().outages);
    const fresh = f && Array.isArray(f.outages) ? f.outages.filter((r) => r && !r.shownAt) : [];
    if (!fresh.length) return null;
    for (const r of fresh) r.shownAt = iso(at);
    writeJson(paths().outages, f);
    const sp = fresh.map((r) => `${String(r.from).slice(0, 10)} ${hhmmZ(r.from)}-${hhmmZ(r.to)} (${r.workers} worker${r.workers === 1 ? '' : 's'} ran in it)`).join('; ');
    return `[agent-companion] Hooks were down ${sp}: no guard and no context hand-off stop ran in that span, so workers in it ran unguarded. Release watch leaves those workers out of its worker metrics and shows the outage as its own fact; it flags and holds nothing for it. Check what stopped the hooks (node missing from PATH, a broken install). Shown once per outage; details: release-watch.mjs status.`;
  } catch { return null; }
}

// ---- the release owner ----
// Who installed the release is the one session that ran `claude plugin install|update agent-companion` (hooks/hold-message.mjs notes it
// after that Bash call). Without that record (an auto-update, an install outside a session) there is no owner and every lead gets the
// notice at once, as before. A known, live owner gets the notice first; other leads only after OWNER_GRACE_MS.
export const INSTALL_CMD_RE = /\bplugin\s+(?:install|update)\s+["']?agent-companion\b/;
export const OWNER_GRACE_MS = 20 * 60e3;
export const OWNER_LIVE_MS = 2 * 3600e3;
export function noteInstaller(sessionId, transcriptPath = null, at = now()) {
  try {
    if (!sessionId) return false;
    return writeJson(paths().owner, { session: String(sessionId), at: iso(at), transcriptPath: transcriptPath || null });
  } catch { return false; }
}
// The owner of the newest install: the recorded installer when it acted within minutes of that install and its transcript is live.
export function releaseOwner(at = now()) {
  try {
    const o = readJson(paths().owner);
    const oa = o && Date.parse(o.at);
    if (!o || !o.session || !(oa > 0) || !o.transcriptPath) return null;
    const rs = readJson(paths().run);
    const rel = rs && Array.isArray(rs.releases) && rs.releases.length ? rs.releases[rs.releases.length - 1] : null;
    const T = rel && Number(rel.T);
    if (T > 0 && !(oa >= T - 5 * 60e3 && oa <= T + 30 * 60e3)) return null; // it noted an older install
    return at - statSync(o.transcriptPath).mtimeMs <= OWNER_LIVE_MS ? { session: o.session, at: o.at } : null;
  } catch { return null; }
}
// True when this session may be shown the open flag now.
export function mayShowFlag(f, sessionId, at = now()) {
  try {
    if (!sessionId) return true;
    const o = releaseOwner(at);
    if (!o || o.session === sessionId) return true;
    const opened = Date.parse(f && f.openedAt);
    return !(opened > 0) || at - opened >= OWNER_GRACE_MS;
  } catch { return true; }
}

// ---- who was told, and the withdrawal (0.31.85) ----
// release-watch-notices.json: every session shown a flag or hold notice is recorded at that moment (records[].shown). When the flag or hold is
// resolved, each recorded session gets ONE line on its next prompt or session start telling it to drop any pending ask about it; sessions told
// by an older version (in no record) get one sweep line for release_watch_withdraw_legacy_hours. Resolution is derived from the flag, hold and
// checks files on every call (no hook in each resolver), so a reopen or renotify un-resolves it. Fail open everywhere.
const HOUR_MS = 3600e3;
const NOTICE_CAP = 30;
const readNoticeFile = () => {
  const f = readJson(paths().notices) || {};
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  return { v: 1, firstRunAt: f.firstRunAt || null, ownerSeen: obj(f.ownerSeen), records: Array.isArray(f.records) ? f.records.filter((r) => r && r.kind && r.key) : [], fallback: obj(f.fallback), legacyDone: obj(f.legacyDone) };
};
const pruneNotices = (f) => {
  while (f.records.length > NOTICE_CAP) {
    const i = f.records.findIndex((r) => r.shown && Object.keys(r.shown).every((s) => r.withdrawn && r.withdrawn[s]));
    f.records.splice(i >= 0 ? i : 0, 1);
  }
  const cap = (o, n) => { const k = Object.keys(o); if (k.length > n) for (const x of k.sort((a, b) => String(o[a] && o[a].at || o[a]).localeCompare(String(o[b] && o[b].at || o[b]))).slice(0, k.length - n)) delete o[x]; };
  cap(f.legacyDone, 500); cap(f.ownerSeen, 200); cap(f.fallback, 60);
};
// fn(file) mutates the notices file and returns { dirty, value }; written under the lock only when dirty (or on the very first run, which stamps firstRunAt).
// A write that fails returns null. Callers fail open: flagLine still shows the notice when its record fails (a lost record costs only the later withdrawal line, never the notice).
const withNotices = (at, fn) => {
  try {
    return locked(paths().notices, () => {
      const f = readNoticeFile();
      const fresh = !f.firstRunAt;
      if (fresh) f.firstRunAt = iso(at);
      const r = fn(f) || {};
      if (!r.dirty && !fresh) return r.value ?? null;
      pruneNotices(f);
      return writeJson(paths().notices, f) ? (r.value ?? null) : null;
    });
  } catch { return null; }
};

// The session was shown the flag (kind 'flag', key = the episode's openedAt) or the hold (kind 'hold', key = its since). Every showing resets its withdrawal.
export function recordShown(kind, key, sessionId, { label = '', version = null, at = now() } = {}) {
  try {
    if (!sessionId || !key) return false;
    return !!withNotices(at, (f) => {
      let r = f.records.find((x) => x.kind === kind && x.key === key);
      if (!r) { r = { kind, key, label, version, shown: {}, withdrawn: {} }; f.records.push(r); }
      r.shown = r.shown || {}; r.withdrawn = r.withdrawn || {};
      if (label) r.label = label;
      r.shown[sessionId] = iso(at); delete r.withdrawn[sessionId];
      return { dirty: true, value: true };
    });
  } catch { return false; }
}

const whoText = (by) => (by === 'operator' || by === 'prompt' ? 'the operator' : by === 'lead' || by === 'dismiss' ? 'a lead' : null);
// A file that exists but cannot be read or parsed (a reader caught the tmp+rename on Windows, a half-written or corrupt file) is UNKNOWN, not gone.
const unreadable = (file) => { try { return existsSync(file) && readJson(file) === null; } catch { return true; } };
// How a recorded notice ended, or null while it is still open or cannot be told this turn (unreadable flag or hold file). { at, by, how, typedBy? }
function resolutionOf(r, sid, at, getRows) {
  if (unreadable(r.kind === 'hold' ? paths().hold : paths().flag)) return null;
  if (r.kind === 'hold') {
    if (isHoldActive()) { const h = readHold(); if (h && h.since === r.key) return null; }
    const k = Date.parse(r.key) || 0;
    const hit = getRows().find((x) => x && x.event === 'clear' && x.holdCleared && Date.parse(x.at) >= k);
    return { at: hit ? hit.at : iso(at), by: hit ? whoText(hit.by) : null, how: 'lifted' };
  }
  const f = readFlag();
  if (f && f.openedAt === r.key) {
    if (flagIsOpen(f) && !f.ackedAt) {
      const v = verdictOf(r.key, getRows()); // a lead's "false" verdict closes the ask though the flag stays on file; "real" does not
      return v && v.verdict === 'false' ? { at: iso(at), by: v.by === 'operator' ? 'the operator' : 'a lead', how: 'judged a false alarm' } : null;
    }
    if (f.ackedAt) return { at: f.ackedAt, by: 'the operator', how: 'ack', typedBy: f.ack && f.ack.session };
    return { at: f.clearedAt || iso(at), by: whoText(f.clearedBy), how: f.clearedBy === 'dismiss' ? 'dismissed' : 'cleared' };
  }
  let hit = null; // the episode was replaced or the file is gone: what the checks file recorded for it
  for (const x of getRows()) {
    if (!x || x.episode !== r.key) continue;
    if (x.event === 'dismiss') hit = { at: x.at, by: 'a lead', how: 'dismissed' };
    else if (x.event === 'verdict' && x.verdict !== 'real') hit = { at: x.at, by: x.by === 'operator' ? 'the operator' : 'a lead', how: x.verdict === 'false' ? 'judged a false alarm' : (x.cause || 'answered') };
    else if (x.event === 'reopen') hit = null;
  }
  return hit || { at: iso(at), by: null, how: 'closed' };
}
const withdrawalText = (items, holdOn = false) => {
  const parts = items.map(({ r, res }) => {
    const tail = `${res.at}${res.by ? ` by ${res.by}` : ''}${res.how ? ` (${res.how})` : ''}`;
    return r.kind === 'hold' ? `the post-release hold (since ${r.key}) was lifted at ${tail}` : `the release-watch flag ${r.label || ''} (release ${r.version || '?'}) was closed at ${tail}`;
  });
  if (holdOn) return `[agent-companion] Release watch: ${parts.join('; ')}. That one is resolved: drop any pending ask to the operator about it ("ack"), remove it from your recap and your next-step box, and do not relay it again. This does not touch the post-release hold that is still on: its notice stands, keep telling the operator about it, and only the operator's "clear hold" lifts it. This is said once.`;
  return `[agent-companion] Release watch: ${parts.join('; ')}. It is resolved: drop any pending ask to the operator about it ("ack", "clear hold"), remove it from your recap and your next-step box, and do not relay it again. This is said once.`;
};
const sessionStartMs = (transcriptPath) => {
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, 8192, 0);
    const m = TS_RE.exec(buf.toString('utf8', 0, n));
    const t = m && Date.parse(m[1]);
    if (t > 0) return t;
    return statSync(transcriptPath).birthtimeMs || 0;
  } catch { return 0; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* */ } } }
};
const latestResolutionMs = (f, rows) => {
  let t = 0;
  const up = (x) => { const v = Date.parse(x); if (v > t) t = v; };
  if (f) { up(f.clearedAt); up(f.ackedAt); }
  for (const x of rows) if (x && ((x.event === 'clear' && (x.flagCleared || x.holdCleared)) || x.event === 'dismiss' || (x.event === 'verdict' && x.verdict !== 'real'))) up(x.at);
  return t;
};
// Sessions told by an older version are in no record. For release_watch_withdraw_legacy_hours after this version first ran, a lead session that
// started before the latest resolution gets one line, once, and only while nothing is open (no hold, no open unanswered flag).
function legacySweep(n, sid, transcriptPath, at, getRows) {
  const hours = optNum('release_watch_withdraw_legacy_hours', 72);
  if (!(hours > 0) || n.legacyDone[sid]) return { value: null };
  const first = Date.parse(n.firstRunAt);
  if (!(first > 0) || at - first > hours * HOUR_MS) return { value: null };
  if (unreadable(paths().flag) || unreadable(paths().hold)) return { value: null }; // cannot tell what is open: not marked, asked again later
  const f = readFlag();
  if (isHoldActive() || (flagIsOpen(f) && !f.ackedAt)) return { value: null }; // something is open: not marked, asked again later
  n.legacyDone[sid] = iso(at);
  if (n.records.some((r) => r.shown && r.shown[sid])) return { dirty: true, value: null }; // recorded sessions are withdrawn through their records
  const last = latestResolutionMs(f, getRows());
  const start = last > 0 && transcriptPath ? sessionStartMs(transcriptPath) : 0;
  if (!(start > 0) || start >= last) return { dirty: true, value: null };
  return { dirty: true, value: `[agent-companion] Release watch: nothing is open now (no hold, no open flag); the last one was resolved at ${iso(last)}. If an earlier notice in this session asked you to tell the operator to say "ack" or "clear hold" (or you relayed it), drop that ask: remove it from your recap and your next-step box, and do not relay it again. This is said once.` };
}
// The one withdrawal line for this session, or null. Marked before it is returned (a record that cannot be written shows nothing). silent: mark only.
export function withdrawalLine({ sessionId, transcriptPath = null, at = now(), silent = false } = {}) {
  try {
    if (!sessionId) return null;
    const sid = String(sessionId);
    let rows = null; const getRows = () => (rows || (rows = readRows()));
    return withNotices(at, (n) => {
      const due = [];
      for (const r of n.records) {
        if (!r.shown || !r.shown[sid] || (r.withdrawn && r.withdrawn[sid])) continue;
        const res = resolutionOf(r, sid, at, getRows);
        if (res) due.push({ r, res });
      }
      if (!due.length) return legacySweep(n, sid, transcriptPath, at, getRows);
      for (const d of due) { d.r.withdrawn = d.r.withdrawn || {}; d.r.withdrawn[sid] = iso(at); }
      const told = due.filter((d) => !(d.res.typedBy && d.res.typedBy === sid)); // the session that typed the ack knows
      return { dirty: true, value: told.length && !silent ? withdrawalText(told, isHoldActive()) : null };
    });
  } catch { return null; }
}

// Text the harness injects as a prompt. A reply that merely starts with "[" or "<" is not in this list and still gets checked.
export const AUTOMATED_MARKER_RE = /^\s*<(task-notification|teammate-message|bus-message|system-reminder|scheduled-task|local-command-(stdout|stderr|caveat)|command-(name|message))\b/i;
// An event turn: the harness started the turn itself (a worker result, a peer message, a timer), so nobody typed anything. The payload origin decides when
// it names a kind (anything but 'human' is an event); without one, the automated markers do. Flag and hold notices are never shown on such a turn.
export function isEventTurn(prompt, origin) {
  try {
    if (origin && typeof origin === 'object' && origin.kind) return origin.kind !== 'human';
    return AUTOMATED_MARKER_RE.test(String(prompt ?? ''));
  } catch { return false; }
}

// ---- one owner (0.31.85) ----
// The flag and hold notices go to the leads of the project that develops this plugin, not to every lead on the machine. A session is an owner when
// its project (the git root of its cwd, else the cwd) holds a plugin.json named like this plugin (<root>/.claude-plugin/plugin.json or
// <root>/plugins/*/.claude-plugin/plugin.json), or it is the live installer (releaseOwner). Option release_watch_owner_project replaces the
// detection: '*' = every lead (the old behaviour), a name = the git root's folder name, an entry with a slash or colon = a path prefix of the git
// root or cwd (comma or semicolon separated). If no owner session has prompted for release_watch_owner_idle_hours, ONE other session per flag or hold
// claims the notice (fallback), so it is never lost. Unknown cwd (a script, an old caller) counts as owner: fail open.
let ownName;
const pluginOwnName = () => {
  if (ownName === undefined) { try { ownName = (readJson(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.claude-plugin', 'plugin.json')) || {}).name || null; } catch { ownName = null; } }
  return ownName;
};
const slashPath = (s) => String(s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const gitRootOf = (cwd) => {
  let d = resolvePath(String(cwd));
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(d, '.git'))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
};
const holdsOwnPlugin = (dir, name) => {
  const named = (f) => { const j = readJson(f); return !!(j && j.name === name); };
  if (named(join(dir, '.claude-plugin', 'plugin.json'))) return true;
  let subs = [];
  try { subs = readdirSync(join(dir, 'plugins'), { withFileTypes: true }); } catch { return false; }
  return subs.some((e) => e.isDirectory() && named(join(dir, 'plugins', e.name, '.claude-plugin', 'plugin.json')));
};
export function isOwnerProject(cwd) {
  try {
    if (cwd == null || cwd === '') return true;
    const cfg = String(opt('release_watch_owner_project', '')).trim();
    const root = gitRootOf(cwd);
    if (cfg) {
      for (const e of cfg.split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
        if (e === '*') return true;
        if (/[\\/:]/.test(e)) {
          const pre = slashPath(e);
          for (const q of [root, cwd]) { if (!q) continue; const n = slashPath(q); if (n === pre || n.startsWith(pre + '/')) return true; }
        } else if (basename(root || resolvePath(String(cwd))).toLowerCase() === e.toLowerCase()) return true;
      }
      return false;
    }
    const name = pluginOwnName();
    return name ? holdsOwnPlugin(root || resolvePath(String(cwd)), name) : true;
  } catch { return true; }
}
// An owner session: its project is an owner project, it is the live installer, or it claimed THIS fallback notice (claim = 'flag:<openedAt>' or
// 'hold:<since>'; a claim from an earlier flag or hold confers nothing, and with no claim named the fallback never counts).
export function isOwnerSession({ sessionId = null, cwd = null, at = now(), claim = null } = {}) {
  try {
    if (cwd == null || cwd === '') return true;
    if (isOwnerProject(cwd)) return true;
    if (!sessionId) return false;
    const o = releaseOwner(at);
    if (o && o.session === sessionId) return true;
    if (!claim) return false;
    const c = readNoticeFile().fallback[claim];
    return !!(c && c.session === sessionId);
  } catch { return true; }
}
const OWNER_SEEN_THROTTLE_MS = 60e3;
// An owner session is alive: stamped at most once a minute.
export function noteOwnerSeen(sessionId, cwd, at = now()) {
  try {
    if (!sessionId || !cwd || !isOwnerProject(cwd)) return false;
    return !!withNotices(at, (f) => {
      const prev = Date.parse(f.ownerSeen[sessionId]);
      if (prev > 0 && at >= prev && at - prev < OWNER_SEEN_THROTTLE_MS) return { value: true };
      f.ownerSeen[sessionId] = iso(at);
      return { dirty: true, value: true };
    });
  } catch { return false; }
}
// May this session be shown the notice for this flag or hold (kind 'flag' | 'hold', key = openedAt | since)? Owners always; any other session
// only as the single fallback claimant after the owners have been idle for release_watch_owner_idle_hours (0 turns the fallback off).
export function mayNotify(kind, key, sessionId, cwd, at = now()) {
  try {
    if (!sessionId || cwd == null || cwd === '') return true;
    const k = `${kind}:${key}`;
    if (isOwnerSession({ sessionId, cwd, at, claim: k })) return true;
    const hours = optNum('release_watch_owner_idle_hours', 2);
    if (!(hours > 0)) return false;
    return withNotices(at, (f) => {
      const c = f.fallback[k];
      if (c && c.session) return { value: c.session === sessionId };
      const last = Math.max(Date.parse(f.firstRunAt) || 0, ...Object.values(f.ownerSeen).map((x) => Date.parse(x) || 0)); // before any owner was seen, the clock starts at the first run
      if (at - last < hours * HOUR_MS) return { value: false };
      f.fallback[k] = { session: sessionId, at: iso(at) };
      return { dirty: true, value: true };
    }) === true;
  } catch { return false; }
}

// ---- the line shown to lead sessions ----
// Open and unanswered flag: tell the lead to analyse it first (dismiss through the CLI if designed or a miscount), else push-notify the operator and relay the answer.
// Held: say so and how to lift it. Open and answered: silence. Dismissed: one notice per session naming the cause and how to overturn it. Returns null when there is nothing to say.
export const DISMISSAL_NOTICE_TTL_MS = 12 * 3600e3;
const dismissalText = (f) => `${f.dismissal.cause}: ${f.dismissal.reason}`;
// What the hold notices add once the flag behind the hold has been answered without lifting it (0.31.84): a lead's dismissal or an operator's ack.
function holdNote() {
  try {
    const f = readFlag();
    if (!f) return '';
    if (f.dismissal && !f.dismissal.reopenedAt) return ` A lead analysed the flag and found it a false alarm (${dismissalText(f)}). The hold stays: the operator's "clear hold" is still needed to lift it.`;
    if (f.ackedAt) return ' The operator\'s ack answered the flag, but the hold stays: "clear hold" is still needed to lift it.';
    return '';
  } catch { return ''; }
}
// Which sentence holdNote() adds right now ('' none), so a change shows the hold notice once more.
function holdNoteKind() {
  try {
    const f = readFlag();
    return !f ? '' : f.dismissal && !f.dismissal.reopenedAt ? 'dismissal' : f.ackedAt ? 'ack' : '';
  } catch { return ''; }
}
// A reminder is due release_watch_reminder_hours after the session was last shown the notice (0 = never).
const reminderDue = (shownMs, at) => { const h = optNum('release_watch_reminder_hours', 12); return h > 0 && at - shownMs >= h * HOUR_MS; };
// Once per session, within DISMISSAL_NOTICE_TTL_MS of the dismissal: the operator's chance to see it and overturn it.
function dismissalNotice(f, sessionId, at, gate = () => true) {
  try {
    const d = f.dismissal;
    const da = Date.parse(d.at);
    if (!(da > 0) || at - da > DISMISSAL_NOTICE_TTL_MS) return null;
    const text = `[agent-companion] RELEASE WATCH ${f.version || ''}: a lead analysed the flag ${flagNames(f)} and DISMISSED it (${dismissalText(f)}). No hold will start from it; it is logged in the operator's decision log. To overturn it the operator says "reopen flag": the flag opens again and its hold countdown restarts at its next showing to a lead.`;
    if (!sessionId) return text;
    const noticed = d.noticed || {};
    if (noticed[sessionId]) return null;
    if (!gate()) return null;
    // Stamp on a fresh read under the lock: an ack, a reopen or another session's stamp that landed since is kept.
    updateFlag((cur) => (cur && cur.dismissal && cur.dismissal.at === d.at && !cur.dismissal.reopenedAt ? { ...cur, dismissal: { ...cur.dismissal, noticed: { ...(cur.dismissal.noticed || {}), [sessionId]: iso(at) } } } : null));
    return text;
  } catch { return null; }
}
// 0.31.85: with a sessionId the notice is shown ONCE per session (a stamp per flag or hold), plus one short reminder after release_watch_reminder_hours,
// only to an owner (mayNotify), and never on an event turn (eventTurn: the harness started the turn itself). Without a sessionId (status, scripts): the full text, ungated.
export function flagLine({ at = now(), sessionId = null, cwd = null, eventTurn = false } = {}) {
  try {
    if (sessionId && cwd && !eventTurn) noteOwnerSeen(sessionId, cwd, at); // only a turn somebody typed: task results, peer messages and timers say nothing about the owner being at the keyboard
    if (isHoldActive()) {
      const h = readHold();
      if (sessionId) {
        if (eventTurn) return null;
        const mode = holdTurn(h, sessionId, at, holdNoteKind(), () => mayNotify('hold', h.since, sessionId, cwd, at)); // null: shown already, or not this session's to show
        if (!mode) return null;
        if (mode === 'remind') return `[agent-companion] RELEASE HOLD reminder: the post-release hold since ${h.since} (${h.reason}) is still on. If you have not told the operator, do so now. Only the operator lifts it, by saying "clear hold".${holdNote()}`;
        recordShown('hold', h.since, sessionId, { at });
      }
      if (holdScope() !== 'all') return scopedHoldText(h);
      const held = new Set((Array.isArray(h.flags) ? h.flags : []).map((x) => x && x.name));
      const ff = readFlag();
      const later = flagIsOpen(ff) ? ff.flags.filter((x) => x && x.name && !held.has(x.name)) : [];
      const laterTxt = later.length ? ` Later checks also flagged: ${later.map((x) => x.name + (x.detail ? ` (${x.detail})` : '')).join('; ')}.` : '';
      return `[agent-companion] RELEASE HOLD since ${h.since}: ${h.reason}. New agents and heavy jobs are blocked and running workers hand off. Tell the operator now.${laterTxt} Only the operator lifts it, by saying "clear hold"; run \`node <plugin>/scripts/release-watch.mjs clear --by operator\` only after they have said so.${holdNote()}${holdWaitText('lead')}`;
    }
    const f = readFlag();
    if (canReopen(f)) return sessionId && eventTurn ? null : dismissalNotice(f, sessionId, at, () => !sessionId || mayNotify('flag', f.openedAt, sessionId, cwd, at));
    if (!flagIsOpen(f) || f.ackedAt) return null;
    if (!mayShowFlag(f, sessionId, at)) return null; // the release owner sees it first
    let remind = false;
    if (sessionId) {
      if (eventTurn) return null;
      const seen = Date.parse((f.shownTo || {})[sessionId]);
      if (seen > 0) { // shown to this session already (noteShown): nothing, except one reminder later
        if ((f.remindedTo || {})[sessionId] || !reminderDue(seen, at)) return null;
        remind = true;
      }
      if (!mayNotify('flag', f.openedAt, sessionId, cwd, at)) return null; // another project's lead: the owner handles the flag
    }
    const names = f.flags.map((x) => x.name + (x.detail ? ` (${x.detail})` : '') + (!canHold(x.name) ? ' [notifies only]' : x.confirmed === false ? ' [unconfirmed: flagged in this check only, will not hold]' : '')).join('; ');
    // The countdown sentence covers only the flags that can hold; every other flag in the set is named as notify-only.
    const hf = holdable(f.flags);
    const d = Number(opt('release_watch_hold_minutes', 30));
    const counting = hf.length > 0 && d > 0;
    const notifyOnly = f.flags.filter((x) => x && !canHold(x.name));
    const unconfirmed = f.flags.filter((x) => x && canHold(x.name) && x.confirmed === false && meetsHoldFloor(x));
    const belowFloor = f.flags.filter((x) => x && canHold(x.name) && !meetsHoldFloor(x));
    const others = notifyOnly.length || unconfirmed.length || belowFloor.length;
    let when = '';
    if (counting) {
      const n = Date.parse(f.notifiedAt); const start = n > 0 ? n : at; // never shown yet: this showing starts the countdown
      const left = Math.max(0, Math.ceil((start + d * 60e3 - at) / 60e3));
      when = `Hold countdown: ${left} min left for ${hf.map((x) => x.name).join(', ')}; unanswered, ${holdScope() === 'all' ? 'new agents and heavy jobs' : 'agent-companion release and install actions'} are held at ${iso(start + d * 60e3)} (options release_watch_hold_minutes, release_watch_hold_scope).${others ? ' The other flags in this set notify only.' : ''} `;
    } else if (hf.length) {
      when = 'The hold is switched off (release_watch_hold_minutes=0): this flag notifies only and no work is held. ';
    } else {
      const parts = [];
      if (notifyOnly.length) parts.push(`${notifyOnly.map((x) => x.name).join(', ')}: notify-only, never starts a hold`);
      if (unconfirmed.length) parts.push('an unconfirmed flag (one check so far) holds only when a second check of this release flags it again, or the since-install window also breaches it: it notifies but will not hold');
      if (belowFloor.length) parts.push('a flag below the hold floor (options release_watch_hold_min_events, release_watch_hold_min_n) notifies but never holds');
      when = `${parts.join('; ')}; no countdown is running. `;
    }
    if (remind) {
      // Re-read under the flag's lock: an ack, a dismissal or another session's stamp that landed since must not be overwritten (and an answered flag gets no reminder).
      const still = locked(paths().flag, () => {
        const cur = readFlag();
        if (!cur || cur.openedAt !== f.openedAt || !flagIsOpen(cur) || cur.ackedAt) return false;
        writeJson(paths().flag, { ...cur, remindedTo: { ...(cur.remindedTo || {}), [sessionId]: iso(at) } });
        return true;
      });
      if (still === false) return null;
      return `[agent-companion] RELEASE WATCH ${f.version || ''} reminder: the flag ${names} (opened ${f.openedAt}) is still open and unanswered. If you have not told the operator, push-notify them now and relay their answer. ${when}Only the operator's words answer it ("ack", "keep it", "no rollback" at the start of the reply). The check starts any hold by itself; agents never write release-hold.json and never stop work over usage speed.`;
    }
    if (sessionId) recordShown('flag', f.openedAt, sessionId, { label: f.flags.map((x) => x.name).join(', '), version: f.version ?? null, at });
    return `[agent-companion] RELEASE WATCH ${f.version || ''} check ${f.check ?? '?'}: ${names}. Analyse it first: run \`node <plugin>/scripts/release-watch.mjs status\` and read the flagged workers' transcripts. If the flagged events are designed behaviour or a counting error, dismiss it: \`node <plugin>/scripts/release-watch.mjs dismiss --cause designed|miscount --reason "<evidence>"\` (the reason is at least ${DISMISS_MIN_REASON} characters; it is logged in the operator's decision log and the operator can overturn it by saying "reopen flag"). Otherwise push-notify the operator at once (PushNotification) and relay their answer. Only the operator's words answer the flag: "ack", "keep it", "no rollback" at the start of the reply; a question or a request for analysis leaves it open${counting ? ' and the countdown running' : ''}. ${when}run \`node <plugin>/scripts/release-watch.mjs status\` for detail. The check starts any hold by itself; agents never write release-hold.json and never stop work over usage speed.`;
  } catch { return null; }
}

// ---- the hold as seen by the guards ----
// What a session outside the owning project is told: the hold is the agent-companion lead's business, there is nothing for it to relay or ask.
const NON_OWNER_HOLD_TEXT = 'This is an agent-companion release matter that its own lead handles: there is nothing for you to relay or ask the operator, and do not try to lift it. Leases already granted keep running.';
// One message for every guard that refuses work while held. null when no hold (or on any read error: fail open).
export function holdDenyMessage(what = 'new work', p = null) {
  try {
    if (!isHoldActive() || holdScope() !== 'all') return null; // releases scope: only release and install commands are refused (releaseActionDeny)
    noteHeld(p);
    const h = readHold() || {};
    const names = Array.isArray(h.flags) && h.flags.length ? h.flags.map((x) => x && x.name).filter(Boolean).join(', ') : 'unspecified';
    if (p && !isOwnerSession({ sessionId: p.session_id, cwd: p.cwd, claim: `hold:${h.since}` })) return `[agent-companion] A post-release hold is on since ${h.since || '?'} (release ${h.version || '?'}; flags: ${names}), so ${what} is refused. ${NON_OWNER_HOLD_TEXT}${holdWaitText(kindOf(p))}`;
    return `[agent-companion] A post-release hold is on since ${h.since || '?'} (release ${h.version || '?'}; flags: ${names}), so ${what} is refused. `
      + 'Tell the operator at once. Only the operator lifts it, by saying "clear hold"; do not try to lift it yourself. The lead may still answer the operator; leases already granted keep running.'
      + holdWaitText(kindOf(p));
  } catch { return null; }
}

// ---- hold scope 'releases' ----
// One notice per session while such a hold is on (a stamp file keyed by the hold's start). null for every later call.
const scopedHoldText = (h) => `[agent-companion] RELEASE HOLD since ${h.since}: ${h.reason}. Scope "releases" (option release_watch_hold_scope): only agent-companion release and install actions are refused (plugin install or update, plugin marketplace update, pushes or merges to release/* branches); all other work, agents and heavy jobs continue. Tell the operator once. Only the operator lifts it, by saying "clear hold".${holdNote()}`;
// What the hold notice may say next for this session, decided and stamped under one lock (a stamp file keyed by the hold's start, both scopes):
// 'first' (never shown), 'again' (a lead's dismissal or the operator's ack since: shown once more, as it adds a sentence), 'remind' (one short
// reminder release_watch_reminder_hours after the last showing), or null. gate() runs only when something would be shown: it may refuse it (not this session's).
function holdTurn(h, sessionId, at, variant, gate) {
  try {
    return locked(paths().scopeNotice, () => {
      let f = readJson(paths().scopeNotice);
      if (!f || f.holdSince !== h.since) f = { holdSince: h.since, sessions: {} };
      f.variants = f.variants || {}; f.reminded = f.reminded || {};
      const seen = Date.parse(f.sessions[sessionId]);
      let mode;
      if (!(seen > 0)) mode = 'first';
      else if (variant && f.variants[sessionId] !== variant) mode = 'again';
      else if (!f.reminded[sessionId] && reminderDue(seen, at)) mode = 'remind';
      else return null;
      if (!gate()) return null;
      if (mode === 'remind') f.reminded[sessionId] = iso(at);
      else { f.sessions[sessionId] = iso(at); f.variants[sessionId] = variant || ''; delete f.reminded[sessionId]; }
      writeJson(paths().scopeNotice, f); // a stamp that cannot be written means the notice may repeat; never a lost one
      return mode;
    });
  } catch { return null; }
}
// A Bash/PowerShell command that releases or installs agent-companion: a plugin install/update, a marketplace update, a push to a release/*
// branch, a merge of one (git merge, or gh pr merge of a PR whose head is one), or a PR create naming one. Only these are refused in scope 'releases'.
// One more refusal is kept on purpose: ANY `gh pr merge` that names agent-templates or agent-companion is refused with no lookup, because a
// merge to that repo's main reaches every user through marketplace auto-update, which this hold cannot otherwise stop.
//
// 0.31.77 RULE (read before editing). The command is matched on its real words, never on its text, and anything that cannot be parsed
// with confidence is REFUSED: a false deny costs one retry, a bypass ships a release past the hold.
//  1. commandSegments() splits into segments (; | & && newline, parentheses) and words. Quoted text is ONE word (so an echoed line, a
//     commit message or a PR body never matches). `#` at a word start is a comment to end of line (an apostrophe in it opens nothing).
//     Heredoc and PowerShell here-string bodies are dropped, UNLESS a shell reads them (`bash <<EOF`, `cat <<EOF | bash`): then the body
//     is parsed as commands. `$(...)` and backticks are real commands even inside double quotes: their bodies are parsed too.
//  2. Backslash and backtick mean different things in Bash and PowerShell, so every text is parsed in BOTH modes and refused if either
//     says release (a PowerShell path ending in \" closes its string in PowerShell and not in Bash).
//  3. Wrappers (timeout, xargs, sudo, env, watch, stdbuf, nice ...) take flags and values we cannot tell apart from the command, so the
//     words after a wrapper are tried as a command from every position, up to the first echo/printf-like word.
//  4. A shell -c / -Command / /c / eval / iex argument is a real command and is parsed again (3 levels; deeper, or -EncodedCommand, is
//     refused as unparseable). cmd /c and pwsh -Command take the REST of the line. `bash <<< "text"` and `text | bash|sh|pwsh|iex`
//     parse the text (and, for xargs, the piped words are appended to its command).
//  5. `gh pr merge` looks the PR head up with `gh pr view` in the directory the command will run in (a `cd X &&`, `Set-Location X;` or
//     `pushd` before it, `-R`/`--repo`, GH_REPO, a PR URL). A cd that cannot be resolved with no repo named means the repo is unknown: refused.
//     All lookups in one hook call share one time budget (PR_LOOKUP_MS); once spent, the remaining merges are refused without a spawn.
export const PR_LOOKUP_MS = 2500; // total for every `gh pr view` in one hook call, inside the pre hook's 5 s timeout with margin
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd', 'iex', 'invoke-expression']);
const SHELL_CMDS = /^(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd|eval|iex|invoke-expression)$/;
const PREFIX_WORDS = new Set(['!', '{', '}', 'then', 'do', 'else', 'elif', 'if', 'while', 'until']);
const WRAPPERS = new Set(['sudo', 'doas', 'timeout', 'xargs', 'parallel', 'watch', 'stdbuf', 'nice', 'ionice', 'setsid', 'nohup', 'time', 'env', 'command', 'builtin', 'exec', 'call', 'start', 'start-process', 'start-job', 'invoke-command', 'runas', 'chroot', 'unbuffer']);
const PRINT_CMDS = new Set(['echo', 'printf', 'write-host', 'write-output', 'write-error', 'write-warning', 'cat', 'type', 'print']);
const binName = (x) => String(x).replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
const skipPrefix = (words) => { let i = 0; while (i < words.length && (PREFIX_WORDS.has(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]))) i++; return words.slice(i); };
// Does this segment feed its stdin (or its heredoc) to a shell?
const isSink = (words) => {
  const w = skipPrefix(words); if (!w.length) return false;
  const c = binName(w[0]);
  return SHELL_NAMES.has(c) || (WRAPPERS.has(c) && w.slice(1).some((x) => SHELL_NAMES.has(binName(x))));
};
const findBacktick = (s, from) => { for (let k = from; k < s.length; k++) { if (s[k] === '\\') { k++; continue; } if (s[k] === '`') return k; } return s.length; };

// ps: PowerShell reading (backslash is a plain character, backtick escapes) instead of Bash (backslash escapes, backtick substitutes).
// The returned segments carry: .pipe (followed by a single |), .sub (found inside a substitution or a shell-read heredoc), .pd (parenthesis depth).
export function commandSegments(cmd, ps = false) {
  const out = [];
  scan(String(cmd ?? ''), 0, false, ps, out, false);
  return out;
}
function scan(s, start, nested, ps, out, sub) {
  const n = s.length; let i = start; let words = []; let w = null; let depth = 0; let lineShell = false; const pend = [];
  const endWord = () => { if (w !== null) { words.push(w); w = null; } };
  const endSeg = (pipe) => {
    endWord();
    if (words.length) { if (isSink(words)) lineShell = true; words.pipe = !!pipe; words.sub = sub; words.pd = depth; out.push(words); }
    words = [];
  };
  while (i < n) {
    const c = s[i];
    if (nested && c === ')' && depth === 0) { endSeg(); return i + 1; }
    if (c === "'") { const j = s.indexOf("'", i + 1); const e = j < 0 ? n : j; w = (w ?? '') + s.slice(i + 1, e); i = e + 1; continue; }
    if (c === '"') {
      let j = i + 1; let buf = '';
      while (j < n && s[j] !== '"') {
        const d = s[j];
        if (!ps && d === '\\' && j + 1 < n && '"\\`$'.includes(s[j + 1])) { buf += s[j + 1]; j += 2; }
        else if (ps && d === '`' && j + 1 < n) { buf += s[j + 1]; j += 2; }
        else if (d === '$' && s[j + 1] === '(') { j = scan(s, j + 2, true, ps, out, true); buf += '$()'; }
        else if (!ps && d === '`') { const e = findBacktick(s, j + 1); scan(s.slice(j + 1, e).replace(/\\([`\\$])/g, '$1'), 0, false, ps, out, true); buf += '``'; j = e + 1; }
        else { buf += d; j++; }
      }
      w = (w ?? '') + buf; i = j + 1; continue;
    }
    if (c === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^[ \t]*\r?\n/.test(s.slice(i + 2))) { // PowerShell here-string: the body is text
      const k = s.indexOf(`\n${s[i + 1]}@`, i + 2); i = k < 0 ? n : k + 3; w = (w ?? '') + 'x'; continue;
    }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      const m = /^<<-?[ \t]*(["']?)([A-Za-z_][\w.-]*)\1/.exec(s.slice(i));
      if (m) { pend.push(m[2]); i += m[0].length; continue; }
    }
    if (c === '\n') {
      endSeg(); i++;
      for (const d of pend.splice(0)) {
        const from = i; let found = false;
        while (i < n) { let e = s.indexOf('\n', i); if (e < 0) e = n; const line = s.slice(i, e).trim(); const at = i; i = e + 1; if (line === d) { found = true; if (lineShell) scan(s.slice(from, at), 0, false, ps, out, true); break; } }
        if (!found && lineShell) scan(s.slice(from), 0, false, ps, out, true); // unterminated: the shell reads to the end
      }
      lineShell = false;
      continue;
    }
    if (c === '#' && w === null) { while (i < n && s[i] !== '\n') i++; continue; } // a comment, outside quotes, to end of line
    if (c === '|') { if (s[i + 1] === '|') { endSeg(); i += 2; } else { endSeg(true); i += s[i + 1] === '&' ? 2 : 1; } continue; }
    if (c === '(') { endSeg(); depth++; i++; continue; }
    if (c === ')') { endSeg(); if (depth > 0) depth--; i++; continue; }
    if (c === ';' || c === '&') { endSeg(); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    if (c === '{' && w === null && words.length === 0 && i + 1 < n && !/[\s,}]/.test(s[i + 1])) { i++; continue; } // `{git push}`: a group opener glued to the command
    if (c === '\\' && !ps && i + 1 < n) { // Bash: a backslash escapes the next character; backslash-newline is a continuation
      if (s[i + 1] === '\n') { i += 2; continue; }
      if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 3; continue; }
      w = (w ?? '') + s[i + 1]; i += 2; continue;
    }
    if (c === '`') {
      if (!ps) { endSeg(); i++; continue; } // Bash: a command substitution delimiter
      if (i + 1 < n && (s[i + 1] === '\n' || s[i + 1] === '\r')) { endWord(); i += s[i + 1] === '\r' && s[i + 2] === '\n' ? 3 : 2; continue; }
      if (i + 1 < n) { w = (w ?? '') + s[i + 1]; i += 2; continue; }
      i++; continue;
    }
    w = (w ?? '') + c; i++;
  }
  endSeg();
  return n;
}
// Words that are the value of a text flag (commit message, PR title or body): never a branch name.
const TEXT_FLAGS = new Set(['-m', '--message', '-F', '--file', '-b', '--body', '-t', '--title', '--subject', '--body-file']);
const dropTextValues = (args) => { const o = []; for (let k = 0; k < args.length; k++) { if (TEXT_FLAGS.has(args[k])) { k++; continue; } if (/^--(?:message|body|title|subject)=/.test(args[k])) continue; o.push(args[k]); } return o; };
// The head branch of a PR: only ever called for `gh pr merge` during a hold; null when it cannot be read (timeout, no gh, no network, unknown PR).
// AGENT_COMPANION_GH_BIN replaces `gh` (a .mjs file is run with node): the tests' stand-in, so no test touches the network.
// o.cwd: the directory the command will run in; o.timeoutMs: what is left of the shared budget.
export function prHeadLookup(pr, repo, o = {}) {
  try {
    const { spawnSync } = createRequire(import.meta.url)('node:child_process');
    const bin = process.env.AGENT_COMPANION_GH_BIN || 'gh';
    const a = ['pr', 'view', ...(pr ? [pr] : []), ...(repo ? ['--repo', repo] : []), '--json', 'headRefName', '-q', '.headRefName'];
    const js = /\.m?js$/.test(bin);
    const timeout = Math.max(50, Math.min(Number(o.timeoutMs) || PR_LOOKUP_MS, PR_LOOKUP_MS));
    const r = spawnSync(js ? process.execPath : bin, js ? [bin, ...a] : a, { encoding: 'utf8', timeout, windowsHide: true, ...(o.cwd ? { cwd: o.cwd } : {}) });
    const h = r.status === 0 ? String(r.stdout || '').trim() : '';
    return h || null;
  } catch { return null; }
}
// One budget for every lookup in one hook call; the same PR in the same place is looked up once.
function budgeted(lookup) {
  const t0 = Date.now(); const seen = new Map();
  return (pr, repo, ctx) => {
    const url = !!pr && /^https?:\/\//i.test(pr);
    if (!repo && !url && ctx && ctx.cwd === false) return null; // the directory is unknown, so the repo is
    const key = `${pr}|${repo}|${url || repo ? '' : ctx && ctx.cwd || ''}`;
    if (seen.has(key)) return seen.get(key);
    const left = PR_LOOKUP_MS - (Date.now() - t0);
    if (left < 100) return null; // budget spent: not looked up, so refused
    const h = lookup(pr, repo, { cwd: ctx && ctx.cwd || undefined, timeoutMs: left });
    seen.set(key, h); return h;
  };
}
const toPath = (d) => (process.platform === 'win32' ? String(d).replace(/^\/([A-Za-z])(?:\/|$)/, '$1:/') : String(d));
// cd / pushd / Set-Location: the new directory, false when it cannot be worked out, undefined when the segment is not one.
function cdTarget(seg, cwd) {
  const w = skipPrefix(seg); if (!w.length) return undefined;
  const c = binName(w[0]);
  if (!/^(?:cd|pushd|chdir|set-location|sl|popd)$/.test(c)) return undefined;
  if (c === 'popd' || cwd === false) return false;
  let t = null;
  for (let k = 1; k < w.length; k++) { if (/^\/d$/i.test(w[k])) continue; if (/^-(?:path|literalpath|p)$/i.test(w[k])) { t = w[k + 1]; break; } if (w[k].startsWith('-') && w[k] !== '-') continue; t = w[k]; break; }
  if (!t || /[$%`*?]|^~|^-$/.test(t)) return false;
  return resolvePath(cwd || process.cwd(), toPath(t));
}
// 'release' | 'unverified' (a gh pr merge whose head could not be looked up) | 'opaque' (cannot be parsed) | null.
function wordsKind(words, lookup, depth, ctx, extra = []) {
  let env = null;
  let i = 0;
  while (i < words.length && (PREFIX_WORDS.has(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]))) { const m = /^GH_REPO=(.+)$/.exec(words[i]); if (m) env = m[1]; i++; }
  const w = words.slice(i);
  if (w.length && w[0].length > 1) w[0] = w[0].replace(/^\{+/, '') || w[0]; // `{git`
  if (!w.length) return null;
  const c = binName(w[0]);
  if (WRAPPERS.has(c)) {
    let kind = null;
    const more = /^(?:xargs|parallel)$/.test(c) ? extra : [];
    for (let j = 1; j < w.length && j < 14; j++) {
      const r = wordsKind(w.slice(j).concat(more), lookup, depth, ctx, []);
      if (r === 'release') return r;
      kind = kind || r;
      if (PRINT_CMDS.has(binName(w[j]))) break;
    }
    return kind;
  }
  if (SHELL_CMDS.test(c)) {
    if (depth >= 3) return 'opaque';
    let inner = null;
    if (c === 'eval' || c === 'iex' || c === 'invoke-expression') inner = w.slice(1).join(' ');
    else if (c === 'cmd') { const k = w.findIndex((x, j) => j > 0 && /^\/[ck]$/i.test(x)); if (k > 0) inner = w.slice(k + 1).join(' '); }
    else if (c === 'pwsh' || c === 'powershell') {
      if (w.some((x, j) => j > 0 && /^-e(?:c|nc\w*)?$/i.test(x))) return 'opaque'; // -EncodedCommand: base64, unreadable
      const k = w.findIndex((x, j) => j > 0 && /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(x)); if (k > 0) inner = w.slice(k + 1).join(' ');
    } else { const k = w.findIndex((x, j) => j > 0 && /^-[A-Za-z]*c$/.test(x)); if (k > 0) inner = w[k + 1]; }
    if (inner == null) { const h = w.indexOf('<<<'); if (h > 0) inner = w[h + 1]; }
    return inner ? textKind(inner, lookup, depth + 1, ctx) : null;
  }
  if (PRINT_CMDS.has(c)) return null;
  for (let j = 0; j < w.length; j++) {
    if (w[j] !== 'plugin') continue;
    if (/^(?:install|update)$/.test(w[j + 1] || '') && /^agent-companion\b/.test(w[j + 2] || '')) return 'release';
    if (w[j + 1] === 'marketplace' && w[j + 2] === 'update') return 'release';
  }
  if (c === 'git') {
    let k = 1;
    while (k < w.length && w[k].startsWith('-')) k += /^(?:-C|-c|--git-dir|--work-tree|--namespace)$/.test(w[k]) ? 2 : 1;
    const sub = w[k]; const args = dropTextValues(w.slice(k + 1));
    if (sub === 'push' && args.some((a) => /\brelease\//.test(a))) return 'release';
    if (sub === 'merge' && args.some((a) => /^(?:[\w.-]+\/)*release\/\S+$/.test(a))) return 'release';
    return null;
  }
  if (c === 'gh' && w[1] === 'pr' && (w[2] === 'merge' || w[2] === 'create')) {
    const raw = w.slice(3); const args = dropTextValues(raw);
    if (args.some((a) => /\brelease\//.test(a))) return 'release';
    if (w[2] !== 'merge') return null;
    // Kept on purpose (see the rule above): a merge naming this repo is refused with no lookup.
    if (args.some((a) => /\b(?:agent-templates|agent-companion)\b/.test(a)) || (env && /\b(?:agent-templates|agent-companion)\b/.test(env))) return 'release';
    let pr = null; let repo = env;
    for (let k = 0; k < raw.length; k++) {
      if (/^(?:-R|--repo)$/.test(raw[k])) { repo = raw[++k] || null; continue; }
      if (TEXT_FLAGS.has(raw[k]) || /^(?:--match-head-commit|-A|--author-email)$/.test(raw[k])) { k++; continue; }
      if (raw[k].startsWith('--repo=')) { repo = raw[k].slice(7); continue; }
      if (!raw[k].startsWith('-') && pr == null) pr = raw[k];
    }
    // Fail closed: a merge whose head cannot be read is refused. gh pr merge needs the same network, so an offline refusal costs nothing real,
    // while letting it through would let a release merge past the hold whenever the lookup fails. Only during a hold, only this command.
    const head = lookup(pr, repo, ctx);
    return head == null ? 'unverified' : /^release\//.test(head) ? 'release' : null;
  }
  return null;
}
const feedTexts = (feed) => { const o = []; for (const seg of feed) { o.push(...seg); const s = skipPrefix(seg); if (s.length > 1 && PRINT_CMDS.has(binName(s[0]))) o.push(s.slice(1).join(' ')); } return o; };
function segsKind(segs, lookup, depth, ctx) {
  let kind = null; let feed = []; let prevPipe = false; const stack = [];
  for (const seg of segs) {
    if (!seg.sub) {
      while (stack.length > (seg.pd || 0)) ctx.cwd = stack.pop();
      while (stack.length < (seg.pd || 0)) stack.push(ctx.cwd);
      if (!prevPipe) feed = [];
    }
    let r = null;
    const cd = cdTarget(seg, ctx.cwd);
    if (cd !== undefined) ctx.cwd = cd;
    else {
      if (feed.length && isSink(seg)) {
        if (depth >= 3) r = 'opaque';
        else for (const t of feedTexts(feed)) { const k = textKind(t, lookup, depth + 1, ctx); if (k === 'release') { r = k; break; } r = r || k; }
      }
      if (r !== 'release') { const k = wordsKind(seg, lookup, depth, ctx, feedTexts(feed)); r = k === 'release' ? k : (k || r); }
    }
    if (r === 'release') return r;
    kind = kind || r;
    if (!seg.sub) { prevPipe = !!seg.pipe; if (seg.pipe) feed.push(seg); }
  }
  return kind;
}
function textKind(text, lookup, depth, ctx, only = null) {
  let kind = null;
  for (const ps of only ? [only === 'ps'] : /[\\`]/.test(text) ? [false, true] : [false]) {
    const r = segsKind(commandSegments(text, ps), lookup, depth, { cwd: ctx.cwd });
    if (r === 'release') return r;
    kind = kind || r;
  }
  return kind;
}
export function releaseActionKind(cmd, lookup = prHeadLookup, opts = {}) {
  // opts.shell 'bash' | 'ps': the tool that runs the command (its own reading only); absent: both readings.
  return textKind(String(cmd ?? ''), budgeted(lookup), 0, { cwd: opts.cwd || null }, opts.shell || null);
}
export function isReleaseAction(cmd, lookup = prHeadLookup) { return releaseActionKind(cmd, lookup) != null; }
// The deny text for a release/install command while a hold in scope 'releases' is on; null otherwise (fails open, except the one
// documented fail-closed case above).
export function releaseActionDeny(cmd, lookup = prHeadLookup, opts = {}) {
  try {
    if (!isHoldActive() || holdScope() !== 'releases') return null;
    const kind = releaseActionKind(cmd, lookup, opts);
    if (!kind) return null;
    const h = readHold() || {};
    const names = Array.isArray(h.flags) && h.flags.length ? h.flags.map((x) => x && x.name).filter(Boolean).join(', ') : 'unspecified';
    const why = kind === 'opaque' ? ' (part of it could not be parsed with confidence, so it is treated as a release command)' : kind === 'unverified' ? ' (the head branch of that PR could not be looked up in time, so it is treated as a release merge)' : '';
    if (opts.cwd && !isOwnerSession({ sessionId: opts.sessionId, cwd: opts.cwd, claim: `hold:${h.since}` })) return `[agent-companion] A post-release hold is on since ${h.since || '?'} (release ${h.version || '?'}; flags: ${names}), so this agent-companion release or install command is refused${why}. All other work continues. ${NON_OWNER_HOLD_TEXT}`;
    return `[agent-companion] A post-release hold is on since ${h.since || '?'} (release ${h.version || '?'}; flags: ${names}), so this agent-companion release or install command is refused${why}. All other work continues. Tell the operator at once. Only the operator lifts it, by saying "clear hold"; do not try to lift it yourself.`;
  } catch { return null; }
}

// ---- the lead's instruction after a clear ----
export function clearInstruction(ids) {
  return `[agent-companion] The hold is cleared. ${MESSAGE_LINE}${ids.join(' ')}. Send each one SendMessage {to: "<id>"} or mcp__ccd_session_mgmt__send_message {session_id: "<id>"} saying the hold is cleared and it should resume from its handoff. A stopped session never sees another prompt, so this message is how it wakes; your turn is blocked once if any of them is missing.`;
}

// The ids minus the session that ran the clear (it needs no message to itself).
export function withoutSelf(ids, sessionId) {
  const own = desktopSessionMap().get(sessionId);
  return own ? ids.filter((x) => x !== own) : ids;
}
