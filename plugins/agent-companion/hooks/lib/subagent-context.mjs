// Subagent context notice: tell a subagent, WHILE IT RUNS, that its own context
// has grown past `subagent_context_notice_tokens` (default 110000; 0 is off) or
// that it has just compacted, and tell the lead about it when the subagent
// stops.
//
// --- Mid-run delivery (verified 2026-10-02) ------------------------------------
// A PreToolUse hook fires inside a subagent's own tool loop. Its payload
// carries agent_id and agent_type (absent on the main thread) and
// transcript_path, which is the LEAD's transcript, not the subagent's. A
// PreToolUse hookSpecificOutput.additionalContext reaches that subagent's
// model: a `claude -p` run with a hook that returned a codeword for Bash calls
// carrying an agent_id had a general-purpose subagent report the codeword back.
// So hooks/subagent-context.mjs (PreToolUse, no matcher) reads the subagent's
// own transcript, derived the way lib/runaway.mjs does, and injects once.
//
// --- What is measured ------------------------------------------------------------
// Context size is the latest assistant record's input + cache_read + cache
// write tokens: what that request sent. After a compaction that figure drops,
// so the size notice rides on "past the threshold now" and a compaction is its
// own signal: a `compact_boundary` system record in the transcript, with at
// most BOUNDARY_FRESH_TURNS assistant requests after it (a boundary from long
// ago, seen the first time this hook runs on a resumed worker, is not "just
// compacted"). With autoCompactWindow at 200000 a worker compacts long before
// 300000, so the compaction signal is the one that usually fires.
//
// The size notice is the HANDOFF notice (0.31.54): finish the step, commit and push WIP, write
// <task>-handoff.md (done, remaining, files touched, branch and sha, the exact next step) and return "DONE: partial, handoff at <path>", so the lead
// continues from the file with a fresh worker on the same rung. Default 110000, from operator data of 2026-11-13: long
// workers averaged 133k tokens of context per call, and every call re-reads it; at the old 300000 default the size
// notice almost never fired, because a worker compacts first.
//
// Reads are BOUNDED: the last CTX_TAIL_BYTES of the file, widened once to
// CTX_TAIL_WIDE_BYTES when the narrow tail holds no assistant record (a huge
// tool result sits last). Fails open everywhere.
//
// --- Once ----------------------------------------------------------------------------
// An exclusive-create claim per (agent, kind[, boundary]): the size notice fires
// once per agent, the compaction notice once per compaction. Each firing is
// recorded in telemetry subagent-context.jsonl and in a per-agent events file
// under state/, which hooks/runaway-check.mjs (SubagentStop) turns into a line
// in the lead's notice, next to the runaway flags. A worker whose PreToolUse
// never saw the signal (it crossed on its last turn, or made no tool call) is
// caught at SubagentStop by the same read, phase "stop".

import {
  openSync, fstatSync, readSync, closeSync, mkdirSync, writeFileSync, appendFileSync, readFileSync,
  statSync, renameSync, utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalTaskType, stateDir, stateRootPath } from './context.mjs';
import { sweepDir } from './state-ttl.mjs';
import { BRIEF_ROLES, briefDeclarations, briefMarksPlanLeg, declarationValue } from './brief-directives.mjs';
import { safe } from './runaway.mjs';
import { legsOf } from './legs.mjs';

export const CONTEXT_DEFAULT_TOKENS = 110000;
export const CTX_TAIL_BYTES = 1024 * 1024;
export const CTX_TAIL_WIDE_BYTES = 8 * 1024 * 1024;
export const BOUNDARY_FRESH_TURNS = 3;
const PRUNE_EVERY_MS = 3600000;
const PRUNE_RETRY_MS = 300000; // after a failed child start: the next try is 5 minutes out, not an hour and not on every call

