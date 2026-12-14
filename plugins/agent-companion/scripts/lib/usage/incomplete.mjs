// usage/incomplete.mjs: a stored day that was computed without some of its source files, and the values a recompute replaced.
//
// INCOMPLETE. The lead compactions of a day come from the lead sessions' transcripts. A transcript that is missing or cannot be read
// is counted in efficiency.compactions.unreadable, never as zero; the day's compaction figures then count only the others. Such a day
// carries a top-level `incomplete` mark:
//   { fields: ['efficiency.compactions'], files: 2, why, unread: [{ sid, proj, why: 'missing' | 'read error', state }], checkedAt }
// `state` is what the file looked like when the day was computed ('missing' or '<bytes>:<mtime ms>'). A day stored by code that kept
// only the count (efficiency.compactions.unreadable > 0 and no mark) is recognised by that count: incompleteOf() answers for it too,
// and nothing is rewritten to mark it.
//
// RETRY. A day is worth recomputing when its mark is new to us (a legacy day: nothing says which files were unread) or when one of the
// listed files now looks different (it appeared, or its size or time changed). A day whose files are still as listed is left alone:
// the mark says so, the run does not retry it.
//
// VALUE HISTORY. A recompute never overwrites a headline value silently: the day file keeps `valueHistory`, one entry per recompute that
// changed a value: { at, reason, version, wasVersion, was: {key: old}, now: {key: new} }, changed keys only, the newest MAX_VALUE_HISTORY.
import { join } from 'node:path';
import { statSync } from 'node:fs';

export const MAX_VALUE_HISTORY = 20;
export const MAX_UNREAD_LISTED = 20;
const FIELD = 'efficiency.compactions';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/** How a transcript looks now: 'missing' or '<bytes>:<mtime ms>'. */
export function fileStateOf(path) {
  try { const st = statSync(path); return `${st.size}:${Math.floor(st.mtimeMs)}`; } catch { return 'missing'; }
}

/** One line on what could not be read. */
export function unreadWhy(files, unread) {
  const list = Array.isArray(unread) ? unread : [];
  const missing = list.filter((u) => u.why === 'missing').length;
  const err = list.filter((u) => u.why !== 'missing').length;
  const parts = [];
  if (missing) parts.push(`${missing} missing`);
  if (err) parts.push(`${err} read error${err === 1 ? '' : 's'}`);
  const detail = list.length === files && parts.length ? ` (${parts.join(', ')})` : '';
  return `${files} lead transcript${files === 1 ? '' : 's'} not read${detail}: the compaction figures count only the others`;
}

/** The mark for a freshly computed compactions block, or null when every transcript was read (or the block is a gap). */
export function markOf(block, { nowT, kept = false } = {}) {
  if (!isObj(block) || block.gap || !(block.unreadable > 0)) return null;
  const unread = Array.isArray(block.unreadFiles) ? block.unreadFiles.slice(0, MAX_UNREAD_LISTED) : [];
  return {
    fields: [FIELD],
    files: block.unreadable,
    why: unreadWhy(block.unreadable, unread),
    unread,
    checkedAt: new Date(nowT).toISOString(),
    ...(kept ? { kept: 'the values of the earlier computation are kept: more transcripts are gone now than when it ran' } : {}),
  };
}

/** The day's incomplete mark: the stored one, one derived from an old-code day's count, or null. */
export function incompleteOf(res) {
  if (!isObj(res)) return null;
  if (isObj(res.incomplete) && res.incomplete.files > 0) return res.incomplete;
  const c = res.efficiency && res.efficiency.compactions;
  if (isObj(c) && !c.gap && c.unreadable > 0) {
    return { fields: [FIELD], files: c.unreadable, why: unreadWhy(c.unreadable, []), unread: null, legacy: true };
  }
  return null;
}

