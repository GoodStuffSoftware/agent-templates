// Daily checkup: yesterday's plan usage, worked out from local transcripts.
//
// No model call, no network. Once per day the scout starts scripts/daily-checkup.mjs
// as a detached, hidden background process; it reads the transcripts under
// <config dir>/projects (main sessions and subagents) that have grown since the
// last run, adds their usage into hourly buckets, and appends ONE JSON line per
// closed day to state/daily-checkup-history.jsonl. The next MAIN session start
// shows one line about the latest day (hooks/scout-surface.mjs); subagents get
// nothing.
//
// --- Days and weeks (UTC) -------------------------------------------------------
//   A checkup DAY runs 08:00Z to 08:00Z and is named by the date of its start
//   ("2026-10-09" = 10-09T08:00Z to 10-10T08:00Z). A plan WEEK resets Friday
//   16:00Z (WEEK0 below is one such reset). Both are fixed UTC instants.
//
// --- Units ----------------------------------------------------------------------
//   The unit model is the one of the usage study's week scan: every request is
//   priced at the BASELINE (Sonnet) price vector (input, output, 5-minute and
//   1-hour cache writes, cache reads) and multiplied by the model's plan weight.
//   The price vector is the baseline model's, from config/model-pricing.json through
//   scripts/lib/pricing.mjs. The plan WEIGHT of every model comes from one place,
//   config/plan-weights.json (shipped plus the per-user file), through modelWeight()
//   in hooks/lib/plan-allowance.mjs, like the allowance note and the session notice:
//   Sonnet 1, Opus 1.36, Haiku 0.5, Fable 2.75 as shipped; a model that matches no
//   family counts as Opus, as the study did. 100% = the weekly limit option (default: 100 x units per 1% in plan-weights.json, 2860 units).
//   With claude_accounts budgets set, 100% on the day figure is one account's budget (accountsBudget) and 100% on the
//   all-account week is every account's budget added up.
//
// --- Incremental scan ------------------------------------------------------------
//   state/daily-checkup.json holds a byte offset per transcript. A run reads only
//   the bytes after it, and only whole lines. A file whose last lines are an
//   assistant request and which was written to in the last 2 minutes holds that
//   trailing run back until the next run (a request is written as several lines
//   and its output count grows). A request is counted once: its id goes into
//   state/daily-checkup-seen.bin (an 8-byte hash and a minute stamp each), which
//   also covers the copies a resumed or forked session writes into a new file
//   (the same request id, the same timestamp). The first run looks back at most
//   8 days. Everything is bucketed by the request's own timestamp.
//
// --- What a day record holds -----------------------------------------------------
//   See buildDayRecord(). Spawns are counted from the subagent transcripts:
//   one spawn = one subagent file whose first prompt is in the day, classed by
//   the TYPE: and ROLE: lines of that prompt and by the agent type from its
//   .meta.json (the rung). Units per spawn = the class's units CONSUMED in the
//   day divided by the class's spawns STARTED in the day.
//
// Fail-open everywhere: unreadable input is skipped, never thrown to a caller
// that is a hook.

import {
  readFileSync, writeFileSync, existsSync, mkdirSync, openSync, readSync, closeSync, statSync,
  renameSync, appendFileSync, unlinkSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname, relative } from 'node:path';
import { readLines, readLinesCounted, unreadNote } from './read-lines.mjs';
import { fileURLToPath } from 'node:url';
import { stateFile, telemetryDir, stateRootPath, opt, rolloutTable, canonicalTaskType } from '../../hooks/lib/context.mjs';
import { briefDeclarations, declarationValue, BRIEF_ROLES } from '../../hooks/lib/brief-directives.mjs';
import { CEILING_DEFAULT_TOKENS, CEILING_MEASURE_TOKENS } from '../../hooks/lib/context-ceiling.mjs';
import {
  discoverTranscripts, transcriptsRoot, usageOf, contextTokensOf, isCompactBoundary, flattenContent,
} from './transcripts.mjs';
import { planPriceSpecFor, planBaselineModel } from './pricing.mjs';
import { weeklyLimitUnits, weeklyLimitAt, limitDisagreement, modelWeight } from '../../hooks/lib/plan-allowance.mjs';
import { configuredAccounts, accountHistory, accountAt, accountsBudget, weekStartAt } from '../../hooks/lib/account.mjs';
import {
  newFacts, addRequest, addPrompt, pruneFacts, operatorPromptText, toolKindsOf, buildFactsFile, SETTLE_MS,
} from './usage/facts.mjs';
import {
  classToolsOf, assistantText, statusOf, respawnKey, newSpawn, addSpawnRequest, noteCompaction, isOpen, spawnRecord,
} from './usage/spawns.mjs';

export const HOUR_MS = 3600000;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;
export const DAY_OFFSET_MS = 8 * HOUR_MS; // a checkup day starts at 08:00Z
export const WEEK0_MS = Date.parse('2026-07-03T16:00:00Z'); // a Friday 16:00Z plan reset
export const LOOKBACK_DAYS = 8;
export const KEEP_DAYS = 16;
export const CEILING_CTX = 150000; // the fixed subagent context line of unitsOver150k / shareOver150kPct (kept for the history series)

// The active subagent context ceiling, read as hooks/subagent-context.mjs reads
// it (option subagent_ceiling_tokens, default 0 = off). A value that is not a
// positive number (0 turns the nudge off) still measures against 175000
// (CEILING_MEASURE_TOKENS), so shareOverCeilingPct always has a line. The record carries the line beside
// the share (subagent.ceilingTokens).
export function activeCeilingTokens() {
  const n = Number(opt('subagent_ceiling_tokens', CEILING_DEFAULT_TOKENS));
  return Number.isFinite(n) && n > 0 ? n : CEILING_MEASURE_TOKENS;
}
export const DEFAULT_PACE_PCT = 14;
export const HOLD_RECENT_MS = 2 * 60 * 1000;
export const LOCK_STALE_MS = 30 * 60 * 1000;
export const RETRY_MS = 3 * HOUR_MS;
export const ANALYSIS_BUDGET_SECONDS = 20; // the usage-analysis stage of a background checkup stops starting new days after this; the rest resumes next run
export const SURFACE_MAX_AGE_MS = 72 * HOUR_MS;
export const SCHEMA = 1;

export const HISTORY_FILE = 'daily-checkup-history.jsonl';
const STATE_FILE = 'daily-checkup.json';
const SEEN_FILE = 'daily-checkup-seen.bin';
const STATUS_FILE = 'daily-checkup-status.json';
const SURFACED_FILE = 'daily-checkup-surfaced.json';
const LOCK_FILE = 'daily-checkup.lock';
const CEILING_LOG = 'context-ceiling.jsonl';

// Plan weights: config/plan-weights.json, see Units above.
export function nowMs() {
  const fake = process.env.AGENT_COMPANION_FAKE_NOW;
  if (fake) { const t = Date.parse(fake); if (Number.isFinite(t)) return t; }
  return Date.now();
}

export const dayStartMs = (ts) => Math.floor((ts - DAY_OFFSET_MS) / DAY_MS) * DAY_MS + DAY_OFFSET_MS;
export const weekStartMs = (ts) => WEEK0_MS + Math.floor((ts - WEEK0_MS) / WEEK_MS) * WEEK_MS;
export const dayKeyOf = (startMs) => new Date(startMs).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

export function checkupPaths() {
  return {
    state: stateFile(STATE_FILE),
    seen: stateFile(SEEN_FILE),
    history: stateFile(HISTORY_FILE),
    status: stateFile(STATUS_FILE),
    surfaced: stateFile(SURFACED_FILE),
    lock: stateFile(LOCK_FILE),
  };
}

// --- Units --------------------------------------------------------------------

function family(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('fable')) return 'fable';
  return 'opus';
}

let _unitSpec = null;
export function resetUnitCache() { _unitSpec = null; }

