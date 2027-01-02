#!/usr/bin/env node
// Post-release watch. Read-only against telemetry and transcripts, no network, no model call.
//
//   release-watch.mjs tick                    run the checks that are due (a scheduled job runs this every 10 min);
//                                             also writes the hold when a flag went unanswered. Exits 0 always.
//   release-watch.mjs status [--version X] [--flags-only] [--json]  short per-version summary, the open flags, or JSON; the full text goes to a detail file whose path prints last
//   release-watch.mjs status --full [--all] [--json]  the full output: the schedule, each check's verdict and metrics, the flag and the hold
//   release-watch.mjs clear [--by <who>] [--json]  clear the flag and lift the hold; prints the sessions the hold held (message each)
//   release-watch.mjs held [--json]          list the sessions shown the hold notice or refused by it
//   release-watch.mjs check --since <ISO> [--base-from <ISO>] [--days 7] [--sample 500]   one-shot, prints JSON + flags
//
// Schedule: +1, +2, +4, +8, +12, +16, +20, +24 h after the install time (installed_plugins.json lastUpdated) of the
// newest installed agent-companion copy. After sleep, every due check is covered by ONE run and marked done.
// Hold: option release_watch_hold_minutes (default 30; 0 = notify only).

import { readLines } from './lib/read-lines.mjs';
import { readFileSync, readdirSync, statSync, openSync, readSync, closeSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { readLinesCounted, unreadNote } from './lib/read-lines.mjs';
import { pathToFileURL } from 'node:url';
import { claudeDir, stateRootPath, opt, hookTimingFiles, pluginVersion } from '../hooks/lib/context.mjs';
import * as S from '../hooks/lib/release-watch-state.mjs';
import { foldHookTimingDaily } from '../hooks/lib/hook-slow-daily.mjs';
import { isDesignedDeny, isStructuredRefusal, hookFailureKind, normalizeSignature } from '../hooks/lib/designed-denies.mjs';
import { unitsPerPercent } from '../hooks/lib/plan-allowance.mjs';
import { STATUS_LINE_RE, normStatus, createEvidence, plannedHandoff, plannedFinal, nameOf, usableProof } from '../hooks/lib/handoff-final.mjs';

// Session ids that only the install's live check writes (it feeds the guards invented commands and logs the denials). Exact ids, nothing guessed.
export const SYNTHETIC_SESSIONS = new Set(['live-check']);
export const CHECK_HOURS = [1, 2, 4, 8, 12, 16, 20, 24];
export const LATE_MS = 2 * 3600e3;
const HOUR = 3600e3;

// ---------- schedule ----------
export function newestInstall(installed) {
  let best = null;
  for (const [k, arr] of Object.entries((installed && installed.plugins) || {})) {
    if (!k.startsWith('agent-companion@') || !Array.isArray(arr)) continue;
    for (const e of arr) {
      const t = Date.parse(e && e.lastUpdated);
      if (t > 0 && (!best || t > best.T)) best = { T: t, version: e.version || null };
    }
  }
  return best;
}

export function buildSchedule(T, version) {
  return { version: version ?? null, T, due: CHECK_HOURS.map((h) => T + h * HOUR), done: [], lastAt: null, lastConclusiveAt: null, verdicts: [], status: 'watching' };
}

// Indexes of checks due at `at` and not done.
export function dueIndexes(sch, at) {
  return sch.due.map((d, i) => (d <= at && !sch.done.includes(i) ? i : -1)).filter((i) => i >= 0);
}

// ---------- analysis (port of the one-shot recipe) ----------
// Where the measured data lives: telemetry rows and queue clears are the machine's, never the watch's. AGENT_COMPANION_STATE_DIR moves only
// the watch's own run, flag, hold and checks files (S.paths()). Before 0.31.63 a scratch state dir also pointed the telemetry read at an empty
// dir, so a check counted zero spawns and reported zero usage while the transcripts (read from the claude dir) still showed workers.
export const dataRoot = () => join(claudeDir(), 'agent-companion');
const per = (a, b) => (b ? +(100 * a / b).toFixed(1) : null);
// A log that cannot be read (not one that does not exist) is added to `unread`, and what was read stands.
const jsonl = (file, unread = null) => {
  const out = [];
  for (const l of readLinesCounted(file, { unread })) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* corrupt row */ } }
  return out;
};
// Logs that show a lead working on its own thread (0.36.20): [file, text a row of the wanted kind contains]. Both reach back months; read by line so the large one is not parsed whole.
const ACTIVITY_LOGS = [['git-brief', '"event":"inject-session"'], ['bash-exit', '"caller_is_subagent":false']];
// leadReads.n counts the file reads, so a test can see that one analysis reads each log once. `cache` (a Map, one per analyze() call) shares the parsed rows of a log
// between the chain and each release of the same analysis; the rows are only read, never changed.
export const leadReads = { n: 0 };
const leadRows = (file, needle, cache, unread = null) => {
  const key = file + '\0' + needle;
  if (cache && cache.has(key)) return cache.get(key);
  const out = leadRowsRead(file, needle, unread);
  if (cache) cache.set(key, out);
  return out;
};
const leadRowsRead = (file, needle, unread = null) => {
  leadReads.n++;
  let first = 0; const rows = [];
  for (const l of readLinesCounted(file, { unread })) {
    if (!l) continue;
    const take = l.includes(needle); if (!take && first) continue;
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (!first) first = typeof r.at === 'number' ? r.at : Date.parse(r.at || r.ts || 0) || 0;
    if (take && !SYNTHETIC_SESSIONS.has(r && r.session_id)) rows.push(r);
  }
  return { first, rows };
};
const MULT = (m) => (/opus/.test(m) ? 1.29 : /haiku/.test(m) ? 0.5 : 1);
const units = (u, m) => 2e-6 * MULT(m) * ((u.input_tokens || 0) + 5 * (u.output_tokens || 0)
  + 1.25 * (u.cache_creation?.ephemeral_5m_input_tokens ?? u.cache_creation_input_tokens ?? 0)
  + 2 * (u.cache_creation?.ephemeral_1h_input_tokens || 0) + 0.1 * (u.cache_read_input_tokens || 0));
const quant = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2) : null; };
const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
// A Bash tool_result error that is the harness refusing the command (isolation, a form it cannot verify), not the command failing.
// Safety limit on worker transcripts read per analysis (files are chosen by mtime inside the window, newest first).
export const WORKER_SCAN_CAP = 12000;
// Agent types that are not on the reporting contract (no STATUS line, own report format): left out of the worker status and Bash metrics, counted by name in workers.excluded.
export const NON_CONTRACT_TYPES = new Set(['Explore', 'Plan', 'web-fetch', 'claude-code-guide', 'statusline-setup']);
// A hook-verification spawn says so in its brief (first 400 chars of its first message): synthetic, not work.
export const PROBE_RE = /^[\s\S]{0,400}?hook verification spawn, not real work/i;
// A final status is done, partial, blocked, or fail/failed (a worker that reports its own failure has reported; it is not a missing status).
// It is read from a STATUS line only (STATUS_LINE_RE below): prose such as "exit status: failed" is not a status.
// A worker that relays a declined or failed API review answers in the relay's designed format ("API review failed (...)", "API review unavailable (...)"), which has no STATUS line.
// Like a probe it is not a worker on the reporting contract: it leaves the status count (numerator and denominator).
// 0.36.21: an "API review note: ..." report is the same relay.
export const API_RELAY_RE = /^\s*API review (failed|unavailable|note:)/i;
// A worker that has a background job open (Bash run_in_background or a command moved to the background, Monitor; no completion notice yet) is waiting for that job's notice, not finished,
// while its last record is younger than this, whatever else it did or wrote meanwhile (0.36.20). Past it the worker is counted as ended: nobody woke it.
export const WAIT_GRACE_MS = 60 * 60e3;
// The planned end of a worker at its hand-off (0.36.20): the shared reading in hooks/lib/handoff-final.mjs, the same one the SubagentStop hook uses for the lead's
// notice. The worker's own writes of a handoff file (and the plugin's notice naming its record) are read from its transcript, never from the disk, so a
// cleaned temp folder cannot flip a verdict later.
// A final report with no STATUS line but the words "DONE: partial, handoff at <anything>" still gives the worker the status partial (as before 0.36.20: the status
// count is not touched by the new reading); whether that partial is planned is the shared reading's call.
const DONE_WORDS_RE = /^[\s>*_`#-]*DONE:\s*partial,\s*handoff at\s+\S/im;
// A worker may close in the tagged form the team-message rules give ("DONE: <what>", "BLOCKED: <what>", "QUESTION: <what>") instead of a STATUS line, and a reviewer closes with
// "VERDICT: <PASS|FIX|...>". The first line of the final report decides: DONE and VERDICT are done, BLOCKED and QUESTION are blocked (it could not go on without an answer). "DONE: partial, handoff at ..." stays the handoff ending above.
// Prose lower down never counts, and a report with a STATUS line is read by that line only.
const TAG_FIRST_RE = /^[\s>*_`#-]*(DONE|BLOCKED|QUESTION|VERDICT):[ \t]*(\S[^\n]*)?/;
export function tagStatus(text) {
  const first = String(text ?? '').split('\n').find((l) => l.trim());
  const m = first ? TAG_FIRST_RE.exec(first) : null;
  if (!m) return null;
  if (m[1] === 'DONE') return /^partial\b/i.test(m[2] || '') ? null : 'done';
  if (m[1] === 'VERDICT') return m[2] ? 'done' : null; // a reviewer's closing line (PASS, FIX or another verdict word): the review is finished
  return 'blocked';
}
// A text that ends a wait: a report that gives a status in one of the forms above. An interim line ("Waiting for the suite", an empty text) leaves the worker waiting.
export const isReport = (text) => !!(STATUS_LINE_RE.exec(String(text ?? '')) || tagStatus(text) || DONE_WORDS_RE.test(String(text ?? '')));
// Claude Code's own PreToolUse blocks arrive in the SAME transcript shape as a hook's ("PreToolUse:Edit hook error: <text>", the record's
// permissionDecision says source hook, and no attachment names the command), so the record cannot tell ours from the harness's; the harness
// messages are known by their wording and are never counted as a hook error or a new signature (the worktree-isolation block is the one seen).
export const HARNESS_HOOK_ERROR_RE = /^This session is running in an isolated git workt/i; // the signature keeps 48 characters, which end inside "worktree"
export const HARNESS_REFUSAL_RE =/isolated in the worktree|too complex to verify|names git in a form too complex|changes directory to the shared tree/i;

// The hook signatures one transcript record yields, as [{ k, refusal }]. `o` is the record, `b` its tool_result block and `t` the block text
// (a tool_result), or `o.attachment` is a hook run record. Two kinds of record, told apart by what the harness writes (designed-denies.mjs):
//   - a hook REFUSAL: tool_result "PreToolUse:<Tool> hook error: <reason>", is_error. refusal is true when the record carries the structured
//     refusal fields (toolDenialKind / permissionDecision source hook); a record without them (older harness) is a refusal when its wording is on the
//     designed-deny list, which is dropped here entirely (a known guard never makes a signature). Other unstructured ones count as a hook error.
//   - a hook that BROKE: an attachment, hook_non_blocking_error or hook_cancelled with timedOut (hookFailureKind). Always an error, never a refusal.
// The harness's own worktree block and the post-release hold's refusals are neither.
export function recordSigs(o, b, t) {
  const a = o && o.attachment;
  if (a) {
    const kind = hookFailureKind(a);
    return kind === 'non-blocking error' ? [{ k: normalizeSignature(`${a.hookName || a.hookEvent || 'hook'} ${kind}`).slice(0, 48), refusal: false }] : [];
  }
  if (!b || !b.is_error) return [];
  const m = /^(PreToolUse:[\w:]+) hook error: ([\s\S]*)/.exec(t);
  if (!m || /post-release hold/i.test(t) || HARNESS_HOOK_ERROR_RE.test(m[2]) || isDesignedDeny(m[2])) return [];
  return [{ k: `${m[1]} ${normalizeSignature(m[2]).slice(0, 48)}`, refusal: isStructuredRefusal(o) }];
}

// ---------- hook outages (0.31.84) ----------
// While the hooks cannot start (node missing from PATH, a broken install) no guard runs, no telemetry row is written and workers run unguarded, so
// a worker metric measured over that span (context-over-150k, hook errors) blames the release for the outage. Two signals, merged into intervals:
//   gap:            no row in any telemetry file for at least release_watch_outage_gap_minutes (measured from the last row before the window start) while
//                   worker transcripts show at least 5 Bash/PowerShell calls from at least 2 workers inside it (bash-exit.jsonl gets a row on every such call
//                   when hooks run; a quiet Read/Edit spell writes none, so it is not evidence);
//   start-failures: hook_non_blocking_error records whose text says the program could not be started, from 2 or more workers within one cluster.
// Workers that made a tool call inside an interval, or whose hook failed to start, are left out of that check's worker metrics (usage metrics keep them). The outage is reported as its own
// fact (check row, status, a one-time lead notice) and never flags or holds a release. The option 0 switches the detection off.
export const OUTAGE_GAP_MINUTES = 15;
// Only the harness's own start-failure wording: a hook that ran and read a missing file also says ENOENT, and must stay visible to hook-error-share.
export const OUTAGE_START_RE = /could not be started/i;
export const OUTAGE_MIN_CALLS = 5; // Bash/PowerShell tool calls inside a gap before it counts
export const OUTAGE_MIN_CALL_WORKERS = 2; // ... from at least this many workers
export const OUTAGE_CALL_TOOLS = new Set(['Bash', 'PowerShell']);
export const OUTAGE_MIN_FAIL_WORKERS = 2;
export const outageGapMinutes = () => { const v = Number(opt('release_watch_outage_gap_minutes', OUTAGE_GAP_MINUTES)); return Number.isFinite(v) && v >= 0 ? v : OUTAGE_GAP_MINUTES; };
// Overlapping or touching spans become one; each keeps the signals that found it.
export function mergeSpans(spans) {
  const s = spans.filter((x) => x && x.to >= x.from).map((x) => ({ ...x, signals: [...x.signals] })).sort((a, b) => a.from - b.from);
  const out = [];
  for (const x of s) {
    const l = out[out.length - 1];
    if (l && x.from <= l.to) { l.to = Math.max(l.to, x.to); for (const g of x.signals) if (!l.signals.includes(g)) l.signals.push(g); } else out.push(x);
  }
  return out;
}
// telTimes: ms of every telemetry row (rows before `from` anchor the first gap); calls: [{ t, id }] worker Bash/PowerShell tool calls; startFails: [{ t, id }];
// from..to: the check window. Returns merged [{ from, to, signals }].
export function findOutages({ telTimes = [], calls = [], startFails = [], from, to, gapMinutes = OUTAGE_GAP_MINUTES } = {}) {
  if (!(gapMinutes > 0) || !(to > from)) return [];
  const gapMs = gapMinutes * 60e3; const spans = [];
  const ts = telTimes.filter((t) => t >= from && t <= to).sort((a, b) => a - b);
  let prev = -Infinity; for (const t of telTimes) if (t < from && t > prev) prev = t;
  const edges = [prev > -Infinity ? prev : from, ...ts, to];
  // No telemetry rows anywhere: telemetry was never written here, so the window is not a gap.
  for (let i = 1; i < edges.length && telTimes.length; i++) {
    const a = edges[i - 1]; const b = edges[i];
    if (b - a < gapMs) continue;
    let n = 0; const who = new Set(); for (const c of calls) if (c.t > a && c.t < b) { n++; who.add(c.id); }
    if (n >= OUTAGE_MIN_CALLS && who.size >= OUTAGE_MIN_CALL_WORKERS) spans.push({ from: a, to: b, signals: ['gap'] });
  }
  const f = startFails.filter((x) => x.t >= from && x.t <= to).sort((a, b) => a.t - b.t);
  let cl = [];
  const close = () => { if (new Set(cl.map((x) => x.id)).size >= OUTAGE_MIN_FAIL_WORKERS) spans.push({ from: cl[0].t, to: cl[cl.length - 1].t, signals: ['start-failures'] }); cl = []; };
  for (const x of f) { if (cl.length && x.t - cl[cl.length - 1].t > gapMs) close(); cl.push(x); }
  if (cl.length) close();
  return mergeSpans(spans);
}
// Row times (ms) of every telemetry file touched since `from`, read from the end of each file until a row older than `from` shows up;
// each file also gives its last row before `from` (the anchor for a gap that began before the window).
// 0.31.91: only the files a tool hook writes on every call count as proof the hooks ran. Rows from the session-level hooks (hook-timing.jsonl: every prompt and
// session start) and the denial/review logs keep arriving while tool hooks are dead, so they hid the 12-04 outage.
export const UNREADABLE_NAMED = 5; // how many unreadable worker transcripts are named in a result (all are counted)
export const OUTAGE_TELEMETRY_FILES = new Set(['bash-exit.jsonl', 'spawns.jsonl', 'subagent-starts.jsonl']);
// A read error (not a missing file) is added to `unread`: an unreadable log must not look like an outage, nor hide one.
const gone = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
export function telemetryTimes(telDir, from, unread = null) {
  const out = [];
  let names = []; try { names = readdirSync(telDir).filter((n) => OUTAGE_TELEMETRY_FILES.has(n)); } catch (e) { if (unread && !gone(e)) unread.push({ file: telDir, why: e && e.code || 'error' }); return out; }
  for (const n of names) {
    const fp = join(telDir, n); let fd = null;
    try {
      const st = statSync(fp); if (!st.size) continue;
      if (st.mtimeMs < from) { out.push(st.mtimeMs); continue; } // untouched since before the window: its last write stands in for its last row
      fd = openSync(fp, 'r');
      for (let chunk = 4 << 20; ; chunk *= 4) {
        const len = Math.min(chunk, st.size); const buf = Buffer.alloc(len); readSync(fd, buf, 0, len, st.size - len);
        // 0.36.21: the lines are cut from the BYTES and decoded one by one, so a tail of up to 1 GiB never becomes one string (a string over about 512 MB cannot be made).
        const t = []; let oldest = Infinity;
        for (let a = 0; a < len;) {
          let e = buf.indexOf(10, a); if (e < 0) e = len;
          const partial = a === 0 && len < st.size; // the first line of a tail that starts mid-file is cut
          const l = partial ? '' : buf.toString('utf8', a, e); a = e + 1;
          if (!l || l.includes('"session_id":"live-check"')) continue;
          const m = /"(?:at|ts)":\s*(?:"([^"]+)"|(\d+))/.exec(l); if (!m) continue;
          const v = m[2] ? Number(m[2]) : Date.parse(m[1]); if (!(v > 0)) continue;
          t.push(v); if (v < oldest) oldest = v;
        }
        if (oldest <= from || len >= st.size || chunk >= 1 << 30) { let pre = 0; for (const v of t) { if (v >= from) out.push(v); else if (v > pre) pre = v; } if (pre) out.push(pre); break; }
      }
    } catch (e) { if (unread && !gone(e)) unread.push({ file: fp, why: e && e.code || 'error' }); /* no rows from it */ } finally { if (fd != null) try { closeSync(fd); } catch { /* closed */ } }
  }
  return out;
}

