// Worker handoff limits (0.31.60): the enforcement half of the subagent context notice.
//
// What was missing. The size notice (lib/subagent-context.mjs) is advice, once, and a worker can ignore it; the optional
// ceiling (lib/context-ceiling.mjs) is advice too and is off. Nothing kept a worker from running to the ~217K
// auto-compaction. This adds, on the SAME hook and the SAME transcript reading (hooks/subagent-context.mjs, PreToolUse,
// subagents only; the lead is never touched):
//   warn        (option subagent_context_warn_tokens, default 110000, 0 = off)  once: keep the handoff file current
//   soft limit  (option subagent_context_notice_tokens, default 110000; subagent_context_notice_high_tokens, default 130000, for
//               ac-sonnet-high, ac-sonnet-xhigh; subagent_context_notice_opus_tokens, default 120000, for the ac-opus-* rungs)  the handoff notice, then again every
//               subagent_context_notice_repeat_tokens (default 15000) while the context keeps growing
//   hard limit  (option subagent_context_hard_tokens, default 150000)    a PreToolUse deny of everything except what a handoff
//               needs: Write/Edit/Read of a .md file whose name contains "handoff", and Bash/PowerShell that is only git add,
//               commit, push, status, diff or log with the options listed per verb below (cd to a path is allowed in front of them).
//               cd, git -C and the paths of add and status stay in the worker's own tree, and no push goes to main, master, the
//               default branch or the merge target (lib/git-scope.mjs)
//   switch      subagent_handoff_limits (default on); exemptions subagent_handoff_exempt_types (comma list, default empty)
// Switch off, or an exempt agent type: the whole handoff mechanism (notice, repeats, deny) does nothing for that worker;
// the compaction note is separate and unchanged. Any error: do nothing (the hook fails open).
//
// Defaults and why (operator decision 2026-11; usage review: calls over 150K were about 40% of subagent cost, and the
// longest workers ran 135-206 calls up to 209-217K context before the auto-compaction).
// Every notice and every deny is one row in telemetry handoff-limit.jsonl; the daily usage report's Efficiency block counts them.

import { isHoldActive, holdScope, holdWaitText } from './release-watch-state.mjs';
import { openSync, fstatSync, readSync, closeSync, existsSync } from 'node:fs';
import { isAbsolute, resolve, join } from 'node:path';
import { opt, telemetryDir } from './context.mjs';
import { isHandoffPath as isHandoffPathShared, bashHandoffNames, createEvidence, plannedHandoff, HANDOFF_PATH_MAX as HANDOFF_PATH_MAX_SHARED } from './handoff-final.mjs';
import { readStamp, writeStamp, HANDOFF_RETURN, HANDOFF_FIELDS, kTokens, nameablePath, EDIT_RECORD, EDIT_RECORD_REFRESHED, deliverableNote, REPORT_IS_HANDOFF } from './subagent-context.mjs';
import { shellHandoffCheck, samePath } from './handoff-append.mjs';
import { createScope } from './git-scope.mjs';

export const HANDOFF_LOG = 'handoff-limit.jsonl';
export const HANDOFF_SOFT_DEFAULT = 110000;
export const HANDOFF_REPEAT_DEFAULT = 15000;
export const HANDOFF_HARD_DEFAULT = 150000;
export const WARN_DEFAULT = 110000;         // 0.31.65: warn (keep the handoff file current), every rung
export const HANDOFF_HIGH_DEFAULT = 130000; // 0.31.65: hand off, for the higher rungs (sonnet high and xhigh, the opus rungs)
export const HANDOFF_OPUS_DEFAULT = 120000; // 0.31.66: the opus rungs hand off earlier (an opus planner grew 40K in 6.5 min, past a 20K gap)

// The higher rungs carry more context per step and re-read less, so they hand off later (operator decision 2026-11-23).
// A bare or plugin-prefixed agent type.
export const isHighRung = (agentType) => /^(ac-sonnet-(high|xhigh)|ac-opus-[a-z]+)$/.test(String(agentType || '').toLowerCase().replace(/^[^:]*:/, ''));

// The opus rungs (ac-opus-*), bare or plugin-prefixed.
export const isOpusRung = (agentType) => /^ac-opus-[a-z]+$/.test(String(agentType || '').toLowerCase().replace(/^[^:]*:/, ''));

// The handoff notice line for this agent type: subagent_context_notice_tokens for the lower rungs, subagent_context_notice_high_tokens
// for the higher rungs (a high value of 0 or less falls back to the lower rungs' line); 0 on the base option = no notice at all.
export function handoffThreshold(agentType) {
  const base = Number(opt('subagent_context_notice_tokens', 110000));
  if (!(base > 0)) return 0;
  if (!isHighRung(agentType)) return base;
  let high = Number(opt('subagent_context_notice_high_tokens', HANDOFF_HIGH_DEFAULT));
  // The opus option replaces the high one for the opus rungs even when the high option is 0 or less; with neither set the base line stands.
  if (isOpusRung(agentType)) { const o = Number(opt('subagent_context_notice_opus_tokens', HANDOFF_OPUS_DEFAULT)); if (o > 0) high = o; } // 0 or less: the high rungs' line
  if (!(high > 0)) return base;
  // The higher rungs never hand off earlier than the lower ones (a raised base lifts them too), and a notice line at or past the hard
  // stop would never be heard (the hard deny comes first): then the base line stands.
  const t = Math.max(base, high);
  const hard = Number(opt('subagent_context_hard_tokens', HANDOFF_HARD_DEFAULT));
  return hard > 0 && t >= hard ? base : t;
}

// The warn line (subagent_context_warn_tokens, 0 = none). It applies only below the handoff line: where the two coincide there is
// just the handoff notice.
export function warnThreshold(agentType) {
  const w = Number(opt('subagent_context_warn_tokens', WARN_DEFAULT));
  const h = handoffThreshold(agentType);
  return w > 0 && h > 0 && w < h ? w : 0;
}

