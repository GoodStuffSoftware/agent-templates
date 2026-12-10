// Guard (b) — polling wakes (cache-advisor deliverable 7).
//
// Doctrine: "One completion wait, never per-item wakes." When harness-tracked
// background work (a backgrounded Agent/Bash/PowerShell call, or a Monitor
// stream) finishes, the harness re-invokes the caller automatically — a
// short-interval ScheduleWakeup or a re-armed Monitor watching the same thing
// is a poll loop paying a full context re-read on every tick for no new work.
//
// "No new work" is defined from fields the harness itself already writes,
// not guessed from transcript shape:
//   - ScheduleWakeup carries `noop` — the caller's own "nothing changed"
//     signal (see the tool's live schema: true = nothing to report, false =
//     something worth keeping). A run of consecutive `noop:true` ticks IS a
//     run of wakes that produced no new work, by the harness's own account.
//   - Monitor carries no such field, so a comparable signal is built here:
//     re-arming Monitor with the SAME `description` back to back is, by
//     definition, watching the same thing again rather than something new —
//     Monitor's own docs distinguish a genuine recurring-event stream from
//     re-arming as a substitute for a single completion wait.
//
// This module is pure (no process.exit; the only reads are the few files ghRepoIdentity() looks at) so it is unit-testable
// without spawning a child process; hooks/poll-guard.mjs is the thin
// PreToolUse wrapper that feeds it real stdin + a transcript tail.

import { followEndsOnItsOwn } from './follow-wait.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

export const POLL_TOOLS = ['ScheduleWakeup', 'Monitor'];

// Background launches that make harness-tracked work "in flight" — see
// hasInFlightLaunch() below. Named directly in the fix brief: "a background
// Agent/subagent or a background Bash/Monitor task". PowerShell is included
// alongside Bash (same run_in_background mechanism, same tool shape); it is
// not named in the brief but excluding it would be an arbitrary gap.
export const LAUNCH_TOOLS = ['Agent', 'Bash', 'PowerShell'];

// Below this cadence a ScheduleWakeup reads as a poll rather than a long
// fallback heartbeat — the tool's own guidance is 1200s+ for a fallback
// while something else (Monitor, a task notification) is the primary wake
// signal; 600s gives room under that without flagging a deliberate short
// wait for fast-changing external state (the tool's own CI-run example is a
// single ~480s check, not a repeated one).
export const DEFAULT_SHORT_DELAY_S = 600;
// Consecutive PRIOR no-op wakes that trip the hint on the next short-delay
// ScheduleWakeup call (so the 3rd such call in a row is the one that hints).
export const DEFAULT_NOOP_STREAK = 2;
// Consecutive PRIOR Monitor arms of the identical description that trip the
// hint on the next one.
export const DEFAULT_MONITOR_REARM_STREAK = 2;
// A Monitor arm's own timeout_ms at or below this reads as a short-interval
// watch in its own right (see gatedMonitorStreak) — same cadence line as
// ScheduleWakeup's DEFAULT_SHORT_DELAY_S, in milliseconds.
export const DEFAULT_MONITOR_SHORT_TIMEOUT_MS = 600000;
// Bytes of transcript tail read for prior-call history — bounded and cheap,
// per the brief ("a tail read / mtime", never a full parse).
export const TAIL_BYTES = 131072;

// Prior tool_use calls of `toolName`, oldest first, from an array of already
// -parsed assistant records (e.g. from hooks/lib/context.mjs's tailRecords).
// Never throws on a malformed record.
export function priorCallsOf(records, toolName) {
  const out = [];
  if (!Array.isArray(records)) return out;
  for (const rec of records) {
    if (!rec || rec.type !== 'assistant') continue;
    const content = rec.message && rec.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'tool_use' && block.name === toolName) {
        out.push({ input: block.input || {}, ts: rec.timestamp || null });
      }
    }
  }
  return out;
}

// Trailing run of `noop:true` calls at the END of a ScheduleWakeup history,
// counted backward from the most recent prior call. A `stop:true` call is
// not a wake (it ends the loop) and breaks the streak without counting.
export function trailingNoopStreak(calls) {
  let streak = 0;
  if (!Array.isArray(calls)) return streak;
  for (let i = calls.length - 1; i >= 0; i--) {
    const inp = calls[i].input || {};
    if (inp.stop === true) break;
    if (inp.noop === true) { streak += 1; continue; }
    break;
  }
  return streak;
}

// Trailing run of PRIOR Monitor calls whose `description` (trimmed,
// case-folded) matches the one about to fire.
export function trailingSameDescriptionStreak(calls, description) {
  const norm = String(description || '').trim().toLowerCase();
  let streak = 0;
  if (!norm || !Array.isArray(calls)) return streak;
  for (let i = calls.length - 1; i >= 0; i--) {
    const d = String((calls[i].input || {}).description || '').trim().toLowerCase();
    if (d === norm) { streak += 1; continue; }
    break;
  }
  return streak;
}