// Queue clears that mean something went wrong: a lease whose holder died or went stale, a holder past the ceiling, a stuck release.
// Waiting tickets whose requester left, idle clears, the operator's manual clear, and rows written by test runs are routine.
export const CLEAR_FAILURE_RULES = new Set(['pid-dead', 'heartbeat-stale', 'live-holder-ceiling', 'stuck-holder', 'stuck-release']);
export function isFailureClear(r) {
  if (!r || !CLEAR_FAILURE_RULES.has(r.rule)) return false;
  if (r.type && r.type !== 'lease') return false;
  const lab = String(r.label || ''); const wt = String(r.worktree || '').replace(/\\/g, '/').toLowerCase();
  if (/\.test\.m?js\b|node --test|\btests?\//i.test(lab)) return false;
  if (/\/(tmp|temp)\//.test(wt) || /\/appdata\/local\/temp\//.test(wt)) return false;
  return true;
}

// ---------- hook dispatcher rows (0.36.4) ----------
// With the dispatcher (hooks/dispatch.mjs) one process runs many handlers in worker threads. A handler that times out or crashes is ended by the dispatcher,
// which still exits 0, so Claude Code writes no hook_cancelled or hook_non_blocking_error record for it and the transcript-based hook-timeout-share and
// hook-error-share would read 0 however many handlers failed. The dispatcher records every handler run in hook-timing.jsonl (via "dispatch", outcome ok|timeout|crash|exit:<n>);
// those rows are counted here on top of the transcript records:
//   outcome timeout                    -> a hook timeout (hook-timeout-share)
//   outcome crash, exit:<n> n not 0/2  -> a hook error (hook-error-share): the non-blocking error the same hook run standalone would have produced
//   exit:2 (a deliberate block) and ok -> neither
// The dispatcher's own row (hook "dispatch", no outcome) is not a handler run. A row is attributed to a worker by its tool call id (the payload's tool_use_id, which is
// the id of the tool_use block in the worker's transcript), else by its agent_id (the transcript's agent-<id>.jsonl); a row with neither belongs to no worker and is only counted in
// dispatchHookRows. Like the attachment records, one worker counts a run once.
export function handlerFailureKind(r) {
  if (!r || r.via !== 'dispatch' || r.hook === 'dispatch') return null;
  const o = String(r.outcome || '');
  if (o === 'timeout') return 'timeout';
  if (o === 'crash') return 'error';
  const m = /^exit:(\d+)$/.exec(o);
  return m && m[1] !== '0' && m[1] !== '2' ? 'error' : null;
}
const HANDLER_FAIL_RE = /"outcome"\s*:\s*"(?:timeout|crash|exit:\d+)"/;
// The failing handler rows of hook-timing.jsonl (rotated files first, oldest first) as [{ r, kind }]; the files are scanned by line, only a matching line is parsed.
export function handlerFailureRows(telDir, unread = null) {
  const out = [];
  for (const f of hookTimingFiles(telDir)) {
    for (const l of readLinesCounted(f, { unread })) {
      if (!l || !HANDLER_FAIL_RE.test(l)) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      const kind = handlerFailureKind(r);
      if (kind && !SYNTHETIC_SESSIONS.has(r.session_id)) out.push({ r, kind });
    }
  }
  return out;
}

// ---------- the last change of the handoff limits (0.36.20) ----------
// A higher context or more units per worker after the workers' limits were raised is intended, so the baseline of those two metrics starts after the last change.
// The change is found from the recorded limit rows (handoff-limit.jsonl: `limit` warn|soft|hard, `agent_type`, `limit_tokens`, `agent_id`), never from a date.
// Why these limits and not another reading of the data:
//  - One series per (line, agent type); its rows read in time order make runs of one value. A change is two neighbouring runs with different values; the instant lies
//    between the last row of the old run and the first row of the new one (the bracket).
//  - A run counts only with 2 or more rows from 2 or more workers: one worker with its own setting (a single odd row) is not a change. Odd runs are dropped, and runs
//    of the same value on either side of one are joined.
//  - A new value is a change only while it HOLDS (0.36.20, found by review): a run of the new value that the old value returns after within LIMIT_BLIP_MS (two workers with their
//    own setting, a switch for a few hours and back) is a blip and is dropped like an odd run, and the new value must be the value of at least LIMIT_HOLD_SHARE of the workers seen
//    from the bracket to the next change (a trial arm that gives a minority of the workers another value never is). The old value coming back for good makes the change after it.
//    Right after a change only its first workers are known: they count while nothing contradicts them (the baselines then fall back to the fixed lines in evaluate).
//  - Rows are sparse: a rung that is rarely used (or a hard line, which is rare) shows its first row at the new line hours or days after the others. Brackets that
//    share one instant are the same change, so those rungs do not make a second, later one. Clusters are made greedily over the brackets sorted by their start.
//  - The baseline starts at the first row seen at a new line (the earliest point that is certainly after the change), so a worker is never counted under the old line.
//    A per-worker comparison with its own line was not used: a worker that never reached a line has no row.
//  - Rows after nowMs are ignored, so a replay of an earlier check sees what that check saw.
export const LIMIT_RUN_MIN_ROWS = 2;
export const LIMIT_RUN_MIN_WORKERS = 2;
// A run of a new value that the old value returns after within this long is a blip, not a change (the 24 h also covers a day of a test arm that is switched off again).
export const LIMIT_BLIP_MS = 24 * HOUR;
// The share of the workers seen from a change on that must hold the new value: three of four. A minority arm (a few workers with their own setting, a trial of another value) stays below it.
export const LIMIT_HOLD_SHARE = 0.75;
export function limitChange(rows, nowMs = Infinity) {
  const series = new Map();
  for (const r of rows || []) {
    if (!r || !(r.limit === 'warn' || r.limit === 'soft' || r.limit === 'hard')) continue;
    const v = Number(r.limit_tokens); if (!(v > 0)) continue;
    const t = typeof r.at === 'number' ? r.at : Date.parse(r.at || r.ts || 0); if (!(t <= nowMs)) continue;
    const k = `${r.limit}|${r.agent_type || ''}`;
    if (!series.has(k)) series.set(k, []);
    series.get(k).push({ t, v, a: String(r.agent_id || r.session_id || '') });
  }
  const trans = [];
  for (const [key, a] of series) {
    a.sort((x, y) => x.t - y.t);
    const runs = [];
    for (const r of a) { const l = runs[runs.length - 1]; if (l && l.v === r.v) { l.n++; l.ag.add(r.a); l.last = r.t; } else runs.push({ v: r.v, n: 1, ag: new Set([r.a]), first: r.t, last: r.t }); }
    const est = [];
    for (const r of runs) {
      if (r.n < LIMIT_RUN_MIN_ROWS || r.ag.size < LIMIT_RUN_MIN_WORKERS) continue;
      const l = est[est.length - 1];
      if (l && l.v === r.v) { l.last = r.last; l.n += r.n; for (const g of r.ag) l.ag.add(g); } else est.push({ ...r, ag: new Set(r.ag) });
    }
    // Drop what does not hold, then read the changes off what is left. Joining two runs of one value can expose the next blip, so repeat until nothing goes.
    const join = (i) => { est[i - 1].last = est[i].last; est[i - 1].n += est[i].n; for (const g of est[i].ag) est[i - 1].ag.add(g); est.splice(i, 1); };
    for (let go = true; go;) {
      go = false;
      for (let i = 1; i < est.length - 1; i++) {
        if (est[i - 1].v === est[i + 1].v && est[i + 1].first - est[i].first < LIMIT_BLIP_MS) { est.splice(i, 1); join(i); go = true; break; }
      }
      if (go) continue;
      for (let i = 1; i < est.length; i++) {
        const t1 = i + 1 < est.length ? est[i + 1].first : Infinity; const own = new Map();
        for (const r of a) if (r.t >= est[i].first && r.t < t1) own.set(r.a, r.v);
        let same = 0; for (const v of own.values()) if (v === est[i].v) same++;
        if (own.size && same / own.size < LIMIT_HOLD_SHARE) { est.splice(i, 1); if (est[i] && est[i - 1].v === est[i].v) join(i); go = true; break; }
      }
    }
    for (let i = 1; i < est.length; i++) trans.push({ key, from: est[i - 1].v, to: est[i].v, lo: est[i - 1].last, hi: est[i].first });
  }
  trans.sort((x, y) => x.lo - y.lo || x.hi - y.hi);
  let cl = null; const clusters = [];
  for (const t of trans) {
    if (cl && t.lo < cl.hi) { cl.items.push(t); cl.hi = Math.min(cl.hi, t.hi); cl.lo = Math.max(cl.lo, t.lo); } else { cl = { lo: t.lo, hi: t.hi, items: [t] }; clusters.push(cl); }
  }
  const last = clusters[clusters.length - 1];
  if (!last) return null;
  return { at: last.hi, from: last.lo, series: last.items.length, lines: last.items.map((x) => `${x.key}: ${x.from} -> ${x.to}`) };
}

// T: the install time of the newest release; the baseline is the `days` days before baseTo (default T; since 0.31.76 the tick passes the NEWEST install time,
// so an earlier release's own hours never fall into a later release's baseline, and the window starts no earlier than that install). winFrom: start of the window measured now (default baseTo; the tick passes the last
// conclusive check's time, so each check is a rate over its own window, not a running count since install). releases: [{version, T}] of a
// chain (two or more): the result then carries byVersion[version], one full metrics object per release with only the since side split by version.
export function analyze({ T, nowMs = S.now(), winFrom, baseFrom, baseTo, releases, days = 7, sample = 500, scanCap = WORKER_SCAN_CAP, telDir, projectsDir, clearsFiles, holds, outageGapMinutes: gapOpt } = {}) {
  const root = stateRootPath();
  telDir = telDir || join(dataRoot(), 'telemetry');
  projectsDir = projectsDir || join(claudeDir(), 'projects');
  // The machine-wide queue data (LOCALAPPDATA) is read unless this is a sandboxed test process (isolate.mjs sets the sandbox home switch); a scratch state dir does not hide it.
  clearsFiles = clearsFiles || [...new Set([process.env.CI_BUDGET_DIR && join(process.env.CI_BUDGET_DIR, 'clears.jsonl'), join(dataRoot(), 'ci-budget', 'clears.jsonl'), join(root, 'ci-budget', 'clears.jsonl'),
    !process.env.AGENT_COMPANION_HOME_OVERRIDE && process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'ci-budget', 'clears.jsonl')].filter(Boolean).map((p) => p.replace(/\\/g, '/')))];
  const BT = baseTo > 0 ? baseTo : T;
  const B0 = baseFrom > 0 ? baseFrom : BT - days * 24 * HOUR;
  const W0 = winFrom > 0 ? Math.max(winFrom, BT) : BT;
  // What the hold itself caused (denials, refusals, anything logged while it was on) never counts toward a signal.
  const holdIv = holds || S.holdIntervals(nowMs);
  const inHold = (t) => holdIv.some(([a, b]) => t >= a && t <= b);
  // Rows the install's live check writes (session_id "live-check") are synthetic: they never count in any telemetry metric.
  const rows = {};
  const leadCache = new Map();
  const unreadLogs = []; // logs that could not be read, each named once at the end (a log read again by another release is the same file)
  const rd = (f) => (rows[f] ??= jsonl(join(telDir, f + '.jsonl'), unreadLogs).filter((r) => !SYNTHETIC_SESSIONS.has(r && r.session_id)));
  const ts = (r) => (typeof r.at === 'number' ? r.at : Date.parse(r.at || r.ts || 0));
  // The release a since-side row belongs to: a spawn row says so itself (guard_version) when that is a chain version, else the newest release installed by then.
  const rel = Array.isArray(releases) && releases.length >= 2 ? releases.map((r) => ({ v: r.version || iso(r.T), T: r.T })).sort((a, b) => a.T - b.T) : null;
  const verAt = (t) => { let v = rel[0].v; for (const r of rel) if (r.T <= t) v = r.v; return v; };
  const verOf = (r, t) => (r && rel.some((x) => x.v === r.guard_version) ? r.guard_version : verAt(t));
  // A worker's release: the guard_version of its own spawn row (spawns.jsonl, matched by the tool_use_id in the worker's meta file) when that is a chain version, else the time-based verAt.
  let spawnVer = null;
  const workerVer = (x) => {
    if (rel && x.tu) { spawnVer ??= new Map(rd('spawns').filter((r) => r && r.tool_use_id && r.guard_version).map((r) => [r.tool_use_id, r.guard_version])); const g = spawnVer.get(x.tu); if (g && rel.some((y) => y.v === g)) return { v: g, by: 'spawn' }; }
    return { v: verAt(x.first), by: 'time' };
  };
  const win = (r, vf) => {
    const t = ts(r); if (inHold(t)) return null;
    if (t >= W0 && t <= nowMs) return vf == null || verOf(r, t) === vf ? 'since' : null;
    return t >= B0 && t < BT ? 'base' : null;
  };
  // ---- worker transcripts (read once; every version's block is built from the same records) ----
  const files = [];
  let projs = [];
  try { projs = readdirSync(projectsDir); } catch { /* none */ }
  for (const p of projs) {
    const d = join(projectsDir, p); let ss;
    try { ss = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ss) {
      if (!e.isDirectory()) continue;
      const sd = join(d, e.name, 'subagents'); let l;
      try { l = readdirSync(sd); } catch { continue; }
      for (const f of l) {
        if (!/^agent-.*\.jsonl$/.test(f)) continue;
        const fp = join(sd, f);
        try { const m = statSync(fp).mtimeMs; if (m >= B0) files.push({ fp, m }); } catch { /* gone */ }
      }
    }
  }
  const fresh = files.filter((f) => f.m >= W0); const old = files.filter((f) => f.m < W0);
  const step = Math.max(1, Math.ceil(old.length / sample));
  // Newest first: the safety cap (WORKER_SCAN_CAP, above a full busy week: 5676 files seen) then drops the oldest files, never whole projects.
  fresh.sort((a, b) => b.m - a.m);
  // Files last written in the hour before the window may belong to a worker that was waiting when the previous check ran: all of them are read, never sampled out.
  const pick = [...new Set([...fresh.slice(0, scanCap).map((f) => f.fp), ...old.filter((f, i) => i % step === 0 || (W0 > BT && f.m >= W0 - WAIT_GRACE_MS)).map((f) => f.fp)])];
  const seen = new Set(); const WRall = [];
  const gapMin = gapOpt ?? outageGapMinutes(); const calls = []; const startFails = [];
  // 0.36.4: failing handler rows of the dispatcher (handlerFailureRows, above), indexed once by tool call id, else by agent id, for the rows in the analysed span.
  const hdByCall = new Map(); const hdByAgent = new Map(); const hdRows = { since: { timeout: 0, error: 0 }, base: { timeout: 0, error: 0 } };
  for (const { r, kind } of handlerFailureRows(telDir, unreadLogs)) {
    const t = ts(r); if (!(t >= B0 && t <= nowMs) || inHold(t)) continue;
    const w = win(r, null); if (w) hdRows[w][kind]++;
    const idx = r.call ? hdByCall : r.agent_id ? hdByAgent : null; if (!idx) continue;
    const k = String(r.call || r.agent_id); const e = idx.get(k) || { timeout: 0, error: 0 }; e[kind]++; idx.set(k, e);
  }
  // context-over-150k counts every worker whose context went past 150K, in both windows alike, whatever the per-user limit is set to: the plugin ending a worker at its own soft line
  // is the same in the baseline and in the window, so it cancels in the comparison; a release that brings more workers to a large context raises the flag. Workers that had a soft-line row and
  // never a hard denial are only counted apart (over150kStopped, information), never taken out of the share.
  const stopRows = new Map();
  for (const r of rd('handoff-limit')) {
    if (!r || !r.agent_id || !(ts(r) <= nowMs)) continue;
    const e = stopRows.get(String(r.agent_id)) || { stop: false, hard: false, limit: false };
    if ((r.limit === 'soft' || r.limit === 'hard') && r.action !== 'return') e.limit = true; // 0.36.20: the worker met a handoff limit itself (a notice, repeat, end-block or hard row; the plugin's own "return" row follows the worker's report, so it proves nothing)
    if (r.limit === 'soft') e.stop = true;
    if (r.limit === 'hard' && r.action === 'deny') e.hard = true;
    stopRows.set(String(r.agent_id), e);
  }
  // 0.36.21: handoff files the SubagentStop hook found changed during the worker's run (handoff-file.jsonl), by agent id: lowercase file names. Only a stored row counts, so an
  // older run (no row) is judged by its transcript alone and a later change or deletion of the file never alters the answer.
  const fileProof = new Map();
  for (const r of rd('handoff-file')) {
    if (!r || !r.agent_id || r.changed !== true || typeof r.path !== 'string' || !(ts(r) <= nowMs)) continue;
    const k = String(r.agent_id); if (!fileProof.has(k)) fileProof.set(k, new Set()); fileProof.get(k).add(nameOf(r.path));
  }
  // 0.36.21: a worker that never got the reporting contract AND whose session is held out of brevity was never asked for a STATUS line: it leaves the no-final-status
  // count. Both facts come from records, never from the worker's text: the contract from the worker's own rows in brevity.jsonl (contract_on, by agent_id; no row = not known, stays
  // counted), the holdout from the session's row in holdout.jsonl (v2, feature brevity, arm holdout; the session is the folder above the worker's subagents folder).
  // Either fact alone keeps the worker in the count, so a contract that stopped being injected still raises the flag. A brevity switch-off by setting leaves no per-session record, so it never leaves a worker out.
  const contractOf = new Map();
  for (const r of rd('brevity')) { if (!r || !r.agent_id || typeof r.contract_on !== 'boolean' || !(ts(r) <= nowMs)) continue; const k = String(r.agent_id); contractOf.set(k, contractOf.get(k) === true || r.contract_on); }
  const brevityHeld = new Set();
  for (const r of rd('holdout')) if (r && r.v === 2 && r.feature === 'brevity' && r.arm === 'holdout' && r.session_id) brevityHeld.add(String(r.session_id));
  // 0.36.20: the last change of the handoff limits (see limitChange); the context and units baselines start after it.
  const limChange = limitChange(rd('handoff-limit'), nowMs);
  const unreadableWorkers = [];
  for (const fp of pick) {
    const proven = fileProof.get((/^agent-(.+)\.jsonl$/.exec(fp.replace(/^.*[\\/]/, '')) || [])[1]) || new Set();
    // 0.36.21: read line by line, whatever the size. A file that cannot be read is counted and named (unreadableWorkers), never skipped without a word.
    const lineIt = readLines(fp); let readErr = null; const addedSeen = []; const callsBefore = calls.length; const startFailsBefore = startFails.length; let li = -1;
    const nextLine = () => { try { return lineIt.next(); } catch (e) { readErr = e; return { done: true }; } };
    let first = null; let u = 0; let peak = 0; let hook = 0; let terr = 0; let api = null; let apiOther = false; let usageAt = null; let endUsage = false; let txt = ''; let stLine = null; let doneEarlier = false; let planned = false; const reps = []; const ev = createEvidence(); let probe = false; let seenUser = false; let lastT = 0; let tailBg = false;
    // The state at the start of this check's window (W0): was a status already given, was the last action a background job, when was the last record. A worker not final then is counted by the check it ends in.
    let stBefore = false; let snapped = false; let tailBgBefore = false; let lastBefore = 0; let tailEnd = false; let endedBefore = false;
    const bgOpen = new Set(); const bgDone = new Set(); const bashIds = new Set(); const resIds = new Set(); let bash = 0; let refusal = 0; let bashFail = 0; const sigs = []; const hookRuns = new Set(); let hookTo = 0; const acts = []; const hdSeen = new Set();
    for (let step = nextLine(); !step.done; step = nextLine()) {
      const l = step.value; li++;
      if (!l) continue; let o; try { o = JSON.parse(l); } catch { continue; }
      if (o.timestamp && !first) first = Date.parse(o.timestamp);
      const tm = o.timestamp ? Date.parse(o.timestamp) : 0; if (tm > lastT) lastT = tm;
      if (tm >= W0 && !snapped) { snapped = true; tailBgBefore = tailBg || bgOpen.size > 0; endedBefore = tailEnd; }
      if (tm > 0 && tm < W0 && tm > lastBefore) lastBefore = tm;
      const c = o.message?.content;
      if (o.type === 'user' && !seenUser) { seenUser = true; const t0 = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((b) => b && b.type === 'text') || {}).text : ''; probe = PROBE_RE.test(String(t0 || '')); ev.setBrief(t0); }
      if (o.attachment || Array.isArray(c)) { try { ev.feed(o); } catch { /* one odd record must not stop the whole check */ } }
      // A job the worker started in the background stays open until its completion notice arrives (0.36.20): a worker that does something else, or says it is waiting, in between is still waiting for it.
      if (l.includes('<task-notification>')) for (const nm of l.matchAll(/<task-id>(\w+)<\/task-id>[\s\S]{0,400}?<status>(\w+)<\/status>/g)) { bgDone.add(nm[1]); bgOpen.delete(nm[1]); }
      if (o.type === 'assistant' && o.message?.usage && o.message.model !== '<synthetic>') {
        const k = o.requestId || o.message.id || o.uuid;
        if (!seen.has(k)) {
          seen.add(k); addedSeen.push(k); const us = o.message.usage; u += units(us, o.message.model || '');
          peak = Math.max(peak, (us.input_tokens || 0) + (us.cache_read_input_tokens || 0) + (us.cache_creation_input_tokens || 0));
        }
      }
      // A usage-limit error is not a defect: it is kept apart (usageAt, endUsage) and never counts as an api error; a later reply from the worker clears endUsage (resumed).
      if (o.isApiErrorMessage) { api = o.apiError || 'api'; if (/usage_limit/.test(String(api))) { endUsage = true; if (usageAt == null) usageAt = Date.parse(o.timestamp) || null; } else apiOther = true; }
      else if (o.type === 'assistant' && o.message?.model !== '<synthetic>' && o.message?.usage) endUsage = false;
      // A hook that broke (timeout, non-blocking error) is an attachment record, never a tool_result; one hook run counts once.
      // A timeout is its own metric (hook-timeout-share): it never counts as a hook error and makes no signature.
      if (gapMin > 0 && o.attachment && tm >= W0 && hookFailureKind(o.attachment) === 'non-blocking error' && OUTAGE_START_RE.test(`${o.attachment.stderr || ''} ${o.attachment.stdout || ''}`)) { startFails.push({ t: tm, id: fp }); acts.push(tm); }
      if (o.attachment && !inHold(Date.parse(o.timestamp))) {
        // One hook run is one toolUseID; a record without one is told apart by its own uuid, else its timestamp and line (never one shared "undefined" key).
        const id = `${o.attachment.type}|${o.attachment.toolUseID ?? o.uuid ?? `${o.timestamp}#${li}`}|${o.attachment.hookName}|${o.attachment.command || ''}`;
        if (hookFailureKind(o.attachment) === 'timeout') { if (!hookRuns.has(id)) { hookRuns.add(id); hookTo++; } }
        else for (const s of recordSigs(o)) {
          if (hookRuns.has(id)) continue; hookRuns.add(id); hook++; sigs.push(s.k);
        }
      }
      if (Array.isArray(c)) for (const b of c) {
        if (gapMin > 0 && b && b.type === 'tool_use' && o.type === 'assistant' && tm >= W0 && tm <= nowMs) { acts.push(tm); if (OUTAGE_CALL_TOOLS.has(b.name)) calls.push({ t: tm, id: fp }); }
        // 0.36.4: a handler of the dispatcher that timed out or crashed on this tool call (the dispatcher's own hook-timing rows; Claude Code saw a clean exit). One tool call id counts once.
        if (hdByCall.size && b && b.type === 'tool_use' && b.id && !hdSeen.has(b.id)) { hdSeen.add(b.id); const e = hdByCall.get(String(b.id)); if (e) { hookTo += e.timeout; hook += e.error; } }
        // Transcripts repeat a tool_result inside api-request-blob records: one tool_use_id counts once, for every signature below.
        if (b && b.type === 'tool_result' && b.tool_use_id) { if (resIds.has(b.tool_use_id)) continue; resIds.add(b.tool_use_id); }
        if (b && b.type === 'tool_result' && o.type === 'user') {
          const bt = typeof b.content === 'string' ? b.content : JSON.stringify(b.content); const bm = /(?:running in background with ID: ?|moved to the background \(ID: ?|Monitor started \(task )(\w+)/.exec(bt);
          if (bm && !bgDone.has(bm[1])) bgOpen.add(bm[1]);
        }
        if (b.type === 'tool_use' && b.name === 'Bash' && o.type === 'assistant' && b.id && !bashIds.has(b.id)) { bashIds.add(b.id); if (!inHold(Date.parse(o.timestamp))) bash++; }
        if (b.type === 'tool_result' && b.is_error && bashIds.has(b.tool_use_id) && !inHold(Date.parse(o.timestamp))) {
          const t = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
          if (HARNESS_REFUSAL_RE.test(t)) refusal++; else if (!/^PreToolUse:/.test(t)) bashFail++;
        }
        // The report is the last assistant text or the SubagentHandback call's message (the harness delivers it as the result); a STATUS given earlier still counts when the worker was woken and answered without one.
        if (o.type === 'assistant' && b.type === 'tool_use') tailEnd = false;
        if (o.type === 'assistant' && b.type === 'tool_use') tailBg = (b.name === 'Bash' && !!(b.input && b.input.run_in_background)) || b.name === 'Monitor';
        if (o.type === 'assistant' && (b.type === 'text' || (b.type === 'tool_use' && b.name === 'SubagentHandback'))) {
          const tx = b.type === 'text' ? b.text : b.input && b.input.message;
          // A report (a text with a status, or the handback call) after a background job means the worker is no longer only waiting for it. A plain
          // line written while the job runs ("waiting for the suite", an empty text) is not a report: the worker is still waiting (0.36.20).
          tailEnd = true; if (b.type !== 'text' || isReport(tx)) { tailBg = false; bgOpen.clear(); }
          if (typeof tx === 'string') {
            txt = tx; if (DONE_WORDS_RE.test(tx)) doneEarlier = true; const m = STATUS_LINE_RE.exec(tx); const tg = m ? null : tagStatus(tx);
            if (m || tg) { stLine = m ? normStatus(m[1]) : tg; if (!(tm >= W0)) stBefore = true; }
            // Every report is kept with its reading; plannedFinal (hooks/lib/handoff-final.mjs) decides at the end whether the handoff is the worker's ending.
            reps.push({ len: tx.length, st: m ? normStatus(m[1]) : tg, pl: plannedHandoff(tx, { own: proven.size ? new Set([...ev.writtenMd, ...usableProof(proven, ev)]) : ev.writtenMd, brief: ev.briefNames, needOwn: true }), seq: ev.length });
          }
        }
        if (b.type === 'tool_result' && b.is_error) {
          terr++; const t = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
          if (!inHold(Date.parse(o.timestamp))) for (const s of recordSigs(o, b, t)) { if (!s.refusal) hook++; sigs.push(s.k); }
        }
      }
    }
    if (readErr) {
      // Whatever this file added to the counters shared across files is taken back: a file that fails halfway leaves nothing behind.
      for (const k of addedSeen) seen.delete(k);
      calls.length = callsBefore; startFails.length = startFailsBefore;
      unreadableWorkers.push(fp.replace(/^.*[\\/]/, '')); continue; }
    if (hdByAgent.size) { const e = hdByAgent.get((/^agent-(.+)\.jsonl$/.exec(fp.replace(/^.*[\\/]/, '')) || [])[1]); if (e) { hookTo += e.timeout; hook += e.error; } }
    if (!first || first < B0 || first > nowMs) continue;
    let w = first >= W0 ? 'since' : first < BT ? 'base' : null;
    // A worker that started in an earlier window of this release and was not final when that window closed (still working, or waiting for its own
    // background job) is counted by the check it ends in, once: its status joins this window; its size, cost and Bash numbers stay with the window it started in.
    let carry = false;
    if (!w && first >= BT) {
      if (!snapped) { tailBgBefore = tailBg || bgOpen.size > 0; endedBefore = tailEnd; }
      // A worker whose last turn before W0 was a report (no status) had ended: the check before counted it, so a later wake-up does not carry it again.
      if (!stBefore && ((lastT >= W0 && !endedBefore) || (tailBgBefore && W0 - lastBefore < WAIT_GRACE_MS))) { w = 'since'; carry = true; }
    }
    if (!w || inHold(first)) continue;
    const norm = normStatus;
    const status0 = stLine ? norm(stLine) : (doneEarlier || DONE_WORDS_RE.test(txt) ? 'partial' : null); // 0.36.21: a handoff line in an earlier report stays, a later wake-up does not lose it
    let fin = false; let atype = ''; let tu = null; try { const mt = JSON.parse(readFileSync(fp.replace(/\.jsonl$/, '.meta.json'), 'utf8')); fin = mt.finished === true; atype = String(mt.agentType || ''); tu = mt.toolUseId || null; } catch { /* none */ }
    const ex = probe ? 'probe' : NON_CONTRACT_TYPES.has(atype) ? atype : API_RELAY_RE.test(txt) ? 'api-relay' : null;
    // Waiting for its own background job when the check runs: not an ended worker (see WAIT_GRACE_MS); a worker with a status is unaffected.
    const waiting = !status0 && (tailBg || bgOpen.size > 0) && nowMs - lastT < WAIT_GRACE_MS;
    const sr = stopRows.get((/^agent-(.+)\.jsonl$/.exec(fp.replace(/^.*[\\/]/, '')) || [])[1]);
    const stopRow = !!(sr && sr.stop && !sr.hard);
    // 0.36.20: planned = the handoff is the worker's ending, the worker wrote the file itself, and it declared the file or met a handoff limit (plannedFinal).
    planned = plannedFinal({ status: status0, reports: reps, hitLimit: !!(sr && sr.limit), ev, proven });
    const agentId = (/^agent-(.+)\.jsonl$/.exec(fp.replace(/^.*[\\/]/, '')) || [])[1]; const sessionId = fp.replace(/\\/g, '/').split('/').slice(-3)[0];
    const heldNoContract = contractOf.get(String(agentId)) === false && brevityHeld.has(String(sessionId));
    WRall.push({ w, carry, acts, first, heldNoContract, last: lastT || first, tu, planned, sigs, u, peak, hook, hookTo, terr, api, apiOther, usageAt, endUsage, bash, refusal, bashFail, ex, stopped: !!stopRow, status: status0 || (fin && !waiting ? 'none' : 'running') });
  }
  // Hook outages in the check window (0.31.84): workers that ran while the hooks were down are left out of the worker metrics below; usage keeps them.
  let WR = WRall; let outages = null;
  if (gapMin > 0) {
    const iv = findOutages({ telTimes: telemetryTimes(telDir, W0, unreadLogs), calls, startFails, from: W0, to: nowMs, gapMinutes: gapMin });
    // A worker is left out of an outage only when it made a tool call (or had a hook fail to start) inside the interval; a worker merely alive across it ran no hook-dependent work there.
    const over = (x, v) => x.acts.some((t) => t >= v.from && t <= v.to);
    if (iv.length) {
      WR = WRall.filter((x) => !iv.some((v) => over(x, v)));
      outages = { gapMinutes: gapMin, excluded: WRall.length - WR.length, intervals: iv.map((v) => ({ from: new Date(v.from).toISOString(), to: new Date(v.to).toISOString(), signals: v.signals, workers: WRall.filter((x) => over(x, v)).length })) };
    }
  }
  // 0.31.91: a worker (either window) with no spawn row (its meta toolUseId matches no spawns.jsonl tool_use_id) cannot be attributed to a release: it ran without the
  // spawn hook (or the hook lagged). It is left out of the worker metrics, counted as its own fact; usage keeps it, and a broken hook is never a silent shrink: the
  // counts (spawnRowGap) reach the check row and `status`, and evaluate() raises the notify-only spawn-row-gap flag when most workers lack a row. Rules:
  //  - the rows that vouch for a worker are the ones inside the analysed span (baseline start to now), not the whole history; none in it = the log says nothing, nothing is left out.
  //  - a worker whose meta has no toolUseId keeps the time-based attribution (workerVer falls back to verAt); it is not dropped and not counted as missing.
  //  - age exemption: a worker that started under five minutes ago is kept even without a row (its row may still be in flight); it counts neither as missing nor as a candidate,
  //    so the result for a worker can change between two runs (kept at minute 4, dropped at minute 6 if the row never arrives). That is the intended lag allowance.
  let noSpawnRow = 0; let spawnRowGap = null;
  { const GRACE = 5 * 60e3;
    const ids = new Set(rd('spawns').filter((r) => r && r.tool_use_id && ts(r) >= B0 - GRACE && ts(r) <= nowMs).map((r) => r.tool_use_id));
    if (ids.size) {
      const gap = { since: { missing: 0, of: 0 }, base: { missing: 0, of: 0 } };
      const keep = WR.filter((x) => {
        if (!x.tu || x.carry || nowMs - x.first < GRACE) return true;
        gap[x.w].of++;
        if (ids.has(x.tu)) return true;
        gap[x.w].missing++; return false;
      });
      noSpawnRow = WR.length - keep.length; WR = keep;
      if (noSpawnRow) spawnRowGap = gap;
    } }
  // First evidence (ms) of the keys evaluate() may hold back as new (report-only for release_watch_new_metric_days after the first evidence, when that
  // is before the install: the baseline then does not cover a full window). Only a guard deny key is dated, from the denial rows (whole history); a hook-signature
  // key is never held back (a signature first seen after the install is the regression signal; one seen before it is in the baseline, so it cannot be new).
  const firstSeen = {};
  // The denial log's own start proves nothing (a key first seen at the start of the log may be older than the log), so a key counts as new only when
  // it first appears after the log's first row by at least one hour.
  const denRows = rd('denials'); let logStart = Infinity;
  for (const r of denRows) { const t = ts(r); if (t > 0 && t < logStart) logStart = t; }
  for (const r of denRows) { const t = ts(r); if (!(t > 0)) continue; const k = `guard:${r.guard}/${r.outcome}`; if (!(firstSeen[k] <= t)) firstSeen[k] = t; }
  for (const k of Object.keys(firstSeen)) if (k.startsWith('guard:') && !(firstSeen[k] > logStart + HOUR)) delete firstSeen[k];
  // The whole result for the since side restricted to release `vf` (null = the whole chain); the baseline side is always the shared one.
  const build = (vf) => {
    const N = { since: 0, base: 0 };
    for (const r of rd('spawns')) { if (r.denied) continue; const w = win(r, vf); if (w) N[w]++; } // 0.31.91: a review-round denial row (denied: true) is not a spawn
    const span = { since: Math.max((nowMs - W0) / HOUR, 1e-3), base: Math.max((BT - B0) / HOUR, 1e-3) };
    const out = { T: new Date(T).toISOString(), now: new Date(nowMs).toISOString(), spawns: { ...N, perHour: { since: +(N.since / span.since).toFixed(1), base: +(N.base / span.base).toFixed(1) } }, telemetry: {}, span, firstSeen, ...(limChange ? { limitChange: { at: iso(limChange.at), lastOldRowAt: iso(limChange.from), series: limChange.series, lines: limChange.lines } } : {}) };
    const count = (file, keyf, filt = () => true) => {
      const c = {};
      for (const r of rd(file)) { const w = win(r, vf); if (!w || !filt(r)) continue; const k = keyf(r); (c[k] ??= { since: 0, base: 0 })[w]++; }
      return c;
    };
    const add = (name, c) => {
      for (const [k, v] of Object.entries(c)) out.telemetry[`${name}:${k}`] = { since: v.since, base: v.base, per100spawns: { since: per(v.since, N.since), base: per(v.base, N.base) } };
    };
    add('denial', count('denials', (r) => `${r.guard}/${r.outcome}`));
    add('handoff', count('handoff-limit', (r) => `${r.limit}/${r.action}`));
    {
      // Hard denials as distinct workers (agent id, else session id): one worker refused 8 times is one worker.
      const hw = { since: new Set(), base: new Set() };
      for (const r of rd('handoff-limit')) { const w = win(r, vf); if (!w || r.limit !== 'hard' || r.action !== 'deny') continue; hw[w].add(String(r.agent_id || r.session_id || 'row')); }
      out.handoffHardWorkers = { since: hw.since.size, base: hw.base.size };
    }
    {
      // 0.31.76: spawn rewrites as distinct agents (agent id, else session id): one agent retrying the same refused spawn is one actor.
      const ra = { since: new Set(), base: new Set() };
      for (const r of rd('denials')) { const w = win(r, vf); if (!w || r.outcome !== 'deny' || !REWRITE_GUARDS.has(r.guard)) continue; ra[w].add(String(r.agent_id || r.session_id || 'row')); }
      out.rewriteActors = { since: ra.since.size, base: ra.base.size };
    }
    add('ctx', count('subagent-context', (r) => `${r.kind}/${r.phase}`));
    add('gate', count('resource-gate', (r) => r.event));
    add('wait', count('worker-wait', (r) => `${r.kind}/${r.action}`, (r) => r.action === 'deny' && r.kind !== 'gh-watch'));
    // 0.36.16: second-watch denials of the gh watch guard are not polling waste; counted apart.
    add('ghwatch', count('worker-wait', (r) => `${r.kind}/${r.action}`, (r) => r.action === 'deny' && r.kind === 'gh-watch'));
    add('struggle', count('struggle', () => 'fired', (r) => r.fired));
    add('runaway', count('runaway', () => 'fired'));
    {
      // bash-exit.jsonl rows do not say which failures were harness refusals; the worker transcripts do (out.bash, below). Kept for information only.
      const c = count('bash-exit', (r) => (r.failed ? 'fail' : 'ok'), (r) => r.caller_is_subagent && !r.background);
      const f = c.fail || { since: 0, base: 0 }; const o = c.ok || { since: 0, base: 0 };
      out.bashExit = { since: { n: f.since + o.since, failPct: per(f.since, f.since + o.since) }, base: { n: f.base + o.base, failPct: per(f.base, f.base + o.base) } };
    }
    {
      // Resource-gate decisions (0.31.85): bash-tail writes `denied`, `rewritten`, `hinted` and `queued` for the gate; other events in that file belong to other
      // guards (worktree-remove-denied, node-switch-rewritten, ...) and are not the gate. The rate is denied over all gate decisions. A denial followed by a
      // `rewritten` row (rewrite mode) or a `queued` row (any mode: the retry through the queue wrapper, the only trace in the default deny mode) of the same
      // session and command class within 5 minutes was handled (the deny text hands over the queue-wrapped command): it stays in the decisions, not in the
      // denied count. A wrapper names one class, a denial may name several, so the classes match when they share one (or both name none).
      const q = { since: { denied: 0, handled: 0, decisions: 0, cdPrefix: 0 }, base: { denied: 0, handled: 0, decisions: 0, cdPrefix: 0 } };
      const gRows = rd('resource-gate');
      const gClasses = (r) => [].concat(r.classes || []).map(String);
      const handledRows = {};
      for (const r of gRows) if (GATE_HANDLED_EVENTS.has(r.event)) (handledRows[r.session_id || ''] ??= []).push({ t: ts(r), cl: gClasses(r) });
      const sameClass = (a, b) => (!a.length && !b.length) || a.some((c) => b.includes(c));
      for (const r of gRows) {
        if (!GATE_DECISION_EVENTS.has(r.event)) continue;
        const w = win(r, vf); if (!w) continue;
        q[w].decisions++;
        if (r.event !== 'denied') continue;
        const t = ts(r); const cl = gClasses(r);
        if ((handledRows[r.session_id || ''] || []).some((x) => x.t > t && x.t - t <= GATE_HANDLED_MS && sameClass(cl, x.cl))) { q[w].handled++; continue; }
        q[w].denied++; if (r.reason === 'cd-prefix' || /changes directory after its first step/.test(String(r.reason || r.detail || ''))) q[w].cdPrefix++;
      }
      out.queueDenied = q;
      // Active hours: distinct clock hours of the window that hold at least one spawn row. Active days: distinct UTC days (the standing trend's history check).
      const hrs = { since: new Set(), base: new Set() }; const days = { since: new Set(), base: new Set() };
      for (const r of rd('spawns')) { if (r.denied) continue; const w = win(r, vf); if (w) { hrs[w].add(Math.floor(ts(r) / HOUR)); days[w].add(new Date(ts(r)).toISOString().slice(0, 10)); } }
      out.activeHours = { since: hrs.since.size, base: hrs.base.size };
      // Lead-hours: for each lead (session with a spawn row in the window) the distinct clock hours it spawned in; more leads at once raise the base, not the rate.
      const lh = { since: new Set(), base: new Set() };
      for (const r of rd('spawns')) { if (r.denied) continue; const w = win(r, vf); if (w) lh[w].add(`${r.session_id || 'row'}@${Math.floor(ts(r) / HOUR)}`); }
      out.leadHours = { since: lh.since.size, base: lh.base.size };
      // Delegation denials (0.36.20): every denial counts, divided by the clock hours in which a lead was really active, whether or not it was denied or started a worker in
      // that hour. A lead that does the work itself and starts no worker is what the guard is for, and a quiet hour of a lead belongs in the denominator: counting only hours with a
      // denial or a spawn made a lead that worked five quiet hours and was denied in one look five times worse. Active = a main-thread row of the session in that hour: a spawn, a
      // denial, a prompt (the git-brief session-injection row), a Bash call of the lead itself (the bash-exit row with caller_is_subagent false). A log that does not reach back to the
      // start of the baseline is left out of both sides (a window the log covers only in part would split the rates unfairly); then only spawn and denial hours remain.
      const dl = { since: { denials: 0, hours: 0 }, base: { denials: 0, hours: 0 }, extra: { since: 0, base: 0 }, sources: [], skipped: [] };
      const cellOf = (r) => `${r.session_id || 'row'}@${Math.floor(ts(r) / HOUR)}`;
      const act = { since: new Set(lh.since), base: new Set(lh.base) };
      for (const r of rd('denials')) {
        if (!r.agent_id) { const w = win(r, vf); if (w) act[w].add(cellOf(r)); }
        if (r.guard === 'delegation' && r.outcome === 'deny') { const w = win(r, vf); if (w) dl[w].denials++; }
      }
      const spawnDenialHours = { since: act.since.size, base: act.base.size };
      for (const [name, needle] of ACTIVITY_LOGS) {
        const lr = leadRows(join(telDir, name + '.jsonl'), needle, leadCache, unreadLogs);
        if (!(lr.first > 0 && lr.first <= B0 + HOUR)) { dl.skipped.push(name); continue; }
        dl.sources.push(name);
        for (const r of lr.rows) { const w = win(r, vf); if (w) act[w].add(cellOf(r)); }
      }
      dl.since.hours = act.since.size; dl.base.hours = act.base.size;
      dl.extra = { since: act.since.size - spawnDenialHours.since, base: act.base.size - spawnDenialHours.base };
      out.delegationLead = dl;
      out.activeDays = { since: days.since.size, base: days.base.size };
    }
    {
      const c = { since: 0, base: 0 };
      for (const f of clearsFiles) for (const r of jsonl(f, unreadLogs)) { if (!isFailureClear(r)) continue; const w = win(r, vf); if (w) c[w]++; }
      out.queueClears = { since: c.since, base: c.base, perHour: { since: +(c.since / span.since).toFixed(2), base: +(c.base / span.base).toFixed(2) } };
    }
    const W = { since: [], base: [] }; const sig = { since: {}, base: {} }; const sigEv = { since: {}, base: {} };
    for (const x of WR) {
      if (x.w === 'since' && vf != null && workerVer(x).v !== vf) continue;
      // A carried worker's hook signatures stay with the window it started in (that check counted them); its status alone joins this one.
      W[x.w].push(x); if (x.carry) continue; for (const k of x.sigs) sigEv[x.w][k] = (sigEv[x.w][k] || 0) + 1; for (const k of new Set(x.sigs)) sig[x.w][k] = (sig[x.w][k] || 0) + 1;
    }
    out.workers = {}; out.bash = {};
    // With an outage the worker metrics leave its workers out, the usage numbers keep every worker (the spend happened).
    const WU = { since: [], base: [] };
    if (outages || noSpawnRow) for (const x of WRall) { if (x.carry || (x.w === 'since' && vf != null && workerVer(x).v !== vf)) continue; WU[x.w].push(x); }
    for (const w of ['since', 'base']) {
      const cw = W[w].filter((x) => !x.ex && !x.carry);
      const bn = sum(cw, (x) => x.bash); const rf = sum(cw, (x) => x.refusal); const bf = sum(cw, (x) => x.bashFail);
      out.bash[w] = { n: bn, realFails: bf, realFailPct: per(bf, bn), refusals: rf, refusalPer100: per(rf, bn) };
    }
    for (const w of ['since', 'base']) {
      // A worker carried in from an earlier window of the release counts here for its final status only; size, cost and the other worker numbers stay with the window it started in.
      const a = W[w].filter((x) => !x.carry); const fin = W[w].filter((x) => x.status !== 'running' && !x.ex);
      // Workers that ended on the usage limit are out of the no-final-status numerator and denominator, and counted apart.
      const finU = fin.filter((x) => !x.endUsage); const usageEnded = fin.length - finU.length;
      // 0.36.21: workers with no reporting contract in a session held out of brevity are left out the same way, and counted apart.
      const finNs = finU.filter((x) => !x.heldNoContract); const heldOutNoContract = finU.length - finNs.length;
      // Workers left out of the status and Bash metrics (types off the reporting contract, hook-verification probes), named, never dropped silently.
      const excluded = { probes: 0, byType: {} };
      for (const x of a) if (x.ex === 'probe') excluded.probes++; else if (x.ex) excluded.byType[x.ex] = (excluded.byType[x.ex] || 0) + 1;
      out.workers[w] = {
        n: a.length, finished: fin.length, excluded,
        unitsPerWorker: { mean: +(sum(a, (x) => x.u) / Math.max(1, a.length)).toFixed(2), p50: quant(a.map((x) => x.u), 0.5), p90: quant(a.map((x) => x.u), 0.9) },
        ...(outages || noSpawnRow ? { usageUnitsMean: +(sum(WU[w], (x) => x.u) / Math.max(1, WU[w].length)).toFixed(2), usageN: WU[w].length } : {}),
        peakCtxP90: quant(a.map((x) => x.peak), 0.9),
        over110kPct: per(a.filter((x) => x.peak > 110000).length, a.length), over150kPct: per(a.filter((x) => x.peak > 150000).length, a.length), over150kStopped: a.filter((x) => x.peak > 150000 && x.stopped).length,
        noStatusFinished: finNs.length, usageLimitEnded: usageEnded, brevityHeldOut: heldOutNoContract,
        noStatusPct: per(finNs.filter((x) => x.status === 'none').length, finNs.length),
        // 0.31.76: a planned hand-off ending ("DONE: partial, handoff at <path>", the auto hand-off included) is the designed outcome of a long worker, not a partial.
        plannedHandoffs: fin.filter((x) => x.status === 'partial' && x.planned).length,
        // Planned hand-offs leave the numerator and the denominator alike (as usage-limit endings do for no-final-status), so they neither dilute the rate nor count toward the floor.
        partialPct: per(fin.filter((x) => x.status === 'partial' && !x.planned).length, fin.length - fin.filter((x) => x.status === 'partial' && x.planned).length),
        blockedPct: per(fin.filter((x) => x.status === 'blocked').length, fin.length),
        // 0.36.19: workers that report STATUS: FAIL, as a share of the finished workers (they are in the denominators above, so a release that makes more of them fail would otherwise thin the other shares unseen).
        failedWorkers: fin.filter((x) => x.status === 'fail').length,
        failPct: per(fin.filter((x) => x.status === 'fail').length, fin.length),
        hookErrorWorkersPct: per(a.filter((x) => x.hook > 0).length, a.length),
        hookTimeoutWorkersPct: per(a.filter((x) => x.hookTo > 0).length, a.length),
        apiErrorWorkers: a.filter((x) => x.api).length,
        apiNonUsageWorkers: a.filter((x) => x.apiOther).length,
        usageLimitWorkers: a.filter((x) => x.usageAt != null).length, usageLimitFirstAt: a.reduce((m, x) => (x.usageAt != null && (m == null || x.usageAt < m) ? x.usageAt : m), null),
      };
      // 0.36.20: when the limits changed after the baseline began, the baseline for context and units is the workers that started after the change (none when it came after the baseline ended).
      if (w === 'base' && limChange && limChange.at > B0) {
        const z = limChange.at >= BT ? [] : a.filter((x) => x.first >= limChange.at);
        out.workers.base.afterChange = { from: iso(limChange.at), n: z.length, over150kPct: per(z.filter((x) => x.peak > 150000).length, z.length), peakCtxP90: quant(z.map((x) => x.peak), 0.9),
          unitsPerWorker: { mean: +(sum(z, (x) => x.u) / Math.max(1, z.length)).toFixed(2), p90: quant(z.map((x) => x.u), 0.9) } };
      }
    }
    const um = (w) => out.workers[w].usageUnitsMean ?? out.workers[w].unitsPerWorker.mean;
    out.estUnitsPerHour = { since: +(out.spawns.perHour.since * um('since')).toFixed(2), base: +(out.spawns.perHour.base * um('base')).toFixed(2) };
    out.usage = usageOf(out);
    // hookSignatures counts distinct workers (the unit the thresholds are labelled in); hookSignatureEvents counts occurrences.
    out.hookSignatures = { since: sig.since, base: sig.base };
    out.hookSignatureEvents = { since: sigEv.since, base: sigEv.base };
    return out;
  };
  const out = build(null);
  if (outages) out.outages = outages;
  { const seenLog = new Set(); const logs = unreadLogs.filter((u) => !seenLog.has(u.file) && seenLog.add(u.file)); if (logs.length) out.unreadLogs = { n: logs.length, note: unreadNote(logs), files: logs.slice(0, UNREADABLE_NAMED).map((u) => u.file.replace(/^.*[\\/]/, '')) }; }
  if (unreadableWorkers.length) out.unreadableWorkers = { n: unreadableWorkers.length, files: unreadableWorkers.slice(0, UNREADABLE_NAMED) };
  // 0.36.4: every failing handler row of the dispatcher in the two windows, whether or not a worker could be told for it (leads' own calls are rows too); info only.
  if (hdRows.since.timeout + hdRows.since.error + hdRows.base.timeout + hdRows.base.error) out.dispatchHookRows = hdRows;
  if (noSpawnRow) { out.noSpawnRow = noSpawnRow; out.spawnRowGap = spawnRowGap; }
  if (rel) { const by = { spawn: 0, time: 0 }; for (const x of WR) if (x.w === 'since') by[workerVer(x).by]++; out.workerVersionBasis = by; }
  if (rel) { out.byVersion = {}; for (const r of rel) out.byVersion[r.v] = build(r.v); }
  return out;
}

// Worker usage as a share of the weekly limit: plan units per hour divided by the units that are 1% of the week (28.6 shipped,
// plan-allowance.mjs). `src` names why a side is empty: no spawn rows (telemetry) or no worker transcripts.
export function usageOf(m, unitsPerPct = unitsPerPercent()) {
  const side = (w) => {
    const sp = m.spawns.perHour[w]; const wk = m.workers[w];
    const u = +(sp * (wk.usageUnitsMean ?? wk.unitsPerWorker.mean)).toFixed(2);
    const why = [m.spawns[w] === 0 ? 'no spawn rows in telemetry' : null, (wk.usageN ?? wk.n) === 0 ? 'no worker transcripts' : null].filter(Boolean);
    return { unitsPerHour: u, pctPerHour: +(u / unitsPerPct).toFixed(3), empty: !(u > 0), why };
  };
  return { unitsPerPercent: unitsPerPct, since: side('since'), base: side('base') };
}

// ---------- thresholds (design section 1; v2 floors in docs/adr/0008-release-watch-v2.md) ----------
// Every metric has a denominator floor (min) and an event floor (minEv): below the denominator floor it is INCONCLUSIVE, below the
// event floor it is ok. The three core floors (spawns, worker transcripts, worker Bash calls) are options (release_watch_min_*).
export const TH = {
  minSpawns: 30, minWorkers: 20, minBash: 200, guardFactor: 2, guardMinN: 10, newGuardMin: 5,
  rewritePer100: 3, rewriteMinEv: 3, hookErrorPp: 15, newSigWorkers: 5, over150Pct: 5, over150MinEv: 3, handoffHardPer100: 2, handoffHardMinEv: 3, handoffEndBlockPer100: 10, handoffEndBlockMinEv: 5,
  noStatusPct: 15, noStatusMinFinished: 30, noStatusPp: 10, noStatusMinEv: 5, partialPct: 35, partialMinFinished: 20, partialMinEv: 5, blockedPct: 6, blockedMinEv: 5, failPct: 5, failMinEv: 5,
  bashFailPct: 7, bashFailMinEv: 10, refusalPer100: 10, refusalMinEv: 10, gateDeniedPct: 50, gateMinDecisions: 30, gateDeniedMinEv: 5, clearsFactor: 2, clearsMin: 10, minActiveHours: 2,
  apiWorkers: 3, apiNonUsage: 2, newGuardPer100: 10, hookErrorMinEv: 5, newMetricDays: 7,
  struggle100: 2, struggleMinEv: 3, unitsFactor: 1.5, unitsAbs: 1.9, unitsMinEv: 5, pollDeny100: 18, pollMinEv: 5,
};
// The fixed lines for the three metrics whose baseline starts after the last change of the handoff limits (limitChange), used while that baseline has fewer workers than the
// floor (a change just happened, or it fell inside a release's watch, so no worker of the baseline exists yet). A very bad window still warns; a normal one does not.
// Measured on the 303 workers that started after the change of 2026-12-09 (limits raised to 130k warn, 160k soft): 19% went over 150k, units per worker mean 1.07, p90 2.12.
// Windows of 20 to 80 of those workers, slid over them, reached at most 70% over 150k (20 workers; 53% at 30), a mean of 1.97 and a p90 of 3.85 (20 workers).
//  - over 150k: the usual floor (over150Pct, 5%) lies far below that normal and would bring the false warnings back, so the line is above the noisiest window seen.
//  - units per worker: the usual floor (unitsAbs, 1.9) lies above the normal 1.07, so it is used as it is.
//  - p90: has no floor of its own and unitsAbs lies below the normal p90 of 2.1, so the line is above the noisiest window seen.
export const CTX_CEILING_PCT = 75;
export const UNITS_P90_CEILING = 4.5;
const REWRITE_GUARDS = new Set(['fit', 'inherit', 'type-required', 'routing-autofix']);

const nOpt = (key, fallback) => { const v = Number(opt(key, fallback)); return v > 0 ? v : fallback; };
// The core floors in force: opts (tests, one-shot checks) over options over the shipped defaults.
export function floors(opts = {}) {
  return {
    spawns: opts.minSpawns ?? nOpt('release_watch_min_spawns', TH.minSpawns),
    workers: opts.minWorkers ?? nOpt('release_watch_min_workers', TH.minWorkers),
    bash: opts.minBash ?? nOpt('release_watch_min_bash', TH.minBash),
    newMetricDays: opts.newMetricDays ?? nOpt('release_watch_new_metric_days', TH.newMetricDays),
  };
}
// Metrics added to the watch itself, by the date (ms) they first had evidence: a release that adds a metric lists it here, so it is report-only
// for release_watch_new_metric_days after that date. (Guard deny keys date themselves from the denial log, in analyze; hook-signature keys never get grace.)
// queue-denied (0.31.85) changed its unit from per 100 spawns to the share of resource-gate decisions denied: report-only for the same days, so a stored per-spawn level is never judged against it.
export const METRIC_FIRST_SEEN = { 'hook-timeout-share': Date.parse('2026-11-30T00:00:00Z'), 'queue-denied': Date.parse('2026-11-30T00:00:00Z') };
// `queued`: a command that already ran through the queue wrapper (bash-tail writes it in every gate mode; in the default deny mode it is the only
// trace of a denied command's retry, since only rewrite mode writes `rewritten`). A decision, and the handled signal for an earlier denial.
const GATE_DECISION_EVENTS = new Set(['denied', 'rewritten', 'hinted', 'queued']);
const GATE_HANDLED_EVENTS = new Set(['rewritten', 'queued']);
const GATE_HANDLED_MS = 5 * 60e3;
const DAY_MS = 24 * HOUR;

// ---------- significance (0.31.84) ----------
// A metric that breaches its limit and meets its minimums flags only when the breach is also unlikely to be chance: a one-sided exact test of
// the window's events against the baseline rate (binomial for shares, Poisson for per-100, per-hour and count metrics), p < release_watch_alpha
// (default 0.01). The test is only an extra condition; it never adds a flag. A baseline of 0 (or none) would make any single event
// "impossible", so the baseline rate is floored at half an event in a typical baseline: a share of 1% (about 50 workers), 0.1 per 100 spawns
// (500 spawns), 0.003 per hour (a 7-day baseline). Mean and share metrics (units-*) and one-event triggers (runaway, usage-source-empty) are not tested.
export const RATE_FLOOR = { share: 0.01, per100: 0.1, perHour: 0.003 };
export const ALPHA_DEFAULT = 0.01;
const LOGF = [0];
const logFact = (n) => { for (let i = LOGF.length; i <= n; i++) LOGF[i] = LOGF[i - 1] + Math.log(i); return LOGF[n]; };
// P(X >= k), X ~ Binomial(n, p): the upper-tail terms summed directly (no cancellation at small p).
export function binomUpper(k, n, p) {
  k = Math.round(k); n = Math.round(n);
  if (!(n > 0) || !(k > 0)) return 1; if (k > n) return 0; if (!(p > 0)) return 0; if (p >= 1) return 1;
  const lp = Math.log(p); const lq = Math.log1p(-p); let s = 0;
  for (let i = k; i <= n; i++) s += Math.exp(logFact(n) - logFact(i) - logFact(n - i) + i * lp + (n - i) * lq);
  return Math.min(1, s);
}
// P(X >= k), X ~ Poisson(mean).
export function poisUpper(k, mean) {
  k = Math.round(k);
  if (!(k > 0)) return 1; if (!(mean > 0)) return 0;
  let s = 0;
  for (let i = k; i < k + 5000; i++) { const t = Math.exp(-mean + i * Math.log(mean) - logFact(i)); s += t; if (i > mean && t < s * 1e-16) break; }
  return Math.min(1, s);
}
// A zero baseline over baseN workers: the null rate is half an event in that baseline, never below 0.1% (the flat 1% floor made 5 of 140 workers p~0.014, so
// a metric with a 5-event minimum could never flag). Null when the baseline is not zero or its size is unknown: the plain floors apply.
const zeroBaseRate = (x) => (x.base != null && Number(x.base) === 0 && x.baseN > 0 ? Math.max(0.5 / x.baseN, 0.001) : null);
// The p-value of one metric row from its logged numbers: { unit, n, events, base, value, exposure?, trials?, baseN? } or null when the metric is not testable.
//   '%'                      binomial: events of trials (default n) against the base share, floored (a zero base with baseN: half an event in baseN)
//   '/100', '/100 bash'      Poisson: mean = n * base rate per 100, floored
//   '/h', '/lead-h'          Poisson: mean = exposure hours * base rate per hour, floored (exposure defaults to events / value)
//   'workers'                binomial: events of trials against base / baseN workers, floored (without baseN: the floor; a zero base: half an event in baseN)
export function significance(x) {
  try {
    const k = Number(x.events); const unit = x.unit || ''; const base = Number(x.base) > 0 ? Number(x.base) : 0;
    if (!Number.isFinite(k) || k < 0 || x.value == null) return null;
    let p = null;
    if (unit === '%') p = binomUpper(k, x.trials ?? x.n, zeroBaseRate(x) ?? Math.max(base / 100, RATE_FLOOR.share));
    else if (unit === '/100' || unit === '/100 bash') p = poisUpper(k, x.n * Math.max(base, RATE_FLOOR.per100) / 100);
    else if (unit === '/h' || unit === '/lead-h') {
      const ex = x.exposure ?? (x.value > 0 ? k / x.value : null);
      if (!(ex > 0)) return null;
      p = poisUpper(k, ex * Math.max(base, RATE_FLOOR.perHour));
    } else if (unit === 'workers') p = binomUpper(k, x.trials ?? x.n, zeroBaseRate(x) ?? Math.max(x.baseN > 0 ? base / x.baseN : 0, RATE_FLOOR.share));
    return p == null || !Number.isFinite(p) ? null : +p.toPrecision(3);
  } catch { return null; }
}
export const alphaOf = (opts = {}) => { const v = Number(opts.alpha ?? opt('release_watch_alpha', ALPHA_DEFAULT)); return v > 0 && v < 1 ? v : ALPHA_DEFAULT; };

// Returns { verdict: 'flag'|'clean'|'inconclusive', metrics: [...], flags: [...] }.
//   metric: { name, value, limit, base, n, events, status: 'flag'|'ok'|'inconclusive', hold, unit, detail, level }
//   flags:  the metrics with status 'flag', in the shape callers (tick, the flag file) always had, plus n, events, base.
// opts.first (the first check of an install) is accepted and unused.
export function evaluate(m, opts = {}) {
  const metrics = [];
  if (!m || !m.spawns || !m.workers) return { verdict: 'inconclusive', metrics, flags: [] };
  const FL = floors(opts);
  const seen = { ...METRIC_FIRST_SEEN, ...(m.firstSeen || {}) }; const instT = Date.parse(m.T);
  const sp = m.spawns; const ws = m.workers.since; const wb = m.workers.base;
  const spanH = m.span.since;
  const bs = (m.bash && m.bash.since) || { n: 0, realFails: 0, realFailPct: null, refusals: 0, refusalPer100: null }; const bb = (m.bash && m.bash.base) || {};
  const active = m.activeHours ? m.activeHours.since : Math.round(spanH);
  const cnt = (pct, n) => Math.round((pct || 0) * (n || 0) / 100);
  // level: the rate the flag is judged on later (per hour, per 100 spawns, a share). A count flag carries count / window hours.
  const alpha = alphaOf(opts);
  const add = (name, { value, limit = null, base = null, n, minN = 0, events, minEv = 0, over, unit = '', detail = '', level = value, hold = S.canHold(name), stat = {}, note = '' }) => {
    let status = n < minN ? 'inconclusive' : (events < minEv || value == null) ? 'ok' : over ? 'flag' : 'ok';
    // A key whose first evidence is under release_watch_new_metric_days before the install has no full baseline: shown, never flagged or held.
    const fs0 = seen[name]; let newUntil;
    // A listed metric (METRIC_FIRST_SEEN) may have its first evidence after the install; a guard key dated from the data is new only when it was seen before it
    // (a key first seen after the install is judged). A hook-signature key has no grace: seen after the install it is the regression signal, seen before it it is in the baseline.
    if (status !== 'inconclusive' && fs0 > 0 && instT > 0 && !name.startsWith('hook-signature:') && (fs0 < instT || name in METRIC_FIRST_SEEN) && fs0 > instT - FL.newMetricDays * DAY_MS) { newUntil = iso(fs0 + FL.newMetricDays * DAY_MS).slice(0, 10); status = 'ok'; }
    // Significance (0.31.84): a flag must also be unlikely under the baseline rate (p < alpha); a breach that is not is judged ok and says so.
    const p = status === 'inconclusive' ? null : significance({ name, unit, n, events, base, value, ...stat });
    let notSignificant = false;
    if (status === 'flag' && p != null && !(p < alpha)) { status = 'ok'; notSignificant = true; }
    metrics.push({ name, value, limit, base, n, events, status, hold, unit, detail: status === 'flag' || detail ? detail : '', level, ...(p != null ? { p } : {}), ...(notSignificant ? { notSignificant } : {}), ...(newUntil ? { newUntil } : {}), ...(note ? { note } : {}) });
  };
  {
    // The token-bleed half of the watch has nothing to judge when the usage source is empty: that is an error, never a quiet "clean".
    const us = usageOf(m);
    const bad = us.base.empty ? ['baseline', us.base] : sp.since >= FL.spawns && us.since.empty ? ['window', us.since] : null;
    add('usage-source-empty', { value: 0, limit: 0, n: sp.since, events: bad ? 1 : 0, minEv: 1, over: !!bad, level: 0, unit: 'flag',
      detail: bad ? `usage source empty (${bad[0]}: ${bad[1].why.join(', ') || 'zero units'}), the usage metric measured nothing` : '' });
  }
  {
    // 0.31.91: most since-window workers (at least five with a tool_use_id) have no spawn row: the spawn hook is broken or lagging, the worker sample was cut down
    // by that and every worker metric rests on what is left. Notify-only (watch health); the check row and `status` carry the counts.
    const g = m.spawnRowGap && m.spawnRowGap.since; const bad = !!g && g.of >= 5 && g.missing * 2 > g.of;
    add('spawn-row-gap', { value: g ? g.missing : 0, limit: 0, n: g ? g.of : 0, events: bad ? 1 : 0, minEv: 1, over: bad, level: 0, unit: 'flag',
      detail: bad ? `${g.missing} of ${g.of} workers in the window have no spawn row (the spawn hook may be down); they were left out of the worker metrics, so those rest on ${ws.n} workers` : '' });
  }
  const tel = Object.entries(m.telemetry);
  const sumTel = (re) => tel.filter(([k]) => re.test(k)).reduce((s, [, v]) => s + v.since, 0);
  const sumTelBase = (re) => tel.filter(([k]) => re.test(k)).reduce((s, [, v]) => s + v.base, 0);
  const n30 = sp.since; // spawn denominator
  for (const [k, v] of tel) {
    if (!k.startsWith('denial:') || !k.endsWith('/deny')) continue; // only deny outcomes count; warn, autofix and rewrite rows never flag
    const guard = k.slice(7).split('/')[0];
    if (REWRITE_GUARDS.has(guard)) continue;
    if (guard === 'delegation') {
      // Every denial over the clock hours in which a lead was really active (m.delegationLead, 0.36.20); an analysis without that count (hand-made input) falls back to the
      // lead-hours of the spawn rows, then to clock hours.
      const dl = m.delegationLead && m.delegationLead.since.hours > 0 && m.delegationLead.base.hours > 0 ? m.delegationLead : null;
      const lh = !dl && m.leadHours && m.leadHours.since > 0 && m.leadHours.base > 0 ? m.leadHours : null;
      const ds = dl ? dl.since.denials : v.since; const db = dl ? dl.base.denials : v.base;
      const hrsS = dl ? dl.since.hours : lh ? lh.since : spanH; const hrsB = dl ? dl.base.hours : lh ? lh.base : m.span.base;
      const hs = ds / hrsS; const hb = db / hrsB;
      const quiet = dl && !dl.sources.length ? '; only hours with a denial or a spawn count (no prompt or Bash log reaches back over the baseline), so quiet hours are missing and the rate reads high' : '';
      add(`guard:${k.slice(7)}`, { value: +hs.toFixed(2), limit: +(TH.guardFactor * hb).toFixed(2), base: +hb.toFixed(2), n: dl ? hrsS : active, minN: TH.minActiveHours, events: ds, minEv: TH.guardMinN, stat: { exposure: hrsS },
        over: hb > 0 && hs > TH.guardFactor * hb, unit: dl || lh ? '/lead-h' : '/h', detail: dl || lh ? `per active lead-hour ${hs.toFixed(2)} vs ${hb.toFixed(2)} (${hrsS} lead-hours, ${hrsB} before)${quiet}` : `per hour ${hs.toFixed(1)} vs ${hb.toFixed(1)}` });
      continue;
    }
    const ps = v.per100spawns.since; const pb = v.per100spawns.base;
    // A key with no baseline hits flags on its deny rate per 100 spawns over a floor, never on mere presence.
    if (v.base === 0) add(`guard:${k.slice(7)}`, { value: ps, limit: TH.newGuardPer100, base: pb, n: n30, minN: FL.spawns, events: v.since, minEv: TH.newGuardMin, over: ps > TH.newGuardPer100, unit: '/100', detail: `new guard, ${v.since} hits, ${ps}/100 spawns` });
    else add(`guard:${k.slice(7)}`, { value: ps, limit: +(TH.guardFactor * pb).toFixed(1), base: pb, n: n30, minN: FL.spawns, events: v.since, minEv: TH.guardMinN, over: pb > 0 && ps > TH.guardFactor * pb, unit: '/100', detail: `${ps}/100 spawns vs ${pb}` });
  }
  const per100 = (cnt100, minEv, name, limit, detail, baseCount) => {
    const v = per(cnt100, sp.since);
    add(name, { value: v, limit, base: baseCount == null ? null : per(baseCount, m.spawns.base), n: n30, minN: FL.spawns, events: cnt100, minEv, over: v > limit, unit: '/100', detail });
  };
  {
    const rw = tel.filter(([k]) => k.startsWith('denial:') && k.endsWith('/deny') && REWRITE_GUARDS.has(k.slice(7).split('/')[0]));
    // Distinct agents when the analysis carries them (0.31.76), else raw rows (older analyses, hand-made metrics).
    const ra = m.rewriteActors;
    const c = ra ? ra.since : rw.reduce((s, [, v]) => s + v.since, 0); const cb = ra ? ra.base : rw.reduce((s, [, v]) => s + v.base, 0);
    per100(c, TH.rewriteMinEv, 'spawn-rewrites', TH.rewritePer100, `${c} ${ra ? 'agents refused or rewritten' : 'rewrites/denials'} per ${sp.since} spawns`, cb);
  }
  {
    // 0.31.85: the share of resource-gate decisions (denied, rewritten, hinted, queued) that were denials not followed by a queue-wrapped retry; not per spawn, not the
    // other guards' `*-denied` events. An analysis without the decision counts (stored before 0.31.85) falls back to the gate telemetry, handled denials unknown.
    const qd = m.queueDenied;
    const g = qd && qd.since && qd.since.decisions != null ? qd
      : { since: { denied: sumTel(/^gate:denied$/), handled: 0, decisions: sumTel(/^gate:(denied|rewritten|hinted|queued)$/), cdPrefix: qd && qd.since ? qd.since.cdPrefix : 0 }, base: { denied: sumTelBase(/^gate:denied$/), decisions: sumTelBase(/^gate:(denied|rewritten|hinted|queued)$/) } };
    const gs = g.since; const gb = g.base || {};
    const vs = per(gs.denied, gs.decisions); const vb = per(gb.denied, gb.decisions);
    const lim = Math.max(TH.gateDeniedPct, Math.min(95, TH.guardFactor * (vb || 0)));
    add('queue-denied', { value: vs, limit: +lim.toFixed(1), base: vb, n: gs.decisions, minN: TH.gateMinDecisions, events: gs.denied, minEv: TH.gateDeniedMinEv, over: vs > lim, unit: '%', stat: { trials: gs.decisions },
      detail: `${gs.denied} denied of ${gs.decisions} gate decisions${gs.handled ? `, ${gs.handled} more handled by a queued retry` : ''}${gs.cdPrefix ? `, ${gs.cdPrefix} cd-prefix` : ''}` });
  }
  {
    // Distinct workers when the analysis carries them (older stored analyses only have rows); the row count stays in the detail.
    const hr = sumTel(/^handoff:hard\/deny$/); const hrb = sumTelBase(/^handoff:hard\/deny$/); const hw = m.handoffHardWorkers;
    per100(hw ? hw.since : hr, TH.handoffHardMinEv, 'handoff-hard-deny', TH.handoffHardPer100, hw ? `${hw.since} workers hit a hard denial (${hr} denials)` : `${hr} hard denials`, hw ? hw.base : hrb);
  }
  per100(sumTel(/^handoff:.*\/end-block$/), TH.handoffEndBlockMinEv, 'handoff-end-block', TH.handoffEndBlockPer100, `${sumTel(/^handoff:.*\/end-block$/)} end-blocks`, sumTelBase(/^handoff:.*\/end-block$/));
  per100(sumTel(/^struggle:/), TH.struggleMinEv, 'struggle', TH.struggle100, `${sumTel(/^struggle:/)} fired`, sumTelBase(/^struggle:/));
  per100(sumTel(/^wait:/), TH.pollMinEv, 'polling-waste', TH.pollDeny100, `${sumTel(/^wait:/)} worker-wait denials`, sumTelBase(/^wait:/));
  {
    // Deliberately no denominator or event floor (minN 0, minEv 1): a runaway session is a real fault even once, not a rate that needs a sample
    // to be believed, and it is holdable. This is the one metric that stays a one-event trigger (docs/adr/0008-release-watch-v2.md).
    const rn = sumTel(/^runaway:/);
    add('runaway', { value: rn, limit: 0, base: sumTelBase(/^runaway:/), n: sp.since, events: rn, minEv: 1, over: rn > 0, unit: 'count', detail: `${rn} runaway row(s)`, level: +(rn / spanH).toFixed(3) });
  }
  {
    // Failure clears per hour against the pooled 7-day rate (floor: one clear in the baseline), never a fixed rate.
    const qc = m.queueClears; const baseRate = Math.max(qc.base, 1) / m.span.base; const lim = TH.clearsFactor * baseRate;
    add('queue-clears', { stat: { exposure: spanH }, value: +(qc.since / spanH).toFixed(2), limit: +lim.toFixed(2), base: +baseRate.toFixed(2), n: active, minN: TH.minActiveHours, events: qc.since, minEv: TH.clearsMin, over: qc.since / spanH > lim, unit: '/h', detail: `${qc.since} failure clears, baseline ${qc.perHour.base}/h` });
  }
  {
    const baseFail = bb.realFailPct ?? 0; const lim = Math.max(TH.bashFailPct, TH.guardFactor * baseFail);
    add('worker-bash-fail', { value: bs.realFailPct, limit: +lim.toFixed(1), base: bb.realFailPct ?? null, n: bs.n, minN: FL.bash, events: bs.realFails, minEv: TH.bashFailMinEv, over: bs.realFailPct > lim, unit: '%', detail: `n=${bs.n}, ${bs.realFails} real failures` });
    add('harness-refusals', { value: bs.refusalPer100, limit: TH.refusalPer100, base: bb.refusalPer100 ?? null, n: bs.n, minN: FL.bash, events: bs.refusals, minEv: TH.refusalMinEv, over: bs.refusalPer100 > TH.refusalPer100, unit: '/100 bash', detail: `${bs.refusals} refusals in ${bs.n} Bash calls` });
  }
  const wn = ws.n; const bothN = Math.min(ws.n, wb.n);
  const lc = wb.afterChange || null; // set only when the limits changed after the baseline began (analyze)
  const smallBase = !!lc && lc.n < FL.workers; // the baseline after the change is too small to compare with: the fixed lines judge (CTX_CEILING_PCT, UNITS_P90_CEILING, unitsAbs)
  {
    const lim = (wb.hookErrorWorkersPct ?? 0) + TH.hookErrorPp;
    add('hook-error-share', { value: ws.hookErrorWorkersPct, limit: lim, base: wb.hookErrorWorkersPct, n: bothN, minN: FL.workers, events: cnt(ws.hookErrorWorkersPct, wn), minEv: TH.hookErrorMinEv, stat: { trials: wn, baseN: wb.n },
      over: ws.hookErrorWorkersPct != null && wb.hookErrorWorkersPct != null && ws.hookErrorWorkersPct - wb.hookErrorWorkersPct >= TH.hookErrorPp, unit: '%', detail: `vs ${wb.hookErrorWorkersPct}% before` });
  }
  {
    // Hooks that ran out of time, kept apart from hook-error-share (a timeout is load, not a defect in the hook). Same share, same windows, same threshold.
    const lim = (wb.hookTimeoutWorkersPct ?? 0) + TH.hookErrorPp;
    add('hook-timeout-share', { value: ws.hookTimeoutWorkersPct, limit: lim, base: wb.hookTimeoutWorkersPct, n: bothN, minN: FL.workers, events: cnt(ws.hookTimeoutWorkersPct, wn), minEv: TH.hookErrorMinEv, stat: { trials: wn, baseN: wb.n },
      over: ws.hookTimeoutWorkersPct != null && wb.hookTimeoutWorkersPct != null && ws.hookTimeoutWorkersPct - wb.hookTimeoutWorkersPct >= TH.hookErrorPp, unit: '%', detail: `vs ${wb.hookTimeoutWorkersPct}% before` });
  }
  for (const [sg, n] of Object.entries(m.hookSignatures.since)) {
    add(`hook-signature:${sg}`, { stat: { baseN: wb.n }, value: n, limit: TH.newSigWorkers, base: m.hookSignatures.base[sg] || 0, n: wn, minN: FL.workers, events: n, minEv: TH.newSigWorkers, over: !m.hookSignatures.base[sg], unit: 'workers', detail: `new hook-error signature, ${n} workers, ${(m.hookSignatureEvents && m.hookSignatureEvents.since[sg]) ?? n} events`, level: +(n / spanH).toFixed(3) });
  }
  {
    // 0.36.20: with a change of the limits inside the baseline, the baseline is the workers that started after it. With fewer than the floor of them (smallBase) the metric is judged on a fixed line, said in its row.
    const wc = lc || wb; const fixedNote = smallBase ? `no baseline yet: ${lc.n} of ${FL.workers} workers since the limit change, judged on the fixed line` : '';
    const lim150 = smallBase ? CTX_CEILING_PCT : Math.max(TH.over150Pct, wc.n >= FL.workers ? 1.5 * (wc.over150kPct || 0) : 0);
    add('context-over-150k', { value: ws.over150kPct, limit: +lim150.toFixed(1), base: wc.over150kPct, n: wn, minN: FL.workers, events: cnt(ws.over150kPct, wn), minEv: TH.over150MinEv, over: ws.over150kPct > lim150, unit: '%',
      stat: { trials: wn, ...(smallBase ? { base: 0 } : {}) }, note: fixedNote, detail: `p90 ${ws.peakCtxP90}, baseline ${wc.over150kPct}%${lc ? ` (workers after the limit change, ${lc.n})` : ''}${smallBase ? `; ${fixedNote}` : ''}` });
  }
  const nsFin = ws.noStatusFinished ?? ws.finished;
  add('no-final-status', { value: ws.noStatusPct, limit: TH.noStatusPct, base: wb.noStatusPct, n: nsFin, minN: TH.noStatusMinFinished, events: cnt(ws.noStatusPct, nsFin), minEv: TH.noStatusMinEv,
    over: ws.noStatusPct > TH.noStatusPct || (wb.noStatusPct != null && ws.noStatusPct - wb.noStatusPct > TH.noStatusPp), unit: '%', detail: `vs ${wb.noStatusPct}% before${ws.usageLimitEnded ? `, ${ws.usageLimitEnded} usage-limit endings left out` : ''}${ws.brevityHeldOut ? `, ${ws.brevityHeldOut} workers of sessions held out of brevity (no reporting contract) left out` : ''}` });
  const partialN = ws.finished - (ws.plannedHandoffs || 0);
  add('partial-share', { value: ws.partialPct, limit: TH.partialPct, base: wb.partialPct, n: partialN, minN: TH.partialMinFinished, events: cnt(ws.partialPct, partialN), minEv: TH.partialMinEv, over: ws.partialPct > TH.partialPct, unit: '%' });
  add('blocked-share', { value: ws.blockedPct, limit: TH.blockedPct, base: wb.blockedPct, n: ws.finished, minN: TH.partialMinFinished, events: cnt(ws.blockedPct, ws.finished), minEv: TH.blockedMinEv, over: ws.blockedPct > TH.blockedPct, unit: '%' });
  {
    // 0.36.19: workers that report STATUS: FAIL. The limit is the larger of a fixed share and twice the baseline share, so a window with the same mix of work does not flag.
    const lim = Math.max(TH.failPct, TH.guardFactor * (wb.failPct || 0)); const fw = ws.failedWorkers ?? cnt(ws.failPct, ws.finished);
    add('worker-fail-share', { value: ws.failPct ?? null, limit: +lim.toFixed(1), base: wb.failPct ?? null, n: ws.finished, minN: TH.partialMinFinished, events: fw, minEv: TH.failMinEv, stat: { trials: ws.finished },
      over: ws.failPct != null && ws.failPct > lim, unit: '%', detail: `${fw} of ${ws.finished} finished workers reported STATUS: FAIL, ${wb.failPct ?? 0}% before` });
  }
  // Usage-limit errors never count; they show only as an info line.
  const apiN = ws.apiNonUsageWorkers ?? 0; const ul = ws.usageLimitWorkers || 0;
  add('api-errors', { stat: { baseN: wb.n }, value: apiN, limit: TH.apiNonUsage, base: wb.apiNonUsageWorkers ?? null, n: wn, minN: FL.workers, events: apiN, minEv: 1,
    over: apiN >= TH.apiNonUsage, unit: 'workers', detail: `${apiN} non-usage-limit${ul ? `; usage limit hit at ${new Date(ws.usageLimitFirstAt).toISOString().slice(0, 16)}Z (${ul} workers)` : ''}`, level: +(apiN / spanH).toFixed(3) });
  {
    const wc = lc || wb; const fixedNote = smallBase ? `no baseline yet: ${lc.n} of ${FL.workers} workers since the limit change, judged on the fixed line` : '';
    const lim = wc.n >= FL.workers ? TH.unitsFactor * wc.unitsPerWorker.mean : TH.unitsAbs;
    add('units-per-worker', { value: ws.unitsPerWorker.mean, limit: +lim.toFixed(2), base: wc.unitsPerWorker.mean, n: lc ? wn : bothN, minN: FL.workers, events: wn, minEv: TH.unitsMinEv, over: ws.unitsPerWorker.mean > lim, unit: 'units', note: fixedNote, detail: `mean, baseline ${wc.unitsPerWorker.mean}${lc ? ` (workers after the limit change, ${lc.n})` : ''}${smallBase ? `; ${fixedNote}` : ''}` });
    const bp = wc.unitsPerWorker.p90; const lim90 = smallBase ? UNITS_P90_CEILING : bp ? TH.unitsFactor * bp : null;
    add('units-p90', { value: ws.unitsPerWorker.p90, limit: lim90 == null ? null : +lim90.toFixed(2), base: bp, n: lc ? wn : bothN, minN: FL.workers, events: wn, minEv: TH.unitsMinEv, over: lim90 != null && ws.unitsPerWorker.p90 > lim90, unit: 'units', note: fixedNote, detail: `p90 per worker${smallBase ? `; ${fixedNote}` : ''}` });
  }
  // A log the metrics rest on could not be read (m.unreadLogs): an empty log must not give a clean ok, and a baseline that is missing must not give a regression.
  // The check cannot be judged: every flag falls back to 'inconclusive' and the verdict is 'inconclusive'. What was read stays in the rows.
  const unreadLogs = !!(m.unreadLogs && m.unreadLogs.n);
  const unreadWorkers = !!(m.unreadableWorkers && m.unreadableWorkers.n); // 0.36.22: transcripts a worker metric rests on could not be read: never clean
  if (unreadLogs) for (const x of metrics) if (x.status === 'flag') x.status = 'inconclusive';
  const flags = metrics.filter((x) => x.status === 'flag').map((x) => ({ name: x.name, value: x.value, level: x.level, limit: x.limit, detail: x.detail, n: x.n, events: x.events, base: x.base, ...(x.p != null ? { p: x.p } : {}) }));
  const conclusive = sp.since >= FL.spawns && wn >= FL.workers && bs.n >= FL.bash;
  return { verdict: flags.length ? 'flag' : conclusive && !unreadLogs && !unreadWorkers ? 'clean' : 'inconclusive', metrics, flags };
}

// ---------- run state v2 ----------
// release-watch-run.json: { v: 2, baseAnchor, status: 'watching'|'finished'|'insufficient-data', extendedTo, everFlagged, standing: { lastAt },
//   releases: [{ version, T, due[], done[], lastAt, lastConclusiveAt, verdicts[], status: 'watching'|'waiting-chain'|'finished'|'insufficient-data' }] }.
// A chain is the run of releases installed while the last one was still being watched: one chain key (baseAnchor, the FIRST install, kept for the flag cooldown; since 0.31.76 the baseline is the 7 days before the NEWEST install), one analysis per tick. A run file written before 0.31.64 (one release, no v) is read as a chain of one and written back on the next tick.
export function migrateRun(old) {
  if (!old || typeof old !== 'object') return null;
  if (old.v === 2 && Array.isArray(old.releases) && old.baseAnchor > 0) return old;
  if (!(old.T > 0) || !Array.isArray(old.due) || !Array.isArray(old.done)) return null;
  const status = old.closed ? 'finished' : 'watching';
  return { v: 2, baseAnchor: old.T, status, extendedTo: null, everFlagged: !!old.everFlagged, standing: { lastAt: null },
    releases: [{ version: old.version ?? null, T: old.T, due: old.due, done: old.done, lastAt: old.lastAt ?? null,
      lastConclusiveAt: 'lastConclusiveAt' in old ? (old.lastConclusiveAt ?? null) : (old.lastAt ?? null), verdicts: [], status }] };
}
const newestOf = (rs) => rs.releases.reduce((a, b) => (b.T > a.T ? b : a));
// The window a check measures starts at the last CONCLUSIVE check of any release of the chain (an inconclusive window rolls forward into the next one).
const chainWinFrom = (rs) => Math.max(0, ...rs.releases.map((r) => r.lastConclusiveAt || 0)) || rs.baseAnchor;
const iso = (t) => new Date(t).toISOString();
// The one time rule for a due check: it waits until release_watch_min_window_minutes (default 60) have passed since the later of the last conclusive check and the newest install.
// chainChecks skips on it and status reports it. null when the chain is not being watched.
export function checkWait(rs, at) {
  if (!rs || rs.status !== 'watching' || !Array.isArray(rs.releases) || !rs.releases.length) return null;
  const minutes = nOpt('release_watch_min_window_minutes', 60);
  const until = Math.max(chainWinFrom(rs), newestOf(rs).T) + minutes * 60e3;
  return { waiting: at < until, until, minutes };
}
// The release's first undone check, when it is due and held back by checkWait: { check, dueSince, until, minutes }, else null.
export function waitingCheck(rs, r, at) {
  if (!r || r.status !== 'watching') return null;
  const i = r.due.findIndex((d, k) => !r.done.includes(k));
  if (i < 0 || r.due[i] > at) return null;
  const w = checkWait(rs, at);
  return w && w.waiting ? { check: i + 1, dueSince: iso(r.due[i]), until: iso(w.until), minutes: w.minutes } : null;
}
export const waitText = (w) => `check ${w.check} due since ${hhmm(Date.parse(w.dueSince))}, waiting until ${hhmm(Date.parse(w.until))} (less than ${w.minutes} minutes since the last check or the newest install)`;
const D7 = 7 * 24 * HOUR;
const hoursOf = (r, i) => Math.round((r.due[i] - r.T) / HOUR);
const mrow = (x) => ({ name: x.name, value: x.value, limit: x.limit, base: x.base, n: x.n, events: x.events, status: x.status, unit: x.unit, hold: x.hold, ...(x.p != null ? { p: x.p } : {}), ...(x.notSignificant ? { notSignificant: true } : {}), ...(x.newUntil ? { newUntil: x.newUntil } : {}), ...(x.note ? { note: x.note } : {}), ...(x.status === 'flag' && x.detail ? { detail: x.detail } : {}) });
// Per-version rows keep only what carries a signal: a conclusive metric with events or a flag, never the watch-health or noisy-by-nature ones.
const keepForVersion = (x) => x.status !== 'inconclusive' && (x.events > 0 || x.status === 'flag') && x.name !== 'usage-source-empty' && x.name !== 'spawn-row-gap' && x.name !== 'queue-clears' && !x.name.startsWith('hook-signature:');

function checkRow({ at, rs, newest, lead, last, due, late, verdict, flags, evald, metrics, winFrom, byVersion }) {
  const row = { at: iso(at), event: 'check', T: iso(newest.T), chain: iso(rs.baseAnchor), version: newest.version, check: last + 1, label: `+${hoursOf(lead, last)}h`, covered: due.find((d) => d.r === lead).idx.map((i) => i + 1), late, verdict, flags,
    releases: due.map((d) => ({ version: d.r.version, covered: d.idx.map((i) => i + 1) })), window: { from: iso(Math.max(winFrom, newest.T)), to: iso(at) } };
  if (byVersion) row.byVersion = byVersion;
  if (metrics && metrics.outages) row.outages = { intervals: metrics.outages.intervals, excluded: metrics.outages.excluded };
  if (metrics && metrics.unreadableWorkers) row.unreadableWorkers = metrics.unreadableWorkers;
  if (metrics && metrics.unreadLogs) row.unreadLogs = metrics.unreadLogs;
  if (metrics && metrics.spawnRowGap) row.spawnRowGap = metrics.spawnRowGap;
  if (evald) row.metrics = evald.metrics.map(mrow);
  if (metrics && metrics.spawns) {
    row.sample = { spawns: metrics.spawns.since, workers: metrics.workers && metrics.workers.since && metrics.workers.since.n, bash: metrics.bash && metrics.bash.since && metrics.bash.since.n };
    row.baseline = { from: iso(metrics.span ? newest.T - metrics.span.base * HOUR : newest.T - D7), to: iso(newest.T), spawns: metrics.spawns.base };
    try {
      const u = metrics.usage || usageOf(metrics);
      row.usage = { pctPerHour: { since: u.since.pctPerHour, base: u.base.pctPerHour }, pctWindow: +(u.since.pctPerHour * metrics.span.since).toFixed(3) };
    } catch { /* no usage block */ }
  } else if (metrics && metrics.error) row.error = metrics.error;
  return row;
}

// The finish rule (design 2.3), run once the newest release has all its checks done: the chain finishes together when the last verdict is
// clean, no flag is open and the activity since the newest install reached the floors; otherwise one more check is added 4 h later, up to 72 h
// after that install, and then the chain stops as insufficient-data (a flag that never holds).
export function finishFloors() {
  return { spawns: nOpt('release_watch_finish_spawns', 100), workers: nOpt('release_watch_finish_workers', 60), bash: nOpt('release_watch_finish_bash', 600), activeHours: nOpt('release_watch_finish_active_hours', 6) };
}
function finishStep({ rs, at, verdict, analyzeFn }) {
  const N = newestOf(rs);
  for (const r of rs.releases) if (r !== N && r.status === 'watching' && r.done.length >= r.due.length) r.status = 'waiting-chain';
  if (N.status !== 'watching' || N.done.length < N.due.length) return { event: null };
  const FL = finishFloors();
  let act = null;
  try {
    const fm = analyzeFn({ T: N.T, nowMs: at, baseFrom: N.T - D7, baseTo: N.T, winFrom: N.T });
    act = { spawns: fm.spawns.since, workers: fm.workers.since.n, bash: fm.bash.since.n, activeHours: fm.activeHours ? fm.activeHours.since : 0 };
  } catch { /* no activity read: not enough to finish */ }
  const met = !!act && act.spawns >= FL.spawns && act.workers >= FL.workers && act.bash >= FL.bash && act.activeHours >= FL.activeHours;
  // An answered flag does not block a finish: a conclusive clean check clears it first (clearAnswered). An unanswered open flag does.
  const f0 = S.readFlag(); const blocked = S.flagIsOpen(f0) && !f0.ackedAt;
  if (met && verdict === 'clean' && !blocked) {
    for (const r of rs.releases) r.status = 'finished';
    rs.status = 'finished';
    return { event: 'finished', act, FL, N };
  }
  // Why this check did not finish, kept for the closing text: the status must not blame the floors when they were reached.
  const why = !met ? 'floors' : blocked ? 'open-flag' : 'not-clean';
  const hours = nOpt('release_watch_extend_hours', 4) * HOUR; const cap = N.T + nOpt('release_watch_cap_hours', 72) * HOUR;
  const lastDue = N.due[N.due.length - 1];
  const newDue = lastDue + hours <= at ? at + hours : lastDue + hours;
  if (newDue <= cap) { N.due.push(newDue); rs.extendedTo = newDue; return { event: null, extendedTo: newDue }; }
  for (const r of rs.releases) r.status = 'insufficient-data';
  rs.status = 'insufficient-data'; rs.insufficientBecause = why;
  return { event: 'insufficient-data', act, FL, N, why };
}
// A human-acknowledged flag is cleared by the next conclusive clean check ("clean after ack"): the operator answered it and the release has since
// measured clean, so it must not hold the chain open to the cap. An unanswered flag stays open (it still blocks the finish and the hold path).
// The hold, if one is on, is never touched here: only the operator's clear lifts it.
function clearAnswered(P, at) {
  try {
    const f = S.readFlag();
    if (!S.flagIsOpen(f) || !f.ackedAt || Date.parse(f.ackedAt) > at) return false;
    // Re-read under the flag's lock: an ack, a reopen or a new flag that landed since is not overwritten.
    const done = S.updateFlag((cur) => (S.flagIsOpen(cur) && cur.openedAt === f.openedAt && cur.ackedAt && Date.parse(cur.ackedAt) <= at ? { ...cur, clearedAt: iso(at), clearedBy: 'v2-watch', clearedReason: 'clean after ack' } : null));
    if (!done) return false;
    S.appendRow({ at: iso(at), event: 'flag-cleared', version: f.version ?? null, flags: f.flags.map((x) => x.name), reason: 'clean after ack', ackedAt: f.ackedAt });
    return true;
  } catch { return false; }
}
const lackText = (act, FL) => (act
  ? [['spawns', act.spawns, FL.spawns], ['workers', act.workers, FL.workers], ['Bash calls', act.bash, FL.bash], ['active hours', act.activeHours, FL.activeHours]].map(([k, a, f]) => `${k} ${a}/${f}${a >= f ? '' : ' short'}`).join(', ')
  : 'activity could not be read');

// ---------- confirmation (0.31.84) ----------
// A flag may start a hold only when it is confirmed: the same metric also flagged in at least one of the previous 2 conclusive checks of this release
// (so 2 of the last 3), or the since-install window (every worker since the install, not only since the last check) breaches it too, with the same
// significance test. An unconfirmed flag still notifies, and its notice says it will not hold. `runaway` (one event is a real fault) is exempt.
// prior: the release's earlier verdict entries { verdict, flags: [names] } in order; cumulative: names flagged by the since-install window, or null (not read).
export function confirmFlags({ flags, prior = [], cumulative = null }) {
  const last = (Array.isArray(prior) ? prior : []).filter((v) => v && v.verdict !== 'inconclusive').slice(-2);
  return (flags || []).map((f) => {
    if (S.FLOOR_EXEMPT_FLAGS.has(f.name)) return { ...f, confirmed: true, confirmedBy: 'exempt' };
    if (last.some((v) => Array.isArray(v.flags) && v.flags.includes(f.name))) return { ...f, confirmed: true, confirmedBy: '2-of-3' };
    if (Array.isArray(cumulative) && cumulative.includes(f.name)) return { ...f, confirmed: true, confirmedBy: 'since-install' };
    return { ...f, confirmed: false };
  });
}
// The since-install window only adds evidence when it differs from the check's own window (the check window starts later than the install); a failed read is "not confirmed".
function sinceInstallFlags({ newest, at, analyzeFn, winFrom }) {
  if (!(winFrom > newest.T)) return null;
  try { return evaluate(analyzeFn({ T: newest.T, nowMs: at, baseFrom: newest.T - D7, baseTo: newest.T, winFrom: newest.T })).flags.map((x) => x.name); } catch { return null; }
}

function chainChecks({ rs, P, at, analyzeFn, res, info }) {
  if (rs.status !== 'watching') { if (info) info.why = 'not watching'; return; }
  const due = rs.releases.filter((r) => r.status === 'watching').map((r) => ({ r, idx: dueIndexes(r, at) })).filter((x) => x.idx.length);
  if (!due.length) { if (info) info.why = 'no check due'; return; }
  const lead = due.reduce((a, b) => (b.r.T > a.r.T ? b : a)).r;
  const last = Math.max(...due.find((d) => d.r === lead).idx);
  const newest = newestOf(rs);
  const winFrom = chainWinFrom(rs);
  // 0.31.76 cadence: one check per slot. The window a check measures starts at the later of the last conclusive check and the newest install
  // (the baseline now ends there); a check that would measure less than release_watch_min_window_minutes (default 60) waits for a later tick,
  // and then covers every due slot of every release in the chain at once, so releases installed minutes apart share one check.
  const wait = checkWait(rs, at);
  if (wait && wait.waiting) { if (info) info.waitUntil = wait.until; return; }
  const split = rs.releases.length >= 2;
  let metrics = null; let evald = { verdict: 'inconclusive', metrics: [], flags: [] };
  const verOf = {}; const flaggedBy = {}; let byVersion = null;
  try {
    // Window = since the last conclusive check (a rate per window); baseline = the 7 days before the NEWEST release was installed (0.31.76: not the first install of the chain).
    metrics = analyzeFn({ T: newest.T, nowMs: at, baseFrom: newest.T - D7, baseTo: newest.T, winFrom, ...(split ? { releases: rs.releases.map((r) => ({ version: r.version, T: r.T })) } : {}) });
    evald = evaluate(metrics);
    if (split && metrics && metrics.byVersion) {
      byVersion = {};
      for (const [v, m] of Object.entries(metrics.byVersion)) {
        const e = evaluate(m);
        byVersion[v] = { verdict: e.verdict, metrics: e.metrics.filter(keepForVersion).map(mrow) };
        for (const x of e.metrics) if (x.status !== 'inconclusive') (verOf[x.name] ??= {})[v] = x.value;
        for (const x of e.flags) (flaggedBy[x.name] ??= []).push(v); // the releases whose own window flagged it (0.36.20)
      }
    }
  } catch (e) { evald = { verdict: 'inconclusive', metrics: [], flags: [] }; metrics = { error: String(e && e.message || e) }; byVersion = null; }
  // The per-release split of a worker metric is the spawn row's guard_version; workers with no matching spawn row are placed by time and the flag says so.
  const vb = metrics && metrics.workerVersionBasis;
  const basis = !vb ? null : vb.time === 0 ? 'guard_version of the spawn row' : vb.spawn === 0 ? 'time-attributed' : `${vb.spawn} by spawn guard_version, ${vb.time} time-attributed`;
  let flags = evald.flags.map((f) => (verOf[f.name] ? { ...f, versions: verOf[f.name], ...(basis && WORKER_CLASS.test(f.name) ? { versionsBasis: basis } : {}) } : f)); const verdict = evald.verdict;
  // 0.36.20: each flag names the release whose window it was found in: the releases whose own numbers flagged it (the newest of them is its release); a flag only the whole chain
  // raised (no release flagged it alone) belongs to the newest release of the chain. It used to carry the lead of the check, the newest release DUE, which is an older one when the
  // newest release's own checks were not due: a number measured on 0.36.18 was listed under 0.36.17.
  { const order = rs.releases.map((r) => r.version);
    flags = flags.map((f) => { const on = (flaggedBy[f.name] || []).sort((p, q) => order.indexOf(p) - order.indexOf(q)); const own = on.length ? on : [newest.version]; return { ...f, flaggedOn: own, version: own[own.length - 1] }; }); }
  // Confirmation: the previous conclusive checks of the lead release, then (only for a flag they do not confirm) the since-install window.
  if (flags.length) {
    const prior = lead.verdicts || [];
    let c = confirmFlags({ flags, prior });
    if (c.some((f) => f.confirmed === false && S.canHold(f.name))) c = confirmFlags({ flags, prior, cumulative: sinceInstallFlags({ newest, at, analyzeFn, winFrom }) });
    flags = c;
  }
  const late = at - lead.due[last] > LATE_MS;
  for (const { r, idx } of due) {
    r.done = [...r.done, ...idx]; r.lastAt = at;
    r.lastConclusiveAt = verdict === 'inconclusive' ? (r.lastConclusiveAt ?? null) : at;
    (r.verdicts ??= []).push({ at: iso(at), check: Math.max(...idx) + 1, verdict, flags: flags.map((x) => x.name) });
  }
  rs.everFlagged = !!rs.everFlagged || flags.length > 0;
  if (verdict === 'clean') { const c = clearAnswered(P, at); if (c) res.flagCleared = true; }
  const fin = finishStep({ rs, at, verdict, analyzeFn });
  S.writeJson(P.run, rs);
  const row = checkRow({ at, rs, newest, lead, last, due, late, verdict, flags, evald, metrics, winFrom, byVersion });
  if (metrics && metrics.outages) S.noteOutages(metrics.outages.intervals, at);
  if (fin.extendedTo) row.extendedTo = iso(fin.extendedTo);
  S.appendRow(row);
  res.ran = true; res.checks = due.find((d) => d.r === lead).idx.map((i) => i + 1); res.flagged = flags.map((x) => x.name); res.verdict = verdict;
  // The flag names the release and the check that produced its flags: the lead of this check (the newest release due), its install time, its label.
  // `chain` (the baseline anchor) keeps the cooldown of an answered flag shared across the chain, as T did before.
  if (flags.length) S.openFlag({ version: lead.version, T: iso(lead.T), chain: iso(rs.baseAnchor), check: row.label, window: row.window, flags, at });
  if (fin.event === 'finished') {
    S.appendRow({ at: iso(at), event: 'finished', T: iso(fin.N.T), chain: iso(rs.baseAnchor), version: fin.N.version, releases: rs.releases.map((r) => r.version), activity: fin.act });
  } else if (fin.event === 'insufficient-data') {
    S.appendRow({ at: iso(at), event: 'insufficient-data', T: iso(fin.N.T), chain: iso(rs.baseAnchor), version: fin.N.version, activity: fin.act, floors: fin.FL });
    const detail = `no finish by +${Math.round((at - fin.N.T) / HOUR)}h: ${fin.why === 'floors' ? lackText(fin.act, fin.FL) : fin.why === 'open-flag' ? 'the activity floors were reached, an unanswered flag blocked the finish' : 'the activity floors were reached, the last check was not clean'}`;
    if (!S.flagIsOpen(S.readFlag())) S.openFlag({ version: fin.N.version, T: iso(fin.N.T), chain: iso(rs.baseAnchor), check: `+${Math.round((at - fin.N.T) / HOUR)}h`, at,
      flags: [{ name: 'insufficient-data', value: 0, level: 0, limit: 0, detail, n: fin.act ? fin.act.spawns : 0, events: 1, base: null }] });
  }
}

// ---------- standing health (design 2.4) ----------
// A daily look at the last 7 days against fixed ceilings and against the 28 days before them, independent of any release. It REPORTS only:
// it writes the standing file and a 'standing' row, never the flag, the hold or the chain. Floors are event counts (bash, refusals, denials)
// or denominators (workers, finished workers), as the spec lists them.
const STANDING_CEILINGS = { 'queue-denied': 50, 'worker-bash-fail': 5, 'harness-refusals': 3, 'hook-error-share': 50, 'no-final-status': 15, 'partial-share': 30, 'units-per-worker': 1.9, 'worker-usage': 25 };
const STANDING_TREND = 1.5; const STANDING_MIN_EV = 20; const STANDING_HISTORY_DAYS = 14;
export function standingDue(rs, at = S.now()) {
  if (!opt('release_watch_standing', true)) return false;
  const f = S.readJson(S.paths().standing);
  const rl = rs && rs.standing && rs.standing.lastAt;
  const last = Math.max(0, typeof rl === 'number' ? rl : Date.parse(rl) || 0, f && Date.parse(f.at) || 0);
  return at - last >= nOpt('release_watch_standing_hours', 24) * HOUR;
}
export function standing({ at = S.now(), run = analyze } = {}) {
  try {
    const m = run({ T: at - D7, winFrom: at - D7, baseFrom: at - 5 * D7, nowMs: at, sample: 300 });
    if (!m || !m.spawns || !m.workers) return null;
    const cnt = (p, n) => Math.round((p || 0) * (n || 0) / 100);
    const ws = m.workers.since; const wb = m.workers.base || {};
    const bs = (m.bash && m.bash.since) || {}; const bb = (m.bash && m.bash.base) || {};
    const qd = evaluate(m).metrics.find((x) => x.name === 'queue-denied');
    let usage = null; try { usage = usageOf(m); } catch { /* no usage block */ }
    const rows = [
      // newUntil: evaluate's new-metric grace (METRIC_FIRST_SEEN); the unit changed in 0.31.85, so the standing look reports but does not judge it meanwhile.
      { name: 'queue-denied', grace: Boolean(qd && qd.newUntil) || (METRIC_FIRST_SEEN['queue-denied'] > Date.parse(m.T) - floors().newMetricDays * DAY_MS), value: qd && qd.value, ok: qd && qd.events >= STANDING_MIN_EV, events: qd ? qd.events : 0, prior: qd && qd.base, priorEvents: m.queueDenied && m.queueDenied.base && m.queueDenied.base.denied != null ? m.queueDenied.base.denied : 0, unit: '% of gate decisions', detail: qd && qd.detail },
      { name: 'worker-bash-fail', value: bs.realFailPct, ok: bs.realFails >= 50, events: bs.realFails || 0, prior: bb.realFailPct, priorEvents: bb.realFails || 0, unit: '%' },
      { name: 'harness-refusals', value: bs.refusalPer100, ok: bs.refusals >= 50, events: bs.refusals || 0, prior: bb.refusalPer100, priorEvents: bb.refusals || 0, unit: '/100 bash' },
      { name: 'hook-error-share', value: ws.hookErrorWorkersPct, ok: ws.n >= 30, events: cnt(ws.hookErrorWorkersPct, ws.n), prior: wb.hookErrorWorkersPct, priorEvents: cnt(wb.hookErrorWorkersPct, wb.n), unit: '%' },
      { name: 'no-final-status', value: ws.noStatusPct, ok: (ws.noStatusFinished ?? ws.finished) >= 30, events: cnt(ws.noStatusPct, ws.noStatusFinished ?? ws.finished), prior: wb.noStatusPct, priorEvents: cnt(wb.noStatusPct, wb.noStatusFinished ?? wb.finished), unit: '%' },
      { name: 'partial-share', value: ws.partialPct, ok: ws.finished >= 30, events: cnt(ws.partialPct, ws.finished), prior: wb.partialPct, priorEvents: cnt(wb.partialPct, wb.finished), unit: '%' },
      { name: 'units-per-worker', value: ws.unitsPerWorker && ws.unitsPerWorker.mean, ok: ws.n >= 30, events: ws.n || 0, prior: wb.unitsPerWorker && wb.unitsPerWorker.mean, priorEvents: wb.n || 0, unit: 'units' },
      { name: 'worker-usage', value: usage && +(usage.since.pctPerHour * 24).toFixed(1), ok: ws.n >= 30, events: ws.n || 0, prior: usage && +(usage.base.pctPerHour * 24).toFixed(1), priorEvents: wb.n || 0, unit: '%/day' },
    ];
    const shortHistory = !(m.activeDays && m.activeDays.base >= STANDING_HISTORY_DAYS);
    const findings = [];
    for (const r of rows) {
      if (typeof r.value !== 'number' || r.grace) continue;
      const ceiling = STANDING_CEILINGS[r.name];
      if (r.ok && r.value > ceiling) findings.push({ name: r.name, kind: 'ceiling', value: r.value, ceiling, events: r.events, unit: r.unit, ...(r.detail ? { detail: r.detail } : {}) });
      else if (!shortHistory && r.events >= STANDING_MIN_EV && r.priorEvents >= STANDING_MIN_EV && typeof r.prior === 'number' && r.prior > 0 && r.value > STANDING_TREND * r.prior) {
        findings.push({ name: r.name, kind: 'trend', value: r.value, prior: r.prior, events: r.events, unit: r.unit });
      }
    }
    const trend = shortHistory ? 'inconclusive (history short)' : 'judged';
    const verdict = findings.length ? 'findings' : shortHistory ? 'inconclusive' : 'ok';
    const text = (x) => `${x.name} ${x.value}${x.unit ? ' ' + x.unit : ''} (${x.kind === 'ceiling' ? `ceiling ${x.ceiling}` : `was ${x.prior}`})`;
    const out = { at: iso(at), verdict, trend, findings: findings.map((x) => ({ ...x, detail: text(x) })), workers: { n: ws.n, finished: ws.finished, excluded: ws.excluded || null }, shownOn: null };
    S.writeJson(S.paths().standing, out);
    S.appendRow({ at: out.at, event: 'standing', verdict, trend, findings: out.findings });
    return out;
  } catch { return null; }
}

// ---------- legacy flag migration (once, at tick start) ----------
// A flag opened before v2 has no `v`. The question for each item is: would v2 have raised it? Two steps answer it.
//  1. Re-run the v2 analysis and evaluation over the flag's own window (install time T to the check that raised it; baseline = the 7 days before T,
//     the one v1 used). That is the exact answer, and it handles metrics whose v1 value mixed in harness refusals (worker-bash-fail). It counts only
//     when the re-run found activity (at least half the spawns the v1 check row recorded): telemetry that has since rotated away is no answer.
//  2. Otherwise the stored v1 shapes give the sample size n. v1 items are {name, value, level, limit, detail} with no n; v1 check rows carry
//     metrics: {spawns: {since}, workers: {since: {n}}}. The spawns class reads metrics.spawns.since (or "per N spawns" in the detail), the
//     workers class metrics.workers.since.n, the Bash class the "n=N" in the detail. Below the v2 floor of its class the item would not flag now.
// All items below -> the flag is closed as "superseded by v2 evidence rules" (the ack stays, no countdown). Some still flag -> those stay; a
// non-human ack on them is revoked and the countdown restarts, unless a typed record in the lead transcripts sits at the ack time.
// An item whose sample size is unknown, or whose name is in no class, is kept. A hold is never touched.
const SPAWN_CLASS = /^(guard:|spawn-rewrites$|queue-denied$|handoff-|struggle$|polling-waste$|runaway$)/;
const WORKER_CLASS = /^(hook-error-share$|hook-timeout-share$|hook-signature:|context-over-150k$|api-errors$|units-|no-final-status$|partial-share$|blocked-share$)/;
const BASH_CLASS = /^(worker-bash-fail$|harness-refusals$)/;
const classOf = (name) => (SPAWN_CLASS.test(name) ? 'spawns' : WORKER_CLASS.test(name) ? 'workers' : BASH_CLASS.test(name) ? 'bash' : null);
// The sample size of a v1 item, from the shapes v1 really wrote (never from an `n` on the item: v1 wrote none).
function storedN(item, row, cls) {
  const det = String(item && item.detail || ''); const m = row && row.metrics;
  if (cls === 'spawns') {
    const v = m && m.spawns && m.spawns.since; if (typeof v === 'number') return v;
    const d = /per (\d+) spawns/.exec(det); return d ? +d[1] : null;
  }
  if (cls === 'workers') { const v = m && m.workers && m.workers.since && m.workers.since.n; return typeof v === 'number' ? v : null; }
  const d = /\bn=(\d+)/.exec(det); return d ? +d[1] : null;
}
export function legacyStillFlags(item, row, FL = floors()) {
  const cls = classOf(String(item && item.name || ''));
  if (!cls) return true;
  const n = storedN(item, row, cls);
  return n == null ? true : n >= FL[cls];
}
export function migrateFlag({ at = S.now(), projectsDir, run = analyze } = {}) {
  try {
    const f = S.readFlag();
    if (!S.flagIsOpen(f) || f.v != null) return null;
    const FL = floors();
    const fT = Date.parse(f.T); const openedAt = Date.parse(f.openedAt) || null;
    const checks = S.readRows().filter((r) => r.event === 'check' && (Date.parse(r.chain) === fT || Date.parse(r.T) === fT));
    // The check row that raised an item: the latest one carrying the same name and value (items can come from different checks of one flag).
    const rowOf = (x) => checks.filter((r) => Array.isArray(r.flags) && r.flags.some((y) => y.name === x.name && y.value === x.value)).pop()
      || checks.filter((r) => openedAt == null || Date.parse(r.at) <= openedAt + 60e3).pop() || null;
    const evals = new Map();
    const reanalyzed = (x, row) => {
      const raisedAt = row ? Date.parse(row.at) : openedAt;
      if (!(raisedAt > fT)) return null;
      if (!evals.has(raisedAt)) {
        let ev = null;
        try {
          const m = run({ T: fT, nowMs: raisedAt, winFrom: fT, baseFrom: fT - D7, baseTo: fT });
          const got = m && m.spawns && m.spawns.since; const had = row && row.metrics && row.metrics.spawns && row.metrics.spawns.since;
          if (m && m.workers && typeof got === 'number' && got > 0 && !(typeof had === 'number' && got < had / 2)) ev = evaluate(m);
        } catch { /* no re-run: the stored shapes decide */ }
        evals.set(raisedAt, ev);
      }
      const ev = evals.get(raisedAt); const mt = ev && ev.metrics.find((y) => y.name === x.name);
      return mt ? mt.status === 'flag' : null;
    };
    const kept = f.flags.filter((x) => { const row = rowOf(x); const re = reanalyzed(x, row); return re != null ? re : legacyStillFlags(x, row, FL); });
    if (!kept.length) {
      // Under the flag's lock; a flag that changed since it was read is left for the next tick (v is still not 2).
      if (!S.updateFlag((cur) => (cur && cur.openedAt === f.openedAt && cur.ackedAt === f.ackedAt ? { ...cur, v: 2, clearedAt: iso(at), clearedBy: 'v2-migration', supersededReason: 'superseded by v2 evidence rules' } : null))) return null;
      S.appendRow({ at: iso(at), event: 'flag-superseded', version: f.version ?? null, flags: f.flags.map((x) => x.name), reason: 'superseded by v2 evidence rules', ackKept: !!f.ackedAt });
      return { superseded: true };
    }
    // Only the fields this migration changes; applied to the flag as it is under the lock, so a stamp written since the read survives.
    const next = { v: 2, flags: kept };
    let out = { kept: kept.map((x) => x.name) };
    if (f.ackedAt && !f.ack) {
      const ackAt = Date.parse(f.ackedAt);
      const hit = S.findHumanRecordNear({ projectsDir: projectsDir || join(claudeDir(), 'projects'), since: Date.parse(f.notifiedAt) || 0, near: ackAt });
      if (hit) next.ack = { session: hit.session, promptAt: f.ackedAt, confirmedAt: iso(at), signal: S.HUMAN_SIGNAL.transcript, shownAt: (f.shownTo || {})[hit.session] ?? null };
      else {
        next.ackedAt = null; next.ack = null; next.notifiedAt = null; next.candidates = [];
        S.appendRow({ at: iso(at), event: 'ack-revoked', version: f.version ?? null, reason: 'legacy ack without human record' });
        out = { ...out, revoked: true };
      }
    }
    if (!S.updateFlag((cur) => (cur && cur.openedAt === f.openedAt && cur.ackedAt === f.ackedAt ? { ...cur, ...next } : null))) return null;
    return out;
  } catch { return null; }
}

// ---------- tick record ----------
// One small file (S.paths().tick): written when a tick starts, completed when it ends. A tick that never ended (killed, or still running after 30 minutes) is kept in the next record
// and logged once in the checks file. Nothing here throws, and a record that cannot be written never stops the tick.
export const TICK_STALE_MS = 30 * 60e3;
const pidAlive = (pid) => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } };
function beginTick(at) {
  const rec = { startedAt: iso(at), pid: process.pid, version: pluginVersion() };
  try {
    const P = S.paths();
    const prev = S.readJson(P.tick);
    if (prev && prev.startedAt && !prev.endedAt) {
      const started = Date.parse(prev.startedAt);
      if (!(prev.pid === process.pid) && (!pidAlive(prev.pid) || at - started > TICK_STALE_MS)) {
        rec.unfinished = { startedAt: prev.startedAt, pid: prev.pid ?? null, version: prev.version ?? null, neverFinished: true };
        S.appendRow({ at: iso(at), event: 'tick-unfinished', startedAt: prev.startedAt, pid: prev.pid ?? null, version: prev.version ?? null });
      }
    }
    if (!rec.unfinished && prev && prev.unfinished) rec.unfinished = prev.unfinished; // the fact stays in the record until a newer one replaces it
    S.writeJson(P.tick, rec);
  } catch { /* a record never breaks the tick */ }
  return rec;
}
function endTick(rec, at, t0, info) {
  try {
    const ms = Math.max(0, Date.now() - t0);
    const done = info.checks && info.checks.length;
    const did = info.error ? `error: ${info.error}` : done ? 'checked' : info.waitUntil ? `waiting until ${iso(info.waitUntil)}` : (info.why || 'no check due');
    S.writeJson(S.paths().tick, { ...rec, endedAt: iso(at + ms), ms, analyses: info.analyses, checks: done ? info.checks : [], did });
  } catch { /* a record never breaks the tick */ }
}
export function tick(opts = {}) {
  const at = opts.at ?? S.now();
  const info = { analyses: 0, checks: [], why: null, waitUntil: null, error: null };
  const count = (f) => (...a) => { info.analyses++; return f(...a); };
  const t0 = Date.now();
  const rec = beginTick(at);
  const res = tickBody({ ...opts, at, run: count(opts.run ?? analyze), standingRun: count(opts.standingRun ?? analyze) }, info);
  info.checks = res.ran ? res.checks : [];
  endTick(rec, at, t0, info);
  return res;
}
function tickBody({ at, installed, holdMinutes, run: analyzeFn, standingRun }, info) {
  const res = { ran: false, checks: [], flagged: [], held: false, installed: false, verdict: null };
  try {
    const P = S.paths();
    // The daily per-handler summary of hook times (0.36.21): counts the rotated timing files not counted yet. Here, off the hook path; it never changes the tick.
    try { foldHookTimingDaily(join(stateRootPath(), 'telemetry')); } catch { /* a summary never breaks the tick */ }
    if (S.removeIgnoredHold({ at, by: 'tick' })) res.ignoredHoldRemoved = true; // a hold file the check did not write is ignored everywhere; the tick removes it (a copy is kept beside it)
    const mig = migrateFlag({ at, run: analyzeFn });
    if (mig) res.migrated = mig;
    // Standing health: independent of any install, reports only (never the flag, the hold or the chain).
    try {
      const rs0 = migrateRun(S.readJson(P.run));
      if (standingDue(rs0, at)) {
        const st = standing({ at, run: standingRun });
        if (st) { res.standing = st.verdict; if (rs0) S.writeJson(P.run, { ...rs0, standing: { lastAt: at } }); }
      }
    } catch { /* reporting only */ }
    if (!installed) installed = S.readJson(join(claudeDir(), 'plugins', 'installed_plugins.json'));
    const inst = newestInstall(installed);
    if (!inst) { info.why = 'not watching'; return res; }
    res.installed = true;
    const raw = S.readJson(P.run);
    let rs = migrateRun(raw);
    if (!rs || !rs.releases.some((r) => r.T === inst.T)) {
      const rel = buildSchedule(inst.T, inst.version);
      // An install while the chain is still being watched joins it (same baseline); after a finish it starts a new chain.
      if (rs && rs.status === 'watching') rs.releases.push(rel);
      else rs = { v: 2, baseAnchor: inst.T, status: 'watching', extendedTo: null, everFlagged: false, standing: (rs && rs.standing) || { lastAt: null }, releases: [rel] };
      S.writeJson(P.run, rs);
    } else if (!raw || raw.v !== 2) S.writeJson(P.run, rs);
    chainChecks({ rs, P, at, analyzeFn, res, info });
    const hm = holdMinutes ?? opt('release_watch_hold_minutes', 30);
    res.held = !!S.maybeHold({ holdMinutes: hm, at });
  } catch (e) { info.error = String((e && e.message) || e).slice(0, 200); /* never throws */ }
  return res;
}