// The warn text: advice, once.
// With a hard limit set (0.36.23) it says what to do about the stop: how much room is left, write the deliverable now, and either finish in a few calls or
// note what is left. `deliverable` is the one path the brief names (briefDeliverable) or null. It never asks for an early handoff: measured, that costs more
// than it saves. With no hard limit the old text stands.
export const WARN_CALLS_MAX = 8; // our own runs, 49 of 64 finishers past 140K needed 8 calls or fewer (2026-12); 8 is the cap, one call per 5K left below 40K
export const warnCalls = (leftTokens) => (leftTokens >= 40000 ? WARN_CALLS_MAX : Math.max(2, Math.floor(leftTokens / 5000)));
export function warnText(ctx, handoff, hard, variant = 'writer', deliverable = null, banned = false) {
  if (hard > 0) {
    const left = Math.max(0, hard - ctx);
    const file = typeof deliverable === 'string' && deliverable && !/[\s`]/.test(deliverable) ? deliverable : null;
    const readonly = variant === 'readonly';
    const write = file ? `write ${file} now with what you have and add to it from there`
      : readonly ? 'write your findings file now with what you have and add to it from there'
        : 'write any file your brief names with what you have and add to it';
    const first = readonly ? write.charAt(0).toUpperCase() + write.slice(1) : `Commit and push now; ${write}`;
    return `[agent-companion] Context at ${kTokens(ctx)}: about ${kTokens(left)} left, then calls are refused. ${first}. If about ${warnCalls(left)} more calls finish the work, finish; if not, ${banned ? 'keep what is left for your final reply' : 'note what is left in <task>-handoff.md now'} and go on. One call at a time, no whole-file prints.`;
  }
  if (banned) return `[agent-companion] Context at ${kTokens(ctx)}${handoff ? ` (handoff notice at ${kTokens(handoff)})` : ''}: ${variant === 'readonly' ? '' : 'commit and push as you go; '}keep your findings and what is left for your final reply.`;
  const lines = `handoff notice at ${kTokens(handoff)}${hard ? `, hard stop at ${kTokens(hard)}` : ''}`;
  if (variant === 'readonly') return `[agent-companion] Context at ${kTokens(ctx)} (${lines}): keep your findings so far in your detail file, so a handoff at any moment loses nothing.`;
  // 0.31.67: the plugin writes the handoff record itself at the notice (lib/auto-handoff.mjs; option subagent_auto_handoff); commit and push as you go.
  if (opt('subagent_auto_handoff', true) !== false) return `[agent-companion] Context at ${kTokens(ctx)} (${lines}): commit and push as you go; at the notice the plugin writes the handoff record for you, so you need not keep a handoff file.`;
  return `[agent-companion] Context at ${kTokens(ctx)} (${lines}): keep your handoff file <task>-handoff.md next to your detail file current (${HANDOFF_FIELDS}), so a handoff at any moment loses nothing.`;
}

// The settings, read once per hook run. `soft` is subagent_context_notice_tokens (0 = no notice), `hard` 0 = no deny.
export function handoffConfig(soft) {
  const num = (k, d) => { const n = Number(opt(k, d)); return Number.isFinite(n) && n > 0 ? n : 0; };
  return {
    on: opt('subagent_handoff_limits', true) !== false,
    soft: Number(soft) > 0 ? Number(soft) : 0,
    repeat: num('subagent_context_notice_repeat_tokens', HANDOFF_REPEAT_DEFAULT),
    hard: num('subagent_context_hard_tokens', HANDOFF_HARD_DEFAULT),
    held: isHoldActive() && holdScope() === 'all', // post-release hold, scope all: the hard limit counts as 0, so the next call is refused (scope releases stops no worker)
    exempt: String(opt('subagent_handoff_exempt_types', '')).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  };
}

// The agent type with or without its plugin prefix ("agent-companion:ac-haiku" matches "ac-haiku" and itself).
export function isExempt(agentType, exempt) {
  if (!exempt || !exempt.length) return false;
  const full = String(agentType || '').toLowerCase();
  if (!full) return false;
  const bare = full.replace(/^[^:]*:/, '');
  return exempt.includes(full) || exempt.includes(bare);
}

// Is the handoff mechanism in force for this worker? (The compaction note does not depend on it.)
export const handoffActive = (cfg, agentType) => cfg.on && (cfg.held || !isExempt(agentType, cfg.exempt));

// --- Repeat notices ------------------------------------------------------------------------------
const lastKey = (agentId) => `handoff-last-${agentId}`;

// Called with the first notice of a worker: remember the context it was told at.
export function noteFirst(agentId, ctx) {
  if (agentId && Number.isFinite(ctx)) writeStamp(lastKey(agentId), { last: ctx });
}

// True when the worker was already told and its context has grown `repeat` tokens past the level of its last notice.
// With no stamp (the first notice predates the stamp) the first level is the soft line itself.
export function repeatDue(agentId, ctx, soft, repeat) {
  if (!(repeat > 0) || !(soft > 0) || !agentId || typeof ctx !== 'number' || ctx < soft) return false;
  const st = readStamp(lastKey(agentId));
  const last = st && Number.isFinite(st.last) ? st.last : soft;
  if (ctx < last) { writeStamp(lastKey(agentId), { last: Math.max(ctx, soft) }); return false; } // it compacted: count again from here
  if (ctx < last + repeat) return false;
  writeStamp(lastKey(agentId), { last: ctx });
  return true;
}

// --- Text ------------------------------------------------------------------------------------------
export const DENY_STREAK_TEXT = 5; // denied calls in a row from which the reason says so
export const streakPrefix = (n) => (n >= DENY_STREAK_TEXT ? `${n} calls refused: write the handoff now or give your final reply. ` : '');

// The post-release hold keeps the text it had before 0.36.23, character for character (the hold shares this code but not the new rules).
function heldDenyText(why, variant, auto, banned = false) {
  const head = '[agent-companion] A post-release hold is on: work is paused and this call is blocked, and so is every call except the handoff. '
    + holdWaitText('subagent')
    + (why ? `Bash and PowerShell allow only plain git add/commit/push/status/diff/log; this command was refused: ${why}. ` : '');
  const rec = typeof auto === 'string' && auto && !/[\r\n`]/.test(auto) ? auto : '';
  if (banned) {
    const push = variant === 'readonly' ? '' : 'Push anything safe (plain git add, commit, push, status, diff and log). ';
    return `${head}${push}${REPORT_IS_HANDOFF} Everything else, including starting agents, stays blocked.`;
  }
  if (rec) {
    return `${head}The record is at ${rec}: append at most 10 lines of next steps under its heading${variant === 'readonly' ? '' : ' and push anything safe (git add, commit, push, status, diff and log are allowed)'}, then end with "${HANDOFF_RETURN.replace('<path>', rec)}". Everything else, including starting agents, stays blocked.`;
  }
  if (variant === 'readonly') {
    return `${head}Write what you have to a file with "handoff" in its name next to your detail file (<task>-handoff.md), or put it in your final reply, then end with "${HANDOFF_RETURN}". Allowed: Write, Edit or Read of a .md file whose name contains "handoff". Everything else, including starting agents, stays blocked.`
    + ' If a push is refused because a pre-push gate runs through the shared queue (it is held too), commit, write the handoff file and say the push is pending.';
  }
  return `${head}Finish: commit and push any work in progress to your branch (git add, commit, push, status, diff and log are allowed), write a handoff file <task>-handoff.md next to your detail file (${HANDOFF_FIELDS}; Write, Edit and Read of a .md file whose name contains "handoff" are allowed), then end with "${HANDOFF_RETURN}". Everything else, including starting agents, stays blocked.`;
}

// `why`: for a refused Bash/PowerShell command, the specific reason (gitCheck, or the append parser's when the command was aimed at the record or
// the deliverable); null for every other tool. `more`: { deliverable, tool, refreshed } from the hook (0.36.23; refreshed: the plugin refreshed the record on this very refusal); the post-release hold ignores it.
export function denyText(ctx, hard, variant = 'writer', why = null, held = false, auto = null, more = null) {
  if (held) return heldDenyText(why, variant, auto, !!(more && more.banned));
  const rec = nameablePath(auto);
  const del = more ? nameablePath(more.deliverable) : '';
  const ret = HANDOFF_RETURN;
  // What the shell allows must be said as it is: plain git everywhere; in Bash, with a record, also a plain append to it (PowerShell stays git-only).
  const named = more && more.banned ? '' : rec; // a banned record is never offered
  const own = named && del ? 'the record or the deliverable' : (named ? 'the record' : (del ? 'the deliverable' : ''));
  const rules = own && more && more.tool === 'Bash'
    ? `Bash allows plain git add/commit/push/status/diff/log or plain appends to or reads of ${own} by full path (no sed -i, other file or other pipe)`
    :'Bash and PowerShell allow only plain git add/commit/push/status/diff/log (no pipe, redirect, backtick, $(...) or other command, and only the listed options)';
  const head = `[agent-companion] Context at ${kTokens(ctx)} is past the hard limit of ${kTokens(hard)}: this call is blocked, and so is every call except the handoff. `
    + (why ? `${rules}; this command was refused: ${why}. ` : '');
  if (more && more.banned) {
    const push = variant === 'readonly' ? '' : 'Push anything safe (plain git add, commit, push, status, diff and log). ';
    return `${head}${push}${REPORT_IS_HANDOFF}${del ? ` Your deliverable is ${del}: Write or Edit works on it.` : ''} Everything else, including starting agents, stays blocked.`;
  }
  // 0.31.67: the plugin already wrote the record: add next steps to it and return. 0.36.23: the tool is named (Edit on that file, after a Read).
  if (rec) {
    const readonly = variant === 'readonly';
    const push = readonly ? '' : ' Push anything safe (plain git add, commit, push, status, diff and log).';
    const what = del ? (readonly ? 'what is left' : 'next steps') : (readonly ? 'findings and what is left' : 'next steps and findings');
    return `${head}The record is at ${rec}: ${more && more.refreshed ? EDIT_RECORD_REFRESHED : EDIT_RECORD} at most 10 lines of ${what} under its heading.${del ? ` ${deliverableNote(del)}` : ''}${push} End with "${ret.replace('<path>', rec)}". Everything else, including starting agents, stays blocked.`;
  }
  const dnote = del ? ` Your deliverable is ${del}: Write or Edit works on it.` : '';
  if (variant === 'readonly') {
    return `${head}Write what you have to a file with "handoff" in its name next to your detail file (<task>-handoff.md), or put it in your final reply, then end with "${ret}". Allowed: Write, Edit or Read of a .md file whose name contains "handoff". Everything else, including starting agents, stays blocked.${dnote}`;
  }
  return `${head}Finish: commit and push any work in progress to your branch (git add, commit, push, status, diff and log are allowed), write a handoff file <task>-handoff.md next to your detail file (${HANDOFF_FIELDS}; Write, Edit and Read of a .md file whose name contains "handoff" are allowed), then end with "${ret}". Everything else, including starting agents, stays blocked.${dnote}`;
}

// Consecutive denied calls of one agent (reset by any call the hard limit lets through), so a worker that keeps retrying is told to stop.
const denyKey = (agentId) => `handoff-denies-${agentId}`;
export function noteDeny(agentId) {
  if (!agentId) return 1;
  const st = readStamp(denyKey(agentId));
  const n = (st && Number.isFinite(st.n) ? st.n : 0) + 1;
  writeStamp(denyKey(agentId), { n });
  return n;
}
export function clearDeny(agentId) {
  if (!agentId) return;
  const st = readStamp(denyKey(agentId));
  if (st && st.n > 0) writeStamp(denyKey(agentId), { n: 0 });
}

// --- What the hard limit lets through ----------------------------------------------------------------
// A file the handoff may touch: the basename contains "handoff" and ends in .md (a handoff file, not any source file with the word in it).
export const isHandoffPath = isHandoffPathShared; // 0.36.20: one definition, shared with release-watch (handoff-final.mjs)

// The usual commit message in a heredoc, accepted in ONE shape only, anchored on the whole command:
//   <anything scanned like the rest> -m "$(cat <<'DELIM'<NL> body <NL>DELIM<NL>)"   end of command
// The delimiter must be quoted (the body is then literal text, never expanded), nothing but blanks follows it on the opening line, the closing
// line is the only line in the whole command equal to the delimiter, and only `)"` follows it. The whole thing becomes the message "x".
const HEREDOC = /^([\s\S]*?\s-m[ \t]+)"\$\(cat <<(['"])([A-Za-z_][A-Za-z0-9_]*)\2[ \t]*\n[\s\S]*?\n\3\n\)"[ \t\r\n]*$/;

