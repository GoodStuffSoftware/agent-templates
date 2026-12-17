// Session churn — an OFFLINE aggregate of how much a lead session thrashed.
//
// Per lead (main) session per UTC day, four counts:
//   effort_switches  consecutive API requests whose top-level `effort`
//                    differs from the previous request's (a mid-session
//                    /effort change or a model switch that carried one)
//   tool_error_runs  runs of RUN_LENGTH or more consecutive tool results with
//                    is_error: true, each run counted once
//   corrections      user prompts matching CORRECTION_PATTERNS below
//   review_rounds    parity-type spawns (declared_type whose task type has
//                    weight "parity", e.g. code-review) in spawns.jsonl, made by
//                    the lead; a subagent's own self-review spawn
//                    (caller_is_subagent) is the protocol, not churn
//   writer_spawns    the lead's spawns of a writing task type (not parity, not
//                    one of READ_ONLY_TYPES) that day. review_rounds is judged
//                    against it: a review per writer is normal reviewer traffic
//                    (see crosses()), so only reviews well past the writers count
//
// AGGREGATES ONLY. No message text, prompt text, tool name or file path is
// kept: a row is a session id, a day and integers. The correction matcher
// sees prompt text in memory and throws it away.
//
// Written by `node scripts/transcript-harvest.mjs --churn` to
// session-churn.jsonl beside spawns.jsonl; read by scripts/detect.mjs, which
// emits `session_churn` (dispatch routing-review) per churnVerdict() below.
// Bounded per run: main transcripts only, modified in the last WINDOW_DAYS,
// MAX_MS wall clock (a safety net: the whole window takes well under it).
// There is no file or byte limit; maxFiles and maxBytes remain as options.

import { writeFileSync, renameSync } from 'node:fs';
import { readLinesCounted } from './read-lines.mjs';
import { join } from 'node:path';
import { telemetryDir, taskTypeDef } from '../../hooks/lib/context.mjs';
import {
  transcriptsRoot, discoverTranscripts, readRecords, isCompactSummary, readScope,
} from './transcripts.mjs';

export const WINDOW_DAYS = 7;
export const MAX_FILES = Infinity;
export const MAX_BYTES = Infinity;
export const MAX_MS = 60000;
export const KEEP_DAYS = 90;
export const RUN_LENGTH = 3;

