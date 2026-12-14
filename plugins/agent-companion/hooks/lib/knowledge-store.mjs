// Knowledge records: schema, validation, load/save, lifecycle and the upsert planner.
// Spec: docs/KNOWLEDGE.md section A. The matcher is hooks/lib/knowledge-match.mjs; the CLI is scripts/knowledge.mjs.
//
// The file (<config dir>/knowledge.json, {"version":1,"records":[...]}) is UNTRUSTED INPUT, like standing-rules.json:
// a bad record is dropped on load (one telemetry row per distinct file state), the rest keep working, and nothing here
// throws into a hook. Writes go through editKnowledge(), which refuses a file that is not valid JSON with a
// `records` array, edits only what the mutation touches (unknown fields and invalid records are carried over as
// authored) and replaces the file atomically. Nothing is ever deleted: supersede or retire.

import { readFileSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { configDir, stateFile, readJson, writeJsonAtomic, writeTextAtomic, appendLog } from './context.mjs';
import { createRequire } from 'node:module';
import { tokenize } from './memory-index.mjs';
import { builtinRecords } from './knowledge-builtins.mjs';
import { regexProblem, timeLimited } from './regex-safety.mjs';

export const KNOWLEDGE_VERSION = 1;
export const TEXT_MAX = 600;
export const QUOTE_MAX = 200;
export const KINDS = ['rule', 'lesson', 'preference'];
export const ENFORCE_LEVELS = ['guard', 'remind', 'inform'];
export const STATUSES = ['active', 'shadow', 'pending', 'superseded', 'retired'];
export const LIVE_STATUSES = ['active', 'shadow', 'pending'];
export const ROLES = ['lead', 'worker', 'writer', 'reviewer', 'fixer', 'lander', 'docs', 'lookup', 'operate', 'other'];
export const TRIGGER_ONS = ['session-start', 'prompt', 'before-tool', 'after-tool', 'spawn', 'event-turn', 'frustration'];
export const CHANNELS = TRIGGER_ONS;
export const SCOPE_LEVELS = ['global', 'project', 'role'];
export const REPEATS = ['once', 'every'];
export const SOURCE_BY = ['operator', 'agent', 'builtin', 'import'];
export const OVERLAP_THRESHOLD = 0.5; // similarity at which two live records count as the same rule
export const UPDATE_THRESHOLD = 0.8; // at or above: same meaning (update); below: meaning changed (supersede)
const FAMILY_BOOST_THRESHOLD = 0.35; // same trigger family lowers the bar to this

export class KnowledgeError extends Error {}

export function knowledgePath() {
  return join(configDir(), 'knowledge.json');
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;
export const isKebab = (s) => typeof s === 'string' && KEBAB.test(s);

function checkRegex(src, label, errors, required = false) {
  if (src === undefined || src === null) { if (required) errors.push(`${label} is required`); return; }
  if (typeof src !== 'string' || (required && !src)) { errors.push(`${label} must be a non-empty regex string`); return; }
  const why = regexProblem(src);
  if (why) errors.push(`${label} ${why}`);
}
// The regex fields of a (valid) record that are ON but time-limited (compile, failed the slow-input trial): ['triggers[0].args', ...].
export function limitedFields(rec) {
  const out = [];
  if (!isObj(rec)) return out;
  const chk = (label, src) => { if (typeof src === 'string' && src && !regexProblem(src) && timeLimited(src)) out.push(label); };
  const fields = { 'event-turn': ['match'], prompt: ['match'], spawn: ['match'], 'before-tool': ['tool', 'args'], 'after-tool': ['tool', 'args', 'result'] };
  (Array.isArray(rec.triggers) ? rec.triggers : []).forEach((t, i) => { if (isObj(t)) for (const f of fields[t.on] || []) chk(`triggers[${i}].${f}`, t[f]); });
  chk('unless', rec.unless);
  if (isObj(rec.after)) chk('after.unless', rec.after.unless);
  return out;
}
const isIso = (v) => typeof v === 'string' && ISO.test(v.trim()) && !Number.isNaN(Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(v.trim()) ? v.trim() : `${v.trim()}Z`));

function checkTrigger(t, i, errors) {
  const lab = `triggers[${i}]`;
  if (!isObj(t)) { errors.push(`${lab} is not an object`); return; }
  if (!TRIGGER_ONS.includes(t.on)) { errors.push(`${lab}.on must be one of ${TRIGGER_ONS.join(', ')}`); return; }
  const regexFields = { 'session-start': [], 'event-turn': ['match'], frustration: [], prompt: ['match'], spawn: ['match'], 'before-tool': ['tool', 'args'], 'after-tool': ['tool', 'args', 'result'] }[t.on];
  for (const f of regexFields) checkRegex(t[f], `${lab}.${f}`, errors, (t.on === 'prompt' && f === 'match') || f === 'tool');
  if (t.on === 'spawn' && t.roles !== undefined) {
    if (!Array.isArray(t.roles) || t.roles.some((r) => !ROLES.includes(r))) errors.push(`${lab}.roles must be an array of ${ROLES.join(', ')}`);
  }
}

// Validate and normalise ONE record. { ok, errors, record }: record is the normalised copy (unknown fields kept) when ok,
// else null. Never throws. `ok` false means the loader drops it.
export function validateRecord(raw) {
  const errors = [];
  if (!isObj(raw)) return { ok: false, errors: ['not an object'], record: null };
  if (!isKebab(raw.id)) errors.push('id must be kebab-case (lowercase letters, digits, hyphens)');
  if (typeof raw.text !== 'string' || !raw.text.trim()) errors.push('text must be a non-empty string');
  else if (raw.text.length > TEXT_MAX) errors.push(`text is ${raw.text.length} chars, over the ${TEXT_MAX} limit`);
  const kind = raw.kind === undefined ? 'rule' : raw.kind;
  if (!KINDS.includes(kind)) errors.push(`kind must be one of ${KINDS.join(', ')}`);
  const enforce = raw.enforce === undefined ? 'inform' : raw.enforce;
  if (!ENFORCE_LEVELS.includes(enforce)) errors.push(`enforce must be one of ${ENFORCE_LEVELS.join(', ')}`);
  const status = raw.status === undefined ? 'active' : raw.status;
  if (!STATUSES.includes(status)) errors.push(`status must be one of ${STATUSES.join(', ')}`);

  const scope = raw.scope === undefined ? { level: 'global' } : raw.scope;
  if (!isObj(scope) || !SCOPE_LEVELS.includes(scope.level)) errors.push(`scope.level must be one of ${SCOPE_LEVELS.join(', ')}`);
  else {
    if (scope.projects !== undefined && (!Array.isArray(scope.projects) || !scope.projects.length || scope.projects.some((p) => typeof p !== 'string' || !p))) errors.push('scope.projects must be a non-empty array of glob strings');
    if (scope.roles !== undefined && (!Array.isArray(scope.roles) || !scope.roles.length || scope.roles.some((r) => !ROLES.includes(r)))) errors.push(`scope.roles must be a non-empty array of ${ROLES.join(', ')}`);
    if (scope.level === 'project' && scope.projects === undefined) errors.push('scope.level project needs scope.projects');
    if (scope.level === 'role' && scope.roles === undefined) errors.push('scope.level role needs scope.roles');
  }

  const triggers = raw.triggers === undefined ? [] : raw.triggers;
  if (!Array.isArray(triggers)) errors.push('triggers must be an array');
  else triggers.forEach((t, i) => checkTrigger(t, i, errors));
  if (enforce === 'guard' && Array.isArray(triggers) && !triggers.some((t) => isObj(t) && t.on === 'before-tool')) errors.push('a guard record needs a before-tool trigger');
  checkRegex(raw.unless, 'unless', errors);
  if (raw.repeat !== undefined && !REPEATS.includes(raw.repeat)) errors.push(`repeat must be one of ${REPEATS.join(', ')}`);
  if (raw.deny_first !== undefined && typeof raw.deny_first !== 'boolean') errors.push('deny_first must be a boolean');
  if (raw.gate !== undefined && raw.gate !== null && typeof raw.gate !== 'string') errors.push('gate must be a string');
  if (raw.supersedes !== undefined && (!Array.isArray(raw.supersedes) || raw.supersedes.some((s) => typeof s !== 'string'))) errors.push('supersedes must be an array of ids');
  if (raw.superseded_by !== undefined && raw.superseded_by !== null && typeof raw.superseded_by !== 'string') errors.push('superseded_by must be an id');
  for (const f of ['valid_from', 'valid_to']) if (raw[f] !== undefined && raw[f] !== null && !isIso(raw[f])) errors.push(`${f} must be an ISO UTC timestamp`);
  if (raw.legacy !== undefined && raw.legacy !== null && typeof raw.legacy !== 'string') errors.push('legacy must be a standing-rule id');
  if (raw.after !== undefined && raw.after !== null && !isObj(raw.after)) errors.push('after must be an object');
  if (isObj(raw.after)) {
    if (raw.after.text !== undefined && (typeof raw.after.text !== 'string' || !raw.after.text.trim() || raw.after.text.length > TEXT_MAX)) errors.push('after.text must be a non-empty string within the text limit');
    if (raw.after.unless !== undefined) checkRegex(raw.after.unless, 'after.unless', errors);
    if (raw.after.enforce !== undefined && !ENFORCE_LEVELS.includes(raw.after.enforce)) errors.push('after.enforce is not a valid level');
    if (raw.after.status !== undefined && !STATUSES.includes(raw.after.status)) errors.push('after.status is not a valid status');
  }
  if (raw.examples !== undefined && !(isObj(raw.examples) && ['fire', 'skip'].every((k) => raw.examples[k] === undefined || Array.isArray(raw.examples[k])))) errors.push('examples must be {fire:[...], skip:[...]}');
  if (raw.source !== undefined && !(isObj(raw.source) && (raw.source.by === undefined || SOURCE_BY.includes(raw.source.by)))) errors.push(`source must be an object with by in ${SOURCE_BY.join(', ')}`);
  if (errors.length) return { ok: false, errors, record: null };

  const record = { ...raw, id: raw.id, text: raw.text, kind, scope, triggers, enforce, status };
  if (isObj(raw.source) && typeof raw.source.quote === 'string' && raw.source.quote.length > QUOTE_MAX) record.source = { ...raw.source, quote: raw.source.quote.slice(0, QUOTE_MAX) };
  // activeFrom present but not a non-empty string: the record is held off, never run as if unscheduled (same as standing rules).
  const af = raw.activeFrom;
  record.scheduleInvalid = af !== undefined && af !== null && !(typeof af === 'string' && af.trim());
  if (typeof af === 'string' && af.trim()) record.activeFrom = af.trim(); else delete record.activeFrom;
  return { ok: true, errors: [], record };
}

// ---- loading -------------------------------------------------------------

function parseDocText(text) {
  const t = String(text).replace(/^﻿/, '');
  if (!t.trim()) return { state: 'empty', doc: { version: KNOWLEDGE_VERSION, records: [] } };
  let doc;
  try { doc = JSON.parse(t); } catch { return { state: 'invalid', doc: null, reason: 'not valid JSON' }; }
  if (!isObj(doc) || !Array.isArray(doc.records)) return { state: 'invalid', doc: null, reason: 'no top-level "records" array' };
  return { state: 'ok', doc };
}

// The raw file: { state: 'missing'|'empty'|'ok'|'invalid', doc, reason?, error? }. A file that exists but cannot be read is also
// 'missing', so a reader that only loads rules fails open as before, with `error` set to the code; only a writer looks at it.
// ENOENT (no `error`) is no store yet.
export function readKnowledgeFile(file = knowledgePath()) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    const doc = { version: KNOWLEDGE_VERSION, records: [] };
    return e && e.code === 'ENOENT' ? { state: 'missing', doc } : { state: 'missing', doc, error: (e && (e.code || e.message)) || 'read error' };
  }
  return parseDocText(text);
}