// Splits a command into segments of words (&&, ||, ; and newlines separate them). Returns { segs } or { why }. Refused outside quotes: pipes,
// redirects, a lone &, $, backticks, ( ) { } (substitution, expansion, subshell, brace expansion), # (comment), a backslash that starts a word
// or ends a line. Inside "..." no $, backtick or backslash; inside '...' anything. Each word keeps its quote kind ('single', 'double', or null
// for bare or mixed) because a commit message must be one quoted literal.
// 0.36.31: in PowerShell a backslash is an ordinary character, and anything this cannot read with certainty is refused. Outside quotes:
// backtick $ @ # , % ( ) { } < > a lone & or |, and a CR without an LF (PS_NON_ASCII below covers curly quotes and odd blanks). In quotes: text attached to the closing quote
// (PowerShell ends the argument there, or starts a comment), a " outside a commit message (git would strip it and read another argument), and
// an argument that Windows PowerShell 5.1 would hand to git as none or as more than one. '' inside '...' is one apostrophe.
//
// Threat model: this guard catches a worker's mistakes, not a worker that sets out to hide a command. It must stop any command
// a worker could plausibly write by accident that pushes to or deletes a protected branch (and, for the stopped-worker limit,
// anything that runs git outside the worker's repository). It must not refuse normal commands. In PowerShell it refuses what
// it cannot read with certainty. Forms that only appear when someone hides a command on purpose are out of scope.
const PS_ATTACHED = 'quoted text with something attached to it (PowerShell reads it as separate arguments or a comment); quote the whole argument';
const PS_NATIVE = 'PowerShell would not pass this quoted text to git as one argument (it is empty, or holds " or a trailing backslash); reword it';
const PS_INNER_QUOTE = 'a " inside a quoted argument is only allowed in a commit message (git would strip it and read something else)';