/** Why a stored incomplete day is worth recomputing now, or '' (complete, or nothing about its files changed). `stateOf(path)` is injectable. */
export function retryReason(res, transcriptsRoot, stateOf = fileStateOf, locate = null) {
  const m = incompleteOf(res);
  if (!m) return '';
  if (m.legacy) return 'stored by a version that kept only the count of unread transcripts';
  if (!transcriptsRoot) return '';
  for (const u of m.unread || []) {
    if (!u || !u.sid || !u.proj) continue;
    let now = stateOf(join(transcriptsRoot, u.proj, `${u.sid}.jsonl`));
    // a file that is missing under its stored project folder may lie under another one (the session continued from another working folder)
    const alt = now === 'missing' && typeof locate === 'function' ? locate(String(u.sid)) : null;
    if (alt) now = stateOf(alt);
    if (now !== u.state) return `transcript ${String(u.sid).slice(0, 8)} is now ${now === 'missing' ? 'missing' : alt ? 'found under another project folder' : 'present or changed'}`;
  }
  return '';
}

// ---------------------------------------------------------------- headline --

const HEADLINES = [
  ['units', (r) => finite(r.totals && r.totals.units)],
  ['pctOfWeeklyLimit', (r) => finite(r.totals && r.totals.pctOfWeeklyLimit)],
  ['compactions.total', (r) => part(r, 'compactions', 'total')],
  ['compactions.sessionsWithCompaction', (r) => part(r, 'compactions', 'sessionsWithCompaction')],
  ['compactions.medianPreTokens', (r) => part(r, 'compactions', 'medianPreTokens')],
  ['compactions.unreadable', (r) => part(r, 'compactions', 'unreadable')],
  ['landings.totalLandings', (r) => part(r, 'landings', 'totalLandings')],
  ['landings.unitsPerLanding', (r) => part(r, 'landings', 'unitsPerLanding')],
  ['opus.opusPct', (r) => part(r, 'opus', 'opusPct')],
  ['opus.writerPct', (r) => part(r, 'opus', 'writerPct')],
];

// undefined: the part is absent or still pending (nothing to compare); null: measured, no value (a gap or no figure); else the number.
function part(res, name, key) {
  const p = res && res.efficiency && res.efficiency[name];
  if (p === undefined) return undefined;
  if (!isObj(p) || p.deferred) return undefined;
  if (p.gap) return null;
  return finite(p[key]);
}

/** The day's headline values as { key: number | null }; a key is left out when the day has no such part. */
export function headlineOf(res) {
  const out = {};
  if (!isObj(res)) return out;
  for (const [k, f] of HEADLINES) { const v = f(res); if (v !== undefined) out[k] = v; }
  return out;
}

/** { was, now } with only the keys whose value changed (both days measured them); null when nothing changed. */
export function changedHeadlines(prior, cur) {
  const a = headlineOf(prior); const b = headlineOf(cur);
  const was = {}; const now = {};
  for (const k of Object.keys(b)) {
    if (!(k in a)) continue;
    if (a[k] !== b[k]) { was[k] = a[k]; now[k] = b[k]; }
  }
  return Object.keys(was).length ? { was, now } : null;
}

/** "key was X, now Y; ..." for one history entry. */
export function changeText(e) {
  const f = (v) => (v === null || v === undefined ? 'n/a' : String(v));
  return Object.keys(e.was || {}).sort().map((k) => `${k} was ${f(e.was[k])}, now ${f(e.now && e.now[k])}`).join('; ');
}

/** The history of a recompute: the earlier entries plus this one when it changed something. [] when there is none. */
export function nextHistory(prior, cur, { nowT, reason, version }) {
  const keep = prior && Array.isArray(prior.valueHistory) ? prior.valueHistory.filter(isObj) : [];
  const ch = prior ? changedHeadlines(prior, cur) : null;
  const all = ch
    ? [...keep, {
      at: new Date(nowT).toISOString(), reason: String(reason || 'recomputed').slice(0, 300), version,
      ...(Number.isInteger(prior.runnerVersion) ? { wasVersion: prior.runnerVersion } : {}), was: ch.was, now: ch.now,
    }]
    : keep;
  return all.slice(-MAX_VALUE_HISTORY);
}
