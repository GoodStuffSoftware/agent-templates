// Session checkpoint helpers (stage 1: lib). No new store: the checkpoint writes through auto-handoff's record builder into
// <state>/auto-handoff/, the session's SESSION-STATE.md, and the existing decision-log / remember paths. The only file this module
// owns is the marker <state>/checkpoints/<sessionId>.json, a pointer list that session-sync and the compact re-inject read.
//
// Marker contract (fixed): {v:1, at (ISO UTC), reason ("account-switch"|"phase-boundary"|"pre-compact"), files:[paths], summaryChars}. It is written only
// after every listed file is verified (exists, is a file, non-empty, written since `sinceMs`); a failed verification leaves the old marker.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { stateDir, claudeDir } from '../../hooks/lib/context.mjs';
import { buildRecord } from '../../hooks/lib/auto-handoff.mjs';

export const REASONS = ['account-switch', 'phase-boundary'];
// The marker's reason also takes 'pre-compact' (written by the PreCompact hook, no model step); the CLI's --reason stays REASONS.
export const MARKER_REASONS = [...REASONS, 'pre-compact'];
export const MARKER_KEYS = ['v', 'at', 'reason', 'files', 'summaryChars'];

// A whole line (markdown quote/bold/backtick decoration allowed around it); a mention inside a sentence does not match.
// `-` is not decoration: a "- CHECKPOINT: ..." bullet is a quote, not the opening line.
export const TRIGGER_RE = /^[ \t>*_`]*CHECKPOINT:[ \t]*account switch \(session-sync\)[ \t*_`]*\r?$/;
export const TRIGGER_MAX_LINES = 8;