// The price vector (the baseline's) and the plan weight (config/plan-weights.json) for one model, or null when
// the baseline itself cannot be priced (then no unit can be computed at all).
function unitSpecFor(model) {
  const key = String(model || '');
  if (!_unitSpec) _unitSpec = new Map();
  if (_unitSpec.has(key)) return _unitSpec.get(key);
  let spec = null;
  try {
    const baseModel = planBaselineModel();
    const base = baseModel ? planPriceSpecFor(baseModel) : null;
    if (base) {
      const w = modelWeight(family(key));
      spec = { inUsd: base.inUsd, outRatio: base.outRatio, r: base.r, w5: base.w5, w1: base.w1, mult: w.weight, status: w.status };
    }
  } catch { spec = null; }
  _unitSpec.set(key, spec);
  return spec;
}

// The plan weight and price vector for one model, with where the weight comes from: always 'plan-weights';
// label M when that weight is measured (or the Sonnet baseline), E when it is an assumed or estimated figure.
export function weightInfoFor(model) {
  const s = unitSpecFor(model);
  if (!s) return { family: family(model), mult: 0, source: 'unpriced', label: 'E', inUsd: 0, outRatio: 0, r: 0, w5: 0, w1: 0 };
  return {
    family: family(model), mult: s.mult, source: 'plan-weights', label: (s.status === 'measured' || s.status === 'baseline') && /haiku|sonnet|opus|fable/i.test(String(model || '')) ? 'M' : 'E',
    inUsd: s.inUsd, outRatio: s.outRatio, r: s.r, w5: s.w5, w1: s.w1,
  };
}

// usage in transcripts.mjs's shape (usageOf). A cache write that carries a
// 5m/1h split is priced by the split; one that carries only the flat total is
// priced as 5m.
export function unitsOf(usage, model) {
  const s = unitSpecFor(model);
  if (!s) return 0;
  const split = (usage.cacheWrite5m || 0) + (usage.cacheWrite1h || 0) > 0;
  const w5 = split ? usage.cacheWrite5m || 0 : usage.cacheWrite || 0;
  const w1 = split ? usage.cacheWrite1h || 0 : 0;
  const usd = (usage.input || 0) * s.inUsd
    + (usage.output || 0) * s.inUsd * s.outRatio
    + w5 * s.inUsd * s.w5
    + w1 * s.inUsd * s.w1
    + (usage.cacheRead || 0) * s.inUsd * s.r;
  return usd * s.mult;
}

// --- The seen store ---------------------------------------------------------------
// 12 bytes per entry: the first 8 bytes of an md5 of the key, then the entry's
// timestamp in minutes (uint32), so old entries can be dropped.

class SeenStore {
  constructor(file) { this.file = file; this.map = new Map(); }
  static hash(key) { return createHash('md5').update(key).digest('hex').slice(0, 16); }
  load() {
    try {
      const b = readFileSync(this.file);
      for (let i = 0; i + 12 <= b.length; i += 12) this.map.set(b.subarray(i, i + 8).toString('hex'), b.readUInt32LE(i + 8));
    } catch { /* none yet, or unreadable: start empty (a request may then be counted twice, never lost) */ }
    return this;
  }
  has(key) { return this.map.has(SeenStore.hash(key)); }
  add(key, tsMs) { this.map.set(SeenStore.hash(key), Math.max(0, Math.floor(tsMs / 60000))); }
  save(pruneBeforeMs) {
    const floor = Math.floor(pruneBeforeMs / 60000);
    const keep = [...this.map].filter(([, m]) => m >= floor);
    const out = Buffer.alloc(keep.length * 12);
    keep.forEach(([h, m], i) => { out.write(h, i * 12, 'hex'); out.writeUInt32LE(m, i * 12 + 8); });
    atomicWrite(this.file, out);
  }
}

function atomicWrite(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

// --- Scan state ------------------------------------------------------------------

// States built from scratch (first run, or a lost/unreadable state file). Their
// seen-requests file is stale by definition (it outlives the state and would make
// the rebuilt scan see every request as already counted), so it is not loaded.
const FRESH_STATES = new WeakSet();

function freshState(cutoffMs) {
  const s = { v: SCHEMA, scanFromMs: cutoffMs, files: {}, hours: {}, days: {}, dataThroughMs: 0, lastScanMs: 0 };
  FRESH_STATES.add(s);
  return s;
}

function loadState(nowT) {
  const p = checkupPaths();
  const s = readJsonSafe(p.state);
  if (s && s.v === SCHEMA && s.files && s.hours && s.days && Number.isFinite(s.scanFromMs)) return s;
  // First run (or unreadable state): look back at most LOOKBACK_DAYS, from the
  // first day boundary at or after that point so every scanned day is whole.
  const lookback = nowT - LOOKBACK_DAYS * DAY_MS;
  let cutoff = dayStartMs(lookback);
  if (cutoff < lookback) cutoff += DAY_MS;
  return freshState(cutoff);
}

const dayAcc = (state, key) => (state.days[key] ||= { spawns: 0, compactions: 0, limitHits: 0, firstLimitMs: 0, type: {}, role: {}, rung: {}, uType: {}, uRole: {}, uRung: {} });
const bump = (o, k, n) => { o[k] = (o[k] || 0) + n; };

function rungOf(agentType) {
  const t = String(agentType || '').replace(/^agent-companion:/, '');
  const m = /^ac-(sonnet|opus)-(low|medium|high|xhigh|max)$/.exec(t);
  if (m) return `${m[1]}/${m[2]}`;
  if (/^ac-haiku$/.test(t)) return 'haiku';
  return t || '(no meta)';
}

function readMetaType(path) {
  try { return JSON.parse(readFileSync(path.replace(/\.jsonl$/i, '.meta.json'), 'utf8')).agentType || ''; } catch { return ''; }
}

function readMetaFull(path) {
  try { return JSON.parse(readFileSync(path.replace(/\.jsonl$/i, '.meta.json'), 'utf8')) || {}; } catch { return {}; }
}

function classOfPrompt(text, rung) {
  const decls = briefDeclarations(text);
  const tm = declarationValue(decls, 'TYPE', '([a-z][a-z0-9-]{0,39})\\b');
  const rm = declarationValue(decls, 'ROLE', `(${BRIEF_ROLES.join('|')})\\b`);
  const type = tm ? tm[1].toLowerCase() : 'none';
  return { t: type, r: rm ? rm[1].toLowerCase() : 'none', g: rung };
}

// The brief's TYPE token when it is a known task-type name (or alias, resolved), else null. Only this token is kept, never brief text.
function knownTaskType(t) {
  if (!t || t === 'none') return null;
  try { const c = canonicalTaskType(t); return c ? c.name : null; } catch { return null; }
}

// --- One file, from its cursor ---------------------------------------------------

const TS_RE = /"timestamp":"([^"]+)"/;