// A PowerShell quoted string starting at s[i]: { text, end } (end: the closing quote), or null. '' inside '...' is one apostrophe.
function psQuoted(s, i) {
  const q = s[i];
  let text = '';
  for (let from = i + 1; ;) {
    const j = s.indexOf(q, from);
    if (j < 0) return null;
    text += s.slice(from, j);
    if (q !== "'" || s[j + 1] !== "'") return { text, end: j };
    text += q;
    from = j + 2;
  }
}

// Is the next word the value of a commit's -m?
const isMessage = (words) => words[words.length - 1]?.v === '-m'
  && words.some((x) => x.v === 'commit') && !words.some((x) => x.v === '--');

// Would Windows PowerShell 5.1 pass `v` to a program as exactly one argument? It wraps `v` in quotes only when it has a blank outside
// double quotes and escapes nothing, so the program's own parser can split it, or run it into what follows. Every reading of "" counts.
function psOneArg(v) {
  if (!v) return false; // dropped
  let inq = false;
  let wrap = false;
  for (const c of v) { if (c === '"') inq = !inq; else if (!inq && /\s/.test(c)) wrap = true; }
  const line = wrap ? `"${v}"` : v;
  return [0, 1, 2].every((mode) => {
    let q = false;
    for (let i = 0; i < line.length; i += 1) {
      let slashes = 0;
      while (line[i] === '\\') { slashes += 1; i += 1; }
      if (line[i] === '"') {
        if (slashes % 2) continue; // a literal quote
        if (q && line[i + 1] === '"' && mode < 2) { i += 1; if (mode === 1) q = false; } else q = !q;
      } else if (!q && /[ \t\r\n]/.test(line[i] ?? '')) return false;
    }
    return !q;
  });
}

function scan(s, shell = 'bash') {
  const ps = shell === 'powershell';
  const segs = [];
  let words = [];
  let w = null;
  let joined = ';'; // how the next segment follows the one before it
  const piece = (kind, text) => {
    if (!w) w = { v: '', kinds: [] };
    w.v += text;
    if (kind !== 'bare' || w.kinds[w.kinds.length - 1] !== 'bare') w.kinds.push(kind);
  };
  const endWord = () => {
    if (w) words.push({ v: w.v, quoted: w.kinds.length === 1 && w.kinds[0] !== 'bare' ? w.kinds[0] : null });
    w = null;
  };
  const endSeg = (op = ';') => {
    endWord();
    if (words.length) { words.joined = joined; segs.push(words); joined = op; } else if (op !== ';') joined = op;
    words = [];
  };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    const n = s[i + 1];
    if (ps && (c === "'" || c === '"')) {
      const q = psQuoted(s, i);
      if (!q) return { why: 'unterminated quote' };
      const { text: t, end: j } = q;
      if (c === '"' && /[$`]/.test(t)) return { why: 'a "..." string with $ or a backtick (use single quotes)' };
      if (w || !/^[ \t\r\n;&|]?$/.test(s[j + 1] ?? '')) return { why: PS_ATTACHED };
      if (t.includes('"') && !isMessage(words)) return { why: PS_INNER_QUOTE };
      if (!psOneArg(t)) return { why: PS_NATIVE };
      piece(c === "'" ? 'single' : 'double', t);
      i = j;
    } else if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return { why: 'unterminated quote' };
      piece('single', s.slice(i + 1, j));
      i = j;
    } else if (c === '"') {
      const j = s.indexOf('"', i + 1);
      if (j < 0) return { why: 'unterminated quote' };
      const t = s.slice(i + 1, j);
      if (/[$`\\]/.test(t)) return { why: 'a "..." string with $, a backtick or a backslash (use single quotes)' };
      piece('double', t);
      i = j;
    } else if (ps && (/[@,%]/.test(c) || (c === '#' && w) || (c === '\r' && n !== '\n'))) {
      return { why: `${c === '\r' ? 'a carriage return on its own' : `"${c}"`} outside quotes is not allowed in PowerShell (quote the whole argument)` };
    } else if (c === ' ' || c === '\t') endWord();
    else if (c === ';' || c === '\n' || c === '\r') endSeg();
    else if (c === '&') { if (n !== '&') return { why: 'background & is not allowed' }; endSeg('&&'); i += 1; }
    else if (c === '|') { if (n !== '|') return { why: 'a pipe is not allowed' }; endSeg('||'); i += 1; }
    else if (c === '<' || c === '>') return { why: 'a redirect or heredoc outside the one allowed commit-message form' };
    else if (c === '`' || c === '$' || c === '(' || c === ')' || c === '{' || c === '}') return { why: `"${c}" (command substitution, expansion or subshell) is not allowed` };
    else if (c === '#' && !w) return { why: 'a comment is not allowed' };
    else if (c === '\\' && !ps) {
      if (!w || n === undefined || n === '\n' || n === '\r') return { why: 'a backslash escape is not allowed here' };
      piece('bare', c + n);
      i += 1;
    } else piece('bare', c);
  }
  endSeg();
  return { segs };
}