// The config says the record is on: a status that is absent or live. A dropped record that is retired or superseded is not news.
const isConfiguredOn = (raw) => !isObj(raw) || raw.status === undefined || LIVE_STATUSES.includes(raw.status);

let _memo = null;
function reportDropped(file, sig, dropped) {
  if (!dropped.length) return;
  try {
    const key = createHash('sha1').update(`${file}|${sig}|${dropped.map((d) => d.id).join(',')}`).digest('hex').slice(0, 16);
    const seen = stateFile('knowledge-drops-seen.json');
    const cur = readJson(seen, {});
    if (cur && cur.key === key) return;
    writeJsonAtomic(seen, { key });
    for (const d of dropped) appendLog('knowledge-drops.jsonl', { at: new Date().toISOString(), event: 'record-dropped', id: d.id, errors: d.errors.slice(0, 5), source_file: 'knowledge.json' });
  } catch { /* fail open */ }
}

// Built-ins merged with the user's file (a user record with a built-in's id is shallow-merged over it), each validated.
// { records, dropped: [{id, errors}], fileState, path }. Cached per (file mtime+size); never throws.
// `builtins:false` (or AGENT_COMPANION_KNOWLEDGE_BUILTINS=off, the hook for tests that spawn a process) leaves the built-in records out.
export function loadKnowledge({ force = false, builtins = process.env.AGENT_COMPANION_KNOWLEDGE_BUILTINS !== 'off' } = {}) {
  const file = knowledgePath();
  let sig = 'none';
  try { const st = statSync(file); sig = `${st.mtimeMs}|${st.size}`; } catch { /* missing */ }
  if (!force && _memo && _memo.file === file && _memo.sig === sig && _memo.builtins === !!builtins) return _memo.value;
  const dropped = [];
  const byId = new Map();
  const order = [];
  const put = (rec, builtin) => { if (!byId.has(rec.id)) order.push(rec.id); byId.set(rec.id, builtin ? { ...rec, builtin: true } : rec); };
  try { for (const b of (builtins ? builtinRecords() : [])) if (isObj(b) && typeof b.id === 'string') put(b, true); } catch { /* a broken built-in list never breaks a turn */ }
  const builtinIds = new Set(order);
  const f = readKnowledgeFile(file);
  const userSeen = new Set();
  for (const raw of f.state === 'ok' ? f.doc.records : []) {
    if (!isObj(raw)) { dropped.push({ id: '(not an object)', errors: ['not an object'], configuredOn: true }); continue; }
    const id = typeof raw.id === 'string' ? raw.id : '(no id)';
    if (userSeen.has(id)) { dropped.push({ id, errors: ['duplicate id: only the first record with this id is used'], configuredOn: true }); continue; }
    userSeen.add(id);
    put(builtinIds.has(id) ? { ...byId.get(id), ...raw, id } : raw, builtinIds.has(id));
  }
  const records = [];
  for (const id of order) {
    const v = validateRecord(byId.get(id));
    if (v.ok) records.push(v.record); else dropped.push({ id, errors: v.errors, configuredOn: isConfiguredOn(byId.get(id)) });
  }
  const value = { records, dropped, fileState: f.state, path: file };
  _memo = { file, sig, builtins: !!builtins, value };
  reportDropped(file, sig, dropped);
  return value;
}