// Calls onLine(offset, Buffer) for every WHOLE line from `start`; returns the
// offset just after the last whole line.
function eachLine(path, start, size, onLine) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return start; }
  try {
    const CH = 16 * 1024 * 1024;
    let pos = start;
    let carry = null;
    let carryOff = start;
    let consumed = start;
    while (pos < size) {
      const n = Math.min(CH, size - pos);
      const b = Buffer.allocUnsafe(n);
      const got = readSync(fd, b, 0, n, pos);
      if (!got) break;
      const chunk = got < n ? b.subarray(0, got) : b;
      const base = carry ? carryOff : pos;
      const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      pos += got;
      let from = 0;
      let i;
      while ((i = buf.indexOf(10, from)) >= 0) {
        if (i > from) onLine(base + from, buf.subarray(from, i));
        from = i + 1;
        consumed = base + from;
      }
      carry = from < buf.length ? Buffer.from(buf.subarray(from)) : null;
      carryOff = base + from;
    }
    return consumed;
  } catch {
    return start;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

// The tool_use ids in one parent-transcript tool_result line whose result is a background LAUNCH ACK
// (the harness's "Async agent launched" line, or the structured toolUseResult equivalent). Only the
// ack shape counts: a foreground reply that merely quotes those words is a completion.
const ACK_WORDS = /async_launched|Async agent launched/i;
const ACK_TEXT = /^\s*Async agent launched/i;
export function launchAckIds(line) {
  const out = new Set();
  if (!ACK_WORDS.test(line)) return out; // the common case: no parse
  let j;
  try { j = JSON.parse(line); } catch { for (const mm of line.matchAll(/"tool_use_id":"([^"]+)"/g)) out.add(mm[1]); return out; } // unreadable: stay conservative, treat as an ack
  const tr = j && j.toolUseResult;
  const structured = !!tr && typeof tr === 'object' && (tr.isAsync === true || tr.status === 'async_launched');
  const blocks = (j && j.message && Array.isArray(j.message.content) ? j.message.content : []).filter((b) => b && b.type === 'tool_result' && typeof b.tool_use_id === 'string');
  for (const b of blocks) {
    if (structured && blocks.length === 1) out.add(b.tool_use_id);
    else if (ACK_TEXT.test(flattenContent(b.content))) out.add(b.tool_use_id);
  }
  return out;
}

// A spawn is complete by signal when the parent transcript holds its tool_result AND no human turn
// continued the worker after that result (a continued worker is running again).
export const completedOf = (facts, a) => !!(a.tu && facts.done && facts.done[a.tu] > (a.cont || 0));

function scanFile(f, fileState, ctx) {
  const { state, seen, cutoffMs, facts } = ctx;
  const isSub = f.kind === 'subagent';
  const pending = new Map(); // request id -> { off, ts, model, usage }
  let trailStart = -1; // offset of the first line of the trailing run of assistant lines
  let cls = fileState.c || null;
  let rung = null;
  // The spawn accumulator of this file (subagent files only, when the fact sink is on).
  const spawnKey = `${f.sessionId || 'unknown'}:${f.agentId || f.path}`;
  const spawnAcc = () => {
    if (!facts || !isSub || facts.landed[spawnKey]) return { status: null }; // a scratch object nobody reads
    let a = facts.spawns[spawnKey];
    if (!a) {
      const meta = readMetaFull(f.path);
      a = facts.spawns[spawnKey] = newSpawn({
        key: spawnKey, sid: f.sessionId || 'unknown', aid: f.agentId || null, proj: f.project || null,
        tu: typeof meta.toolUseId === 'string' ? meta.toolUseId : null,
        rung: rungOf(meta.agentType),
        rk: respawnKey({ description: meta.description, name: meta.name, brief: '' }),
        partial: (fileState.o || 0) > 0, // created after the file's start was already read: the start is unknown
      });
    }
    return a;
  };

  const end = eachLine(f.path, fileState.o || 0, f.size, (off, buf) => {
    const s = buf.toString('utf8');
    const isAssistant = s.includes('"type":"assistant"');
    if (isAssistant) { if (trailStart < 0) trailStart = off; } else trailStart = -1;

    if (isAssistant) {
      if (!s.includes('"usage"')) return;
      const tm = TS_RE.exec(s);
      const ts0 = tm ? Date.parse(tm[1]) : NaN;
      if (Number.isFinite(ts0) && ts0 < cutoffMs) return;
      let j;
      try { j = JSON.parse(s); } catch { return; }
      const m = j.message;
      const ts = Date.parse(j.timestamp);
      // A synthetic "hit your ... limit" message is the harness telling the
      // user a usage limit blocked the request: no billable work, but it is why
      // a day can show zero units. Counted once per uuid into the day record.
      if (ts && ts >= cutoffMs && m && m.model === '<synthetic>' && /hit your .*limit/i.test(flattenContent(m.content))) {
        const key = `l:${j.uuid || `${f.path}@${off}`}`;
        if (!seen.has(key)) {
          seen.add(key, ts);
          const d = dayAcc(state, dayKeyOf(dayStartMs(ts)));
          d.limitHits = (d.limitHits || 0) + 1;
          if (!d.firstLimitMs || ts < d.firstLimitMs) d.firstLimitMs = ts;
        }
        return;
      }
      if (!ts || ts < cutoffMs || !m || !m.usage || !m.model || m.model === '<synthetic>') return;
      const id = j.requestId || m.id || j.uuid;
      if (!id) return;
      const u = usageOf(m.usage);
      const cur = pending.get(id);
      const tools = facts ? toolKindsOf(m.content) : null;
      const cats = facts && isSub ? classToolsOf(m.content) : null;
      if (facts) {
        // Agent/Task calls are remembered so the matching tool_result in the parent transcript can close the spawn.
        if (tools) for (const [k, v] of tools) if (v === 'ag' && ts) facts.agentIds[k] = ts;
        if (isSub) {
          // The worker's own last message: a final end_turn with no pending tool call means it is finished.
          const pendingTool = Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_use');
          spawnAcc().done = m.stop_reason === 'end_turn' && !pendingTool;
        }
      }
      if (facts && isSub) {
        // The final message's STATUS word: the latest assistant record that carries text decides.
        const txt = assistantText(m.content);
        if (txt.trim() && ts >= cutoffMs) spawnAcc().status = statusOf(txt);
      }
      if (!cur) { pending.set(id, { off, ts, model: m.model, usage: u, tools, cats, cwd: j.cwd || null }); return; }
      if (tools) { if (cur.tools) for (const [k, v] of tools) cur.tools.set(k, v); else cur.tools = tools; }
      if (cats) { if (cur.cats) for (const [k, v] of cats) cur.cats.set(k, v); else cur.cats = cats; }
      if (!cur.cwd && j.cwd) cur.cwd = j.cwd;
      cur.ts = Math.min(cur.ts, ts);
      for (const k of Object.keys(u)) cur.usage[k] = Math.max(cur.usage[k], u[k]);
      return;
    }

    if (isSub && s.includes('"subtype":"compact_boundary"')) {
      let j;
      try { j = JSON.parse(s); } catch { return; }
      if (!isCompactBoundary(j)) return;
      const ts = Date.parse(j.timestamp);
      if (!ts || ts < cutoffMs) return;
      const key = `c:${j.uuid || `${f.path}@${off}`}`;
      if (seen.has(key)) return;
      seen.add(key, ts);
      dayAcc(state, dayKeyOf(dayStartMs(ts))).compactions += 1;
      if (facts) { const a = spawnAcc(); if (a.key) noteCompaction(a, ts); }
      return;
    }

    if (facts && s.includes('"tool_result"') && s.includes('"type":"user"')) {
      // A finished Agent/Task call: its tool_result in the parent transcript (a background launch ack is not one).
      const ts0 = Date.parse((TS_RE.exec(s) || [])[1]);
      const acked = launchAckIds(s);
      for (const mm of s.matchAll(/"tool_use_id":"([^"]+)"/g)) if (facts.agentIds[mm[1]] && !acked.has(mm[1])) facts.done[mm[1]] = ts0 || 1;
    }

    if (facts && !isSub && s.includes('"type":"user"') && !s.includes('"tool_result"')) {
      let j;
      try { j = JSON.parse(s); } catch { return; }
      const text = operatorPromptText(j);
      const ts = Date.parse(j.timestamp);
      if (text && ts && ts >= cutoffMs) {
        const key = `p:${j.uuid || `${f.path}@${off}`}`;
        if (!seen.has(key)) {
          seen.add(key, ts);
          addPrompt(facts, { tsMs: ts, sid: f.sessionId || 'unknown', proj: f.project || null, cwd: j.cwd || null, text });
        }
      }
      return;
    }

    if (facts && isSub && cls && s.includes('"type":"user"') && !s.includes('"tool_result"')) {
      // A later human-origin message to a worker that already has its brief: a continued-worker turn.
      let j;
      try { j = JSON.parse(s); } catch { return; }
      if (j.type === 'user' && !j.isMeta) {
        const t = flattenContent(j.message && j.message.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
        const ts = Date.parse(j.timestamp);
        if (t && ts && ts >= cutoffMs) {
          const a = spawnAcc();
          // The worker is running again: it is no longer closed by its earlier end_turn, nor by a parent
          // tool_result older than this turn (see completedOf).
          if (a.key) { a.extra += 1; a.done = false; a.cont = Math.max(a.cont || 0, ts); }
        }
      }
      return;
    }

    if (isSub && !cls && s.includes('"type":"user"')) {
      let j;
      try { j = JSON.parse(s); } catch { return; }
      if (j.type !== 'user') return;
      const text = flattenContent(j.message && j.message.content);
      if (!text) return;
      rung = rung || rungOf(readMetaType(f.path));
      cls = classOfPrompt(text, rung);
      const ts = Date.parse(j.timestamp);
      if (facts) {
        const a = spawnAcc();
        if (a.key) {
          if (ts) { a.start = ts; a.partial = false; }
          const meta = readMetaFull(f.path);
          a.rk = respawnKey({ description: meta.description, name: meta.name, brief: text });
        }
      }
      if (ts && ts >= cutoffMs) {
        const key = `u:${j.uuid || `${f.path}@${off}`}`;
        if (!seen.has(key)) {
          seen.add(key, ts);
          const d = dayAcc(state, dayKeyOf(dayStartMs(ts)));
          d.spawns += 1;
          bump(d.type, cls.t, 1);
          bump(d.role, cls.r, 1);
          bump(d.rung, cls.g, 1);
        }
      }
    }
  });

  // A request still being written: leave its lines for the next run.
  let newOffset = end;
  if (trailStart >= 0 && ctx.holdMs > 0 && f.mtimeMs >= Date.now() - ctx.holdMs) {
    newOffset = trailStart;
    for (const [id, r] of pending) if (r.off >= trailStart) pending.delete(id);
  }

  if (isSub && !cls) cls = { t: 'none', r: 'none', g: rung || rungOf(readMetaType(f.path)) };
  if (facts && isSub && facts.spawns[spawnKey]) { facts.spawns[spawnKey].type = knownTaskType(cls.t); facts.spawns[spawnKey].role = cls.r; }

  const ordered = [...pending.entries()];
  if (facts && isSub) ordered.sort((a, b) => a[1].ts - b[1].ts);
  for (const [id, r] of ordered) {
    if (seen.has(`r:${id}`)) continue;
    seen.add(`r:${id}`, r.ts);
    const units = unitsOf(r.usage, r.model);
    if (!(units > 0)) continue;
    const h = Math.floor(r.ts / HOUR_MS);
    if (facts) addRequest(facts, { tsMs: r.ts, sid: f.sessionId || 'unknown', proj: f.project || null, cwd: r.cwd, model: r.model, sub: isSub, usage: r.usage, tools: r.tools });
    if (facts && isSub) {
      const a = spawnAcc();
      if (a.key) addSpawnRequest(a, { ts: r.ts, model: r.model, usage: r.usage, ctx: contextTokensOf(r.usage), cats: r.cats });
    }
    const b = (state.hours[h] ||= [0, 0, 0]);
    // Option claude_accounts: the same units by minute of the hour, so a session across an account switch splits at the switch time.
    if (ctx.fine) { const fm = ((state.fine ||= {})[h] ||= {}); const mi = Math.floor((r.ts - h * HOUR_MS) / 60000); fm[mi] = Math.round(((fm[mi] || 0) + units) * 1e4) / 1e4; }
    if (r.ts > state.dataThroughMs) state.dataThroughMs = r.ts;
    if (!isSub) { b[0] += units; continue; }
    // b = [main, subagent, over 150K, over the ceiling, the ceiling]. An hour that
    // already holds subagent units without b[4] (a state written before 0.31.24),
    // or whose units were counted against another ceiling, is marked -1: mixed.
    const ceiling = ctx.ceiling ?? CEILING_MEASURE_TOKENS;
    if (b[4] === undefined) { b[3] = 0; b[4] = b[1] > 0 ? -1 : ceiling; } else if (b[4] !== ceiling) b[4] = -1;
    b[1] += units;
    const tokens = contextTokensOf(r.usage);
    if (tokens > CEILING_CTX) b[2] += units;
    if (tokens > ceiling) b[3] += units;
    const d = dayAcc(state, dayKeyOf(dayStartMs(r.ts)));
    bump(d.uType, cls.t, units);
    bump(d.uRole, cls.r, units);
    bump(d.uRung, cls.g, units);
  }

  fileState.o = newOffset;
  if (cls) fileState.c = cls;
}

// --- Facts backfill (an upgraded state) ------------------------------------------------
// The design's "first install backfills 8 days". A state whose cursors were
// advanced before the fact sink existed has no facts for the bytes behind those
// cursors. Rebuild the facts accumulator once: re-read every transcript from its
// start up to the state's own cursor (exactly the bytes the scan has already
// counted), into a fresh accumulator with its own in-memory seen set; the normal
// scan then continues from the cursor. Bytes before the cursor and bytes after
// it are disjoint, so nothing is counted twice and the result equals a full scan.
// What the old accumulator held is dropped (its spawn records began mid-file and
// were partial); day files already written are never rewritten. The window starts
// at the first day boundary inside the last LOOKBACK_DAYS, never before the scan's
// own start. Runs once: `bf` marks the accumulator.
export const FACTS_BACKFILL_VERSION = 1;

export function factsBackfillFrom(state, nowT) {
  const lookback = nowT - LOOKBACK_DAYS * DAY_MS;
  let from = dayStartMs(lookback);
  if (from < lookback) from += DAY_MS;
  let scanFrom = dayStartMs(state.scanFromMs);
  if (scanFrom < state.scanFromMs) scanFrom += DAY_MS;
  return Math.max(from, scanFrom);
}

function backfillFacts(st, root, nowT, mainSeen) {
  const old = st.facts;
  if (old && old.bf) return false;
  const from = factsBackfillFrom(st, nowT);
  if (old && Number.isFinite(old.fromMs) && old.fromMs <= from) { old.bf = FACTS_BACKFILL_VERSION; return false; }
  const facts = newFacts(from);
  facts.agentIds = {};
  facts.done = {};
  if (old && old.landed) facts.landed = { ...old.landed };
  const scratch = { v: SCHEMA, scanFromMs: from, files: {}, hours: {}, days: {}, dataThroughMs: 0, lastScanMs: 0 };
  const seen = new SeenStore(null);
  const ctx = { state: scratch, seen, cutoffMs: from, holdMs: 0, facts, ceiling: activeCeilingTokens() };
  const found = discoverTranscripts(root, { sinceMs: from, main: true, subagents: true, workflows: true, meta: false });
  for (const f of found.files) {
    const rel = relative(root, f.path).split('\\').join('/');
    const cur = st.files[rel] ? st.files[rel].o || 0 : 0;
    // Nothing counted yet, or the file shrank (the scan restarts it from 0 with the sink on): the scan covers it.
    if (!(cur > 0) || cur > f.size) continue;
    try { scanFile({ ...f, size: cur }, { o: 0 }, ctx); } catch { /* one unreadable file never stops the backfill */ }
  }
  // spawns of landed keys stay landed
  for (const k of Object.keys(facts.landed)) delete facts.spawns[k];
  // The saved seen set holds the request keys of these bytes but no prompt keys (an older scan recorded
  // prompts only with the sink on): merge the backfill's keys in, so a prompt copied into a later file
  // (resume, fork) is not counted a second time.
  if (mainSeen) for (const [h, m] of seen.map) if (!mainSeen.map.has(h)) mainSeen.map.set(h, m);
  facts.bf = FACTS_BACKFILL_VERSION;
  st.facts = facts;
  return true;
}

// --- The scan ------------------------------------------------------------------------

export function scanTranscripts({ root = transcriptsRoot(), nowT = nowMs(), holdMs = HOLD_RECENT_MS, state = null, seen = null, ceiling = activeCeilingTokens(), scanOne = scanFile } = {}) {
  const p = checkupPaths();
  const st = state || loadState(nowT);
  const sn = seen || (FRESH_STATES.has(st) ? new SeenStore(p.seen) : new SeenStore(p.seen).load());
  // Facts accumulate beside the hourly buckets. A fresh state starts them with
  // the scan. A state written before the sink existed (or by 0.31.18, which
  // started such a state's facts at the next whole day and so had no closed day
  // to analyse for up to two days) is backfilled once: see backfillFacts.
  if (!st.facts) st.facts = newFacts(FRESH_STATES.has(st) ? st.scanFromMs : dayStartMs(nowT) + DAY_MS);
  if (!FRESH_STATES.has(st)) backfillFacts(st, root, nowT, sn);
  else st.facts.bf ||= FACTS_BACKFILL_VERSION;
  st.facts.spawns ||= {}; // a facts window written by 2a carries no spawn store
  st.facts.landed ||= {};
  st.facts.agentIds ||= {}; // Agent/Task tool_use ids seen -> time
  st.facts.done ||= {}; // ... whose tool_result came back -> time
  const ctx = { state: st, seen: sn, cutoffMs: st.scanFromMs, holdMs, facts: st.facts, ceiling, fine: configuredAccounts().length > 0 };
  const found = discoverTranscripts(root, { sinceMs: Math.max(st.scanFromMs, nowT - KEEP_DAYS * DAY_MS), main: true, subagents: true, workflows: true, meta: false });
  let read = 0;
  let bytes = 0;
  const unread = [];
  for (const f of found.files) {
    const rel = relative(root, f.path).split('\\').join('/');
    const fst = (st.files[rel] ||= { o: 0 });
    if (fst.o > f.size) fst.o = 0; // the file shrank: a different file under the same name
    if (fst.o === f.size) continue;
    const before = fst.o;
    try { scanOne(f, fst, ctx); } catch (e) {
      // One unreadable file never stops the scan; it counts once as not read, never as read.
      unread.push({ file: f.path, why: (e && (e.code || e.message)) || 'read error' });
      continue;
    }
    read += 1;
    bytes += Math.max(0, f.size - before);
  }
  st.lastScanMs = nowT;
  // Forget what can no longer matter.
  const keepFrom = nowT - KEEP_DAYS * DAY_MS;
  for (const h of Object.keys(st.hours)) if (Number(h) * HOUR_MS < keepFrom) delete st.hours[h];
  if (!ctx.fine) delete st.fine; // option unset: a map left from when it was set is dropped, so the file matches 0.31.76
  else if (st.fine) for (const h of Object.keys(st.fine)) if (Number(h) * HOUR_MS < keepFrom) delete st.fine[h];
  pruneFacts(st.facts, keepFrom);
  for (const [k, a] of Object.entries(st.facts.spawns)) if ((a.start || a.t0 || 0) < keepFrom) delete st.facts.spawns[k];
  for (const m of [st.facts.agentIds, st.facts.done]) for (const [k, t] of Object.entries(m)) if (t < keepFrom) delete m[k];
  for (const k of Object.keys(st.facts.landed)) if (!st.facts.landed[k] || Date.parse(`${st.facts.landed[k]}T08:00:00Z`) < keepFrom) delete st.facts.landed[k];
  for (const d of Object.keys(st.days)) if (Date.parse(`${d}T08:00:00Z`) < keepFrom) delete st.days[d];
  for (const [rel, v] of Object.entries(st.files)) {
    try {
      const mt = statSync(join(root, rel)).mtimeMs;
      if (mt < keepFrom) delete st.files[rel];
    } catch { delete st.files[rel]; void v; }
  }
  return { state: st, seen: sn, filesRead: read, bytesRead: bytes, filesSeen: found.files.length, truncated: !!found.truncated, unread, unreadNote: unreadNote(unread) };
}

// --- Rollout schedule and nudge log (read-only here) ---------------------------------

export function readRollout() {
  // The same reading as the config gate (hooks/lib/context.mjs rolloutTable), so
  // a record never lists a change as active that the gate treats as off.
  return Object.entries(rolloutTable()).map(([id, activeFrom]) => ({ id, activeFrom }))
    .sort((x, y) => x.activeFrom - y.activeFrom || x.id.localeCompare(y.id));
}

// Rows of context-ceiling.jsonl (UTC `at`) inside [fromMs, toMs). A missing or
// unreadable log is 0.
// Read line by line, whatever the size. A log that exists but cannot be read is added to `unread` (when given) and the next place is tried.
export function countCeilingNudges(fromMs, toMs, unread = null) {
  for (const dir of [telemetryDir(), stateRootPath(), stateFile('.')]) {
    const file = join(dir, CEILING_LOG);
    let n = 0;
    try {
      for (const line of readLines(file)) {
        if (!line.trim()) continue;
        try {
          const t = Date.parse(JSON.parse(line).at);
          if (t >= fromMs && t < toMs) n += 1;
        } catch { /* corrupt row: skipped */ }
      }
    } catch (e) {
      if (!(e && e.code === 'ENOENT') && Array.isArray(unread)) unread.push({ file, why: (e && (e.code || e.message)) || 'read error' });
      continue;
    }
    return n;
  }
  return 0;
}

// --- A day's record ------------------------------------------------------------------

// `c` = units over the ceiling, `ceiling` = the one ceiling every hour with
// subagent units was counted against, or null when they differ or an hour
// predates the per-hour ceiling (then the day has no shareOverCeilingPct).
function sumHours(state, fromMs, toMs) {
  let m = 0;
  let s = 0;
  let o = 0;
  let c = 0;
  let ceiling;
  for (let h = Math.floor(fromMs / HOUR_MS); h * HOUR_MS < toMs; h += 1) {
    const b = state.hours[h];
    if (!b) continue;
    m += b[0]; s += b[1]; o += b[2];
    if (!(b[1] > 0)) continue;
    c += b[3] || 0;
    const hc = Number.isFinite(b[4]) && b[4] > 0 ? b[4] : null;
    ceiling = ceiling === undefined ? hc : (ceiling === hc ? ceiling : null);
  }
  return { m, s, o, c, ceiling: ceiling ?? null };
}

function classTable(spawns, units) {
  const out = {};
  for (const k of new Set([...Object.keys(spawns), ...Object.keys(units)])) {
    const n = spawns[k] || 0;
    const u = units[k] || 0;
    out[k] = { n, units: r1(u), unitsPerSpawn: n ? r2(u / n) : null };
  }
  return out;
}

// One hour's units as [account|null, units] slices. An hour no history entry (or uncertain interval) touches goes whole to the account
// at its start. An hour a switch falls in is split by the minute each message was sent (state.fine, kept while claude_accounts is set;
// a state without it, or the part of the hour it does not hold, falls back to the account at the hour start). null = no history covers it.
function hourSlices(state, h, history) {
  const b = state.hours[h];
  if (!b) return [];
  const tot = b[0] + b[1];
  if (!(tot > 0)) return [];
  const t0 = h * HOUR_MS;
  const t1 = t0 + HOUR_MS;
  const fine = state.fine && state.fine[h];
  const touched = history.some((e) => {
    const at = Date.parse(e.at);
    const after = e.after ? Date.parse(e.after) : NaN;
    return (at > t0 && at < t1) || (Number.isFinite(after) && after < t1 && at > t0);
  });
  if (!fine || !touched) return [[accountAt(history, t0), tot]];
  const out = [];
  let got = 0;
  for (const [mi, u] of Object.entries(fine)) { out.push([accountAt(history, t0 + Number(mi) * 60000), u]); got += u; }
  if (tot - got > 1e-6) out.push([accountAt(history, t0), tot - got]);
  return out;
}

// Per-account week figures (option claude_accounts): each message's units go to the account active when it was sent (accountAt, split
// at the switch time inside an hour), counted from that account's own weekly reset, against that account's limit at the end of the day.
// Units of hours no switch history covers, or of an account the option does not list, are not any account's: they come back as
// `unattributed` (units since the earliest account week start), so no account reads 0% because of them. An account with no hours still
// gets its line (0%). `dayFromMs` adds dayUnits (the day's own units per account) for the scored pace metric.
export function accountSplit(state, endMs, accounts, history, limit, dayFromMs = null) {
  const ids = new Set(accounts.map((a) => a.id));
  const starts = accounts.map((a) => weekStartAt(a.weekResetUtc, endMs - 1));
  const earliest = Math.min(...starts);
  const units = accounts.map(() => 0);
  const dayUnits = accounts.map(() => 0);
  let unatt = 0;
  let dayUnatt = 0;
  // The loop starts at the earliest week start, or at the start of the day when that is earlier (a week reset inside the day).
  for (let h = Math.floor((dayFromMs !== null ? Math.min(earliest, dayFromMs) : earliest) / HOUR_MS); h * HOUR_MS < endMs; h += 1) {
    for (const [acct, u] of hourSlices(state, h, history)) {
      const i = acct ? accounts.findIndex((a) => a.id === acct) : -1;
      const inDay = dayFromMs !== null && h * HOUR_MS >= dayFromMs;
      if (i < 0 || !ids.has(acct)) { if (h * HOUR_MS >= Math.floor(earliest / HOUR_MS) * HOUR_MS) unatt += u; if (inDay) dayUnatt += u; continue; }
      if (h * HOUR_MS >= starts[i]) units[i] += u;
      if (inDay) dayUnits[i] += u;
    }
  }
  // The day's share of the weekly limit with each account's units over its own limit at the end of the day, plus the units no listed
  // account owns over the single-account limit: `dayShare` (a fraction of one week) and `dayTotal` (units). Equal limits: left to the caller.
  const lims = accounts.map((a) => weeklyLimitAt({ account: a.id, t: endMs - 1, accounts }));
  const dayShare = dayFromMs !== null ? dayUnits.reduce((s, u, i) => s + u / lims[i].limit, 0) + dayUnatt / limit : 0;
  const dayTotal = dayFromMs !== null ? dayUnits.reduce((s, u) => s + u, 0) + dayUnatt : 0;
  const equal = lims.every((l) => l.limit === limit);
  const weeks = accounts.map((a, i) => {
    const wStart = starts[i];
    // The account's own limit at the end of the day (plan-allowance.mjs weeklyLimitAt: typed, then the option, then its fitted figure).
    const wl = lims[i];
    const lim = wl.limit;
    const elapsed = (endMs - wStart) / WEEK_MS;
    const pctSoFar = r2((units[i] / lim) * 100);
    return {
      id: a.id, label: a.label, start: iso(wStart), units: r1(units[i]), limitUnits: lim, pctSoFar,
      ...(wl.differs ? { fittedLimitUnits: wl.fittedLimit, limitNote: limitDisagreement(wl) } : {}),
      elapsedPct: r1(elapsed * 100), paceAtResetPct: r1(elapsed > 0 ? pctSoFar / elapsed : 0), partial: wStart < state.scanFromMs,
      ...(dayFromMs !== null ? { dayUnits: r1(dayUnits[i]) } : {}),
    };
  });
  // dayLimit: the single limit the day's units are divided by so that the day's percent equals dayShare (null: all limits equal, or no day asked for).
  const dayLimit = !equal && dayShare > 0 && dayTotal > 0 ? dayTotal / dayShare : null;
  // combinedLimit: what all accounts may use in a week together, each account's own limit added up (null: no budget configured).
  const combinedLimit = accountsBudget(accounts, endMs - 1) === null ? null : Math.round(lims.reduce((s, l) => s + l.limit, 0) * 1e6) / 1e6;
  return { weeks, dayLimit, combinedLimit, unattributed: unatt > 0.05 ? { units: r1(unatt), pct: r2((unatt / limit) * 100), from: iso(earliest) } : null };
}

export function accountWeeks(state, endMs, accounts, history, limit) {
  return accountSplit(state, endMs, accounts, history, limit).weeks;
}

export function buildDayRecord(state, startMs, { limit = weeklyLimitUnits(), target = DEFAULT_PACE_PCT, computedAt = nowMs(), accounts = null, history = null, unread = null } = {}) {
  const endMs = startMs + DAY_MS;
  // One account's budget in force at the end of this day (the day figure and `unattributed` are shares of one account's week), so a
  // plan change moves the figure from that day on.
  limit = accountsBudget(accounts, endMs - 1) ?? limit;
  const day = sumHours(state, startMs, endMs);
  const total = day.m + day.s;
  const wStart = weekStartMs(endMs - 1);
  const week = sumHours(state, wStart, endMs);
  const weekUnits = week.m + week.s;
  const elapsed = (endMs - wStart) / WEEK_MS;
  const acc = state.days[dayKeyOf(startMs)] || { spawns: 0, compactions: 0, limitHits: 0, firstLimitMs: 0, type: {}, role: {}, rung: {}, uType: {}, uRole: {}, uRung: {} };
  const rollout = readRollout();
  const accts = accounts && accounts.length ? accountSplit(state, endMs, accounts, history || [], limit, startMs) : null;
  // With claude_accounts set and unequal limits, the day's units are measured against each account's own limit (one ratio for the day, so the
  // main/subagent parts add up). Equal limits or no list: exactly the single limit.
  const dayLim = accts && accts.dayLimit ? accts.dayLimit : limit;
  const pct = (u) => r2((u / dayLim) * 100);
  // `week` adds up every account's units, so it is divided by all their budgets added up.
  const weekLimit = (accts && accts.combinedLimit) || limit;
  const wpct = (u) => r2((u / weekLimit) * 100);
  return {
    v: SCHEMA,
    day: dayKeyOf(startMs),
    from: iso(startMs),
    to: iso(endMs),
    computedAt: iso(computedAt),
    dataThrough: state.dataThroughMs ? iso(state.dataThroughMs) : null,
    limitUnits: limit,
    ...(dayLim !== limit ? { dayLimitUnits: dayLim } : {}),
    targetPct: target,
    units: { main: r1(day.m), subagent: r1(day.s), total: r1(total) },
    pct: { main: pct(day.m), subagent: pct(day.s), total: pct(total) },
    vsTargetPct: r2(pct(total) - target),
    week: {
      start: iso(wStart),
      units: r1(weekUnits),
      ...(weekLimit !== limit ? { limitUnits: weekLimit } : {}),
      pctSoFar: wpct(weekUnits),
      elapsedPct: r1(elapsed * 100),
      paceAtResetPct: r1(elapsed > 0 ? wpct(weekUnits) / elapsed : 0),
      partial: wStart < state.scanFromMs,
    },
    ...(accts ? { weeks: accts.weeks, ...(accts.unattributed ? { unattributed: accts.unattributed } : {}) } : {}),
    spawns: {
      total: acc.spawns,
      byType: classTable(acc.type, acc.uType),
      byRole: classTable(acc.role, acc.uRole),
      byRung: classTable(acc.rung, acc.uRung),
    },
    subagent: {
      compactions: acc.compactions,
      compactionsPer100Spawns: acc.spawns ? r1((acc.compactions / acc.spawns) * 100) : null,
      unitsOver150k: r1(day.o),
      shareOver150kPct: day.s > 0 ? r1((day.o / day.s) * 100) : null,
      ceilingTokens: day.ceiling,
      unitsOverCeiling: day.ceiling ? r1(day.c) : null,
      shareOverCeilingPct: day.ceiling && day.s > 0 ? r1((day.c / day.s) * 100) : null,
    },
    ceilingNudges: countCeilingNudges(startMs, endMs, unread),
    limit: { hits: acc.limitHits || 0, firstAt: acc.firstLimitMs ? iso(acc.firstLimitMs) : null },
    changes: {
      active: rollout.filter((c) => c.activeFrom < endMs).map((c) => ({ id: c.id, activeFrom: iso(c.activeFrom) })),
      switchedOn: rollout.filter((c) => c.activeFrom >= startMs && c.activeFrom < endMs).map((c) => c.id),
    },
    scanFrom: iso(state.scanFromMs),
  };
}

// --- History -------------------------------------------------------------------------

export function readHistory(file = checkupPaths().history, unread = null) {
  const out = [];
  for (const line of readLinesCounted(file, { unread })) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (j && typeof j.day === 'string') out.push(j); } catch { /* corrupt line: skipped */ }
  }
  return out;
}

export function checkupOptions() {
  const target = Number(opt('daily_pace_target_pct', DEFAULT_PACE_PCT));
  const accounts = configuredAccounts();
  return {
    // One account (no claude_accounts): its limit by weeklyLimitAt (the option weekly_limit_units, else its fitted figure, else 100 x the shipped
    // units per 1%). With the list set, it is one account's budget (accountsBudget; buildDayRecord adds the budgets up for the
    // all-account week); with no budget in the list, the option or the shipped figure.
    limit: accountsBudget(accounts, nowMs()) ?? weeklyLimitAt(accounts.length ? { account: null, plan: null, accounts: [] } : { accounts }).limit,
    target: target > 0 ? target : DEFAULT_PACE_PCT,
    ...(accounts.length ? { accounts, history: accountHistory() } : {}), // option claude_accounts; unset = the single week above
  };
}

export function factsDir() { return stateFile('usage-facts'); }

// The fit verdict the spawn guard logged for each Agent call (spawns.jsonl, by tool_use_id). Fail-open: {} when unreadable.
export function fitIndex() { return spawnRowIndex().fit; }

// The same read, with the declared task type each spawn row logged (declared_type_resolved, else declared_type): { fit, type } by tool_use_id.
// A missing log gives empty maps. A log that exists but cannot be read to its end adds { file, why } to `unread` (when given), and the maps
// carry `incomplete: true` (the rows read before the error stand).
export function spawnRowIndex(unread = null) {
  const out = { fit: {}, type: {}, incomplete: false };
  const file = join(telemetryDir(), 'spawns.jsonl');
  if (!existsSync(file)) return out;
  const mine = [];
  for (const line of readLinesCounted(file, { unread: mine })) { // no size limit (0.36.21: it returned nothing over 64 MB)
    if (!line.includes('"tool_use_id"') || !(line.includes('"fit"') || line.includes('"declared_type'))) continue;
    try {
      const r = JSON.parse(line);
      if (!r || typeof r.tool_use_id !== 'string') continue;
      if (typeof r.fit === 'string') out.fit[r.tool_use_id] = r.fit;
      const dt = [r.declared_type_resolved, r.declared_type].find((v) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(v));
      if (dt) out.type[r.tool_use_id] = dt;
    } catch { /* a torn line */ }
  }
  if (mine.length) {
    out.incomplete = true;
    if (Array.isArray(unread)) unread.push(...mine);
  }
  return out;
}

// Spawns not yet landed in a day file that are still being worked (carry-over across the day boundary).
// The accumulators themselves live in the scan state (written with the scan cursors, so the two never
// disagree); open.json is their readable mirror, rewritten every run.
export function writeOpenFile(state, nowT) {
  const facts = state.facts;
  if (!facts || !facts.spawns) return false;
  const open = Object.values(facts.spawns).filter((a) => a.n > 0 && isOpen(a, nowT, completedOf(facts, a))).sort((a, b) => (a.start || 0) - (b.start || 0));
  const file = join(factsDir(), 'open.json');
  if (!open.length && !existsSync(file)) return false;
  atomicWrite(file, JSON.stringify({
    schema: 'agent-companion/usage-facts-open', asOf: iso(nowT), spawns: open.map((a) => ({ ...spawnRecord(a), startDay: dayKeyOf(dayStartMs(a.start || a.t0)) })),
  }));
  return true;
}

// The facts file of every closed day that is settled (close + SETTLE_MS), whole
// (inside the facts window) and not yet written. A day file is never rewritten.
// `deferredOut`, when given, receives the day keys held back for a still-open spawn (retried on a later run).
export function writeFactsFiles(state, nowT, deferredOut = null, unread = null) {
  const facts = state.facts;
  if (!facts) return [];
  const out = [];
  let idx = null; // the spawn log index, read once per call and only when a day has spawns
  let firstHour = 0;
  for (const r of Object.values(facts.rows)) if (!firstHour || r.hour < firstHour) firstHour = r.hour;
  const lastClosedStart = dayStartMs(nowT) - DAY_MS;
  for (let s = dayStartMs(Math.max(state.scanFromMs, facts.fromMs)); s <= lastClosedStart; s += DAY_MS) {
    if (s < state.scanFromMs || s < facts.fromMs) continue;
    if (nowT < s + DAY_MS + SETTLE_MS) continue;
    // A day wholly before the first row is "no data", not "no usage": no file.
    if (!firstHour || s + DAY_MS <= firstHour * HOUR_MS) continue;
    const day = dayKeyOf(s);
    const file = join(factsDir(), `${day}.json`);
    if (existsSync(file)) continue;
    // Spawn records land on their start day. A day file is written once, so it waits for its
    // still-open spawns (closed: idle 30 min, or 48 h after the start).
    const mine = Object.values(facts.spawns || {}).filter((a) => a.n > 0 && (a.start || a.t0) >= s && (a.start || a.t0) < s + DAY_MS);
    if (mine.some((a) => isOpen(a, nowT, completedOf(facts, a)))) { if (deferredOut) deferredOut.push(day); continue; }
    // The fit and type of each spawn come from spawns.jsonl. A day file is written once, so when that log could not be read the day waits
    // (counted in `unread`, retried on a later run) instead of being stored without them.
    if (mine.length && !idx) idx = spawnRowIndex(unread);
    if (mine.length && idx.incomplete) { if (deferredOut) deferredOut.push(day); continue; }
    const spawns = mine
      .map((a) => spawnRecord(a, { fit: (a.tu && idx && idx.fit[a.tu]) || null, type: (a.tu && idx && idx.type[a.tu]) || null }))
      .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    atomicWrite(file, JSON.stringify(buildFactsFile(facts, {
      day, startMs: s, endMs: s + DAY_MS, weightsFor: weightInfoFor,
      dataThroughMs: state.dataThroughMs, scanFromMs: state.scanFromMs, computedAtMs: nowT, spawns,
    })));
    for (const a of mine) { delete facts.spawns[a.key]; facts.landed[a.key] = day; }
    out.push(day);
  }
  return out;
}

// The whole run: scan, then append a record for every closed day not yet in the
// history. Returns what it did.
export function runCheckup({ root = transcriptsRoot(), nowT = nowMs(), holdMs = HOLD_RECENT_MS } = {}) {
  const p = checkupPaths();
  const { limit, target, accounts, history } = checkupOptions();
  const scan = scanTranscripts({ root, nowT, holdMs });
  const { state, seen } = scan;
  const unread = [...scan.unread];
  const histUnread = [];
  const have = new Set(readHistory(p.history, histUnread).map((r) => r.day));
  unread.push(...histUnread);
  const lastClosedStart = dayStartMs(nowT) - DAY_MS;
  const written = [];
  for (let s = dayStartMs(state.scanFromMs); s <= lastClosedStart; s += DAY_MS) {
    if (s < state.scanFromMs || have.has(dayKeyOf(s))) continue;
    if (histUnread.length) break; // the history could not be read whole: appending could repeat a day
    const rec = buildDayRecord(state, s, { limit, target, computedAt: nowT, accounts, history, unread });
    mkdirSync(dirname(p.history), { recursive: true });
    appendFileSync(p.history, `${JSON.stringify(rec)}\n`);
    written.push(rec.day);
  }
  // Facts: one file per closed, settled day, written once. Fail-open; the history line above is the contract.
  let factsWritten = [];
  const factsDeferred = [];
  try { factsWritten = writeFactsFiles(state, nowT, factsDeferred, unread); } catch { /* facts are additive: never fail the checkup */ }
  try { writeOpenFile(state, nowT); } catch { /* the mirror is informational */ }
  // Write the cursor and the seen set together, after the history line: a crash
  // before this point re-reads the same bytes and the history guard stops a duplicate line.
  seen.save(nowT - KEEP_DAYS * DAY_MS);
  atomicWrite(p.state, JSON.stringify(state));
  // lastDay means "every closed day up to here is covered". A day whose facts file waits for a still-open
  // spawn is not covered: stop lastDay at the day before the earliest such day, so checkupDue stays true
  // and the next session start (after RETRY_MS) retries it. Without this a deferred day was never retried.
  const lastDay = factsDeferred.length ? dayKeyOf(Date.parse(`${factsDeferred.slice().sort()[0]}T08:00:00Z`) - DAY_MS) : dayKeyOf(lastClosedStart);
  atomicWrite(p.status, JSON.stringify({
    lastRunMs: nowT, lastAttemptMs: nowT, lastDay, written,
  }));
  return { written, factsWritten, filesRead: scan.filesRead, bytesRead: scan.bytesRead, filesSeen: scan.filesSeen, unread, unreadNote: unreadNote(unread), dataThrough: state.dataThroughMs ? iso(state.dataThroughMs) : null };
}

// Rebuild the history record of the named closed days from the saved scan state and replace each one's line in place (a forced re-run:
// `usage-analysis.mjs run --day D --force`). Only with `claude_accounts` set (unset: nothing to re-derive, the file is never touched).
// A day the state does not fully cover is left alone and named in `out.refused` ({ day, why }): before the scan start, not closed yet, or
// with a week (the main one, or any account's) that starts before the oldest hour the state keeps (the scan prunes hours older than
// KEEP_DAYS from its last run), since rebuilding it would write zeros or a week missing its early hours.
// Returns the days rebuilt. Fail-open: [] when there is no state or no history line.
// The rewrite takes the checkup lock (takeLock) so a concurrent daily append cannot be lost between the read and the replace; pass
// lockHeld: true when the caller already holds it (usage-analysis does). Lock busy: nothing is rewritten and the reason goes to `refused`.
export function rebuildHistoryDays(days, { nowT = nowMs(), refused = null, lockHeld = false } = {}) {
  let took = false;
  try {
    if (!lockHeld) {
      if (!takeLock(nowT)) { if (Array.isArray(refused)) for (const d of days) refused.push({ day: d, why: 'the checkup lock is held by a running checkup; retry when it finishes' }); return []; }
      took = true;
    }
    const { limit, target, accounts, history } = checkupOptions();
    if (!accounts || !accounts.length) return [];
    const p = checkupPaths();
    const state = readJsonSafe(p.state);
    if (!state || state.v !== SCHEMA || !state.hours || !Number.isFinite(state.scanFromMs) || !existsSync(p.history)) return [];
    const keepFrom = (Number.isFinite(state.lastScanMs) ? state.lastScanMs : nowT) - KEEP_DAYS * DAY_MS;
    const refuse = (day, why) => { if (Array.isArray(refused)) refused.push({ day, why }); };
    const want = new Set(days);
    const done = [];
    const lines = readFileSync(p.history, 'utf8').split('\n').map((line) => {
      if (!line.trim()) return line;
      let j;
      try { j = JSON.parse(line); } catch { return line; }
      if (!j || !want.has(j.day)) return line;
      const s = Date.parse(`${j.day}T08:00:00Z`);
      if (!Number.isFinite(s) || s < state.scanFromMs || s + DAY_MS > nowT) { refuse(j.day, 'the saved scan state does not cover it (before the scan start, or the day is not closed yet)'); return line; }
      const endMs = s + DAY_MS;
      const earliest = Math.min(weekStartMs(endMs - 1), ...accounts.map((a) => weekStartAt(a.weekResetUtc, endMs - 1)));
      if (earliest < keepFrom) { refuse(j.day, `its week starts ${iso(earliest)}, before the oldest hour the scan state keeps (${KEEP_DAYS} days, from ${iso(keepFrom)}); rebuilding would drop units`); return line; }
      done.push(j.day);
      return JSON.stringify(buildDayRecord(state, s, { limit, target, computedAt: nowT, accounts, history }));
    });
    if (done.length) atomicWrite(p.history, lines.join('\n'));
    return done;
  } catch { return []; } finally { if (took) dropLock(); }
}

// --- Lock, launch ----------------------------------------------------------------------

export function takeLock(nowT = Date.now()) {
  const f = checkupPaths().lock;
  try {
    mkdirSync(dirname(f), { recursive: true });
    try {
      const age = nowT - statSync(f).mtimeMs;
      if (age > LOCK_STALE_MS) unlinkSync(f);
    } catch { /* no lock */ }
    closeSync(openSync(f, 'wx'));
    writeFileSync(f, String(process.pid));
    return true;
  } catch {
    return false;
  }
}

export function dropLock() {
  try { unlinkSync(checkupPaths().lock); } catch { /* already gone */ }
}

// Is a run due: the latest closed day is not yet covered by a finished run, and
// the last attempt was not within RETRY_MS.
export function checkupDue(nowT = nowMs()) {
  const status = readJsonSafe(checkupPaths().status, {}) || {};
  const latestClosed = dayKeyOf(dayStartMs(nowT) - DAY_MS);
  if (status.lastDay === latestClosed) return false;
  if (Number.isFinite(status.lastAttemptMs) && nowT - status.lastAttemptMs < RETRY_MS && nowT >= status.lastAttemptMs) return false;
  return true;
}

export function checkupScriptPath() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'daily-checkup.mjs');
}