// Precision over recall: each pattern is something a person types when the
// agent did the wrong thing, and rarely otherwise. A plain "no" is only
// counted as the FIRST word followed by punctuation ("no, ..." / "no."), and
// not when an approval follows it ("no, that's fine", "nope, all good").
// Prompts over MAX_CORRECTION_CHARS are skipped — long pastes are specs and
// logs, not corrections.
export const CORRECTION_PATTERNS = [
  /^\s*(?:no|nope)\s*[,.!](?!\s*(?:that(?:'s| is) )?(?:fine|ok|okay|good|all good|go ahead|ship)\b)/i,
  /\bthat(?:'s| is) (?:not what i (?:asked|meant|said|wanted)|wrong)\b/i,
  /\bi (?:already )?(?:told|asked) you\b/i,
  /\byou (?:ignored|missed|forgot|didn'?t (?:read|follow|listen))\b/i,
  /\b(?:stop|quit) doing that\b/i,
  /^\s*(?:undo|revert) (?:that|this|it)\b/i,
  /\bwhy did you\b/i,
];
export const MAX_CORRECTION_CHARS = 1500;

// A session-day CHURNS when any count reaches its threshold; the scout signal
// fires when at least CHURN_MIN_SESSION_DAYS session-days churned inside the
// last WINDOW_DAYS. One bad afternoon is noise; two in a week is a pattern
// worth a routing review (a worker sized too low gets corrected, re-run and
// re-reviewed; an effort flipped mid-session is a sizing decision made late).
export const CHURN_THRESHOLDS = { effort_switches: 3, tool_error_runs: 2, corrections: 3, review_rounds: 4 };
export const CHURN_MIN_SESSION_DAYS = 2;
// review_rounds counts toward churn only above REVIEW_ROUNDS_PER_WRITER reviews per
// writer spawn the same session-day (a writer and its review round or two is the
// normal shape). A row with no writer_spawns field (written before 0.31.48) reads as
// zero writers, so it keeps the plain review_rounds threshold.
export const REVIEW_ROUNDS_PER_WRITER = 2;
// Task types that read or check and change nothing: their spawns are not writers.
export const READ_ONLY_TYPES = new Set(['explore', 'lookup', 'research', 'survey', 'verify']);
// session-churn.jsonl older than this is reported as stale by the scout,
// never read as "no churn" (the daily scout routine refreshes it).
export const CHURN_STALE_MS = 2 * 86400000;

const HARVEST = 'transcript-harvest.mjs --churn';

// { stale, detail } for the scout, from the file's last write (mtimeMs, null
// when it does not exist) against CHURN_STALE_MS. The write time, not the
// newest row: a run over a quiet week writes the file with no fresh rows and
// is still a fresh run.
export function churnFreshness(mtimeMs, { now = new Date() } = {}) {
  if (mtimeMs == null) return { stale: true, detail: `session-churn.jsonl has never been written, so session_churn cannot fire until ${HARVEST} runs (a daily scout step)` };
  const age = now.getTime() - mtimeMs;
  if (age > CHURN_STALE_MS) {
    return { stale: true, detail: `session-churn.jsonl is stale: last written ${(age / 86400000).toFixed(1)} days ago, so session_churn is reading old data; the daily scout's ${HARVEST} step has not run` };
  }
  return { stale: false, detail: '' };
}

export function isCorrection(text) {
  const t = String(text || '');
  if (!t.trim() || t.length > MAX_CORRECTION_CHARS) return false;
  return CORRECTION_PATTERNS.some((re) => re.test(t));
}

// The typed prompt of a real user record, or null: tool results, meta
// records, compaction summaries and harness-injected tags are not prompts.
function promptText(rec) {
  if (!rec || rec.type !== 'user' || rec.isMeta || !rec.message) return null;
  if (isCompactSummary(rec)) return null;
  const c = rec.message.content;
  let text = null;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b && b.type === 'tool_result')) return null;
    text = c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
  }
  if (text == null) return null;
  const t = text.trimStart();
  if (!t || t.startsWith('<') || t.startsWith('Caveat:') || t.startsWith('[Request interrupted')) return null;
  return text;
}

const emptyRow = (sessionId, day) => ({
  session_id: sessionId, day, effort_switches: 0, tool_error_runs: 0, corrections: 0, review_rounds: 0, writer_spawns: 0, prompts: 0, requests: 0,
});

// Feed one transcript's records; returns Map day -> row.
export async function churnOfTranscript(path, sessionId, fallbackDay, readStats = {}) {
  const rows = new Map();
  const rowFor = (day) => {
    const d = day || fallbackDay;
    if (!rows.has(d)) rows.set(d, emptyRow(sessionId, d));
    return rows.get(d);
  };
  const seenReq = new Set();
  let lastEffort = null;
  let run = 0;
  // Only user and assistant lines count. A tool result without an error only
  // ends a run of errors, which the raw line says, so it is never parsed.
  // (A line is a tool result when it has the literal block type: text quoted
  // inside a prompt is escaped and does not match.)
  const prefilter = (line) => {
    if (line.includes('"type":"user"') && line.includes('"type":"tool_result"') && !line.includes('"is_error":true')) {
      run = 0;
      return false;
    }
    return line.includes('"type":"assistant"') || line.includes('"type":"user"');
  };
  for await (const rec of readRecords(path, { prefilter, stats: readStats })) {
    const day = typeof rec.timestamp === 'string' ? rec.timestamp.slice(0, 10) : null;
    if (rec.type === 'assistant') {
      const key = rec.requestId || rec.message?.id;
      if (key && seenReq.has(key)) continue;
      if (key) seenReq.add(key);
      const row = rowFor(day);
      row.requests += 1;
      const e = typeof rec.effort === 'string' && rec.effort ? rec.effort : null;
      if (e && lastEffort && e !== lastEffort) row.effort_switches += 1;
      if (e) lastEffort = e;
      continue;
    }
    if (rec.type !== 'user' || !rec.message) continue;
    const c = rec.message.content;
    if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) {
      for (const b of c) {
        if (!b || b.type !== 'tool_result') continue;
        if (b.is_error === true) {
          run += 1;
          if (run === RUN_LENGTH) rowFor(day).tool_error_runs += 1;
        } else run = 0;
      }
      continue;
    }
    const text = promptText(rec);
    if (text == null) continue;
    const row = rowFor(day);
    row.prompts += 1;
    if (isCorrection(text)) row.corrections += 1;
  }
  return rows;
}

function isParityType(t) {
  if (!t) return false;
  try { return taskTypeDef(t, { profile: false })?.def?.weight === 'parity'; } catch { return false; }
}

function isWriterType(t) {
  if (!t || READ_ONLY_TYPES.has(String(t))) return false;
  try { const w = taskTypeDef(t, { profile: false })?.def?.weight; return w !== undefined && w !== 'parity'; } catch { return false; }
}

// `unread` receives { file, why } when spawns.jsonl exists but cannot be read; a missing file is just no rows.
export function readSpawnRows({ unread = null } = {}) {
  const f = join(telemetryDir(), 'spawns.jsonl');
  const out = [];
  for (const l of readLinesCounted(f, { unread })) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

export async function scanChurn({
  root = transcriptsRoot(), now = Date.now(), days = WINDOW_DAYS,
  maxFiles = MAX_FILES, maxBytes = MAX_BYTES, maxMs = MAX_MS, spawnRows = null,
  readTranscript = churnOfTranscript, // injectable so a test can fail a read halfway
} = {}) {
  const sinceMs = now - days * 86400000;
  const started = Date.now();
  // Newest files first, so a limit (none by default) drops the oldest sessions.
  const disc = discoverTranscripts(root, {
    sinceMs, main: true, subagents: false, workflows: false, meta: false,
    newest: true, maxFiles, maxBytes,
  });
  const files = disc.files;
  const dropped = disc.leftOut ? disc.leftOut.files : 0;
  const capped = dropped > 0;
  let readBytes = 0;
  const byKey = new Map();
  let timedOut = false;
  let scanned = 0;
  const unread = [];
  const spawnUnread = [];
  if (!spawnRows) spawnRows = readSpawnRows({ unread: spawnUnread });
  unread.push(...spawnUnread);
  for (const f of files) {
    if (Date.now() - started > maxMs) { timedOut = true; break; }
    const fallbackDay = new Date(f.mtimeMs).toISOString().slice(0, 10);
    // eslint-disable-next-line no-await-in-loop
    const rs = {};
    const rows = await readTranscript(f.path, f.sessionId, fallbackDay, rs);
    // A transcript that failed (at the start or halfway) is one unread file, never a scanned one:
    // its partial rows are dropped, so they cannot replace the rows stored from an earlier full read.
    if (rs.failed) { unread.push({ file: f.path, why: rs.failed }); continue; }
    scanned += 1;
    readBytes += f.size;
    for (const [day, r] of rows) {
      const k = `${f.sessionId}|${day}`;
      const prev = byKey.get(k);
      if (!prev) { byKey.set(k, r); continue; }
      for (const n of ['effort_switches', 'tool_error_runs', 'corrections', 'prompts', 'requests']) prev[n] += r[n];
    }
  }
  const sinceDay = new Date(sinceMs).toISOString().slice(0, 10);
  for (const s of spawnRows) {
    if (!s || !s.session_id || typeof s.at !== 'string') continue;
    const declared = s.declared_type_resolved ?? s.declared_type;
    const parity = isParityType(declared);
    if (!parity && !isWriterType(declared)) continue;
    // A review spawned by a subagent is the writer's own self-review under the protocol in
    // config/model-tiers.json (selfReview), a standing design, not a lead thrashing. A
    // subagent's own spawns are not the lead's writers either.
    if (s.caller_is_subagent === true) continue;
    const day = s.at.slice(0, 10);
    if (day < sinceDay) continue;
    const k = `${s.session_id}|${day}`;
    if (!byKey.has(k)) byKey.set(k, emptyRow(s.session_id, day));
    byKey.get(k)[parity ? 'review_rounds' : 'writer_spawns'] += 1;
  }
  return {
    rows: [...byKey.values()].filter((r) => r.day >= sinceDay),
    stats: {
      found: disc.found ? disc.found.files : files.length, files: files.length, dropped, scanned,
      unscanned: files.length - scanned, unread,
      spawnsUnread: spawnUnread.length > 0, // review_rounds and writer_spawns come from spawns.jsonl alone
      truncated: capped || timedOut, timedOut,
      bytes: readBytes, scope: readScope(disc, { readFiles: scanned, readBytes }),
    },
  };
}

// Replace the fresh keys, keep older history, drop rows past KEEP_DAYS.
export function mergeChurnRows(existing, fresh, { now = Date.now(), keepDays = KEEP_DAYS } = {}) {
  const floor = new Date(now - keepDays * 86400000).toISOString().slice(0, 10);
  const map = new Map();
  for (const r of existing) if (r && r.session_id && r.day >= floor) map.set(`${r.session_id}|${r.day}`, r);
  const at = new Date(now).toISOString();
  for (const r of fresh) map.set(`${r.session_id}|${r.day}`, { ...r, at });
  return [...map.values()].sort((a, b) => (a.day === b.day ? String(a.session_id).localeCompare(String(b.session_id)) : a.day.localeCompare(b.day)));
}

export function churnFile() { return join(telemetryDir(), 'session-churn.jsonl'); }

export function readChurnRows(file = churnFile(), { unread = null } = {}) {
  const out = [];
  for (const l of readLinesCounted(file, { unread })) {
    if (!l.trim()) continue;
    try { out.push(JSON.parse(l)); } catch { /* torn line */ }
  }
  return out;
}

export function writeChurnRows(rows, file = churnFile()) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  renameSync(tmp, file);
}

// Whether one count of a row crosses its threshold. review_rounds must also exceed
// REVIEW_ROUNDS_PER_WRITER reviews per writer spawn (the row's own writer_spawns).
function crosses(r, k) {
  const n = r[k] || 0;
  if (n < CHURN_THRESHOLDS[k]) return false;
  return k !== 'review_rounds' || n > REVIEW_ROUNDS_PER_WRITER * (r.writer_spawns || 0);
}

export function churnReasons(r) {
  return Object.keys(CHURN_THRESHOLDS).filter((k) => crosses(r, k)).map((k) => `${k}=${r[k]}`);
}

// { fire, detail, churning } over the last WINDOW_DAYS of rows.
export function churnVerdict(rows, { now = new Date(), days = WINDOW_DAYS, minSessionDays = CHURN_MIN_SESSION_DAYS } = {}) {
  const sinceDay = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  const churning = rows.filter((r) => r && typeof r.day === 'string' && r.day >= sinceDay && churnReasons(r).length);
  if (churning.length < minSessionDays) return { fire: false, detail: '', churning: churning.length };
  const tally = {};
  for (const r of churning) for (const k of Object.keys(CHURN_THRESHOLDS)) if (crosses(r, k)) tally[k] = (tally[k] || 0) + 1;
  const parts = Object.entries(tally).map(([k, n]) => `${k} ${n}`).join(', ');
  return {
    fire: true,
    churning: churning.length,
    detail: `${churning.length} lead session-day(s) in ${days}d crossed a churn threshold (${parts}; thresholds ${Object.entries(CHURN_THRESHOLDS).map(([k, t]) => `${k}>=${t}`).join(' ')}) — check whether those sessions' workers were sized too low`,
  };
}
