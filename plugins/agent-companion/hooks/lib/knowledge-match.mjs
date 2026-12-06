// Knowledge matcher: one pure function over an event (docs/KNOWLEDGE.md "Module API").
// The store (knowledge-store.mjs) owns the file and the lifecycle; this module only answers "which records fire for
// this event, and what do they say". It never reads the file, never writes, never throws into a hook:
//   const kn = await openKnowledge();               // loadKnowledge() + the gate checker, only when a record has a gate
//   const { fires, shadow } = matchKnowledge(event, kn);
// Regexes are compiled once per process (cache keyed by source, regex-safety.mjs); a source that does not compile is
// skipped (the trigger never matches), never thrown. There is no length limit, and a slow pattern still runs, under a
// vm timeout and a per-hook budget (regex-safety.mjs).

import { rolloutActive } from './context.mjs';
import { loadKnowledge, CHANNELS } from './knowledge-store.mjs';
import { compileSource, regexTest } from './regex-safety.mjs';

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

export const ARGS_MAX = 4000; // canonicalArgs never returns more than this many chars (bounds regex cost on huge Write/Edit input)
export const RESULT_MAX = 4000; // an after-tool result is cut to this before its regex runs
export const RETRY_LINE = 'Retry the same call unchanged and it runs.';

// ---- openKnowledge ----------------------------------------------------------------

// Load the records and, only when one of them names a gate, the standing-rules gate checker. Async because the checker is
// a dynamic import (rules.mjs is large and most hooks never need it). Never throws; a gate that cannot be checked is
// "not satisfied", so the record stays quiet.
export async function openKnowledge({ force = false, builtins } = {}) {
  let kn;
  try { kn = loadKnowledge(builtins === undefined ? { force } : { force, builtins }); } catch { return { records: [], dropped: [], fileState: 'error', path: '', gateCheck: null }; }
  let gateCheck = null;
  if (kn.records.some((r) => typeof r.gate === 'string' && r.gate)) {
    try { ({ gateSatisfied: gateCheck } = await import('./rules.mjs')); } catch { gateCheck = null; }
  }
  return { ...kn, gateCheck };
}

// ---- regex cache ------------------------------------------------------------------

// Compile `src` once (case-insensitive). null when absent or invalid.
export function compileRegex(src) {
  if (typeof src !== 'string' || !src) return null;
  return compileSource(src);
}
// `where` is passed explicitly (record id and field) so the telemetry row is exact on every path.
const test = (src, s, where) => typeof src === 'string' && !!src && regexTest(src, s, where);

// ---- canonical one-line args ----------------------------------------------------------

const PRIMARY_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'subagent_type', 'description', 'prompt'];
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();