// The trigger counts only when it opens the message: within the first TRIGGER_MAX_LINES lines (the cross-session
// wrapper puts one tag line above the body) and outside a fence. A pasted doc or a quote never fires.
export function parseTrigger(prompt) {
  try {
    const lines = String(prompt == null ? '' : prompt).slice(0, 64 * 1024).split('\n', TRIGGER_MAX_LINES);
    let fence = false;
    for (const line of lines) {
      if (/^[ \t]*(```|~~~)/.test(line)) { fence = !fence; continue; }
      if (!fence && TRIGGER_RE.test(line)) return 'account-switch';
    }
    return null;
  } catch { return null; }
}

const SID_RE = /[\\/]([0-9a-f]{8}-[0-9a-f-]{27})[\\/]scratchpad[\\/]/i;
export function sessionIdFromPath(p) {
  const m = SID_RE.exec(String(p || ''));
  return m ? m[1] : null;
}

// First <claudeDir>/projects/*/<sid>.jsonl, or null.
export function findTranscript(sid, root = claudeDir()) {
  try {
    if (!sid) return null;
    const base = join(root, 'projects');
    for (const d of readdirSync(base)) {
      const f = join(base, d, `${sid}.jsonl`);
      if (existsSync(f)) return f;
    }
  } catch { /* none */ }
  return null;
}

// Claude Code keeps scratchpads under <tmp>/claude/<16 hex>/<sid>/scratchpad; first hit, or null.
export function findScratchpad(sid, tmp = tmpdir()) {
  try {
    if (!sid) return null;
    const base = join(tmp, 'claude');
    for (const d of readdirSync(base)) {
      const f = join(base, d, sid, 'scratchpad');
      try { if (statSync(f).isDirectory()) return f; } catch { /* next */ }
    }
  } catch { /* none */ }
  return null;
}

const safeSid = (sid) => String(sid || '').replace(/[^A-Za-z0-9._-]/g, '_');
export const markerPath = (sid) => join(stateDir(), 'checkpoints', `${safeSid(sid)}.json`);

export function readMarker(sid) {
  try {
    const m = JSON.parse(readFileSync(markerPath(sid), 'utf8'));
    return m && typeof m === 'object' && m.v === 1 ? m : null;
  } catch { return null; }
}

function readUpTo(file, bytes) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } } }
}

// -> { ok, results: [{ path, ok, reason? }] }. A file fails when missing / not a file / empty / whitespace-only / older than sinceMs - 2000.
export function verifyFiles(paths, { sinceMs = 0 } = {}) {
  const results = [];
  for (const raw of paths || []) {
    const path = String(raw);
    let st;
    try { st = statSync(path); } catch { results.push({ path, ok: false, reason: 'does not exist' }); continue; }
    if (!st.isFile()) { results.push({ path, ok: false, reason: 'not a file' }); continue; }
    if (st.size === 0) { results.push({ path, ok: false, reason: 'empty' }); continue; }
    let text = '';
    try { text = readUpTo(path, 1024 * 1024); } catch { results.push({ path, ok: false, reason: 'unreadable' }); continue; }
    if (!text.trim()) { results.push({ path, ok: false, reason: 'whitespace only' }); continue; }
    if (st.mtimeMs < sinceMs - 2000) { results.push({ path, ok: false, reason: 'not written by this checkpoint (older than the run)' }); continue; }
    results.push({ path, ok: true });
  }
  return { ok: results.every((r) => r.ok), results };
}

// Exact keys, in order. Throws on a bad reason or no files.
export function buildMarker({ reason, files, summaryChars, now = new Date() }) {
  if (!MARKER_REASONS.includes(reason)) throw new Error(`bad reason: ${reason}`);
  const list = [...new Set((files || []).map((f) => resolve(String(f))))];
  if (!list.length) throw new Error('no files');
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  return { v: 1, at, reason, files: list, summaryChars: Number(summaryChars) || 0 };
}

// tmp + rename; never leaves a .tmp behind; the old marker stays untouched on any failure.
export function writeMarkerAtomic(sid, marker) {
  const file = markerPath(sid);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(marker)}\n`);
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* none left */ }
    throw e;
  }
  return file;
}

// Tokens left after a compaction: measured on one machine (250K window, 2026-10-18). Pass postCompact to use your own.
export const DEFAULT_POST_COMPACT = 92000;

// The COMPACT advice line. `ctx` is tokens or null; `verified` is true only when the marker was written in this run.
export function compactAdvice({ ctx, minTokens = 140000, postCompact = DEFAULT_POST_COMPACT, verified = false, reason = null } = {}) {
  const safe = verified ? 'yes' : 'no';
  const k = (n) => `${Math.round(n / 1000)}K`;
  if (!Number.isFinite(ctx)) return `COMPACT: safe=${safe} worthwhile=unknown - no context reading (no transcript or no assistant usage).`;
  if (ctx < minTokens) return `COMPACT: safe=${safe} worthwhile=no - context ${k(ctx)}, under ${k(minTokens)}: not worth it.`;
  const before = reason === 'account-switch' ? ' (before the account switch)' : '';
  return `COMPACT: safe=${safe} worthwhile=yes - context ${k(ctx)}, ~${k(postCompact)} after compaction (measured on one machine); run /compact now${before}.`;
}

// When this session last compacted (the time of its last SessionStart(compact) run), or 0. A one-line sidecar next to the marker, because
// the marker is overwritten by a model-run checkpoint and cannot carry it.
const compactedPath = (sid) => join(stateDir(), 'checkpoints', `${safeSid(sid)}.compacted`);
export function readLastCompactMs(sid) {
  try { const t = Date.parse(readFileSync(compactedPath(sid), 'utf8').trim()); return Number.isFinite(t) ? t : 0; } catch { return 0; }
}
export function writeLastCompact(sid, now = new Date()) {
  try {
    mkdirSync(dirname(compactedPath(sid)), { recursive: true });
    writeFileSync(compactedPath(sid), `${now.toISOString()}\n`);
  } catch { /* best effort */ }
}

// PreCompact, no model step: write a fresh lead record, then refresh the marker so the compact restore finds it.
//  - the existing marker was written by a model-run checkpoint since the last compaction (or ever, if none): keep its reason and
//    files, add the record;
//  - otherwise: reason "pre-compact", listing the record plus SESSION-STATE.md only if it was modified since the last compaction.
// Every listed file is verified (and the record must be written in this run). Any failure keeps the old marker.
// Returns the marker written, or null.
export function autoPrecompact({ sid, cwd, transcript, now = new Date() }) {
  try {
    if (!sid) return null;
    const startMs = now.getTime();
    const lastCompact = readLastCompactMs(sid);
    const record = writeLeadRecord({ sid, cwd, transcript: transcript || findTranscript(sid) || '' });
    if (!record) return null;
    const rv = verifyFiles([record], { sinceMs: startMs });
    if (!rv.ok) return null;
    const rec = resolve(record);
    const old = readMarker(sid);
    const oldAt = old ? Date.parse(old.at) : NaN;
    const rich = !!(old && old.reason !== 'pre-compact' && Array.isArray(old.files) && old.files.length
      && Number.isFinite(oldAt) && oldAt > lastCompact);
    if (rich) {
      const files = [...new Set([...old.files.map((f) => resolve(String(f))), rec])];
      if (verifyFiles(files.filter((f) => f !== rec), { sinceMs: 0 }).ok) {
        const marker = buildMarker({ reason: old.reason, files, summaryChars: old.summaryChars, now });
        writeMarkerAtomic(sid, marker);
        return marker;
      }
      // The older files are gone or emptied: fall through to a marker that lists only what exists.
    }
    const files = [];
    const pad = findScratchpad(sid);
    const state = pad ? join(pad, 'SESSION-STATE.md') : null;
    let summaryChars = 0;
    if (state) {
      try {
        const st = statSync(state);
        if (st.isFile() && st.size > 0 && st.mtimeMs > lastCompact && verifyFiles([state]).ok) {
          files.push(resolve(state));
          summaryChars = readFileSync(state, 'utf8').length;
        }
      } catch { /* no state file */ }
    }
    files.push(rec);
    const marker = buildMarker({ reason: 'pre-compact', files, summaryChars, now });
    writeMarkerAtomic(sid, marker);
    return marker;
  } catch { return null; }
}

export const leadRecordPath = (sid) => join(stateDir(), 'auto-handoff', `lead-${safeSid(sid).slice(0, 8)}-auto-handoff.md`);

// Reuses auto-handoff's record builder (scan, git state, redaction). Returns the path, or null on failure.
export function writeLeadRecord({ sid, cwd, transcript }) {
  try {
    const p = { session_id: sid, cwd: cwd || process.cwd(), agent_id: 'lead', agent_type: 'lead' };
    const text = buildRecord(p, { transcript: transcript || '', briefFallback: '(lead session: no brief)' });
    const file = leadRecordPath(sid);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text);
      renameSync(tmp, file);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* none left */ }
      throw e;
    }
    return file;
  } catch { return null; }
}