// Start the checkup as a detached, hidden background process and return at
// once. The scout and the main-session SessionStart hook both call this; the
// attempt stamp and the lock keep two callers from running it twice.
// Claude Code 2.1.336 stops a Bash call's whole process tree, so a scout call that is stopped can kill this run; the attempt stamp (written
// before the spawn) and the 3 h retry cover it: the next SessionStart launches it again.
export function launchCheckup({ nowT = nowMs(), spawnFn = spawn } = {}) {
  if (process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH) return { launched: false, reason: 'disabled-by-env' };
  if (!opt('daily_checkup', true)) return { launched: false, reason: 'option-off' };
  if (!checkupDue(nowT)) return { launched: false, reason: 'not-due' };
  const p = checkupPaths();
  const prev = readJsonSafe(p.status, {}) || {};
  try { atomicWrite(p.status, JSON.stringify({ ...prev, lastAttemptMs: nowT })); } catch { return { launched: false, reason: 'state-unwritable' }; }
  try {
    const child = spawnFn(process.execPath, [checkupScriptPath(), '--max-seconds', String(ANALYSIS_BUDGET_SECONDS)], {
      detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
    });
    if (child && typeof child.unref === 'function') child.unref();
    return { launched: true };
  } catch {
    return { launched: false, reason: 'spawn-failed' };
  }
}