// A canonical one-line string of a tool's input, for `args` regexes. A string is collapsed to one line. An object lists
// the values of the well-known keys first (command, file_path, path, pattern, url, query, subagent_type, description,
// prompt, in that order), then every other key sorted as `key=value` (non-strings as JSON). Whitespace runs become one
// space; the result is at most ARGS_MAX chars. So `git push` matches a Bash call whatever its other fields.
export function canonicalArgs(input) {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return oneLine(input).slice(0, ARGS_MAX);
  if (!isObj(input)) return oneLine(JSON.stringify(input) ?? '').slice(0, ARGS_MAX);
  const parts = [];
  for (const k of PRIMARY_KEYS) if (typeof input[k] === 'string') parts.push(input[k]);
  for (const k of Object.keys(input).sort()) {
    if (PRIMARY_KEYS.includes(k) && typeof input[k] === 'string') continue;
    const v = input[k];
    if (v === undefined || v === null) continue;
    parts.push(`${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  }
  return oneLine(parts.join(' ')).slice(0, ARGS_MAX);
}

// ---- scope ---------------------------------------------------------------------------

const _glob = new Map();
function globRe(g) {
  if (_glob.has(g)) return _glob.get(g);
  let re = null;
  try {
    const body = String(g).replace(/\\/g, '/').replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*');
    re = new RegExp(`^${body}$`, 'i');
  } catch { re = null; }
  if (_glob.size > 2000) _glob.clear();
  _glob.set(g, re);
  return re;
}
const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');

// A project glob matches the project name, or any single segment of the cwd (a glob without "/"), or the whole cwd path
// (a glob with "/"; use ** to span folders). Case-insensitive.
export function projectMatches(globs, project, cwd) {
  const name = String(project || '');
  const path = norm(cwd);
  const segs = path ? path.split('/').filter(Boolean) : [];
  for (const g of globs || []) {
    const re = globRe(g);
    if (!re) continue;
    if (String(g).includes('/')) { if (path && re.test(path)) return true; continue; }
    if (name && re.test(name)) return true;
    if (segs.some((s) => re.test(s))) return true;
  }
  return false;
}

// The roles an event counts as: the main thread is `lead`; any subagent is `worker` plus its brief ROLE. A spawn event
// describes the subagent about to start, so it is always worker + the brief role.
export function eventRoles(event) {
  const role = typeof event?.role === 'string' ? event.role : '';
  if (event?.channel === 'spawn') return role && role !== 'worker' ? ['worker', role] : ['worker'];
  if (!event?.isSubagent) return ['lead'];
  return role && role !== 'worker' && role !== 'lead' ? ['worker', role] : ['worker'];
}

export function inScope(rec, event) {
  const sc = isObj(rec.scope) ? rec.scope : {};
  if (Array.isArray(sc.projects) && sc.projects.length && !projectMatches(sc.projects, event.project, event.cwd)) return false;
  if (Array.isArray(sc.roles) && sc.roles.length) {
    const have = eventRoles(event);
    if (!sc.roles.some((r) => have.includes(r))) return false;
  }
  return true;
}

// ---- schedule, overlay, window -------------------------------------------------------

const toMs = (v) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return v;
  if (v instanceof Date) return v.getTime();
  const s = String(v).trim();
  const t = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`);
  return Number.isNaN(t) ? null : t;
};

// The record as it applies at `now`: activeFrom/after exactly as standing rules do (rollout.json change ids or a timestamp).
// Until activeFrom is reached the record is as authored when it has an `after` overlay, and OFF (null) when it has none.
// Once reached, `after` is laid over text, unless, enforce and status. An unresolvable activeFrom counts as not reached;
// a malformed one (scheduleInvalid) holds the record off. Returns a new object or null; never mutates.
export function effectiveRecord(rec, now) {
  if (!isObj(rec) || rec.scheduleInvalid) return null;
  if (!rec.activeFrom) return rec;
  const reached = rolloutActive(rec.activeFrom, now);
  if (!isObj(rec.after)) return reached ? rec : null;
  if (!reached) return rec;
  const o = rec.after; const out = { ...rec };
  if (typeof o.text === 'string' && o.text.trim()) out.text = o.text;
  if (typeof o.unless === 'string') out.unless = o.unless;
  if (typeof o.enforce === 'string') out.enforce = o.enforce;
  if (typeof o.status === 'string') out.status = o.status;
  return out;
}

function inWindow(rec, nowMs) {
  const from = toMs(rec.valid_from); const to = toMs(rec.valid_to);
  if (from !== null && nowMs < from) return false;
  if (to !== null && nowMs >= to) return false;
  return true;
}

// ---- triggers --------------------------------------------------------------------------

function triggerHit(t, ev, ctx, rid = '', ti = 0) {
  const w = (f) => `knowledge ${rid} triggers[${ti}].${f}`;
  if (!isObj(t) || t.on !== ev.channel) return false;
  switch (t.on) {
    case 'session-start': case 'frustration': return true;
    case 'event-turn': return t.match === undefined || t.match === null || t.match === '' ? true : test(t.match, ctx.text, w('match'));
    case 'prompt': return test(t.match, ctx.text, w('match'));
    case 'spawn':
      if (Array.isArray(t.roles) && t.roles.length && !eventRoles(ev).some((r) => t.roles.includes(r))) return false;
      return t.match === undefined || t.match === null || t.match === '' ? true : test(t.match, ctx.text, w('match'));
    case 'before-tool': case 'after-tool':
      if (!test(t.tool, ctx.tool, w('tool'))) return false;
      if (t.args && !test(t.args, ctx.args, w('args'))) return false;
      if (t.on === 'after-tool' && t.result && !test(t.result, ctx.result, w('result'))) return false;
      return true;
    default: return false;
  }
}

const gateOk = (rec, event, kn, opts) => {
  if (!rec.gate) return true;
  const check = opts.gateCheck || kn?.gateCheck;
  if (typeof check !== 'function') return false;
  try { return !!check(rec.gate, event.sessionId, false, event.text, event.cwd); } catch { return false; }
};

// ---- the matcher ---------------------------------------------------------------------------

// matchKnowledge(event, kn, { gateCheck, now }) -> { fires, shadow }
//   event: { channel, tool?, args? (object or string), result?, text?, agentId?, agentType?, isSubagent?, role?, project?, cwd?, sessionId? }
//   kn:    the object openKnowledge() returned ({ records, gateCheck }), or { records } alone.
// `fires` are active records that apply; `shadow` the status:'shadow' ones (the caller logs them and delivers nothing).
// pending, superseded and retired never appear. Each entry is a Fire:
//   { id, record, text, enforce, kind, channel, trigger, deny, denyFirst, repeat, chars }
// `deny` is true for a guard record whose `unless` did not match this call (a guard whose `unless` matches does not fire).
// Records keep the file's order. Pure: no I/O besides the rollout table read inside rolloutActive.
export function matchKnowledge(event, kn, opts = {}) {
  const out = { fires: [], shadow: [] };
  try {
    if (!isObj(event) || !CHANNELS.includes(event.channel)) return out;
    const records = Array.isArray(kn) ? kn : kn?.records;
    if (!Array.isArray(records) || !records.length) return out;
    const nowMs = toMs(opts.now) ?? Date.now();
    const toolCh = event.channel === 'before-tool' || event.channel === 'after-tool';
    const ctx = {
      text: typeof event.text === 'string' ? event.text : '',
      tool: typeof event.tool === 'string' ? event.tool : '',
      args: toolCh ? canonicalArgs(event.args) : '',
      result: typeof event.result === 'string' ? event.result.slice(0, RESULT_MAX) : '',
    };
    for (const base of records) {
      if (!isObj(base) || !Array.isArray(base.triggers) || !base.triggers.length) continue;
      const rec = effectiveRecord(base, opts.now);
      if (!rec) continue;
      const rid = String(rec.id || '');
      const status = rec.status || 'active';
      if (status !== 'active' && status !== 'shadow') continue;
      if (!inWindow(rec, nowMs)) continue;
      if (rec.enforce === 'guard' && event.channel !== 'before-tool') continue;
      const trigger = rec.triggers.find((t, ti) => triggerHit(t, event, ctx, rid, ti));
      if (!trigger) continue;
      if (!inScope(rec, event)) continue;
      if (!gateOk(rec, event, kn, opts)) continue;
      if (rec.enforce === 'guard' && rec.unless && test(rec.unless, ctx.args, `knowledge ${rid} unless`)) continue;
      const fire = {
        id: rec.id, record: rec, text: rec.text, enforce: rec.enforce || 'inform', kind: rec.kind || 'rule', channel: event.channel, trigger,
        deny: rec.enforce === 'guard', denyFirst: rec.enforce === 'remind' && rec.deny_first === true && event.channel === 'before-tool',
        repeat: rec.repeat === 'every' ? 'every' : 'once', chars: String(rec.text || '').length,
      };
      (status === 'shadow' ? out.shadow : out.fires).push(fire);
    }
  } catch { /* a matcher fault must never break a turn */ }
  return out;
}

// ---- output ---------------------------------------------------------------------------------

// The text a set of fires injects: one "- text" line per record, WHOLE records only, in order, up to maxChars. A record
// that does not fit is left out (never cut mid-sentence) and listed in `dropped` so the caller can write the telemetry row.
// -> { text, included: [id], dropped: [id], chars }
export function renderInjection(fires, { maxChars = 1500, prefix = '' } = {}) {
  const included = []; const dropped = []; const lines = [];
  let used = prefix ? prefix.length + 1 : 0;
  for (const f of fires || []) {
    const line = `- ${String(f.text || '').trim()}`;
    const cost = line.length + 1;
    if (used + cost > maxChars) { dropped.push(f.id); continue; }
    lines.push(line); included.push(f.id); used += cost;
  }
  const text = lines.length ? `${prefix ? `${prefix}\n` : ''}${lines.join('\n')}` : '';
  return { text, included, dropped, chars: text.length };
}

// The permission-decision reason for a deny: the record text (several: one per line). `retry` appends the standard
// deny_first line.
export function denyText(fires, { retry = false } = {}) {
  const body = (fires || []).map((f) => String(f.text || '').trim()).filter(Boolean).join('\n');
  return retry && body ? `${body}\n${RETRY_LINE}` : body;
}

// The once-per-group key: the sorted record ids. A hook keys its per-(session, agent) marker on `${groupKey(fires)}`.
export function groupKey(fires) {
  return (fires || []).map((f) => f.id).sort().join('+');
}

// ---- layer-1 fixtures --------------------------------------------------------------------------

// Turn one example into an event. A string is a prompt or spawn text (the record's first prompt/spawn trigger);
// a tool trigger needs an object: { tool, args?, result?, channel?, text?, role?, project?, isSubagent? }.
function exampleEvent(rec, ex) {
  const first = rec.triggers.find(isObj) || {};
  const sc = isObj(rec.scope) ? rec.scope : {};
  const base = { channel: first.on || 'prompt' };
  const lit = (sc.projects || []).find((p) => !/[*?]/.test(p));
  if (lit) base.project = lit;
  const role = (sc.roles || [])[0];
  if (role === 'lead') base.isSubagent = false; else if (role) { base.isSubagent = true; base.role = role; }
  if (typeof ex === 'string') return { ...base, text: ex };
  if (isObj(ex)) return { ...base, ...ex };
  return null;
}

// Run a record's `examples` through the matcher in isolation (status forced active; schedule, gate and validity window
// ignored, so only scope and triggers are under test). -> { ok, failures: [{kind, example, reason}] }
export function checkExamples(rec) {
  const failures = [];
  const ex = isObj(rec?.examples) ? rec.examples : null;
  if (!ex || !Array.isArray(rec.triggers)) return { ok: true, failures };
  const clean = { ...rec, status: 'active' };
  for (const k of ['activeFrom', 'after', 'gate', 'valid_from', 'valid_to']) delete clean[k];
  clean.scheduleInvalid = false;
  for (const kind of ['fire', 'skip']) {
    for (const item of Array.isArray(ex[kind]) ? ex[kind] : []) {
      const ev = exampleEvent(rec, item);
      if (!ev) { failures.push({ kind, example: item, reason: 'example must be a string or an event object' }); continue; }
      if ((ev.channel === 'before-tool' || ev.channel === 'after-tool') && !ev.tool) { failures.push({ kind, example: item, reason: 'a tool example needs an object with "tool"' }); continue; }
      const got = matchKnowledge(ev, { records: [clean] }).fires.length > 0;
      if (got !== (kind === 'fire')) failures.push({ kind, example: item, reason: kind === 'fire' ? 'expected to fire, did not' : 'expected to stay quiet, but fired' });
    }
  }
  return { ok: failures.length === 0, failures };
}
