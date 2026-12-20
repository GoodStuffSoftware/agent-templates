// Per-session outcome counters for the feature ledger's holdout comparisons (0.35.0, leg L4).
//
// A holdout compares a feature-specific counter between treated and control sessions (registry
// `holdout.outcome { counter, unitsPer }`). This module turns one session's raw Claude Code transcript lines into
// those counters, one line at a time, so the ledger scan can feed it inside its existing line loop:
//
//   const st = {};                                  // one state per transcript file
//   for (const line of lines) outcomeCounters(line, st);   // `line` is the raw string or the parsed object
//   const counters = finalizeOutcomes(st);          // { git_state_calls: { count, units }, ... }
//
// units = summed units of the counted events where they can be measured, else 0 (the ledger then falls back to the
// registry's `unitsPer`). Result sizes use keptOutUnits() from feature-ledger-units.mjs (the ledger's own conversion);
// a wake window's cost is the summed usage of the calls inside it, with callUnits() from the same module (the lib's usage formula).
// dialog_queue_minutes carries MINUTES in `count` and 0 in `units`
// (minutes are the outcome; they are not usage units).
//
// Line shapes (checked against real transcripts, never copied): assistant lines carry message.content tool_use blocks
// { id, name, input }; user lines carry tool_result blocks { tool_use_id, content: string | [{type:'text',text}] };
// a background helper's final message arrives as a user line whose content starts with <task-notification>, with
// <task-id> (the agentId of the async launch result) and <result>; queue-operation lines mark queued items.
// Only line types assistant, user, system:compact_boundary and queue-operation are read; everything else is skipped.

import { createHash } from 'node:crypto';
import { keptOutUnits, callUnits } from './feature-ledger-units.mjs';
import { briefSketch, sketchSimilarity } from '../../hooks/lib/brief-match.mjs';
import { briefDeclarations, declarationValue } from '../../hooks/lib/brief-directives.mjs';

export const OUTCOME_COUNTERS = ['git_state_calls', 'noop_wakes', 'post_compact_rereads', 'memory_file_reads', 'dialog_queue_minutes', 'review_fix', 'redo_followons'];

export const REREAD_TURNS = 20; // turns after a compact_boundary in which a re-read counts
const REDO_FOLLOWON_MATCHES = 3; // earlier close matches at which a spawn is a follow-on (the retired redo alert fired at 2)
const REDO_WINDOW_MS = 24 * 3600 * 1000;
const REDO_SIMILARITY = 0.5;

// The TYPE a brief declares, lowercase ('' when none): spawns are only compared within one type.
function briefType(text) {
  try {
    const m = declarationValue(briefDeclarations(String(text || '')), 'TYPE', /([a-z][a-z0-9-]*)\b/.source);
    return m ? m[1].toLowerCase() : '';
  } catch { return ''; }
}
const ENQUEUE_PAIR_MS = 50; // an enqueue answered by a dequeue this fast was not a wait
const DIALOG_WAIT_CAP_MS = 120 * 60000; // per dialog: a question left open for hours counts as two hours at most


const GIT_STATE_RE = /(?:^|[\s;&|(])git\s+(?:-C\s+\S+\s+|-c\s+\S+\s+)*(?:status|rev-parse|fetch|branch\s+--show-current|log\s+(?:-1\b|-n\s*1\b|--max-count[= ]1\b))/;
const MEMORY_FILE_RE = /\/memory\/[^/]+\.md$/i;
const VERDICT_FIX_RE = /(?:^|[\n>])[\s*]*VERDICT:\s*\**\s*FIX\b/;
const WAKE_TOOLS = new Set(['ScheduleWakeup', 'Monitor']);

const fresh = () => ({
  counters: Object.fromEntries(OUTCOME_COUNTERS.map((k) => [k, { count: 0, units: 0 }])),
  tools: new Map(), // tool_use id -> { name, ... } until its result arrives
  reads: new Set(), // normalised paths read so far
  compacts: [], // open post-compact windows
  turnIds: new Set(), // assistant message ids seen (turn counting)
  callU: new Map(), // assistant message id -> usage units (max over its lines)
  win: null, // open wake window { ids:Set, sig:[] }
  prevSig: null, // signature of the previous closed wake window
  monitorTasks: new Set(), // task ids and tool_use ids of Monitor calls
  dialogs: new Map(), // AskUserQuestion tool_use id -> { ts, pending:[enqueue ts] }
  lastEnq: null,
  spawns: [], // earlier non-review spawns { type, sketch, ts }
  reviews: new Map(), // async agentId -> true (reviewer spawn awaiting its notification)
  reviewDone: new Set(),
});

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase() + ':');
const hash = (t) => createHash('sha1').update(String(t)).digest('hex').slice(0, 12);
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('') : '');
const tsOf = (j) => { const t = Date.parse(j.timestamp); return Number.isFinite(t) ? t : NaN; };