// --- The SessionStart line --------------------------------------------------------------

function fmtPct(x) { return Number.isFinite(x) ? `${r1(x)}%` : 'n/a'; }

export function formatLine(rec, historyPath) {
  const sw = rec.changes && Array.isArray(rec.changes.switchedOn) && rec.changes.switchedOn.length
    ? `; switched on that day: ${rec.changes.switchedOn.join(', ')}` : '';
  const lim = rec.limit && rec.limit.hits > 0
    ? `; usage limit hit that day${rec.limit.firstAt ? ` (first at ${rec.limit.firstAt})` : ''}` : '';
  const delta = rec.vsTargetPct >= 0 ? `+${r1(rec.vsTargetPct)}` : `${r1(rec.vsTargetPct)}`;
  // Accounts configured: one week-so-far and pace figure per account, each against its own week; otherwise the single week.
  const wk = Array.isArray(rec.weeks) && rec.weeks.length
    ? rec.weeks.map((w) => `${w.label} week so far ${fmtPct(w.pctSoFar)}, pace at reset ${fmtPct(w.paceAtResetPct)}`).join('; ')
      + (rec.unattributed ? `; ${r1(rec.unattributed.units)} units (${fmtPct(rec.unattributed.pct)}) in hours no switch history covers, in no account's week` : '')
      + rec.weeks.filter((w) => w.limitNote).map((w) => `; ${w.label}: ${w.limitNote}`).join('')
    : `week so far ${fmtPct(rec.week.pctSoFar)}, pace at reset ${fmtPct(rec.week.paceAtResetPct)}`;
  return `[agent-companion] Daily checkup ${rec.day} (08:00Z to 08:00Z): ${fmtPct(rec.pct.total)} of the weekly limit `
    + `against the ${fmtPct(rec.targetPct)} target (${delta}); ${wk}${sw}${lim}. `
    + `History: ${historyPath}`;
}

// The line for the latest day not yet shown, or null. Never throws.
export function pendingSurface({ nowT = nowMs() } = {}) {
  try {
    const p = checkupPaths();
    const hist = readHistory(p.history);
    if (!hist.length) return null;
    const rec = hist[hist.length - 1];
    if (!rec.pct || !rec.week || !Number.isFinite(rec.pct.total)) return null;
    const shown = (readJsonSafe(p.surfaced, {}) || {}).day;
    if (typeof shown === 'string' && rec.day <= shown) return null;
    const endMs = Date.parse(rec.to);
    if (!Number.isFinite(endMs) || nowT - endMs > SURFACE_MAX_AGE_MS) return null;
    return { rec, line: formatLine(rec, p.history) };
  } catch {
    return null;
  }
}

export function markSurfaced(day) {
  try { atomicWrite(checkupPaths().surfaced, JSON.stringify({ day })); } catch { /* fail open */ }
}