// ---------- status ----------
const f1 = (x) => (typeof x === 'number' ? (Number.isInteger(x) ? String(x) : x.toFixed(1)) : x == null ? '-' : String(x));
const hhmm = (t) => iso(t).slice(11, 16) + 'Z';
const metricLine = (x) => {
  const why = x.newUntil ? `new, report-only until ${x.newUntil}` : x.status === 'inconclusive' ? 'INCONCLUSIVE (n<min)' : x.status === 'flag' ? 'FLAG' : x.notSignificant ? 'ok (over the limit, not significant)' : 'ok';
  return `       ${String(x.name).padEnd(20)} ${f1(x.value)}${x.unit && x.unit !== 'flag' ? ' ' + x.unit : ''}  limit ${f1(x.limit)}  base ${f1(x.base)}  n=${x.n} ev=${x.events}${x.p != null ? `  p=${x.p < 0.001 ? x.p.toExponential(1) : x.p}` : ''}  ${why}${x.note ? `  [${x.note}]` : ''}`;
};
// "hooks down 04:44Z-05:36Z, 5 workers excluded": the outage as its own fact (it never flags or holds).
export const unreadableText = (u) => `${u.n} worker transcript${u.n === 1 ? '' : 's'} could not be read and ${u.n === 1 ? 'is' : 'are'} not counted${u.files && u.files.length ? `: ${u.files.join(', ')}${u.n > u.files.length ? ` and ${u.n - u.files.length} more` : ''}` : ''}`;
export const outageText = (o) => `hooks down ${o.intervals.map((v) => `${hhmm(Date.parse(v.from))}–${hhmm(Date.parse(v.to))}`).join(' and ')}, ${o.excluded} worker${o.excluded === 1 ? '' : 's'} excluded`;
// "no spawn row for 9 of 12 workers (window), 0 of 20 (baseline): left out": the spawn-row exclusion as its own fact, next to the outage text.
export const spawnGapText = (g) => `no spawn row for ${g.since.missing} of ${g.since.of} workers (window), ${g.base.missing} of ${g.base.of} (baseline): left out of the worker metrics`;
export const unreadLogsText = (u) => `${u.n} log${u.n === 1 ? '' : 's'} could not be read, so this check cannot be judged${u.files && u.files.length ? `: ${u.files.join(', ')}${u.n > u.files.length ? ` and ${u.n - u.files.length} more` : ''}` : ''}`;
const checkRows = (anchor) => S.readRows().filter((r) => r.event === 'check' && (anchor == null || Date.parse(r.chain || r.T) === anchor));
const verdictWord = (r) => String(r.verdict || (r.flags && r.flags.length ? 'flag' : 'clean')).toUpperCase();