// A harness-injected completion record for a backgrounded Agent — verified
// shape (scripts/lib/transcripts.mjs's origin.kind === 'task-notification';
// tests/standing-rules.test.mjs, tests/transcripts-fix.test.mjs):
// `type:"user"`, `isMeta:true`, a top-level `origin:{kind:"task-notification"}`
// when the reader has already classified it, and/or raw text content
// `<task-notification><summary>Agent "NAME" completed</summary></task-notification>`
// — a hook's own tail read gets the RAW record, which may carry the text
// but not the reader's derived `origin`, so both are checked.
function flattenText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
}
function isTaskNotification(rec) {
  if (!rec || rec.type !== 'user') return false;
  if (rec.origin && rec.origin.kind === 'task-notification') return true;
  if (rec.isMeta !== true) return false;
  return /<task-notification>/i.test(flattenText(rec.message && rec.message.content));
}
// The completed agent's NAME, quoted in the notification's own text (the
// verified format above) — matched against a background Agent launch's own
// `name` input (every backgrounded Agent carries one: spawn-guard's
// namegate, 0.29.9). Null when the text does not carry this shape (a Bash/
// PowerShell/Monitor completion, or an Agent launch with no name).
function completedAgentName(rec) {
  const text = flattenText(rec.message && rec.message.content);
  const m = /<task-notification>[\s\S]*?Agent\s+"([^"]+)"\s+completed/i.exec(text);
  return m ? m[1] : null;
}

// FIX (review finding 1, sharpened per main's follow-up): a short-delay
// noop streak alone cannot tell "polling harness-tracked work the harness
// will notify on anyway" (banned) apart from "polling external state the
// harness cannot track" (sanctioned — a CI run, a deploy, a merge gate:
// ScheduleWakeup's own doc names this exception). The corroborating signal
// the review asked for: a background launch — an Agent (subagent) or
// Bash/PowerShell call with run_in_background:true, or a Monitor watch
// armed — that is STILL OUTSTANDING, not merely one that happened at some
// point in the tail. "In flight" means launched AND not yet completed: a
// launch whose own completion notification already appears later in the
// tail is resolved and must not keep the hint alive.
//
// Pairing:
//   - Agent: by NAME against a completion's quoted name (see
//     completedAgentName above) — the one case with a verified, structured
//     id to pair on.
//   - Bash/PowerShell, and an Agent launch with no name (should not happen
//     post-namegate, kept as a defensive fallback): no verified per-launch
//     id is available cheaply, so these are paired FIFO, by ORDER ONLY,
//     against any task-notification that did not already resolve a named
//     launch. Known limitation, accepted: an unrelated anonymous
//     notification can resolve the wrong anonymous launch when several are
//     outstanding at once; it cannot manufacture a resolution that was
//     never there, so a truly still-outstanding launch is never hidden by
//     one that only LOOKS similar.
//   - Monitor: unconditional (no completion signal is tracked for it here;
//     its OWN re-arm cadence is what evaluate()'s Monitor branch gates).
export function hasInFlightLaunch(records) {
  if (!Array.isArray(records)) return false;
  const unresolvedNamed = new Map();
  let unresolvedAnon = 0;
  for (const rec of records) {
    if (isTaskNotification(rec)) {
      const name = completedAgentName(rec);
      if (name && (unresolvedNamed.get(name) || 0) > 0) {
        unresolvedNamed.set(name, unresolvedNamed.get(name) - 1);
      } else if (unresolvedAnon > 0) {
        unresolvedAnon -= 1;
      }
      continue;
    }
    if (!rec || rec.type !== 'assistant') continue;
    const content = rec.message && rec.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || block.type !== 'tool_use') continue;
      const inp = block.input || {};
      if (block.name === 'Monitor') return true;
      if (LAUNCH_TOOLS.includes(block.name) && inp.run_in_background === true) {
        if (block.name === 'Agent' && typeof inp.name === 'string' && inp.name) {
          unresolvedNamed.set(inp.name, (unresolvedNamed.get(inp.name) || 0) + 1);
        } else {
          unresolvedAnon += 1;
        }
      }
    }
  }
  if (unresolvedAnon > 0) return true;
  for (const n of unresolvedNamed.values()) if (n > 0) return true;
  return false;
}