// The options each verb may carry, and nothing else (default-deny: git also accepts shortened long options, so a list of bad ones would leak).
// Also allowed: commit -m '<text>' and -F <handoff .md>, log -n <N> and -<N>, `--` before paths.
const FLAGS = {
  add: ['-A', '--all', '-u'],
  commit: ['-a'],
  push: ['-u', '--set-upstream'],
  status: ['-s', '--short', '-b', '--branch', '--porcelain'],
  diff: ['--stat', '--cached', '--staged', '--name-only', '--name-status'],
  log: ['--oneline', '--stat'],
};
// Named only for a clearer message: force, delete, mirror, command execution, file output, no-index, global config and repository options.
const NEVER = /^(?:--force|--delete$|--receive-pack|--exec|--mirror|--git-dir|--work-tree|--output|--no-index|--ext-diff|--textconv|-f$|-d$|-D$|-c$)/;
const REMOTE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const clip = (x) => String(x).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 60);

// A path or ref given to diff or log: no absolute path, no `..` segment (`git diff <path> <path>` on paths outside the work tree is --no-index).
function outsidePath(v) {
  if (/^([\\/~]|[A-Za-z]:)/.test(v)) return true;
  return [v, v.replace(/\\/g, '')].some((x) => x.split(/[\\/]/).includes('..'));
}

const OUTSIDE = 'outside your own repository and worktrees';