const waitingList = (rs, at) => (rs ? rs.releases.map((r) => ({ version: r.version ?? null, ...waitingCheck(rs, r, at) })).filter((x) => x.check) : []);
// One line from the tick record: the last tick, how long it took, what it did; and the unfinished one, if there is one.
export function tickLine(t) {
  if (!t || !t.startedAt) return null;
  const dur = t.endedAt ? `${t.ms >= 10000 ? Math.round(t.ms / 1000) + ' s' : t.ms + ' ms'}, ${t.analyses} analys${t.analyses === 1 ? 'is' : 'es'}, ${t.did}` : 'not finished yet';
  const un = t.unfinished ? `; an earlier tick started ${t.unfinished.startedAt.slice(0, 16)}Z never finished` : '';
  return `last tick ${t.startedAt.slice(0, 16)}Z: ${dur}${un}`;
}
export function status(at = S.now(), { all = false, json = false, installed = null } = {}) {
  const rs = migrateRun(S.readJson(S.paths().run));
  // Read-only: an install the 10-minute job has not armed yet (tick is the only thing that arms).
  const inst = newestInstall(installed || S.readJson(join(claudeDir(), 'plugins', 'installed_plugins.json')));
  let pending = null;
  if (inst && !(rs && rs.releases.some((r) => r.T === inst.T))) pending = { version: inst.version, T: iso(inst.T), armBy: iso(Math.floor(Math.max(at, inst.T) / 600e3) * 600e3 + 600e3) }; const flag = S.readFlag(); const hold = S.readHold();
  const rows = rs ? checkRows(rs.baseAnchor) : [];
  const standing = S.readJson(S.paths().standing);
  if (json) return JSON.stringify({ run: rs, checks: rows.slice(-20), flag: S.flagIsOpen(flag) ? flag : null, dismissal: flag && flag.dismissal ? flag.dismissal : null, episodes: S.episodes(), outcomes: S.outcomeCounts(), episodesWithoutVerdict: S.episodes().filter((e) => !e.verdict).length, hold: hold && !hold.clearedAt && S.isOwnHold(hold) ? hold : null, ignoredHold: hold && !hold.clearedAt && !S.isOwnHold(hold) ? hold : null, standing: standing || null, pending, waiting: waitingList(rs, at), lastTick: S.readJson(S.paths().tick) }, null, 1);
  const lines = [];
  if (pending) lines.push(`release ${pending.version || '?'} installed ${pending.T}: not armed yet; the 10-minute job arms it by ${hhmm(Date.parse(pending.armBy))}`);
  if (!rs) lines.push('no watch armed (no tick has seen an install yet)');
  else {
    const lastRow = rows[rows.length - 1];
    if (lastRow && lastRow.baseline) lines.push(`chain base ${lastRow.baseline.from.slice(0, 16)}Z..${lastRow.baseline.to.slice(0, 16)}Z (7 d, ${lastRow.baseline.spawns} spawns)`);
    for (const r of rs.releases) {
      const nextI = r.due.findIndex((d, i) => !r.done.includes(i));
      const state = r.status === 'finished' ? 'closed' + (rs.everFlagged ? ', flags were raised' : ', clean')
        : r.status === 'insufficient-data' ? (rs.insufficientBecause === 'open-flag' ? 'closed without finishing: an unanswered flag was still open at the cap (the activity floors were reached)'
          : rs.insufficientBecause === 'not-clean' ? 'closed without finishing: the last check was not clean (the activity floors were reached)'
            : 'closed, insufficient data (the activity floors were not reached in time)')
          : r.status === 'waiting-chain' ? 'checks done, waiting for the newer release of its chain to finish'
            : nextI < 0 ? 'watching (all checks done, no clean verdict yet)' : `watching (check ${nextI + 1} of ${r.due.length} next at ${iso(r.due[nextI]).slice(0, 16)}Z)`;
      const w = waitingCheck(rs, r, at);
      lines.push(`release ${r.version || '?'} installed ${iso(r.T)}: ${state}${w ? ', ' + waitText(w) : ''}`);
    }
    for (const r of rows) {
      const s = r.sample || {}; const u = r.usage;
      const us = u ? `  usage ${f1(u.pctPerHour.since)} %/h (base ${f1(u.pctPerHour.base)}), ${(+u.pctWindow).toFixed(2)} % window` : '';
      lines.push(`  ${r.label || `+${CHECK_HOURS[r.check - 1] ?? '?'}h`}  ${hhmm(Date.parse(r.at))}  ${verdictWord(r).padEnd(12)} spawns ${s.spawns ?? '-'}  workers ${s.workers ?? '-'}  bash ${s.bash ?? '-'}${us}${r.late ? '  (late)' : ''}${Array.isArray(r.flags) && r.flags.some((x) => x && x.confirmed === false) ? `  unconfirmed: ${r.flags.filter((x) => x && x.confirmed === false).map((x) => x.name).join(', ')}` : ''}`);
      if (r.outages && Array.isArray(r.outages.intervals)) lines.push(`       ${outageText(r.outages)}`);
      if (r.unreadableWorkers && r.unreadableWorkers.n) lines.push(`       ${unreadableText(r.unreadableWorkers)}`);
      if (r.unreadLogs && r.unreadLogs.n) lines.push(`       ${unreadLogsText(r.unreadLogs)}`);
      if (r.spawnRowGap && r.spawnRowGap.since && r.spawnRowGap.base) lines.push(`       ${spawnGapText(r.spawnRowGap)}`);
      // A v1 check row carries `metrics` as the old analysis object, not the v2 metric rows: it has no rows to print.
      for (const x of (Array.isArray(r.metrics) ? r.metrics : []).filter((y) => all || y.status !== 'ok' || y.events > 0 || y.note)) lines.push(metricLine(x));
      for (const [v, b] of Object.entries(r.byVersion || {})) {
        const sig = (b.metrics || []).filter((y) => y.status === 'flag');
        lines.push(`     ${v}: ${String(b.verdict).toUpperCase()}${sig.length ? ' ' + sig.map((y) => `${y.name}=${f1(y.value)}`).join(', ') : ''}`);
      }
    }
  }
  if (S.flagIsOpen(flag)) {
    const a = flag.ack;
    const who = flag.ackedAt ? `answered ${flag.ackedAt}${a ? ` in session ${String(a.session || '').slice(0, 8)} (signal ${a.signal}, shown ${a.shownAt || '?'})` : ''}`
      : `unanswered${(() => { const d = Number(opt('release_watch_hold_minutes', 30)); const n = Date.parse(flag.notifiedAt); return d > 0 && n > 0 && S.holdableFlags(flag.flags).length ? `, hold at ${iso(n + d * 60e3)}` : ''; })()}`;
    lines.push(`flag open since ${flag.openedAt}, ${flag.notifiedAt ? `notified ${flag.notifiedAt}` : 'not yet shown'}, ${who}: ${S.resolveFlags(flag, S.readRows()).map((x) => `${x.name}=${x.value}${x.detail ? ' (' + x.detail + ')' : ''} [${flagPlace(x)}]${x.confirmed === false ? ' [unconfirmed: will not hold]' : ''}`).join('; ')}`);
  } else lines.push('no open flag');
  if (flag && flag.dismissal) {
    const d = flag.dismissal;
    lines.push(d.reopenedAt ? `dismissal of the flag opened ${flag.openedAt} was overturned ${d.reopenedAt} by the operator ("reopen flag")`
      : `flag DISMISSED ${d.at} by a lead (${d.cause}): ${d.reason}${d.duringHold ? ' [recorded during a hold: the hold stays until the operator says "clear hold"]' : ''}. To overturn it the operator says "reopen flag".`);
  }
  const eps = S.episodes();
  if (eps.length) {
    const n = (v) => eps.filter((e) => e.verdict && e.verdict.verdict === v).length;
    const none = eps.filter((e) => !e.verdict).length;
    for (const e of (all ? eps : eps.slice(-5))) lines.push(`  episode ${e.episode} ${e.version || '?'} ${e.flags.map((x) => `${x.name}=${x.value}`).join(', ') || '-'}: ${e.verdict ? `verdict ${e.verdict.verdict.toUpperCase()}${e.verdict.cause ? ` (${e.verdict.cause})` : ''} by ${e.verdict.by || '?'}` : 'NO VERDICT yet'}`);
    const o = S.outcomeCounts(eps);
    lines.push(`flags acted on ${o.acted} of ${o.flags} (${Math.round(o.actedShare * 100)}%): dismissed ${o.dismissed}, answered ${o.answered}, open ${o.open}`);
    lines.push(`episodes ${eps.length}: false ${n('false')}, real ${n('real')}, unknown ${n('unknown')}, without a verdict ${none}${none ? ' (a lead records one with: release-watch.mjs verdict --real|--false --cause "<text>")' : ''}`);
  }
  lines.push(hold && !hold.clearedAt ? (S.isOwnHold(hold) ? `HOLD since ${hold.since}: ${hold.reason}` : `ignored hold file not written by the release-watch check${hold.reason ? ': ' + hold.reason : ''}`) : 'hold: none');
  if (hold && !hold.clearedAt && S.isOwnHold(hold) && flag && flag.clearedBy === 'v2-migration') lines.push('the hold stays for the operator: its flag was closed as superseded by v2 evidence rules, and a hold is never lifted by the migration (run: release-watch.mjs clear)');
  const tl = tickLine(S.readJson(S.paths().tick)); if (tl) lines.push(tl);
  if (standing && standing.verdict) lines.push(`standing: ${standing.at || ''} ${standing.verdict} ${(standing.findings || []).map((x) => (typeof x === 'string' ? x : x.detail || x.name)).join('; ')}`.trim());
  return lines.join('\n');
}

