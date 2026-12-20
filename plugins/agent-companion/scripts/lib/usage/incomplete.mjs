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
const INPUTS = 'inputs';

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
    // more unread files than are listed: how all of the day's transcripts looked, so a change to an unlisted one is noticed
    ...(block.statesDigest && block.unreadable > unread.length ? { statesDigest: block.statesDigest } : {}),
    checkedAt: new Date(nowT).toISOString(),
    ...(kept ? { kept: 'the values of the earlier computation are kept: more transcripts are gone now than when it ran' } : {}),
  };
}

/**
 * The mark with the input files (logs, not transcripts) the run could not read added: `unread` is the run's list of { file, why }. The mark then has
 * `inputs` ([{ file, why, state }], `state` as fileStateOf) and counts them in `files`. A day built while one of its logs could not be read is
 * never stored as a complete one. Without such a file, `mark` comes back as it is.
 */
export function withInputs(mark, unread, { nowT } = {}) {
  const seen = new Map();
  for (const u of Array.isArray(unread) ? unread : []) {
    if (u && u.file && !seen.has(u.file)) seen.set(u.file, { file: String(u.file), why: String(u.why || 'read error'), state: u.state || fileStateOf(u.file) });
  }
  if (!seen.size) return mark;
  const inputs = [...seen.values()].slice(0, MAX_UNREAD_LISTED);
  const base = mark || { fields: [], files: 0, why: '', unread: [], checkedAt: new Date(nowT || Date.now()).toISOString() };
  const note = `${seen.size} input file${seen.size === 1 ? '' : 's'} not read: the figures built from ${seen.size === 1 ? 'it' : 'them'} are too low`;
  return { ...base, fields: [...base.fields, INPUTS], files: base.files + seen.size, inputs, why: [base.why, note].filter(Boolean).join('; ') };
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
export function retryReason(res, transcriptsRoot, stateOf = fileStateOf, locate = null, statesDigestNow = null) {
  const m = incompleteOf(res);
  if (!m) return '';
  if (m.legacy) return 'stored by a version that kept only the count of unread transcripts';
  for (const u of m.inputs || []) {
    if (u && u.file && stateOf(u.file) !== u.state) return `input ${String(u.file).split(/[\\/]/).pop()} now looks different`;
  }
  if (!transcriptsRoot) return '';
  for (const u of m.unread || []) {
    if (!u || !u.sid || !u.proj) continue;
    let now = stateOf(join(transcriptsRoot, u.proj, `${u.sid}.jsonl`));
    // a file that is missing under its stored project folder may lie under another one (the session continued from another working folder)
    const alt = now === 'missing' && typeof locate === 'function' ? locate(String(u.sid)) : null;
    if (alt) now = stateOf(alt);
    if (now !== u.state) return `transcript ${String(u.sid).slice(0, 8)} is now ${now === 'missing' ? 'missing' : alt ? 'found under another project folder' : 'present or changed'}`;
  }
  // the mark lists only some of the unread files: one it does not list turning up or going missing shows in the fingerprint of which of the day's transcripts exist
  const unlisted = (m.unread || []).length < m.files - (m.inputs || []).length;
  if (unlisted && m.statesDigest && typeof statesDigestNow === 'function') {
    const now = statesDigestNow();
    if (now && now !== m.statesDigest) return 'a transcript the mark does not list now looks different (appeared, went missing, or became readable)';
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

// ------------------------------------------------------------------- words --

const FIGURES = { 'efficiency.compactions': 'lead compaction counts', [INPUTS]: 'figures built from unread input files' };
const figuresOf = (mark) => {
  const names = (mark && Array.isArray(mark.fields) && mark.fields.length ? mark.fields : [FIELD]).map((f) => FIGURES[f] || f);
  return names.join(' and ');
};
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Plain words for an incomplete mark: how many files were not read and which figures are too low. '' for a complete day. */
export function incompleteText(mark) {
  if (!isObj(mark) || !(mark.files > 0)) return '';
  const inputs = Array.isArray(mark.inputs) ? mark.inputs : [];
  const tFiles = mark.files - inputs.length;
  const out = [];
  if (tFiles > 0) {
    const list = Array.isArray(mark.unread) ? mark.unread : [];
    const missing = list.filter((u) => u && u.why === 'missing').length;
    const err = list.length - missing;
    const parts = [];
    if (missing) parts.push(`${missing} missing`);
    if (err) parts.push(`${plural(err, 'read error', 'read errors')}`);
    const detail = list.length === tFiles && parts.length ? ` (${parts.join(', ')})` : '';
    out.push(`${plural(tFiles, 'transcript file', 'transcript files')} not read${detail}: lead compaction counts too low`);
  }
  if (inputs.length) {
    const names = inputs.slice(0, 3).map((u) => String(u.file).split(/[\\/]/).pop()).join(', ');
    out.push(`${plural(inputs.length, 'input file', 'input files')} not read (${names}${inputs.length > 3 ? ', ...' : ''}): figures built from ${inputs.length === 1 ? 'it' : 'them'} too low`);
  }
  return out.join('; ');
}

/** "was X, now Y" for the changed headline figures of the newest history entry (at most `max`), with its date. '' when the day was never corrected. */
export function correctedText(res, max = 3) {
  const h = isObj(res) && Array.isArray(res.valueHistory) ? res.valueHistory.filter(isObj) : [];
  const e = h[h.length - 1];
  if (!e || !isObj(e.was) || !Object.keys(e.was).length) return '';
  const f = (v) => (v === null || v === undefined ? 'n/a' : String(v));
  const keys = Object.keys(e.was).sort();
  const shown = keys.slice(0, max).map((k) => `${k} was ${f(e.was[k])}, now ${f(e.now && e.now[k])}`).join('; ');
  return `corrected ${String(e.at || '').slice(0, 10)}: ${shown}${keys.length > max ? `; +${keys.length - max} more` : ''}`.replace('corrected :', 'corrected:');
}

/** Of `days`, those whose stored result is marked incomplete: { days: [sorted], fields } or null. `markOfDay(day)` gives the mark or null. */
export function incompleteAmong(days, markOfDay) {
  const hit = []; const fields = new Set();
  for (const d of [...new Set(days || [])].sort()) {
    const m = markOfDay(d);
    if (!m) continue;
    hit.push(d);
    for (const f of Array.isArray(m.fields) && m.fields.length ? m.fields : [FIELD]) fields.add(f);
  }
  return hit.length ? { days: hit, fields: [...fields] } : null;
}

/** "uses 3 incomplete days (2026-11-29, ...): lead compaction counts too low" for a combined figure. */
export function combinedText(c) {
  if (!c || !Array.isArray(c.days) || !c.days.length) return '';
  const shown = c.days.slice(0, 4).join(', ') + (c.days.length > 4 ? `, +${c.days.length - 4} more` : '');
  return `uses ${plural(c.days.length, 'incomplete day', 'incomplete days')} (${shown}); ${figuresOf(c)} there are too low`;
}