// Paths a Bash command prints with plain `cat` (one simple command, no redirection into the pipe's head).
function catPaths(cmd) {
  const m = /^\s*cat\s+([^|;&<>]+?)\s*(?:[|;&].*)?$/s.exec(String(cmd || ''));
  if (!m) return [];
  return m[1].split(/\s+/).map((t) => t.replace(/^["']|["']$/g, '')).filter((t) => t && !t.startsWith('-'));
}

function isReviewBrief(text) {
  try {
    const d = briefDeclarations(String(text || ''));
    const ty = declarationValue(d, 'TYPE', /([a-z][a-z0-9-]*)\b/.source);
    if (ty && ty[1].toLowerCase() === 'code-review') return true;
    const ro = declarationValue(d, 'ROLE', /([a-z]+)\b/.source);
    return !!ro && ro[1].toLowerCase() === 'reviewer';
  } catch { return false; }
}

function closeWindow(s, counters, win, prevSig) {
  if (!win) return prevSig;
  const sig = win.sig.join('|');
  if (prevSig !== null && sig === prevSig) {
    const c = counters.noop_wakes;
    c.count += 1;
    for (const id of win.ids) c.units += s.callU.get(id) || 0;
  }
  return sig;
}

function addCall(s, id, u) {
  if (!id) return;
  const old = s.callU.get(id);
  if (old == null || u >= old) s.callU.set(id, u);
  if (s.win) s.win.ids.add(id);
}

function onAssistant(s, j, ts) {
  const msg = j.message || {};
  const id = msg.id || j.requestId || j.uuid;
  if (id && !s.turnIds.has(id)) {
    s.turnIds.add(id);
    for (const w of s.compacts) w.turns += 1;
    s.compacts = s.compacts.filter((w) => w.turns <= REREAD_TURNS);
  }
  const u = callUnits(msg);
  if (u > 0) addCall(s, id, u);
  for (const c of Array.isArray(msg.content) ? msg.content : []) {
    if (c.type !== 'tool_use') continue;
    const inp = c.input || {};
    const rec = { name: c.name };
    if (c.name === 'Bash') {
      const cmd = String(inp.command || '');
      if (GIT_STATE_RE.test(cmd)) rec.git = true;
      for (const p of catPaths(cmd)) onReadPath(s, rec, norm(p));
    } else if (c.name === 'Read') {
      const p = norm(inp.file_path);
      if (p) { if (MEMORY_FILE_RE.test(p)) rec.memory = true; onReadPath(s, rec, p); }
    } else if (c.name === 'ScheduleWakeup') {
      s.prevSig = closeWindow(s, s.counters, s.win, s.prevSig);
      s.win = { ids: new Set(), sig: [] };
    } else if (c.name === 'Monitor') {
      s.monitorTasks.add(c.id);
    } else if (c.name === 'AskUserQuestion') {
      s.dialogs.set(c.id, { ts, pending: [] });
    } else if (c.name === 'Agent') {
      onSpawn(s, c, inp, rec, ts);
    }
    s.tools.set(c.id, rec);
  }
}

// A path read now: a re-read when it was read before an open compaction and not yet counted for it.
function onReadPath(s, rec, p) {
  for (const w of s.compacts) {
    if (w.pre.has(p) && !w.hit.has(p)) { (rec.rereads ||= []).push({ w, p }); }
  }
  s.reads.add(p);
}

function onSpawn(s, c, inp, rec, ts) {
  const prompt = String(inp.prompt || '');
  if (isReviewBrief(prompt)) { rec.review = true; return; }
  const sketch = briefSketch(prompt);
  if (!sketch) return;
  const type = briefType(prompt);
  let matches = 0;
  for (const o of s.spawns) {
    if (o.type !== type) continue;
    if (Number.isFinite(ts) && Number.isFinite(o.ts) && ts - o.ts > REDO_WINDOW_MS) continue;
    if (sketchSimilarity(sketch, o.sketch) >= REDO_SIMILARITY) matches += 1;
  }
  if (matches >= REDO_FOLLOWON_MATCHES) s.counters.redo_followons.count += 1;
  s.spawns.push({ type, sketch, ts });
}

function onResult(s, block, ts) {
  const id = block.tool_use_id;
  const rec = s.tools.get(id);
  const text = textOf(block.content);
  const dlg = s.dialogs.get(id);
  if (dlg) {
    s.dialogs.delete(id);
    // the wait of the queued item: from the FIRST user-facing message that arrived while the question was open to the answer, capped
    // per dialog (a question left open overnight is not a 1000-minute wait)
    const first = dlg.pending.length ? dlg.pending[0] : NaN;
    if (Number.isFinite(ts) && Number.isFinite(first) && ts >= first) s.counters.dialog_queue_minutes.count += Math.min(ts - first, DIALOG_WAIT_CAP_MS) / 60000;
  }
  if (!rec) return;
  s.tools.delete(id);
  const u = keptOutUnits(text.length);
  const cnt = (k) => { s.counters[k].count += 1; s.counters[k].units += u; };
  if (rec.git) cnt('git_state_calls');
  if (rec.memory && !block.is_error) cnt('memory_file_reads');
  for (const r of block.is_error ? [] : rec.rereads || []) {
    if (r.w.hit.has(r.p)) continue;
    r.w.hit.add(r.p);
    cnt('post_compact_rereads');
  }
  if (rec.name === 'Monitor') {
    const m = /task\s+([a-z0-9]+)/i.exec(text);
    if (m) s.monitorTasks.add(m[1]);
  } else if (rec.name === 'ScheduleWakeup') {
    // its own "next wakeup scheduled" text changes every time and says nothing about the check: not part of the signature
  } else if (s.win) {
    s.win.sig.push(hash(text));
  }
  if (rec.review) {
    const am = /agentId:\s*([A-Za-z0-9]+)/.exec(text);
    if (am && /Async agent launched/i.test(text)) s.reviews.set(am[1], true);
    else if (VERDICT_FIX_RE.test(text) && !s.reviewDone.has(id)) { s.reviewDone.add(id); s.counters.review_fix.count += 1; }
  }
}

function onNotification(s, text) {
  const tid = (/<task-id>([^<]+)<\/task-id>/.exec(text) || [])[1];
  const tuid = (/<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text) || [])[1];
  const result = (/<result>([\s\S]*?)(?:<\/result>|$)/.exec(text) || [])[1] || '';
  if (tid && s.reviews.has(tid) && !s.reviewDone.has(tid) && VERDICT_FIX_RE.test(result)) {
    s.reviewDone.add(tid);
    s.counters.review_fix.count += 1;
  }
  if ((tid && s.monitorTasks.has(tid)) || (tuid && s.monitorTasks.has(tuid))) {
    s.prevSig = closeWindow(s, s.counters, s.win, s.prevSig);
    s.win = { ids: new Set(), sig: [hash(text.replace(/<(?:task-id|output-file|tool-use-id)>[^<]*<\/[^>]+>/g, ''))] };
  }
}

function onUser(s, j, ts) {
  const content = j.message?.content;
  if (Array.isArray(content)) {
    for (const b of content) if (b && b.type === 'tool_result') onResult(s, b, ts);
    return;
  }
  const text = textOf(content);
  if (text.startsWith('<task-notification>')) { onNotification(s, text); return; }
  const kind = j.origin?.kind;
  if (kind === 'human' || kind === 'peer') { // a person or a peer interrupted: the next wake is not "consecutive"
    s.win = null; s.prevSig = null; // the open window was cut short: it is dropped, never compared (an interrupted check says nothing)
  }
}

function onQueue(s, j, ts) {
  if (j.operation === 'enqueue') {
    // a background task-notification (a helper finished) is not a message somebody waited to send: it neither counts nor pairs
    if (textOf(j.content).trimStart().startsWith('<task-notification>')) { s.lastEnq = null; return; }
    s.lastEnq = ts;
    for (const d of s.dialogs.values()) d.pending.push(ts);
  } else if (j.operation === 'dequeue' && Number.isFinite(ts) && Number.isFinite(s.lastEnq) && ts - s.lastEnq >= 0 && ts - s.lastEnq < ENQUEUE_PAIR_MS) {
    for (const d of s.dialogs.values()) d.pending.pop(); // the item went straight through: nobody waited
    s.lastEnq = null;
  }
}

// Fold one transcript line into `state` (any object; it is initialised on first use). `line` is the raw JSON text or the
// parsed object. Returns the state. Never throws.
export function outcomeCounters(line, state) {
  try {
    const s = state.o || (state.o = fresh());
    let j = line;
    if (typeof line === 'string') {
      if (!line.startsWith('{"') || line.startsWith('{"type":"api-')) return state;
      if (!(line.includes('"type":"assistant"') || line.includes('"type":"user"') || line.includes('"type":"queue-operation"') || line.includes('"subtype":"compact_boundary"'))) return state;
      j = JSON.parse(line);
    }
    if (!j || typeof j !== 'object') return state;
    const ts = tsOf(j);
    if (j.type === 'assistant') onAssistant(s, j, ts);
    else if (j.type === 'user') onUser(s, j, ts);
    else if (j.type === 'queue-operation') onQueue(s, j, ts);
    else if (j.type === 'system' && j.subtype === 'compact_boundary') s.compacts.push({ pre: new Set(s.reads), turns: 0, hit: new Set() });
  } catch { /* a malformed line must not stop the scan */ }
  return state;
}

// { [counter]: { count, units } } for the lines folded so far. Does not change `state` (the open wake window is closed on a copy).
export function finalizeOutcomes(state) {
  const s = state?.o;
  const out = Object.fromEntries(OUTCOME_COUNTERS.map((k) => [k, { count: 0, units: 0 }]));
  if (!s) return out;
  const c = Object.fromEntries(OUTCOME_COUNTERS.map((k) => [k, { ...s.counters[k] }]));
  closeWindow(s, c, s.win, s.prevSig);
  const r = (x) => Math.round(x * 1e6) / 1e6;
  for (const k of OUTCOME_COUNTERS) out[k] = { count: r(c[k].count), units: r(c[k].units) };
  return out;
}