// ---------- status: per-version data, short text, detail file (0.36.1) ----------
const stateWord = (r) => (r.status === 'finished' ? 'closed' : r.status === 'insufficient-data' ? 'insufficient-data' : r.status === 'waiting-chain' ? 'waiting-chain' : 'watching');
// 0.36.20: where a flag was found, from its resolved reading (S.resolveFlags): the release whose window it was found in (or that it cannot be placed), the check and window, and its own start.
const flagPlace = (x) => [x.release ? `${x.release}${x.releaseBasis === 'stored' ? ' (stored release, not checked against the chain)' : ''}` : 'release not known: the check covered several releases and stored no value per release', x.check || null, x.window ? `window ${x.window.from.slice(0, 16)}Z to ${x.window.to.slice(0, 16)}Z` : null, x.raisedAt ? `raised ${String(x.raisedAt).slice(0, 16)}Z` : null].filter(Boolean).join(', ');
const flagDetail = (x) => `${x.name}=${x.value}${x.detail ? ' (' + x.detail + ')' : ''} [${flagPlace(x)}]${x.confirmed === false ? ' [unconfirmed]' : ''}`;

// The contract a local service reads: { generatedAt, detailPath, versions: [{ version, installedAt, state, check: { n, of, nextAt }, hold, flags: [{ id, kind, detail, since, acknowledged }] }] }.
export function statusData(at = S.now(), { version = null, detailPath = null } = {}) {
  const rs = migrateRun(S.readJson(S.paths().run));
  const flag = S.readFlag(); const open = S.flagIsOpen(flag);
  // 0.36.20: each flag under the release whose window it was found in, with its own start (S.resolveFlags reads stored flags too, without rewriting the file); a flag that cannot be placed is listed apart.
  const resolved = open ? S.resolveFlags(flag, S.readRows()) : [];
  const hold = S.readHold(); const holding = !!(hold && !hold.clearedAt && S.isOwnHold(hold));
  const rels = rs ? rs.releases : [];
  let versions = rels.map((r, i) => {
    const nextI = r.due.findIndex((d, k) => !r.done.includes(k));
    const own = resolved.filter((x) => x.release === r.version);
    const mine = own.length > 0;
    return {
      version: r.version ?? null,
      installedAt: iso(r.T),
      state: stateWord(r),
      check: { n: nextI < 0 ? null : nextI + 1, of: r.due.length, nextAt: nextI < 0 ? null : iso(r.due[nextI]), ...(() => { const w = waitingCheck(rs, r, at); return w ? { waiting: { dueSince: w.dueSince, until: w.until, minutes: w.minutes } } : {}; })() },
      hold: mine && holding,
      flags: mine ? own.map((x) => ({ id: `${r.version ?? '?'}:${x.name}`, kind: x.name, detail: flagDetail(x), since: x.raisedAt ?? flag.openedAt, acknowledged: !!flag.ackedAt })) : [],
    };
  });
  if (version) versions = versions.filter((v) => v.version === version);
  // A flag whose release cannot be read from what was stored (a check that covered several releases and kept no value per release) is not put under one by guess.
  const unplaced = version ? [] : resolved.filter((x) => x.releaseBasis === 'unplaced').map((x) => ({ id: `?:${x.name}`, kind: x.name, detail: flagDetail(x), since: x.raisedAt ?? flag.openedAt, acknowledged: !!flag.ackedAt }));
  return { generatedAt: iso(at), detailPath, versions, ...(unplaced.length ? { unplaced } : {}) };
}