// The ways the shell may read a path word (cd or git -C), or null when it cannot be told where it points: `~`, `-`, a glob, or
// a PowerShell array. Bash drops the backslashes of a bare word.
function readings(word, shell) {
  const t = word.v;
  const bare = word.quoted === null;
  if (bare && (t[0] === '~' || /[*?[]/.test(t) || (shell === 'powershell' && t.includes(',')))) return null;
  if (t[0] === '-') return null;
  return bare && shell === 'bash' && t.includes('\\') ? [...new Set([t, t.replace(/\\(.)/g, '$1')])] : [t];
}

// Every folder `cd <word>` or `git -C <word>` can reach from `dirs`, or null when one of them may be outside the tree.
function enterAll(ctx, dirs, word) {
  const spellings = readings(word, ctx.shell);
  if (!spellings) return null;
  const out = new Set();
  for (const d of dirs) {
    for (const p of spellings) {
      const found = ctx.scope.enter(d, p);
      if (!found) return null;
      for (const f of found) out.add(f);
    }
  }
  return out.size && out.size <= 16 ? [...out] : null;
}

// PowerShell's cd reads `~`, a provider drive (`Temp:`, `HKLM:`) and wildcards even when quoted, so none of them is a plain folder name.
function psSpecialTarget(t) {
  return t[0] === '~' || /[*?[\]]/.test(t) || t.replace(/^[A-Za-z]:/, '').includes(':');
}

// `git add` and `git status`: a path that is absolute or holds `..` must still end up in the tree.
function badPathspec(ctx, dirs, word) {
  const bare = word.quoted === null;
  if (bare && word.v[0] === '~') return true;
  const parts = bare && ctx.shell === 'powershell' ? word.v.split(',') : [word.v];
  return parts.some((part) => {
    const spellings = bare && ctx.shell === 'bash' ? [part, part.replace(/\\(.)/g, '$1')] : [part];
    return spellings.some((t) => {
      if (bare && t.split(/[\\/]/).some((x) => x[0] === '.' && /[*?[]/.test(x))) return true; // .* can match ..
      if (!outsidePath(t)) return false;
      if (t[0] === ':') return true; // pathspec magic with ..
      return !dirs.length || !dirs.every((d) => ctx.scope.pathInside(d, t));
    });
  });
}

function checkGit(v, words, ctx) {
  let i = 1;
  let dirs = ctx.dirs;
  while (i < v.length) {
    if (v[i] === '-C') {
      if (v[i + 1] === undefined) return 'git -C needs a path';
      dirs = enterAll(ctx, dirs, words[i + 1]);
      if (!dirs) return `git -C ${clip(v[i + 1])} is ${OUTSIDE}`;
      i += 2;
    } else if (v[i] === '--no-pager') i += 1; else break;
  }
  const verb = v[i];
  if (!FLAGS[verb]) return verb === undefined ? 'git with no command' : `git ${clip(verb)} is not allowed (only git add, commit, push, status, diff, log; no -c, --git-dir or other global option)`;
  const args = words.slice(i + 1);
  const flags = FLAGS[verb];
  const pos = [];
  let rest = false;
  let msg = false;
  for (let k = 0; k < args.length; k += 1) {
    const t = args[k].v;
    if (rest) { pos.push(t); continue; }
    if (t === '--') { rest = true; continue; }
    if (verb === 'commit' && (t === '-m' || t === '-F')) {
      const nx = args[k + 1];
      if (!nx) return `git commit ${t} needs a value`;
      if (t === '-m' && !nx.quoted) return "the commit message must be one quoted literal: -m '<text>' or -m \"<text>\" (no $, backtick or backslash inside double quotes), or the heredoc form with a quoted delimiter (<<'EOF')";
      if (t === '-F' && !isHandoffPath(nx.v)) return 'git commit -F is allowed only for a .md file whose name contains "handoff"';
      msg = true;
      k += 1;
      continue;
    }
    if (verb === 'log' && t === '-n') {
      const nx = args[k + 1];
      if (!nx || !/^\d{1,6}$/.test(nx.v)) return 'git log -n needs a number';
      k += 1;
      continue;
    }
    if (t.length > 1 && t[0] === '-') {
      if (flags.includes(t) || (verb === 'log' && /^-\d{1,6}$/.test(t))) continue;
      return NEVER.test(t)
        ? `git ${verb} option ${clip(t)} is not allowed`
        : `git ${verb} option ${clip(t)} is not on the allowed list (${flags.join(' ')}${verb === 'commit' ? ' -m -F' : ''}${verb === 'log' ? ' -n <N> -<N>' : ''})`;
    }
    pos.push(t);
  }
  if (verb === 'add' || verb === 'status') {
    const bad = args.find((w) => pos.includes(w.v) && badPathspec(ctx, dirs, w));
    if (bad) return `git ${verb} ${clip(bad.v)}: the path is ${OUTSIDE}`;
  }
  if (verb === 'commit') {
    if (!msg) return "git commit needs -m '<message>' (or -F <handoff file>)";
    if (pos.length) return 'git commit takes no paths here (git add them first)';
  }
  if (verb === 'push') {
    if (pos.length > 2) return 'git push takes at most a remote name and a branch';
    if (pos[0] !== undefined && !REMOTE.test(pos[0])) return `git push remote "${clip(pos[0])}" must be a plain remote name`;
    const ref = pos[1];
    if (ref !== undefined && ref !== 'HEAD' && !BRANCH.test(ref) && !(ref.startsWith('HEAD:') && BRANCH.test(ref.slice(5)))) {
      return `git push ref "${clip(ref)}" must be a branch name, HEAD or HEAD:<branch> (no + and no leading :)`;
    }
    for (const d of dirs.length ? dirs : [null]) {
      const why = d === null ? unknownDirPush(ref) : ctx.scope.push(d, pos[0], ref);
      if (why) return why;
    }
  }
  if ((verb === 'diff' || verb === 'log') && pos.some(outsidePath)) return `git ${verb}: no absolute path and no .. in a path or ref`;
  return null;
}

// With no working folder in the payload only a named branch other than main or master can be judged.
function unknownDirPush(ref) {
  const dst = ref && ref.startsWith('HEAD:') ? ref.slice(5) : ref;
  if (dst === undefined || dst === 'HEAD') return 'the current branch cannot be read; name the branch: git push <remote> <branch>';
  return /^(?:(?:refs\/)?heads\/)?(?:main|master|head)$/i.test(dst) ? `git push to ${clip(dst)} is not allowed; push your own branch` : null;
}

function checkSegment(words, ctx) {
  const v = words.map((x) => x.v);
  // After `a && ...` the next command runs where the chain got to; after ; or || it may run in any folder reached so far. Once a cd
  // may have been skipped, every later command is judged in every folder seen, to the end of the command.
  if (words.joined === ';') ctx.chainOr = false;
  if (words.joined === '||') ctx.chainOr = true;
  if (words.joined !== '&&' || ctx.skipped) ctx.dirs = [...ctx.seen];
  if (v[0] === 'cd') {
    if (v.length !== 2) return 'cd takes exactly one path';
    if (ctx.shell === 'powershell' && psSpecialTarget(v[1])) return `cd ${clip(v[1])} is ${OUTSIDE}`;
    const next = enterAll(ctx, ctx.dirs, words[1]);
    if (!next) return `cd ${clip(v[1])} is ${OUTSIDE}`;
    ctx.dirs = next;
    for (const d of next) ctx.seen.add(d);
    // Skipped: after `||`, inside an `||` branch, or in an `&&` chain that a later ; or newline ends.
    if (ctx.chainOr || (words.joined === '&&' && words.endsLater)) ctx.skipped = true;
    return ctx.seen.size <= 16 ? null : 'too many cd commands';
  }
  if (v[0] !== 'git') return `"${clip(v[0])}" is not git`;
  return checkGit(v, words, ctx);
}

// null when the whole command is plain git add, commit, push, status, diff or log (with `cd <path>` in front), joined by &&, ||, ; or
// newlines, with only the options allowed per verb (FLAGS above); otherwise the reason it was refused. Any pipe, redirect, background &, command
// substitution or backtick is refused; a commit message is one quoted literal, a quoted-delimiter heredoc in the one anchored shape, or -F <handoff .md>.
// 0.36.24: `shell` is 'powershell' for the PowerShell tool. Windows PowerShell 5.1 ends a string at the curly quotes U+2018 to U+201E and splits
// an argument at U+00A0, U+0085, U+1680, U+2000-200A, U+2028, U+2029, U+202F, U+205F and U+3000, which scan() (ASCII only) cannot see, so a PowerShell
// command with any character outside printable ASCII, tab, CR and LF is refused. Bash is unchanged.
export const PS_NON_ASCII = /[^\x20-\x7E\t\r\n]/;
// 0.36.30: `cwd` is the worker's working folder (the payload's). cd and git -C must stay in its tree, and pushes are judged there.
export function gitCheck(command, shell = 'bash', cwd = null) {
  if (typeof command !== 'string' || !command.trim()) return 'empty command';
  if (command.length > 20000) return 'the command is too long';
  if (shell === 'powershell' && PS_NON_ASCII.test(command)) return 'PowerShell reads some non-ASCII characters as quotes or spaces. Use plain ASCII, run it in Bash, or write the text into your record or deliverable with Write or Edit.';
  let s = command;
  const h = HEREDOC.exec(command);
  if (h) {
    if (command.split('\n').filter((l) => l === h[3]).length !== 1) return 'the heredoc delimiter line must appear exactly once, as the closing line';
    s = `${h[1]}"x"`;
  }
  const sc = scan(s, shell);
  if (!sc.segs) return sc.why;
  if (!sc.segs.length) return 'empty command';
  const scope = createScope(cwd);
  const ctx = { scope, shell, dirs: scope.own ? [scope.own] : [], seen: new Set(scope.own ? [scope.own] : []) };
  sc.segs.forEach((seg, k) => { seg.endsLater = sc.segs.slice(k + 1).some((x) => x.joined === ';'); });
  for (const seg of sc.segs) { const why = checkSegment(seg, ctx); if (why) return why; }
  return null;
}
export const gitOnly = (command, cwd = null) => gitCheck(command, 'bash', cwd) === null;

// Why a call would be refused past the hard limit: null when it passes, else a string (for Bash and PowerShell the specific reason).
export function refusal(p) {
  const name = String((p && p.tool_name) || '');
  const input = (p && p.tool_input && typeof p.tool_input === 'object') ? p.tool_input : {};
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'Read') return isHandoffPath(input.file_path) ? null : 'not a handoff .md file';
  if (name === 'Bash' || name === 'PowerShell') return gitCheck(input.command, name === 'PowerShell' ? 'powershell' : 'bash', p.cwd);
  return 'not allowed';
}
export const allowedAtHard = (p) => refusal(p) === null;

// --- The lead side: a worker that handed off ---------------------------------------------------------------
// The path of the handoff a final message reports, else null (the shared reading, hooks/lib/handoff-final.mjs, also used by release-watch).
// The text is the worker's own, so the path goes into the lead's context cleaned: control characters removed, at most 300 characters.
// 0.36.20: not only the exact last line "DONE: partial, handoff at <path>": the words after a "STATUS: partial." prefix count too, and a partial that names
// a handoff file the worker wrote itself (`evidence`, from readHandoffEvidence) counts. The path is a real one (no <>"'|*?), a handoff file (isHandoffPath),
// not the handoff the worker was started from, and exists on disk (a relative path resolves against cwd). Without `evidence` only the exact words count.
export const HANDOFF_PATH_MAX = HANDOFF_PATH_MAX_SHARED;
export function handoffReturn(msg, cwd, evidence) {
  const exists = (path) => { try { return existsSync(isAbsolute(path) ? path : resolve(cwd || process.cwd(), path)); } catch { return false; } };
  return plannedHandoff(msg, { own: evidence ? evidence.own : undefined, brief: evidence ? evidence.briefNames : undefined, exists });
}
export function handoffReturnPath(msg, cwd, evidence) {
  const r = handoffReturn(msg, cwd, evidence);
  return r ? r.path : null;
}

// 0.36.20: was this worker near a limit? Any form other than the exact DONE words reaches the lead only for a worker that was: a warn, soft, hard or end-block row of
// its own in handoff-limit.jsonl (the plugin's own "return" row does not count), or its context (`ctx`, from the transcript) at or above the warn line (the soft
// line where there is no separate warn line). A small-context worker blocked by something else that wrote a routine handoff, or a finished worker that labels its
// deliverable "Handoff:", is not told about. Reads the last 2 MB of the log; never throws.
export const LIMIT_ROW_TAIL_BYTES = 2 * 1024 * 1024;
export function limitRowFor(agentId, dir) {
  if (!agentId) return false;
  let fd;
  try {
    fd = openSync(join(dir || telemetryDir(), HANDOFF_LOG), 'r');
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - LIMIT_ROW_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const id = String(agentId);
    for (const l of buf.toString('utf8').split('\n')) {
      if (!l.includes(id)) continue;
      let r; try { r = JSON.parse(l); } catch { continue; }
      if (r && String(r.agent_id) === id && (r.limit === 'warn' || r.limit === 'soft' || r.limit === 'hard') && r.action !== 'return') return true;
    }
  } catch { /* no log, no row */ } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
  return false;
}
export function nearLimit(p, ctx) {
  if (limitRowFor(p && p.agent_id)) return true;
  const line = warnThreshold(p && p.agent_type) || handoffThreshold(p && p.agent_type);
  return typeof ctx === 'number' && line > 0 && ctx >= line;
}

// What the lead is told, once, when that worker ends: continue at once, with a fresh worker, no resume.
export function handoffContinueText(agentType, agentId, path, model) {
  const type = agentType || 'the same agent type';
  return `[agent-companion] subagent ${type}${agentId ? ` (${String(agentId).slice(0, 12)})` : ''} handed off: "DONE: partial, handoff at ${path}". `
    + `Spawn a fresh worker of the same agent type (${type})${model ? ` and model (${model})` : ''} right away, with that file as its brief: tell it to read ${path} first and carry on from its exact next step. `
    + 'A new spawn, not a resume (SendMessage would re-read the whole context on every call).';
}

// --- The end-of-run guard ------------------------------------------------------------------------------------
// A worker past the soft limit that is about to end without a completed STATUS and without having written a handoff file would lose its
// context for good: SubagentStop asks it ONCE (per agent id, so it can never loop) to write the handoff first.
// "Completed": a final message with STATUS: done, VERDICT: PASS or VERDICT: FIX (a reviewer's finished verdict), or DONE: without "partial".
// "Handed off": DONE: partial with a path, or a handoff file.
export function finalIsComplete(msg) {
  const t = String(msg || '');
  if (/\bSTATUS:\s*done\b/i.test(t) || /\bVERDICT:\s*(?:PASS|FIX)\b/i.test(t)) return true;
  return /\bDONE:(?!\s*partial\b)/i.test(t);
}

// 0.31.66: a Bash command that writes a handoff .md: a redirect (>, >>) or tee to a path whose FILE NAME matches *handoff*.md (cat > x <<EOF, echo >>, tee -a); a directory named handoff does not count (isHandoffPath is by file name too).
export const bashWritesHandoff = (cmd) => bashHandoffNames(cmd).length > 0;

// What this worker did about a handoff, read from the last 4 MB of its transcript (the brief is passed in; the hook already has it): a createEvidence()
// collector. written: a Write, Edit or MultiEdit of a handoff .md, or a Bash command writing one (bashHandoffNames), whose tool_result is not an error
// (a result that is not in the tail does not count against it); a Read never counts. A plugin notice naming the worker's own record is kept apart (own).
// 4 MB tail: one read, parse only the lines that can matter (tool calls, tool results, the plugin's notice). Never throws.
export const EVIDENCE_TAIL_BYTES = 4 * 1024 * 1024;
export function readHandoffEvidence(path, brief) {
  const ev = createEvidence();
  if (brief) ev.setBrief(brief);
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - EVIDENCE_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    for (const l of buf.toString('utf8').split('\n')) {
      if (!(l.includes('"tool_use"') || l.includes('"tool_result"') || l.includes('the record is at'))) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; } // a torn first line of the tail, or garbage
      ev.feed(o);
    }
  } catch { /* an unreadable transcript is no evidence */ } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
  return ev;
}
export const handoffFileWritten = (path) => readHandoffEvidence(path).written.size > 0;