export const isLive = (r) => !!r && LIVE_STATUSES.includes(r.status || 'active');

// Legacy standing-rule ids an ACTIVE record replaces (spec: a legacy rule counts as superseded when an active record names it).
// The caller decides whether to apply it (hooks do so only when knowledge_actions is active).
export function supersededLegacyIds(records) {
  const out = new Set();
  for (const r of records || []) if (r && r.status === 'active' && typeof r.legacy === 'string' && r.legacy) out.add(r.legacy);
  return out;
}

// Spec H.3: deny_first records whose deny turns cost more than carrying their text are switched to injection. `knowledge.mjs cost`
// writes their ids here (cumulative: once switched, a record stays switched until its id is removed by hand); the hook honours it.
// Guards are never listed: a guard is a safety, it denies every match.
export const DENY_OVERRIDES_FILE = 'knowledge-deny-overrides.json';
export function denyOverrides() {
  try {
    const raw = readJson(stateFile(DENY_OVERRIDES_FILE), null);
    return new Set(Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string' && x) : []);
  } catch { return new Set(); }
}
// A file that exists but cannot be read is not an empty list: nothing is written and `error` names it (the hook's reader still fails open).
export function addDenyOverrides(ids, { now = nowIso() } = {}) {
  try { readFileSync(stateFile(DENY_OVERRIDES_FILE)); } catch (e) {
    if (e && e.code !== 'ENOENT') return { added: [], all: [], error: `1 file not read: ${DENY_OVERRIDES_FILE} (${e.code || e.message}); nothing was written` };
  }
  const have = denyOverrides();
  const added = [...new Set(ids)].filter((x) => typeof x === 'string' && x && !have.has(x));
  if (added.length) writeJsonAtomic(stateFile(DENY_OVERRIDES_FILE), { v: 1, updated: now, ids: [...have, ...added].sort() });
  return { added, all: [...new Set([...have, ...added])].sort() };
}

// ---- writing -------------------------------------------------------------

// Read-modify-write under a lock. mutate(records, helpers) edits the raw array IN PLACE and returns a result value;
// it throws KnowledgeError to abort. Refuses (nothing written) when the existing file cannot be read (named with its error code) or is not valid JSON with a `records`
// array. Returns { ok:true, result } | { ok:false, reason }. Unknown fields and records the validator would drop are kept.
// Built-in records are visible to mutate as ordinary records (so an upsert finds them as overlaps, and retire, supersede and
// restore work on their ids). Built-ins are never edited in code: a changed built-in is written back as an OVERRIDE STUB, the
// id plus the changed fields, which loadKnowledge merges over the built-in; an unchanged one writes nothing.
export function editKnowledge(mutate, { builtins = process.env.AGENT_COMPANION_KNOWLEDGE_BUILTINS !== 'off', file = knowledgePath() } = {}) {
  // `file`: another store file (knowledge.mjs archive-lessons --store); the lock and the write path are the same.
  try {
    // Loaded here, not at the top: the spawn guard imports this store, and only a write needs the lock helper (premium-window-lock test).
    const { withFileLock } = createRequire(import.meta.url)('./file-lock.mjs');
    return withFileLock(`${file}.lock`, () => {
      const f = readKnowledgeFile(file);
      if (f.error) return { ok: false, reason: `1 file not read: ${basename(file)} (${f.error}); nothing was written` };
      if (f.state === 'invalid') return { ok: false, reason: `${file} is not valid JSON with a top-level "records" array (${f.reason}); it was left untouched. Fix or remove it, then retry.` };
      const doc = structuredClone(f.doc);
      const base = new Map();
      try { for (const b of (builtins ? builtinRecords() : [])) if (isObj(b) && typeof b.id === 'string') base.set(b.id, b); } catch { /* none */ }
      const work = [];
      const stubAt = new Map();
      for (const r of doc.records) {
        if (isObj(r) && typeof r.id === 'string' && base.has(r.id) && !stubAt.has(r.id)) { stubAt.set(r.id, r); work.push({ ...structuredClone(base.get(r.id)), ...r }); } else work.push(r);
      }
      const virtual = new Set();
      for (const [id, b] of base) if (!stubAt.has(id)) { work.push(structuredClone(b)); virtual.add(id); }
      const result = mutate(work);
      const out = [];
      for (const r of work) {
        if (!(isObj(r) && base.has(r.id) && !r.builtin)) { out.push(r); continue; }
        const orig = base.get(r.id);
        const stub = { id: r.id };
        for (const k of Object.keys(r)) {
          if (k === 'id' || (k === 'status' && r[k] === 'active' && orig[k] === undefined)) continue;
          if (JSON.stringify(r[k]) !== JSON.stringify(orig[k])) stub[k] = r[k];
        }
        if (Object.keys(stub).length > 1) out.push(stub);
      }
      doc.records = out;
      doc.version = KNOWLEDGE_VERSION;
      if (!writeTextAtomic(file, `${JSON.stringify(doc, null, 2)}
`)) return { ok: false, reason: `could not write ${file}` };
      _memo = null;
      return { ok: true, result };
    }, { failOpen: false });
  } catch (e) {
    return { ok: false, reason: e instanceof KnowledgeError ? e.message : `knowledge store: ${e?.message || e}` };
  }
}

// ---- similarity and trigger families ------------------------------------------

const tokenSet = (s) => new Set(tokenize(s));
export function similarity(a, b) {
  const A = tokenSet(a); const B = tokenSet(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const t of A) if (B.has(t)) n += 1;
  return n / (A.size + B.size - n);
}

// A record's trigger families: one key per trigger (before/after-tool: the tool regex), 'recall' when it has none.
export function triggerFamilies(rec) {
  const ts = Array.isArray(rec?.triggers) ? rec.triggers : [];
  if (!ts.length) return new Set(['recall']);
  return new Set(ts.filter(isObj).map((t) => (t.on === 'before-tool' || t.on === 'after-tool' ? `${t.on}:${String(t.tool || '').toLowerCase()}` : String(t.on))));
}
export function sharesFamily(a, b) {
  const A = triggerFamilies(a);
  for (const k of triggerFamilies(b)) if (A.has(k)) return true;
  return false;
}
export function overlapScore(a, b) {
  const s = similarity(a.text, b.text);
  return { score: s, overlaps: s >= OVERLAP_THRESHOLD || (s >= FAMILY_BOOST_THRESHOLD && sharesFamily(a, b)) };
}
// Live records (other than `self`) that overlap `cand`, best first.
export function findOverlaps(records, cand) {
  return (records || [])
    .filter((r) => isObj(r) && isLive(r) && r.id !== cand.id)
    .map((r) => ({ id: r.id, record: r, ...overlapScore(cand, r) }))
    .filter((o) => o.overlaps)
    .sort((a, b) => b.score - a.score);
}

// Same answers as findOverlaps(records, cand) for a `cand` that is itself one of `records`, without comparing every pair:
// each record's token set is built once, and a prefix filter (rarest tokens first; exact for Jaccard at the lowest
// threshold) plus a size filter leave only the records that could reach a threshold, which are then scored exactly.
// `deadline` (epoch ms): the returned function throws once it passes, so a caller on a time limit can give up.
export function buildOverlapFinder(records, { deadline = Infinity } = {}) {
  const live = (records || []).filter((r) => isObj(r) && isLive(r));
  const lowest = Math.min(OVERLAP_THRESHOLD, FAMILY_BOOST_THRESHOLD);
  const sets = new Map(); // record -> Set of tokens
  const df = new Map();
  for (const r of live) {
    const s = tokenSet(r.text);
    sets.set(r, s);
    for (const t of s) df.set(t, (df.get(t) || 0) + 1);
  }
  const byRarity = (a, b) => (df.get(a) - df.get(b)) || (a < b ? -1 : a > b ? 1 : 0);
  const ordered = new Map(); // record -> its tokens, rarest first
  const postings = new Map(); // token -> [{ r, i }] for tokens inside that record's prefix
  const prefixLen = (n) => n - Math.ceil(lowest * n - 1e-9) + 1;
  live.forEach((r, i) => {
    const toks = [...sets.get(r)].sort(byRarity);
    ordered.set(r, toks);
    for (const t of toks.slice(0, prefixLen(toks.length))) {
      let list = postings.get(t);
      if (!list) postings.set(t, (list = []));
      list.push({ r, i });
    }
  });
  let calls = 0;
  return function find(cand) {
    if (++calls % 64 === 0 && Date.now() > deadline) throw new Error('overlap check ran out of time');
    const A = sets.get(cand);
    if (!A || !A.size) return [];
    const toks = ordered.get(cand);
    const seen = new Set();
    const out = [];
    for (const t of toks.slice(0, prefixLen(toks.length))) {
      for (const { r, i } of postings.get(t) || []) {
        if (r === cand || r.id === cand.id || seen.has(i)) continue;
        seen.add(i);
        const B = sets.get(r);
        if (B.size < lowest * A.size - 1e-9 || A.size < lowest * B.size - 1e-9) continue;
        let n = 0;
        for (const x of A) if (B.has(x)) n += 1;
        const score = n / (A.size + B.size - n); // the same expression similarity() uses
        if (score >= OVERLAP_THRESHOLD || (score >= FAMILY_BOOST_THRESHOLD && sharesFamily(cand, r))) out.push({ id: r.id, record: r, i, score });
      }
    }
    // Same order as findOverlaps: best first, ties in the order of `records`.
    return out.sort((a, b) => (b.score - a.score) || (a.i - b.i)).map(({ i, ...o }) => o);
  };
}

// ---- lifecycle (all operate on the raw array inside editKnowledge) ---------------

const nowIso = () => new Date().toISOString();
const find = (records, id) => records.find((r) => isObj(r) && r.id === id);

export function slugFor(text, taken) {
  const words = tokenize(text).filter((w) => w.length > 2).slice(0, 5);
  let base = (words.join('-') || 'record').slice(0, 48).replace(/-+$/, '');
  if (!isKebab(base)) base = 'record';
  let id = base; let n = 2;
  while (taken.has(id)) { id = `${base}-${n}`; n += 1; }
  return id;
}

function mustValid(rec) {
  const v = validateRecord(rec);
  if (!v.ok) throw new KnowledgeError(`invalid record "${rec.id}": ${v.errors.join('; ')}`);
  return v.record;
}

// Origins whose records are delivered (the same list as originAllowed in knowledge-hook-mode.mjs).
const ORIGINS = ['operator', 'builtin', 'import'];
const OWN_FIELDS = ['text', 'kind', 'scope', 'triggers', 'enforce', 'unless', 'repeat', 'deny_first', 'gate', 'legacy', 'examples', 'activeFrom', 'after'];

// Add, update or supersede, never leaving two live overlapping copies. `incoming`: { text, id?, kind?, scope?, triggers?,
// enforce?, source?, status?, ... }. mode: 'auto' (default) | 'add' | 'update' | 'supersede'. Returns
// { action: 'added'|'updated'|'superseded', id, supersededId?, overlap? }. Throws KnowledgeError (nothing written).
export function upsertInto(records, incoming, { mode = 'auto', now = nowIso() } = {}) {
  if (!isObj(incoming) || typeof incoming.text !== 'string' || !incoming.text.trim()) throw new KnowledgeError('upsert needs --text');
  if (!isObj(incoming.source) || !SOURCE_BY.includes(incoming.source.by)) throw new KnowledgeError(`upsert needs source.by: "operator" (the operator's own rule) or "agent" (an agent's report: logged as a lesson, never a record), e.g. --source '{"by":"operator"}'`);
  if (incoming.source.by === 'agent') throw new KnowledgeError('an agent report is a lesson, not a record: it goes to the lesson log (knowledge-lessons.jsonl) and never into knowledge.json');
  const taken = new Set(records.filter(isObj).map((r) => r.id));
  const fresh = (extra) => {
    const id = incoming.id || slugFor(incoming.text, taken);
    const status = incoming.status || 'active';
    const rec = { id, kind: 'rule', scope: { level: 'global' }, triggers: [], enforce: 'inform', ...extra };
    for (const f of OWN_FIELDS) if (incoming[f] !== undefined) rec[f] = incoming[f];
    rec.status = status; rec.valid_from = now;
    rec.source = incoming.source;
    if (!rec.source.at) rec.source = { ...rec.source, at: now };
    return rec;
  };
  const exact = incoming.id ? find(records, incoming.id) : null;
  if (exact && !isLive(exact)) throw new KnowledgeError(`"${exact.id}" is ${exact.status}; restore it first, or use a different id`);
  const probe = { id: incoming.id || '', text: incoming.text, triggers: incoming.triggers || (exact ? exact.triggers : []) };
  const overlaps = mode === 'add' ? [] : findOverlaps(records, probe);
  const target = exact || (overlaps[0] && overlaps[0].record) || null;
  const score = exact ? similarity(incoming.text, exact.text) : overlaps[0]?.score ?? 0;

  if (!target) {
    if (incoming.id && taken.has(incoming.id)) throw new KnowledgeError(`id "${incoming.id}" already exists`);
    const rec = mustValid(fresh({}));
    records.push(rec);
    return { action: 'added', id: rec.id };
  }
  const doSupersede = mode === 'supersede' || (mode === 'auto' && score < UPDATE_THRESHOLD && !exact);
  if (!doSupersede || mode === 'update') {
    const next = { ...target };
    for (const f of OWN_FIELDS) if (incoming[f] !== undefined) next[f] = incoming[f];
    if (incoming.status && incoming.status !== target.status && LIVE_STATUSES.includes(incoming.status)) next.status = incoming.status;
    next.updated_at = now;
    // An operator's write onto a record that is not the operator's (an agent's lesson, or a record with no known origin) takes it
    // over: the record is stored as the operator's and is delivered, never left as an agent record the matcher skips.
    const takeOver = !ORIGINS.includes(target.source?.by);
    if (takeOver) {
      next.source = incoming.source.at ? incoming.source : { ...incoming.source, at: now };
      next.status = incoming.status && LIVE_STATUSES.includes(incoming.status) ? incoming.status : 'active';
    }
    if (!takeOver && incoming.source && JSON.stringify(incoming.source.by) + (incoming.source.session || '') !== JSON.stringify(target.source?.by) + (target.source?.session || '')) {
      next.corroboration = [...(Array.isArray(target.corroboration) ? target.corroboration : []), { at: now, ...incoming.source }].slice(-10);
    }
    const v = mustValid(next);
    records[records.indexOf(target)] = { ...target, ...v };
    return { action: 'updated', id: target.id, overlap: score };
  }
  // supersede: the new record inherits what the caller did not give; the old one is closed and linked.
  const base = {}; for (const f of OWN_FIELDS) if (target[f] !== undefined) base[f] = target[f];
  delete base.legacy;
  const rec = fresh(base);
  if (rec.id === target.id) rec.id = slugFor(`${incoming.text} v2`, taken);
  if (!incoming.status) rec.status = !ORIGINS.includes(target.source?.by) ? 'active' : target.status === 'pending' ? 'pending' : target.status;
  rec.supersedes = [target.id];
  if (target.legacy && rec.legacy === undefined) rec.legacy = target.legacy;
  const valid = mustValid(rec);
  records.push(valid);
  Object.assign(target, { status: 'superseded', superseded_by: valid.id, valid_to: now });
  return { action: 'superseded', id: valid.id, supersededId: target.id, overlap: score };
}

export function supersedeIn(records, oldId, newId, { now = nowIso() } = {}) {
  if (oldId === newId) throw new KnowledgeError('a record cannot supersede itself');
  const o = find(records, oldId); const n = find(records, newId);
  if (!o) throw new KnowledgeError(`no record "${oldId}"`);
  if (!n) throw new KnowledgeError(`no record "${newId}"`);
  if (!isLive(o)) throw new KnowledgeError(`"${oldId}" is already ${o.status}`);
  if (!isLive(n)) throw new KnowledgeError(`"${newId}" is ${n.status}: supersede with a live record`);
  const chain = new Set([newId]);
  for (let cur = n, i = 0; cur && Array.isArray(cur.supersedes) && i < 50; i += 1) { for (const s of cur.supersedes) chain.add(s); cur = find(records, cur.supersedes[0]); }
  if (chain.has(oldId) && Array.isArray(n.supersedes) && n.supersedes.includes(oldId)) throw new KnowledgeError(`"${newId}" already supersedes "${oldId}"`);
  Object.assign(o, { status: 'superseded', superseded_by: newId, valid_to: now });
  n.supersedes = [...new Set([...(Array.isArray(n.supersedes) ? n.supersedes : []), oldId])];
  n.updated_at = now;
  return { id: newId, supersededId: oldId };
}

export function retireIn(records, id, { now = nowIso() } = {}) {
  const r = find(records, id);
  if (!r) throw new KnowledgeError(`no record "${id}"`);
  if (r.status === 'retired') throw new KnowledgeError(`"${id}" is already retired`);
  if (r.status === 'superseded') throw new KnowledgeError(`"${id}" is superseded by "${r.superseded_by}"; retire that one instead`);
  Object.assign(r, { retired_from: r.status || 'active', status: 'retired', valid_to: now });
  return { id };
}

export function restoreIn(records, id) {
  const r = find(records, id);
  if (!r) throw new KnowledgeError(`no record "${id}"`);
  if (isLive(r)) throw new KnowledgeError(`"${id}" is already ${r.status}`);
  const next = { ...r, status: r.retired_from && LIVE_STATUSES.includes(r.retired_from) ? r.retired_from : 'active' };
  const clash = findOverlaps(records, next);
  if (clash.length) throw new KnowledgeError(`restoring "${id}" would leave two live copies (overlaps "${clash[0].id}", score ${clash[0].score.toFixed(2)}): retire or supersede that one first`);
  delete next.retired_from; delete next.retired_by; delete next.valid_to; delete next.superseded_by;
  records[records.indexOf(r)] = next;
  return { id, status: next.status };
}