// One line per open flag, "<version>: <kind> <detail>", or "no open flags".
export function flagsOnlyText(data) {
  const l = [...data.versions.flatMap((v) => v.flags.map((f) => `${v.version ?? '?'}: ${f.kind} ${f.detail}`)), ...(data.unplaced || []).map((f) => `?: ${f.kind} ${f.detail}`)];
  return l.length ? l.join('\n') : 'no open flags';
}

// Short per-version summary. The old full text is `status --full`; it is also what the detail file holds.
export function summaryText(data) {
  const lines = data.versions.map((v) => {
    const c = v.check;
    const chk = c.n ? `check ${c.n} of ${c.of} next ${c.nextAt.slice(0, 16)}Z${c.waiting ? ', ' + waitText({ check: c.n, ...c.waiting }) : ''}` : `${c.of} checks done`;
    return `release ${v.version ?? '?'} installed ${v.installedAt.slice(0, 16)}Z: ${v.state}, ${chk}, ${v.flags.length ? `${v.flags.length} open flag${v.flags.length === 1 ? '' : 's'}` : 'no open flags'}${v.hold ? ', HOLD' : ''}`;
  });
  if (!lines.length) lines.push('no watch armed for this selection');
  for (const v of data.versions) for (const f of v.flags) lines.push(`  ${v.version ?? '?'}: ${f.kind} ${f.detail}${f.acknowledged ? ' [answered]' : ''}`);
  for (const f of data.unplaced || []) lines.push(`  ?: ${f.kind} ${f.detail}${f.acknowledged ? ' [answered]' : ''}`);
  return lines.join('\n');
}