export function endGuardText(variant = 'writer', auto = null, deliverable = null) {
  const rec = nameablePath(auto);
  const del = nameablePath(deliverable);
  const dnote = del ? ` Your deliverable is ${del}: Write or Edit works on it.` : '';
  const head = '[agent-companion] Your context is past the handoff line and you have not handed off. Before you end: ';
  if (rec) {
    const readonly = variant === 'readonly';
    return `${head}the record is at ${rec}; Read it, then Edit it to add at most 10 lines of ${del ? (readonly ? 'what is left' : 'next steps') : (readonly ? 'findings and what is left' : 'next steps and findings')} under its heading${readonly ? '' : (del ? ' and push anything safe' : ', push anything safe')}${del ? `. ${deliverableNote(del)} End` : ', then end'} with "${HANDOFF_RETURN.replace('<path>', rec)}".`;
  }
  if (variant === 'readonly') {
    return `${head}write what you have (findings so far, what is left, the exact next step) to a file with "handoff" in its name next to your detail file (<task>-handoff.md), then end with "${HANDOFF_RETURN}".${dnote}`;
  }
  return `${head}commit and push any work in progress to your branch, write a handoff file <task>-handoff.md next to your detail file (${HANDOFF_FIELDS}), then end with "${HANDOFF_RETURN}".${dnote}`;
}