function readTail(path, bytes) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    if (!size) return { lines: [], partial: false };
    const start = Math.max(0, size - bytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // may begin mid-record
    return { lines, partial: start > 0 };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function ctxOf(msg) {
  const u = msg.usage || {};
  const w5 = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const w1 = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const flat = u.cache_creation_input_tokens;
  return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (typeof flat === 'number' ? flat : w5 + w1);
}

// { ctx, model, turnsAfterBoundary, boundary: { id, trigger, preTokens } | null,
//   partial } or null when the file cannot be read or holds no assistant
// record in the window. `boundary` is the LAST compact_boundary in the window;
// `turnsAfterBoundary` counts distinct assistant requests after it.
export function readContextSignal(path) {
  if (!path) return null;
  for (const bytes of [CTX_TAIL_BYTES, CTX_TAIL_WIDE_BYTES]) {
    const t = readTail(path, bytes);
    if (!t) return null;
    let lastAssistant = null;
    let boundary = null;
    let after = new Set();
    let anon = 0;
    for (const line of t.lines) {
      const isA = line.includes('"type":"assistant"');
      const isB = !isA && line.includes('"compact_boundary"');
      if (!isA && !isB) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec) continue;
      if (isB && rec.type === 'system' && rec.subtype === 'compact_boundary') {
        boundary = {
          id: String(rec.uuid || rec.timestamp || 'boundary'),
          trigger: rec.compactMetadata?.trigger || null,
          preTokens: rec.compactMetadata?.preTokens ?? null,
        };
        after = new Set();
      } else if (isA && rec.type === 'assistant') {
        const msg = rec.message || {};
        if (msg.model === '<synthetic>') continue;
        lastAssistant = msg;
        after.add(rec.requestId || msg.id || `anon-${anon += 1}`);
      }
    }
    if (lastAssistant || bytes === CTX_TAIL_WIDE_BYTES || !t.partial) {
      if (!lastAssistant) return null;
      return {
        ctx: ctxOf(lastAssistant), model: lastAssistant.model || '', boundary,
        turnsAfterBoundary: boundary ? after.size : null, partial: t.partial,
      };
    }
  }
  return null;
}

// --- Once-per-event claims and the per-agent events file -------------------------

function claimDir() { return join(stateDir(), 'subagent-context-claims'); }
function eventsDir() { return join(stateDir(), 'subagent-context'); }