// Writes the full text status (all metrics) to the state dir and returns its path ('' when the write fails).
export function writeStatusDetail(at) {
  try {
    const p = join(dirname(S.paths().run), 'release-watch-status.txt');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, status(at, { all: true }) + '\n');
    return p;
  } catch { return ''; }
}

function argOf(A, n) { const i = A.indexOf(n); return i >= 0 ? A[i + 1] : undefined; }

export function main(A = process.argv.slice(2)) {
  const cmd = A[0];
  try {
    if (cmd === 'tick') { const r = tick(); if (A.includes('--json')) console.log(JSON.stringify(r)); return 0; }
    if (cmd === 'status') {
      const at = S.now();
      // --full keeps the old output (tests and the hold-message flow read its lines); the detail path goes last.
      if (A.includes('--full')) { console.log(status(at, { all: A.includes('--all'), json: A.includes('--json') })); if (!A.includes('--json')) { const d = writeStatusDetail(at); if (d) console.log('detail: ' + d); } return 0; }
      const detail = writeStatusDetail(at);
      const data = statusData(at, { version: argOf(A, '--version') || null, detailPath: detail });
      if (A.includes('--json')) console.log(JSON.stringify(data, null, 1));
      else console.log((A.includes('--flags-only') ? flagsOnlyText(data) : summaryText(data) + (tickLine(S.readJson(S.paths().tick)) ? '\n' + tickLine(S.readJson(S.paths().tick)) : '')) + (detail ? '\ndetail: ' + detail : ''));
      return 0;
    }
    if (cmd === 'held') {
      // While held: the sessions recorded so far. After a lift nobody has claimed yet (the tick lifted it, say): the sessions still owed a message.
      const active = S.isHoldActive();
      const l = S.withLocalIds(active ? S.heldSessions() : S.owedSessions());
      console.log(A.includes('--json') ? JSON.stringify({ held: active, owed: !active && l.length > 0, sessions: l }, null, 1) : (!active && l.length ? 'hold cleared; these sessions are still owed a local message:\n' : '') + S.heldText(l));
      return 0;
    }
    if (cmd === 'clear') {
      const r = S.clear({ by: argOf(A, '--by') || 'operator' });
      const head = (r.flagCleared || r.holdCleared ? `cleared (flag ${r.flagCleared}, hold ${r.holdCleared})` : 'nothing to clear') + (r.ignoredRemoved ? `; ${S.IGNORED_HOLD_MESSAGE}` : '');
      console.log(A.includes('--json') ? JSON.stringify({ flagCleared: r.flagCleared, holdCleared: r.holdCleared, ignoredRemoved: r.ignoredRemoved, heldSessions: r.heldSessions }, null, 1) : r.holdCleared ? `${head}\n${S.heldText(r.heldSessions)}` : head);
      return 0;
    }
    // A lead that analysed an open flag and found it designed behaviour or a counting error dismisses it here (0.31.84). Never lifts a hold.
    if (cmd === 'dismiss') {
      const r = S.dismissFlag({ cause: argOf(A, '--cause'), reason: argOf(A, '--reason') });
      (r.ok ? console.log : console.error)(r.message);
      return r.ok ? 0 : 2;
    }
    if (cmd === 'verdict') {
      const real = A.includes('--real'); const fals = A.includes('--false');
      const r = real && fals ? { ok: false, message: 'refused: give --real or --false, not both.' } : S.recordVerdict({ verdict: real ? 'real' : fals ? 'false' : null, cause: argOf(A, '--cause') });
      (r.ok ? console.log : console.error)(r.message);
      return r.ok ? 0 : 2;
    }
    if (cmd === 'check') {
      const T = Date.parse(argOf(A, '--since')); if (!(T > 0)) { console.error('check needs --since <ISO>'); return 2; }
      const bf = argOf(A, '--base-from');
      const m = analyze({ T, baseFrom: bf ? Date.parse(bf) : undefined, days: Number(argOf(A, '--days')) || 7, sample: Number(argOf(A, '--sample')) || 500 });
      const e = evaluate(m);
      const verdict = e.verdict === 'flag' ? `FLAG ${e.flags.map((x) => x.name).join(', ')}` : e.verdict;
      console.log(JSON.stringify({ ...m, verdict, flags: e.flags, metrics: e.metrics }, null, 1)); return 0;
    }
    console.error('usage: release-watch.mjs tick | status [--version X] [--flags-only] [--json] [--full [--all]] | clear [--by <who>] [--json] | held [--json] | dismiss --cause designed|miscount --reason "<evidence>" | verdict --real|--false --cause "<text>" | check --since <ISO> [--base-from <ISO>] [--days N] [--sample N]');
    return 2;
  } catch (e) { console.error(String(e && e.message || e)); return cmd === 'tick' ? 0 : 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