// --- The hard check and the log row ----------------------------------------------------------------------
export function handoffRow(p, sig, limit, action, limitTokens) {
  return {
    at: new Date().toISOString(), session_id: p.session_id, agent_id: p.agent_id, agent_type: p.agent_type,
    model: sig.model || null, tokens: sig.ctx, limit, limit_tokens: limitTokens, action,
    ...(action === 'deny' ? { tool: p.tool_name || null } : {}),
  };
}

// 0.36.23: what else a worker past the hard limit may do for its handoff, and only past it (never for the post-release hold). Called only for a call that
// `refusal` has already refused, and `find` works out the worker's own record and the brief's deliverable lazily, so every other call costs nothing.
//   - a Bash command that the parser (handoff-append.mjs shellHandoffCheck) accepts: plain appends to and reads of the record or the deliverable (PowerShell stays git-only);
//   - Grep with `path` exactly the worker's own record;
//   - Write, Edit, MultiEdit or Read of exactly the brief's one deliverable.
// Returns true (let it through), a string (the reason to show instead of the git one: the command was aimed at the record or the deliverable), or null
// (the refusal stands as it was). Never throws: an error is the old answer.
const basenameLow = (s, win) => { const t = String(s).replace(/\\/g, '/'); const b = t.slice(t.lastIndexOf('/') + 1); return win ? b.toLowerCase() : b; };
function aimedAt(command, paths, platform) {
  const win = platform === 'win32';
  const c = String(command).replace(/\\/g, '/');
  const hay = win ? c.toLowerCase() : c;
  return paths.some((p) => { const b = p ? basenameLow(p, win) : ''; return b.length > 0 && hay.includes(b); });
}
export function handoffExtra(p, find) {
  try {
    if (!find || typeof find.record !== 'function' || typeof find.deliverable !== 'function') return null;
    const platform = find.platform || process.platform;
    const name = String((p && p.tool_name) || '');
    const input = (p && p.tool_input && typeof p.tool_input === 'object') ? p.tool_input : {};
    if (name === 'Bash') {
      if (typeof input.command !== 'string') return null;
      const record = find.record() || null;
      const deliverable = find.deliverable() || null;
      if (!record && !deliverable) return null;
      const r = shellHandoffCheck(input.command, { record, deliverable }, platform);
      if (r === null) return true;
      return typeof r === 'string' && r && aimedAt(input.command, [record, deliverable], platform) ? r : null;
    }
    if (name === 'Grep') {
      if (typeof input.path !== 'string' || !input.path) return null;
      const record = find.record();
      return record && samePath(input.path, record, platform) ? true : null;
    }
    if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'Read') {
      if (typeof input.file_path !== 'string' || !/\.md$/i.test(input.file_path)) return null;
      const deliverable = find.deliverable();
      return deliverable && samePath(input.file_path, deliverable, platform) ? true : null;
    }
    return null;
  } catch { return null; }
}

// null: nothing to do. { row, why } : deny this call (`why`: the Bash reason, else null). Cheap exits first. A compaction with no request after it
// yet leaves ctx at its pre-compaction size, so it never denies. `find` (0.36.23, optional): { record(), deliverable(), platform }, see handoffExtra.
export function hardCheck(p, sig, cfg, find = null) {
  if (!cfg.on) return null;
  const held = !!cfg.held;
  if (!held && (!(cfg.hard > 0) || !sig || typeof sig.ctx !== 'number' || sig.ctx < cfg.hard)) return null;
  if (!held && sig.boundary && sig.turnsAfterBoundary === 0) return null;
  if (!held && isExempt(p.agent_type, cfg.exempt)) return null;
  const why = refusal(p);
  if (why === null) return null;
  let shown = why;
  if (!held && find) {
    const more = handoffExtra(p, find);
    if (more === true) return null;
    if (typeof more === 'string') shown = more;
  }
  const bash = p.tool_name === 'Bash' || p.tool_name === 'PowerShell';
  return { row: handoffRow(p, sig || {}, held ? 'hold' : 'hard' /* N6: row limit 'hold' stands for the spec's reason release-hold; the hold is not tied to a version, only the operator's clear lifts it */, 'deny', held ? 0 : cfg.hard), why: bash ? shown : null, held };
}