export function claimOnce(key) {
  try {
    mkdirSync(claimDir(), { recursive: true });
    writeFileSync(join(claimDir(), `${safe(key)}.seen`), '', { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

// A small per-key stamp (a JSON object, overwritten) in the same claims directory: the
// worker one-wait guard keeps "when did this agent last match" here. Best effort both ways.
export function writeStamp(key, obj) {
  try {
    mkdirSync(claimDir(), { recursive: true });
    // Atomic: write a temp file, then rename over the stamp, so a reader never sees a half-written stamp.
    const dest = join(claimDir(), `${safe(key)}.stamp`);
    const tmp = `${dest}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj));
    renameSync(tmp, dest);
    return true;
  } catch {
    return false;
  }
}

export function readStamp(key) {
  try {
    const o = JSON.parse(readFileSync(join(claimDir(), `${safe(key)}.stamp`), 'utf8'));
    return o && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

export function recordEvent(agentId, ev) {
  try {
    mkdirSync(eventsDir(), { recursive: true });
    appendFileSync(join(eventsDir(), `${safe(agentId)}.jsonl`), `${JSON.stringify(ev)}\n`);
  } catch { /* best effort */ }
}

export function readEvents(agentId) {
  const out = [];
  let text = '';
  try { text = readFileSync(join(eventsDir(), `${safe(agentId)}.jsonl`), 'utf8'); } catch { return out; }
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

// At most once an hour: with a large state directory the stat of every file cost seconds, and nothing is
// past the TTL for days. The stamp file's mtime is the throttle (same shape as advisory-prune.stamp).
// Returns false when skipped, true when it ran.
// 0.36.12: a plain path (no stateDir(), which stats the state root and its README), so the gate check on the hook path is one stat.
const statePath = (...parts) => join(stateRootPath(), 'state', ...parts);
const pruneGate = () => statePath('subagent-context-prune.stamp');
// The throttle: true when this caller owns the prune now, and the stamp is written (before any file is touched).
// A stamp that cannot be written (read-only or full state directory) means nothing is claimed: with no stamp the gate would never close,
// and the hook would start a child on every subagent call. There is nothing to sweep in a directory nothing can be written to.
function claimPrune(now) {
  const gate = pruneGate();
  try { if (now - statSync(gate).mtimeMs < PRUNE_EVERY_MS) return false; } catch { /* first run */ }
  try { mkdirSync(stateDir(), { recursive: true }); writeFileSync(gate, String(now)); } catch { return false; }
  return true;
}
// The sweep itself, no throttle: every claim and event file past the TTL.
export function pruneContextFiles(now = Date.now()) {
  for (const dir of [statePath('subagent-context-claims'), statePath('subagent-context')]) sweepDir(dir, { now, recursive: true });
}
export function pruneContextState(now = Date.now()) {
  if (!claimPrune(now)) return false;
  pruneContextFiles(now);
  return true;
}
// The hook's way in (0.36.10): the sweep stats thousands of files (1.2 s on an idle machine), and the dispatcher cuts a handler at its
// own timeout and drops its output, so a sweep on the handler's path could turn a deny into a pass. The same throttle and stamp, but the
// sweep runs in a detached child (no window, no pipe to the dispatcher), so the handler goes straight on to its verdict. Returns false
// when the stamp is fresh, true when a child was started. If the child cannot be started (a throw, or an 'error' event) the stamp is
// back-dated so the next try is 5 minutes out: a permanent spawn failure costs one attempt per 5 minutes, not one per subagent call.
// 0.36.12: the hook calls this on every subagent call (a fresh stamp costs one stat), and the child now sweeps the long-run, allowance and
// state/step-budget leftovers too (hooks/lib/subagent-context-prune-run.mjs), which no longer have a sweep of their own on the hook path.
const PRUNE_SCRIPT = fileURLToPath(new URL('./subagent-context-prune-run.mjs', import.meta.url));
function backOffPrune(now) {
  try {
    const t = (now - (PRUNE_EVERY_MS - PRUNE_RETRY_MS)) / 1000;
    utimesSync(pruneGate(), t, t);
  } catch { /* best effort: with no stamp the next call simply retries */ }
}
export function schedulePruneContextState(now = Date.now(), { script = PRUNE_SCRIPT, spawnFn = spawn } = {}) {
  if (!claimPrune(now)) return false;
  try {
    const child = spawnFn(process.execPath, [script], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
    child.on('error', () => backOffPrune(now));
    child.unref();
  } catch { backOffPrune(now); }
  return true;
}

// Which kinds fire for this signal. `fresh` demands a boundary that is just
// behind the agent (the PreToolUse path); the SubagentStop path accepts any
// boundary in the window. Claims are taken here, so a caller that gets a kind
// back owns it.
export function claimSignals(agentId, sig, threshold, { fresh }) {
  const kinds = [];
  if (!sig) return kinds;
  if (sig.boundary && (!fresh || sig.turnsAfterBoundary <= BOUNDARY_FRESH_TURNS)
    && claimOnce(`compact-${agentId}-${sig.boundary.id}`)) kinds.push('compaction');
  if (threshold > 0 && sig.ctx >= threshold && claimOnce(`size-${agentId}`)) kinds.push('size');
  return kinds;
}

export const fmtTokens = (n) => Number(n).toLocaleString('en-US');

// The line a worker returns when it hands off at the size notice; the lead's resume rule reads it (hooks/lib/rules.mjs).
export const HANDOFF_RETURN = 'DONE: partial, handoff at <path>';

// 0.36.23: the notice, the hard-stop deny and the end guard all say HOW a worker adds to its record: Edit on that file, after a Read (a refresh of the
// record makes an earlier Read stale), and where the findings go: the brief's one deliverable when it has one, else the record itself.
export const nameablePath = (s) => (typeof s === 'string' && s && s.length <= 400 && !/[\r\n`]/.test(s) ? s : '');
export const EDIT_RECORD = 'Read it, then Edit it to add';
export const EDIT_RECORD_REFRESHED = 'Read it again (it was refreshed), then Edit it to add'; // only on the refusal where the plugin refreshed the record
export const deliverableNote = (d) => `Findings go to ${d}; Write or Edit works on it.`;
// The size notice's order when the brief names an output file: that file first, the record second.
const firstFile = (d) => `first write ${d} (Write or Edit works on it), so your findings are in the file your brief names.`;
// The brief forbids writing where the record is kept (auto-handoff.mjs recordBanned): no ask to write it, the final reply is the handoff.
export const REPORT_IS_HANDOFF = 'Your brief forbids writing where the handoff record is kept, so write no handoff record: put what is done, what is left and the exact next step in your final reply, starting "DONE: partial".';

// Which handoff text a worker gets: 'writer' (commit, push, handoff file) or 'readonly' (write what you have to the detail or plan
// file and return; never commit or push). Read-only: a reviewer, lookup, operate or other ROLE; a brief that marks itself the plan
// leg; with no ROLE, a TYPE that is code-review, a lookup type or operate; the built-in Explore, Plan and claude-code-guide agents.
// A writer, fixer, lander or docs ROLE, a writing TYPE, and a brief that declares neither (or cannot be read) get the writer text.
const READONLY_ROLES = ['reviewer', 'lookup', 'operate', 'other'];
const READONLY_TYPES = ['code-review', 'lookup', 'research', 'survey', 'explore', 'verify', 'operate'];
const READONLY_BUILTIN = ['explore', 'plan', 'claude-code-guide'];
export function noticeVariant(brief, agentType = '') {
  try {
    const at = String(agentType || '').toLowerCase();
    if (READONLY_BUILTIN.includes(at.slice(at.indexOf(':') + 1))) return 'readonly';
    const text = String(brief || '');
    if (!text.trim()) return 'writer';
    const decls = briefDeclarations(text);
    const pt = declarationValue(decls, 'TYPE', /([a-z][a-z0-9-]*)\b/.source);
    const ptype = pt ? (canonicalTaskType(pt[1].toLowerCase())?.name || pt[1].toLowerCase()) : null;
    // A plan marker counts for a type that has a plan leg, or for a brief that declares no type.
    if (briefMarksPlanLeg(text) && (!ptype || legsOf(ptype))) return 'readonly';
    const rm = declarationValue(decls, 'ROLE', `(${BRIEF_ROLES.join('|')})\\b`);
    if (rm) return READONLY_ROLES.includes(rm[1].toLowerCase()) ? 'readonly' : 'writer';
    const tm = declarationValue(decls, 'TYPE', /([a-z][a-z0-9-]*)\b/.source);
    if (!tm) return 'writer';
    const raw = tm[1].toLowerCase();
    const type = canonicalTaskType(raw)?.name || raw;
    return READONLY_TYPES.includes(type) ? 'readonly' : 'writer';
  } catch { return 'writer'; }
}

// What a handoff file holds, in the one wording the notice, the deny reason and the writer clause share.
export const HANDOFF_FIELDS = 'done, remaining, files touched, branch and sha, the exact next step';
// How to write it (0.31.65): the next worker reads this file first, so it stays short and points instead of pasting.
export const HANDOFF_STYLE = 'under 4,000 chars, no pasted code';
export const kTokens =(n) => `${Math.round(Number(n) / 1000)}K`;

// The text the subagent sees. A compaction alone is informative only: workers compact and keep going (operator decision
// 2026-10-27), so no wrap-up and no return is asked. The size notice is the handoff request (0.31.60 wording: "Context at <N>K,
// limit <hard>K: ..."), and so is a size-plus-compaction message. `info` = { ctx, hard }: the worker's context now and the hard limit
// (0 or absent: no limit is named).
export function subagentNoticeText(kinds, threshold, variant = 'writer', info = {}) {
  if (!kinds.includes('size')) {
    return '[agent-companion] You compacted; re-read only what the next step needs and continue.';
  }
  const ctx = Number.isFinite(info.ctx) ? info.ctx : threshold;
  const hard = Number(info.hard) > 0 ? Number(info.hard) : 0;
  const ctxHead = `[agent-companion] ${kinds.includes('compaction') ? 'You just compacted. ' : ''}Context at ${kTokens(ctx)}${hard ? `, limit ${kTokens(hard)}` : ''}: `;
  const lead = `${ctxHead}finish the current step, `;
  // 0.31.67: the plugin has already written the record (brief, git state, edited files, test runs, last messages): the worker only adds next steps.
  const auto = typeof info.auto === 'string' && info.auto && !/[\r\n`]/.test(info.auto) ? info.auto : '';
  const del = nameablePath(info.deliverable);
  if (info.banned) return `${lead}${variant === 'readonly' ? 'then stop reading. ' : 'commit and push WIP. '}${REPORT_IS_HANDOFF}${del ? ` Your deliverable is ${del}: Write or Edit works on it.` : ''}`;
  if (variant === 'readonly') {
    if (auto) return del
      ? `${ctxHead}${firstFile(del)} Then the record is at ${auto}; Read it, then Edit it to add at most 10 lines of what is left under its heading. Return "${HANDOFF_RETURN.replace('<path>', auto)}".`
      : `${ctxHead}the record is at ${auto}; Read it, then Edit it to add at most 10 lines of findings and what is left under its heading, and return "${HANDOFF_RETURN.replace('<path>', auto)}".`;
    return `${lead}write your findings so far to ${del ? `${del} (Write or Edit works on it)` : 'your detail file (or the plan file your brief names)'} and return them with what is left; you edit nothing in the repo, so there is nothing to hand off but the findings.`;
  }
  if (auto) return del
    ? `${ctxHead}${firstFile(del)} Then the record is at ${auto}; Read it, then Edit it to add at most 10 lines of next steps under its heading. Push anything safe and return "${HANDOFF_RETURN.replace('<path>', auto)}".`
    : `${ctxHead}the record is at ${auto}; Read it, then Edit it to add at most 10 lines of next steps and findings under its heading, push anything safe, and return "${HANDOFF_RETURN.replace('<path>', auto)}".`;
  // 0.31.66: the handoff file starts with the worker's own transcript path, so a successor can search it instead of asking.
  const tr = typeof info.transcript === 'string' && info.transcript && !/[\r\n`]/.test(info.transcript)
    ? ` Top line: transcript: ${info.transcript}` : '';
  return `${lead}${del ? `write ${del} first (Write or Edit works on it), then ` : ''}commit and push WIP, write <task>-handoff.md (done, remaining, files, branch and sha, next step; ${HANDOFF_STYLE}), end with "${HANDOFF_RETURN}".${tr}`;
}