// FIX (review finding 2): trailingSameDescriptionStreak (unchanged, still
// unit-tested on its own for pure description matching) counts a CANDIDATE
// streak; this walks that same trailing slice backward once more and stops
// counting the moment a re-arm reads as a natural, non-poll expiry —
// Monitor's own doc prescribes exactly that pattern for a long watch ("set
// timeout_ms to the maximum and re-arm on each expiry"). A rearm counts
// toward the streak when EITHER is true (the brief's own "or"):
//   - it happened before the PRIOR arm's own timeout_ms could have expired
//     (elapsed < timeout_ms) — a demonstrably early re-arm, i.e. an actual
//     short-interval poll; or
//   - the prior arm's timeout_ms was itself short (<= shortTimeoutMs) — a
//     short watch by construction, whatever the measured gap.
// `sameDescCalls` must already be the trailing same-description slice, in
// file order (oldest first) — trailingSameDescriptionStreak's own count,
// sliced from the full prior-calls list. `nowTs` is the epoch ms of the
// call about to fire (the live hook: effectively now; the report: the
// historical call's own timestamp — see scripts/lib/poll-guard-report.mjs).
// A missing/unparseable timestamp or timeout_ms on a given arm, with no
// short-timeout evidence either, fails OPEN: the gap cannot be shown to be
// either short or early, so it stops the count rather than assuming it.
export function gatedMonitorStreak(sameDescCalls, nowTs, { shortTimeoutMs = DEFAULT_MONITOR_SHORT_TIMEOUT_MS } = {}) {
  let streak = 0;
  if (!Array.isArray(sameDescCalls)) return streak;
  let afterTs = Number.isFinite(nowTs) ? nowTs : null;
  for (let i = sameDescCalls.length - 1; i >= 0; i--) {
    const inp = sameDescCalls[i].input || {};
    const prevTimeoutMs = Number(inp.timeout_ms);
    const timeoutKnown = Number.isFinite(prevTimeoutMs) && prevTimeoutMs > 0;
    const shortWatch = timeoutKnown && prevTimeoutMs <= shortTimeoutMs;
    const thisTs = Date.parse(sameDescCalls[i].ts || '');
    const rearmedEarly = timeoutKnown && afterTs != null && Number.isFinite(thisTs) &&
      (afterTs - thisTs) < prevTimeoutMs;
    if (!(shortWatch || rearmedEarly)) break;
    streak += 1;
    if (Number.isFinite(thisTs)) afterTs = thisTs;
  }
  return streak;
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

// Evaluate whether the about-to-fire ScheduleWakeup/Monitor call is a
// polling-wake episode. `records` is the CALLER's own prior transcript
// records (this call is not in it yet — PreToolUse fires before the tool
// runs). Returns null (never hint) or { streak, hint, kind }.
export function evaluate({ toolName, input, records, opts = {} }) {
  const inp = input || {};
  if (toolName === 'ScheduleWakeup') {
    if (inp.stop === true) return null; // ending the loop is never a poll
    const shortDelayS = opts.shortDelaySeconds ?? DEFAULT_SHORT_DELAY_S;
    const noopStreak = opts.noopStreak ?? DEFAULT_NOOP_STREAK;
    const delay = Number(inp.delaySeconds);
    if (!Number.isFinite(delay) || delay > shortDelayS) return null;
    const calls = priorCallsOf(records, 'ScheduleWakeup');
    const streak = trailingNoopStreak(calls);
    if (streak < noopStreak) return null;
    // FIX (review finding 1): no corroborating in-flight harness launch ->
    // this reads as external-state polling (sanctioned), not a banned poll
    // of work the harness would notify on anyway. No hint, whatever the
    // delay or streak length.
    if (!hasInFlightLaunch(records)) return null;
    return {
      kind: 'schedule-wakeup-noop-streak',
      streak,
      delaySeconds: delay,
      hint: `${streak} consecutive no-op wakes at a ${delay}s cadence with nothing to report. One completion ` +
        'wait, never per-item wakes: harness-tracked background work notifies you automatically when it ' +
        'finishes — arm one long fallback (1200s+) instead of polling.',
    };
  }
  if (toolName === 'Monitor') {
    const rearmStreak = opts.monitorRearmStreak ?? DEFAULT_MONITOR_REARM_STREAK;
    const shortTimeoutMs = opts.monitorShortTimeoutMs ?? DEFAULT_MONITOR_SHORT_TIMEOUT_MS;
    const calls = priorCallsOf(records, 'Monitor');
    const rawStreak = trailingSameDescriptionStreak(calls, inp.description);
    const sameDescCalls = rawStreak ? calls.slice(calls.length - rawStreak) : [];
    const nowTs = Number.isFinite(opts.now) ? opts.now : Date.now();
    const streak = gatedMonitorStreak(sameDescCalls, nowTs, { shortTimeoutMs });
    if (streak < rearmStreak) return null;
    return {
      kind: 'monitor-rearm-streak',
      streak,
      description: inp.description || null,
      hint: `Re-arming Monitor on "${inp.description || ''}" for the ${ordinal(streak + 1)} time in a row. One ` +
        'completion wait, never per-item wakes: if this is waiting on harness-tracked background work rather ' +
        'than a genuinely new event stream, one long-lived watch (or the background task\'s own completion ' +
        'notification) replaces the re-arms.',
    };
  }
  return null;
}

// --- Worker one-wait rule ------------------------------------------------------
//
// Workers get the lead's one-wait rule: one blocking call or one background
// command with a single completion check, never a sleep, poll or watch loop.
// workerWaitPattern() is a conservative, fail-open regex read of ONE Bash or
// PowerShell command string; it returns { kind } or null and never throws.
// Kinds: 'loop' (while/until body that sleeps or polls), 'gh-check' (a gh
// status read), 'sleep' (a sleep of 5 s or more, or `watch`), 'follow' (a tail -f style follow that ends on its own).

// Quoted strings are removed first so `echo "sleep 5"` never matches. Two exceptions: the quoted
// body of a shell wrapper (`bash -c '...'`, `powershell -Command "..."`, an ssh remote command)
// is a command and is scanned too; heredoc bodies are file text and are dropped.
function stripQuoted(s) {
  return s.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*'/g, '""');
}
function stripHeredocs(s) {
  return s.replace(/(<<-?[ \t]*(["']?)([A-Za-z_]\w*)\2[^\n]*)\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g, '$1');
}
const Q = String.raw`("[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')`;
const WRAPPER_RES = [
  new RegExp(String.raw`\b(?:bash|sh|zsh|dash)(?:\.exe)?\s+(?:-\w+\s+)*?-\w*c\s+` + Q, 'gi'),
  new RegExp(String.raw`\b(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+\s+)*?-(?:c|command)\s+` + Q, 'gi'),
  new RegExp(String.raw`\bssh\s+(?:-\S+\s+(?:[^\s'"-]\S*\s+)?)*?[^\s-]\S*\s+` + Q, 'gi'),
];
// Command text with heredoc bodies and quoted strings removed, plus the (recursively reduced)
// bodies of any shell wrappers appended as extra lines.
function scanText(raw, depth = 0) {
  const noDoc = stripHeredocs(raw);
  const parts = [stripQuoted(noDoc)];
  if (depth < 3) {
    for (const re of WRAPPER_RES) {
      for (const m of noDoc.matchAll(re)) {
        parts.push(scanText(m[1].slice(1, -1).replace(/\\(["\\])/g, '$1'), depth + 1));
      }
    }
  }
  return parts.join('\n');
}
const CMD_POS = String.raw`(?:^|[;&|(\n{])\s*`;
const SLEEP_RE = new RegExp(`${CMD_POS}(?:sleep\\s+(\\d+(?:\\.\\d+)?)([smhd])?(?![\\w.])|start-sleep\\s+(?:-s(?:econds)?\\s+)?(\\d+(?:\\.\\d+)?)|watch\\s)`, 'i');
const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 };
const LOOP_RE = new RegExp(`${CMD_POS}(?:while|until)\\b([\\s\\S]*?)\\bdo\\b([\\s\\S]*)`, 'i');
const LOOP_BODY_RE = /\b(?:sleep|start-sleep|gh|curl)\b|(?:^|[;&|\s])(?:test|\[)\s/i;
const READ_LOOP_RE = /^\s*(?:IFS=\S*\s+)?read\b/;
const SLEEP_WORD_RE = /\b(?:sleep|start-sleep)\b/i;
const GH_CHECK_RES = [
  /\bgh\s+pr\s+checks\b/i,
  /\bgh\s+run\s+watch\b/i,
  /\bgh\s+run\s+view\b[^\n;&|]*--exit-status/i,
  /\bgh\s+pr\s+view\b[^\n;&|]*statusCheckRollup/i,
  /\bgh\s+api\b[^\n;&|]*\/(?:check-runs|status)\b/i,
];

export function workerWaitPattern(command, { background = false } = {}) {
  try {
    if (background === true) return null; // a background wait is the sanctioned one-wait
    const raw = String(command || '');
    if (!raw || /pr-wait\.mjs/.test(raw)) return null;
    const s = scanText(raw);
    const loop = LOOP_RE.exec(s);
    if (loop) {
      // `while read ...; do ...; done < file` is a batch loop: a wait only if it sleeps or polls a status.
      const wait = READ_LOOP_RE.test(loop[1])
        ? SLEEP_WORD_RE.test(loop[2]) || GH_CHECK_RES.some((re) => re.test(loop[2]))
        : LOOP_BODY_RE.test(loop[2]);
      if (wait) return { kind: 'loop' };
    }
    if (GH_CHECK_RES.some((re) => re.test(s))) return { kind: 'gh-check' };
    const sl = SLEEP_RE.exec(s);
    if (sl) {
      if (sl[1] !== undefined) {
        if (Number(sl[1]) * UNIT_SECONDS[(sl[2] || 's').toLowerCase()] >= 5) return { kind: 'sleep' };
      } else if (sl[3] === undefined || Number(sl[3]) >= 5) return { kind: 'sleep' };
    }
    // 0.36.11: a foreground follow that ends on its own (tail -f x | grep -m1 DONE) is a wait too; hooks/lib/follow-wait.mjs refuses the ones that never end.
    // After the sleep test, so a mixed `sleep 60; tail -f x | grep -m1 y` keeps the kind it had on 0.36.10.
    if (followEndsOnItsOwn(raw)) return { kind: 'follow' };
    return null;
  } catch {
    return null;
  }
}

// The sanctioned wait, named in both the hint and the deny: one run_in_background command that
// notifies on finish. pr-wait.mjs covers a PR (or, with --run, a run id or branch), main-branch runs
// included. 0.36.16: it never advertises `gh run watch` (3 s polls, see the gh watch guard below).
function sanctionedWait(pluginRoot) {
  const root = String(pluginRoot || '<plugin>').replace(/\\/g, '/').replace(/\/+$/, '');
  return 'Run the wait as ONE command with run_in_background (it notifies when it finishes), then wait for ' +
    'that completion notice: for a PR, a branch or a CI run (a main-branch run too), node "' + root + '/scripts/pr-wait.mjs" <pr|branch> ' +
    '(or --run <run-id|branch>).';
}

// --- gh watch guard (0.36.16) -------------------------------------------------------------------------------------------
//
// On 2026-12-10 one worker ran 13 parallel `gh run watch <id>` on one run. Each polls every 3 s with 2+ REST calls per poll, and
// together they emptied the account's 5,000/hour REST limit. Two measures, both fail-open:
//   1. Dedupe: while a fresh claim exists for the same repo and run (or PR), a second watch from ANY caller, in ANY session, is
//      refused; so is a command that holds two watches on one key (`gh run watch 5 & gh run watch 5`, or a loop that backgrounds
//      one). The claim is a stamp keyed gh-watch-<repo>-<run|pr>-<id> (hooks/poll-guard.mjs writes and checks it). Its TTL is the
//      time the call can live: a background call keeps its `timeout N` (else 10 minutes); a foreground call dies at the tool
//      timeout (default 2 minutes), so its claim ends with it.
//   2. Interval floor: a watch that passes gets `--interval 30` (hooks/bash-tail.mjs, silently, through updatedInput).
// This part is the pure read of a command: what it watches, the claim key and TTL, the rewritten command, the deny text.

export const GH_WATCH_DEFAULT_TTL_MS = 10 * 60 * 1000;
export const GH_WATCH_MAX_TTL_MS = 6 * 60 * 60 * 1000; // a typo'd `timeout 999999` must not park a claim for days
export const GH_WATCH_MIN_INTERVAL_S = 30;
export const GH_WATCH_FOREGROUND_TIMEOUT_MS = 120 * 1000; // the Bash tool's default timeout
export const GH_WATCH_FOREGROUND_MARGIN_MS = 10 * 1000;
// The cheap test before any parse or file read: does the command mention gh at all (`gh`, `gh.exe`, a path ending in either).
export const GH_PREFILTER = /gh(?:\.exe)?\s/i;

// off | deny, from option gh_watch_guard (a plugin option of false or "off" reads as off).
export function ghWatchMode(v) {
  const s = String(v ?? 'deny').trim().toLowerCase();
  return s === 'off' || s === 'false' || s === '0' || s === 'no' || s === 'disabled' || s === 'none' ? 'off' : 'deny';
}

// A gh invocation that watches: `gh`, `gh.exe` or a path to either, optional global -R/--repo flags, then `run watch` or `pr checks`.
// head = everything up to the end of the subcommand (the interval flag is inserted there), args = the rest up to a command separator.
const GH_WATCH_RE = /(?<![\w.-])(?<head>(?:[^\s;&|()"'`=]*[/\\])?gh(?:\.exe)?(?<glob>(?:\s+(?:-R|--repo)(?:=|\s+)[^\s;&|()]+)*)\s+(?<sub>run\s+watch|pr\s+checks))\b(?<args>[^\n;&|)]*)/gi;
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '-i', '--interval', '--json', '-q', '--jq', '-t', '--template']);
const GH_URL_RE = /github\.com\/([^/\s]+\/[^/\s]+)\/(?:pull|actions\/runs)\/(\d+)/i;
const unquote = (t) => t.replace(/^["']+|["']+$/g, '');

// One match's arguments: { watch, repo, id, idless, interval } (interval: null = no flag, NaN = a value this cannot read; idless: the
// command names no run or PR at all, as opposed to naming one this cannot read, like $RUN_ID).
function parseGhArgs(sub, argText, globRepo = null) {
  const toks = argText.split(/\s+/).filter(Boolean);
  let watch = /^run/i.test(sub);
  let repo = globRepo; let id = null; let interval = null; let sawId = false;
  for (let i = 0; i < toks.length; i++) {
    const t = unquote(toks[i]);
    if (/^(?:\d*>|&>|<|#)/.test(t)) break; // a redirect or comment ends the arguments
    if (t.startsWith('-')) {
      let name = t; let val = null;
      const eq = t.indexOf('=');
      if (t.startsWith('--') && eq > 0) { name = t.slice(0, eq); val = t.slice(eq + 1); } else if (!t.startsWith('--') && t.length > 2 && GH_VALUE_FLAGS.has(t.slice(0, 2))) { name = t.slice(0, 2); val = t.slice(2).replace(/^=/, ''); }
      if (GH_VALUE_FLAGS.has(name) && val === null) val = unquote(toks[++i] ?? '');
      else if (val !== null) val = unquote(val);
      if (name === '-w' || name === '--watch') { if (val === null || val === 'true') watch = true; } else if (name === '-R' || name === '--repo') repo = val || null;
      else if (name === '-i' || name === '--interval') interval = val !== null && /^\d+(?:\.\d+)?$/.test(val) ? Number(val) : NaN;
    } else if (!sawId) {
      sawId = true;
      const u = GH_URL_RE.exec(t);
      if (u) { repo = repo || u[1]; id = u[2]; } else id = t;
    }
  }
  if (id !== null && /[$`(]/.test(id)) id = null; // a shell variable or substitution: the id is not known here
  return { watch, repo, id, idless: !sawId, interval };
}

// The body ranges [from, to) of the for / while / until loops in scanned text (nesting counted).
function loopBodies(s) {
  const out = [];
  const stack = [];
  for (const m of s.matchAll(/\b(for|while|until|do|done)\b/g)) {
    if (m[1] === 'do') { const top = stack[stack.length - 1]; if (top && top.from === null) top.from = m.index + 2; } else if (m[1] === 'done') {
      const top = stack.pop();
      if (top && top.from !== null) out.push([top.from, m.index]);
    } else stack.push({ from: null });
  }
  return out;
}

// Is the command that starts at `at` in scanned text put in the background (a trailing single `&`; `&&`, `&>` and `2>&1` are not)?
function startsInBackground(s, at) {
  const rest = s.slice(at).replace(/&>|\d*>&\d*|\d*<&\d*/g, ' ');
  const stop = /&&|\|\||[\n;|)]|\bdone\b|&/.exec(rest);
  return !!stop && stop[0] === '&';
}

// The gh watches in a command, in order: [{ sub, repo, id, idless, interval, fanout, ... }]. Empty for anything else, and for
// `echo "gh run watch 1"` (quoted text is not a command; scanText strips it, wrapper bodies stay). `edit` is the
// match's place in the raw command, present only when raw and scanned text agree on the matches (a rewrite needs it).
// `fanout`: the watch sits in a loop body and is backgrounded there, so one watch in the text is many at run time.
// A command that also runs pr-wait.mjs is read like any other: only a command with no gh watch in it has nothing to find.
export function ghWatchTargets(command) {
  try {
    const raw = String(command || '');
    if (!GH_PREFILTER.test(raw) || !/(?:run\s+watch|pr\s+checks)/i.test(raw)) return [];
    const s = scanText(raw);
    const scanned = [...s.matchAll(GH_WATCH_RE)];
    if (!scanned.length) return [];
    const rawMs = [...raw.matchAll(GH_WATCH_RE)];
    const aligned = rawMs.length === scanned.length;
    const bodies = loopBodies(s);
    const out = [];
    for (let i = 0; i < scanned.length; i++) {
      const m = aligned ? rawMs[i] : scanned[i];
      const sm = scanned[i];
      const g = m.groups;
      const gr = /(?:-R|--repo)(?:=|\s+)([^\s;&|()]+)/i.exec(g.glob || '');
      const a = parseGhArgs(g.sub.replace(/\s+/g, ' ').split(' ')[0], g.args, gr ? unquote(gr[1]) : null);
      if (!a.watch) continue;
      const fanout = bodies.some(([from, to]) => sm.index >= from && sm.index < to) && startsInBackground(s, sm.index);
      out.push({
        sub: /^run/i.test(g.sub) ? 'run' : 'pr', ...a, fanout,
        ...(aligned ? { edit: { headEnd: m.index + g.head.length, argStart: m.index + m[0].length - g.args.length, args: g.args } } : {}),
      });
    }
    return out;
  } catch { return []; }
}

// The command's `timeout N[smhd]` in ms, or null.
function timeoutMsOf(command) {
  try {
    const s = scanText(String(command || ''));
    const m = /(?:^|[;&|(\s])timeout\s+((?:(?:-k|-s|--kill-after|--signal)\s+\S+\s+|-[^\s]+\s+)*)(\d+(?:\.\d+)?)([smhd]?)(?=\s)/i.exec(s);
    if (m) {
      const ms = Number(m[2]) * UNIT_SECONDS[(m[3] || 's').toLowerCase()] * 1000;
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  } catch { /* none */ }
  return null;
}

// How long a claim lives: as long as the call can. A background call keeps its `timeout N`, else 10 minutes (capped at 6 hours).
// A foreground call is killed at the tool timeout (toolTimeoutMs, default 2 minutes; a `timeout N` below it ends it sooner), so its
// claim ends with it plus a small margin: a re-watch after a failed or finished foreground watch must not meet a claim nobody holds.
// With no options the read is the background one.
export function ghWatchTtlMs(command, { background = true, toolTimeoutMs = null } = {}) {
  const n = timeoutMsOf(command);
  if (background) return n ? Math.min(n, GH_WATCH_MAX_TTL_MS) : GH_WATCH_DEFAULT_TTL_MS;
  const tool = Number.isFinite(Number(toolTimeoutMs)) && Number(toolTimeoutMs) > 0 ? Number(toolTimeoutMs) : GH_WATCH_FOREGROUND_TIMEOUT_MS;
  return Math.min((n ? Math.min(n, tool) : tool) + GH_WATCH_FOREGROUND_MARGIN_MS, GH_WATCH_MAX_TTL_MS);
}

// The git dir that holds HEAD for the checkout around cwd, and the checkout's main directory, from the files alone (no git process).
// A worktree's `.git` is a file that points at its own gitdir (HEAD is there); the repo's main checkout is the part before /.git/worktrees/.
function gitPlace(cwd) {
  let dir = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  for (let i = 0; dir && i < 40; i++) {
    const g = dir + '/.git';
    if (existsSync(g)) {
      if (!statSync(g).isFile()) return { main: dir, gitDir: g };
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(g, 'utf8'));
      if (!m) return null;
      const gitDir = resolve(dir, m[1].trim()).replace(/\\/g, '/');
      const parts = gitDir.split('/.git/worktrees/');
      return { main: parts.length > 1 ? parts[0] : dir, gitDir };
    }
    const up = dir.replace(/\/[^/]*$/, '');
    if (up === dir) break;
    dir = up;
  }
  return null;
}

// The repo a watch without -R belongs to: the main checkout of the git repo around cwd (a worktree reads as its main
// checkout), as a short key part. Best effort; '_' when nothing is found.
export function ghRepoIdentity(cwd) {
  try {
    const g = gitPlace(cwd);
    if (g) return g.main.split('/').filter(Boolean).pop() + '-' + createHash('sha1').update(g.main.toLowerCase()).digest('hex').slice(0, 8);
  } catch { /* '_' */ }
  return '_';
}

// The branch checked out around cwd, read from HEAD in the git dir (a worktree's own gitdir for a worktree). null when it cannot be
// resolved: no repo, a detached HEAD, an unreadable file.
export function ghBranch(cwd) {
  try {
    const g = gitPlace(cwd);
    if (!g) return null;
    const m = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(readFileSync(join(g.gitDir, 'HEAD'), 'utf8'));
    return m ? m[1] : null;
  } catch { return null; }
}

// The claim key for one target: gh-watch-<repo>-<run|pr>-<id>, so a PR number and a run id never share a key. null when there is no
// key (no dedupe then):
//   - `gh pr checks --watch` with no number watches the PR of the current branch: the id part is a hash of the branch, read from
//     HEAD. No branch (detached, no repo, unreadable) = no key = no claim.
//   - `gh run watch $RUN_ID` (or `$(...)`) stays unkeyed on purpose: the id is only known at run time, and keying on the text would
//     make every such watch in a repo collide. It gets the interval floor only. A bare `gh run watch` prompts for a run: unkeyed too.
export function ghWatchKey(target, cwd) {
  if (!target) return null;
  let idPart = null;
  if (target.id) idPart = String(target.id).toLowerCase();
  else if (target.sub === 'pr' && target.idless) {
    const b = ghBranch(cwd);
    if (b) idPart = 'branch-' + createHash('sha1').update(b).digest('hex').slice(0, 12);
  }
  if (!idPart) return null;
  const repo = target.repo ? String(target.repo).toLowerCase() : ghRepoIdentity(cwd);
  return 'gh-watch-' + repo + '-' + (target.sub === 'run' ? 'run' : 'pr') + '-' + idPart;
}

// A claim is fresh while now is inside [t, t + ttl). A stamp that is not a claim reads as stale.
export function ghWatchFresh(stamp, nowMs) {
  if (!stamp || !Number.isFinite(stamp.t) || !Number.isFinite(stamp.ttl)) return false;
  const age = nowMs - stamp.t;
  return age > -60000 && age < stamp.ttl;
}

// The command with the interval floor applied to each watch: no --interval gets `--interval 30` right after the subcommand, one
// under 30 is raised to 30; 30 and up (-i 60), and a value this cannot read, stay. null when nothing changes.
export function ghWatchIntervalRewrite(command, targets = ghWatchTargets(command)) {
  try {
    let out = String(command);
    let changed = false;
    for (const t of [...targets].reverse()) {
      if (!t.edit) continue;
      if (t.interval === null) {
        out = out.slice(0, t.edit.headEnd) + ' --interval ' + GH_WATCH_MIN_INTERVAL_S + out.slice(t.edit.headEnd);
        changed = true;
      } else if (Number.isFinite(t.interval) && t.interval < GH_WATCH_MIN_INTERVAL_S) {
        const args = t.edit.args.replace(/((?:^|\s)(?:--interval(?:=|\s+)|-i(?:=|\s*)))(["']?)(\d+(?:\.\d+)?)\2/, (_, a, q) => a + q + GH_WATCH_MIN_INTERVAL_S + q);
        if (args === t.edit.args) continue;
        out = out.slice(0, t.edit.argStart) + args + out.slice(t.edit.argStart + t.edit.args.length);
        changed = true;
      }
    }
    return changed ? out : null;
  } catch { return null; }
}

// What a refusal tells the caller to do instead: one pr-wait in the background. Plain words; names pr-wait, never a gh watch.
function ghWatchInstead(pluginRoot, target) {
  const root = String(pluginRoot || '<plugin>').replace(/\\/g, '/').replace(/\/+$/, '');
  const run = target.sub === 'run';
  const repo = target.repo ? ' --repo ' + target.repo : '';
  return 'node "' + root + '/scripts/pr-wait.mjs" ' + (run ? '--run ' : '') + (target.id || '<pr|branch>') + repo;
}
const GH_WATCH_WHY = 'each one polls GitHub every 3 seconds, and parallel watchers emptied the account\'s 5,000/hour GitHub REST limit on 2026-12-10. ';

// The refusal. startedMs: when the claim was made (the other task's watch).
export function ghWatchDenyText(pluginRoot, target, startedMs) {
  const run = target.sub === 'run';
  const at = Number.isFinite(startedMs) ? ' (started ' + new Date(startedMs).toISOString().slice(11, 16) + ' UTC)' : '';
  return '[agent-companion] Refused: another task is already watching this ' + (run ? 'run' : 'PR\'s checks') + at + '. Do not start a second watcher: ' +
    GH_WATCH_WHY + 'Wait for that task\'s completion notice, or run ' + ghWatchInstead(pluginRoot, target) + ' in the background (one slow poll that ends on its own timeout).';
}

// The refusal for one command that holds more than one watch on the same run or PR (two in the text, or one a loop starts many times).
export function ghWatchSameCommandDenyText(pluginRoot, target) {
  const run = target.sub === 'run';
  return '[agent-companion] Refused: this command starts more than one watcher on the same ' + (run ? 'run' : 'PR\'s checks') + '. Start one: ' +
    GH_WATCH_WHY + 'Run ' + ghWatchInstead(pluginRoot, target) + ' in the background (one slow poll that ends on its own timeout), or one watch.';
}

export function workerWaitHint(pluginRoot, { denyRepeat = false, windowMinutes = WORKER_WAIT_WINDOW_MINUTES } = {}) {
  return '[agent-companion] One-wait rule for workers: one blocking call or one background command, no sleep, ' +
    'poll or watch loops. ' + sanctionedWait(pluginRoot) +
    (denyRepeat ? ' Another sleep, poll or watch loop within ' + windowMinutes + ' minutes of this notice is refused or run in the background for you.' : '');
}

export function workerWaitDenyText(pluginRoot, windowMinutes = WORKER_WAIT_WINDOW_MINUTES) {
  return '[agent-companion] Refused: a second sleep, poll or watch loop within ' + windowMinutes +
    ' minutes of the one-wait notice. Every loop re-reads your whole context each call. ' + sanctionedWait(pluginRoot);
}

// Worker one-wait guard (0.31.23). Mode (option worker_wait_guard):
//   'hint'        the one-time hint only (the pre-0.31.23 behaviour; repeats are silent, logged)
//   'deny-repeat' the first match gets the hint; a later match by the SAME agent in the SAME session
//                 within the window of its previous match is refused; after the window it gets the hint
//                 again. Every match, hinted or refused, restarts the window.
//   'off'         the hook does nothing for workers (no hint, no deny, no row)
// Window default 15 minutes, sized from 87 gaps between consecutive matches by one worker in
// telemetry/worker-wait.jsonl (10-13 to 10-16): 59% fell within 10 minutes, 82% within 15, 86%
// within 20. Anything longer than 20 minutes is mostly a later, separate wait.
export const WORKER_WAIT_WINDOW_MINUTES = 15;
export const WORKER_WAIT_MODES = ['hint', 'deny-repeat', 'off'];

export function workerWaitMode(raw) {
  const m = String(raw ?? '').trim().toLowerCase();
  return WORKER_WAIT_MODES.includes(m) ? m : 'deny-repeat';
}

// Pure. prev = the stored { s: session id, t: ms of the agent's last match } or null.
// Returns { action: 'hint' | 'deny' | 'silent', first }.
export function workerWaitDecision({ mode, prev, sessionId, nowMs, windowMs, firstClaim }) {
  if (mode === 'hint') return { action: firstClaim ? 'hint' : 'silent', first: !!firstClaim };
  const sameSession = prev && String(prev.s ?? '') === String(sessionId ?? '') && Number.isFinite(prev.t);
  if (!sameSession) return { action: 'hint', first: !!firstClaim };
  const age = nowMs - prev.t;
  if (age >= 0 && age <= windowMs) return { action: 'deny', first: false };
  return { action: 'hint', first: false };
}
