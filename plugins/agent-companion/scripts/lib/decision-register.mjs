// Decision register: standing decisions, the premises they rest on, and triggers
// that say "look at this decision again". Zero model calls, zero network: the
// register is a JSON file the operator keeps; this module only READS it, tests
// its triggers against data the plugin already collects, and records flags.
//
// Layout of this file (top to bottom):
//   1. constants and paths
//   2. validateRegister / loadRegister          (schema, every rule, never throws)
//   3. state file: read, atomic write, rev sync, seen-set, flags
//   4. changelog triggers: scanChangelog        (kind 'changelog', complete here)
//   4b. signal triggers: scanSignals            (kind 'signal', the scout's own signals, complete here)
//   5. EVALUATORS: dispatch by trigger kind     (changelog, metric catalog, exercise, date, scenario)
//   6. evaluateTriggers: folds evaluator verdicts into streaks, flags, seen-set
//   7. detail file writer
//   8. what the SessionStart hook calls: pendingFlags, pendingLine, markFlagsSurfaced
//   9. runRegister: the entry point the daily checkup calls
//
// Evaluator contract (section 5). An evaluator receives
//   { decision, trigger, key, history, spawnRows, nowT, state, activeFromMs }
// and returns one of
//   null                                no verdict: state untouched
//   { days: [{ day, qualifies, hit, value?, n? }, ...],   // ascending, one per checkup day
//     ready?: boolean,                  // false withholds a flag (baseline/post window not met)
//     value?, pre?, n? }                // last pooled value, pre pool, sample, for the line + detail
//   { events: [{ suffix, severity, summary, rows? }, ...] }  // flag-at-once facts (exercise)
// A day that does not qualify is a GAP: it neither adds to nor resets a streak. A qualifying
// day without a hit resets the streak. A flag fires when streak >= trigger.minDays (default 2)
// and ready !== false, once per episode (the seen key is "<decision>/<trigger>@<episodeStart>").
//
// Fail open everywhere: nothing here throws to a caller.

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, unlinkSync, openSync, readSync, closeSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { configDir, stateFile as stateFilePath, telemetryDir, stateRootPath, rolloutTable, rolloutStartMs, compareVersions, writeTextAtomic } from '../../hooks/lib/context.mjs';
import { METRIC_CATALOG, LEAD_LEVEL_METRICS, metricDayStat, buildLeadIndex } from './usage/metrics/index.mjs';
import { createRequire } from 'node:module';
import { readHistory, checkupPaths, nowMs, SURFACE_MAX_AGE_MS, DAY_MS, DAY_OFFSET_MS, dayStartMs, dayKeyOf } from './daily-checkup.mjs';

// --- 1. constants and paths ------------------------------------------------------

export const REGISTER_SCHEMA = 'agent-companion/decision-register';
export const REGISTER_VERSION = 1;
export const STATE_VERSION = 1;
export const SEEN_CAP = 500;
export const SURFACED_CAP = 200;
export const FLAGS_CAP = 200;
export const OPEN_FLAG_DAYS = 30; // E: a flag older than this drops out of the detail file
export const LINE_MAX = 300;
export const ITEM_CHARS = 300;
export const DETAIL_ROWS = 5;
export const SPAWNS_MAX_BYTES = 32 * 1024 * 1024;
export { SURFACE_MAX_AGE_MS, nowMs };

export const TRIGGER_KINDS = ['changelog', 'metric', 'exercise', 'signal', 'date', 'scenario'];
export const SCENARIO_ON = ['regression', 'improvement', 'any'];
export const SCENARIO_COMPARISONS = ['prior-day', 'trailing-7', 'same-weekday-4'];
export const SCENARIO_LOOKBACK_DAYS = 60; // result days an evaluation reads (the runner keeps 180)
export const OPS = ['>', '<', '>=', '<='];
// The metric catalog (name -> the source it reads) is a projection of the usage metric registry,
// scripts/lib/usage/metrics/. The 13 ids are frozen; see FROZEN_REGISTER_IDS there.
export { METRIC_CATALOG };
// Evaluator-defined predicates on an exercise `where` (everything else is a raw row field).
const WHERE_PREDICATES = {
  declaredWriterModel: 'string',
  callerTypeIn: 'stringArray',
  callerTypeNotIn: 'stringArray',
  callerTypeKnown: 'boolean',
  repeatForSameCaller: 'boolean',
  subagentTypeStartsWith: 'string',
  rungOverride: 'boolean', // the lead named the rung (spawns row rung_override); absent counts as false
  declaredWriterEffortNotIn: 'stringArray', // the writer label's effort (model/effort) is none of these; a writer without an effort passes
  atOrAfter: 'string', // row.at is this ISO time or later (drops rows from before a rule took hold)
};

export function registerPath() { return join(configDir(), 'decision-register.json'); }
export function statePath() { return stateFilePath('decision-register-state.json'); }
export function detailPath() { return stateFilePath('decision-register-details.md'); }
export function spawnsPath() { return join(telemetryDir(), 'spawns.jsonl'); }
export function denialsPath() { return join(telemetryDir(), 'denials.jsonl'); }

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = (x) => typeof x === 'string' && x.trim().length > 0;
const isInt = (x) => Number.isInteger(x);
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const fmt = (x) => (Number.isFinite(x) ? String(Math.round(x * 100) / 100) : 'n/a');
const tkeyOf = (decisionId, triggerId) => `${decisionId}/${triggerId}`;

// --- 2. validation -----------------------------------------------------------------

// First control character (U+0000-U+001F, U+007F) in a string, as 'U+0008', else ''. A `\b`
// typed as a literal backspace compiles fine and never matches what the author meant.
export function controlCharIn(str) {
  const m = /[\u0000-\u001f\u007f]/.exec(String(str ?? ''));
  return m ? `U+${m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}` : '';
}

// Compile a changelog pattern for .test(): g and y are dropped so lastIndex never leaks
// between items.
export function compilePattern(pattern, flags) {
  const f = String(flags || '').replace(/[gy]/g, '');
  return new RegExp(pattern, f);
}

// The scenario ids (and each one's comparisons) of the usage-analysis config, loaded once and only
// when a scenario trigger is validated. `given` (a list or Set of ids, tests and callers that already
// hold the config) skips the load. Unreadable config -> null: the id check is skipped, shape checks stay.
function usageIdsProvider(given) {
  let memo; let done = false;
  return {
    get() {
      if (done) return memo;
      done = true; memo = null;
      try {
        if (given) { memo = { scenarios: new Map([...given].map((id) => [id, null])) }; return memo; }
        // Lazy: the usage config module is loaded here, on first use, never at import (a hook that imports
        // the register must not pay for it). require(esm) is synchronous on the supported Node LTS.
        const req = createRequire(import.meta.url);
        const cfg = req('./usage/config.mjs').loadConfig({ root: stateRootPath(), writeSignal: false, metrics: req('./usage/metrics/index.mjs').configMetricRegistry() });
        const m = new Map();
        for (const s of cfg.resolved.scenarios.values()) m.set(s.id, (s.def && Array.isArray(s.def.compare)) ? s.def.compare : []);
        if (m.size) memo = { scenarios: m };
      } catch { memo = null; }
      return memo;
    },
  };
}

function validateTrigger(t, where, decision, rollout, errors, premiseIds, usage) {
  const err = (m) => errors.push(`${where}: ${m}`);
  if (!isObj(t)) { err('trigger must be an object'); return; }
  if (!isStr(t.id) || !KEBAB.test(t.id)) err(`trigger id must be kebab-case (got ${JSON.stringify(t.id)})`);
  if (!isStr(t.premise)) err('premise is required (a premise id of this decision)');
  else if (!premiseIds.has(t.premise)) err(`premise "${t.premise}" names no premise of this decision`);
  if (t.minDays !== undefined && !(isInt(t.minDays) && t.minDays >= 1)) err('minDays must be an integer >= 1');
  if (t.note !== undefined && typeof t.note !== 'string') err('note must be a string');
  const needsRollout = (why) => {
    if (!isStr(decision.rolloutId)) err(`${why} requires the decision to name a rolloutId`);
    else if (!Object.prototype.hasOwnProperty.call(rollout, decision.rolloutId)) err(`rolloutId "${decision.rolloutId}" is not in the rollout table (${why})`);
  };
  if (t.kind === 'changelog' || t.kind === 'signal') {
    for (const f of ['pattern', 'flags']) {
      const cp = typeof t[f] === 'string' ? controlCharIn(t[f]) : '';
      if (cp) err(`${f} contains the control character ${cp} (a regex escape such as word-boundary must be typed as backslash then letter, not a literal control character)`);
    }
  }
  switch (t.kind) {
    case 'changelog': {
      if (!isStr(t.pattern)) err('pattern is required');
      else {
        try { compilePattern(t.pattern, t.flags); } catch (e) { err(`pattern does not compile: ${String((e && e.message) || e).slice(0, 120)}`); }
      }
      if (t.flags !== undefined && typeof t.flags !== 'string') err('flags must be a string');
      if (!isStr(t.sinceVersion) || compareVersions(t.sinceVersion, t.sinceVersion) === null) err('sinceVersion must be a version such as 2.1.296');
      if (t.minHits !== undefined && !(isInt(t.minHits) && t.minHits >= 1)) err('minHits must be an integer >= 1');
      break;
    }
    case 'signal': {
      if (!(Array.isArray(t.signalKinds) && t.signalKinds.length && t.signalKinds.every((k) => isStr(k) && /^[a-z0-9_]+$/.test(k)))) err('signalKinds must be a non-empty list of scout signal kinds such as pinned_model_id');
      if (t.pattern !== undefined) {
        if (!isStr(t.pattern)) err('pattern must be a non-empty string');
        else {
          try { compilePattern(t.pattern, t.flags); } catch (e) { err(`pattern does not compile: ${String((e && e.message) || e).slice(0, 120)}`); }
        }
      }
      if (t.flags !== undefined && typeof t.flags !== 'string') err('flags must be a string');
      break;
    }
    case 'metric': {
      if (!Object.prototype.hasOwnProperty.call(METRIC_CATALOG, t.metric)) err(`unknown metric ${JSON.stringify(t.metric)} (catalog: ${Object.keys(METRIC_CATALOG).join(', ')})`);
      else if (t.source !== METRIC_CATALOG[t.metric]) err(`metric ${t.metric} reads source "${METRIC_CATALOG[t.metric]}", not ${JSON.stringify(t.source)}`);
      if (!OPS.includes(t.op)) err(`op must be one of ${OPS.join(' ')}`);
      if (!Number.isFinite(t.threshold)) err('threshold must be a finite number');
      if (!(Number.isFinite(t.minSample) && t.minSample >= 0)) err('minSample must be a finite number >= 0');
      if (t.params !== undefined && !isObj(t.params)) err('params must be an object');
      const p = isObj(t.params) ? t.params : {};
      if (t.metric === 'unitsPerSpawn' && !(isStr(p.type) || isStr(p.rung))) err('unitsPerSpawn needs params.type or params.rung');
      if (t.metric === 'leadEffortShare' && !(Array.isArray(p.levels) && p.levels.length && p.levels.every(isStr))) err('leadEffortShare needs params.levels (non-empty list of effort names)');
      if (LEAD_LEVEL_METRICS.has(t.metric) && !(Array.isArray(p.levels) && p.levels.length && p.levels.every(isStr))) err(`${t.metric} needs params.levels (non-empty list of effort names)`);
      if (t.metric === 'mainUnitsPerLeadSpawn' && p.levels !== undefined) err('mainUnitsPerLeadSpawn cannot split by effort: the checkup history keeps no effort per session (compare across the rollout instant instead)');
      if (t.metric === 'reviewsPerWriter' && !isStr(p.writerType)) err('reviewsPerWriter needs params.writerType');
      if (t.baseline !== undefined) {
        const b = t.baseline;
        if (!isObj(b)) err('baseline must be an object');
        else {
          if (b.mode !== 'pre-window') err('baseline.mode must be "pre-window"');
          if (typeof b.ratio !== 'boolean') err('baseline.ratio must be true or false');
          if (b.preDays !== undefined && !(isInt(b.preDays) && b.preDays >= 1)) err('baseline.preDays must be an integer >= 1');
          if (!(Number.isFinite(b.minPerDay) && b.minPerDay >= 0)) err('baseline.minPerDay must be a finite number >= 0');
          if (b.levels !== undefined && !(LEAD_LEVEL_METRICS.has(t.metric) && Array.isArray(b.levels) && b.levels.length && b.levels.every(isStr))) err('baseline.levels must be a non-empty list of effort names, on a lead-effort metric that takes params.levels');
        }
        needsRollout('a baseline');
      }
      if (t.post !== undefined) {
        if (!isObj(t.post) || !(isInt(t.post.minDays) && t.post.minDays >= 1)) err('post.minDays must be an integer >= 1');
        if (t.baseline === undefined) needsRollout('a post window');
      }
      break;
    }
    case 'exercise': {
      if (t.source !== 'spawns') err('exercise source must be "spawns"');
      if (!(Number.isFinite(t.afterDays) && t.afterDays > 0)) err('afterDays must be a number > 0');
      if (!isObj(t.where)) err('where must be an object');
      else {
        for (const [k, v] of Object.entries(t.where)) {
          const want = WHERE_PREDICATES[k];
          if (want === 'string' && typeof v !== 'string') err(`where.${k} must be a string`);
          else if (k === 'atOrAfter' && !Number.isFinite(Date.parse(v))) err('where.atOrAfter must be a date or ISO time Date.parse can read (for example 2026-12-01T00:00:00Z)');
          else if (want === 'boolean' && typeof v !== 'boolean') err(`where.${k} must be true or false`);
          else if (want === 'stringArray' && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) err(`where.${k} must be a list of strings`);
          else if (!want && !['string', 'number', 'boolean'].includes(typeof v)) err(`where.${k} must be a string, number or boolean`);
        }
      }
      if (!isObj(t.expect)) err('expect must be an object (may be empty)');
      else for (const [k, v] of Object.entries(t.expect)) if (!['string', 'number', 'boolean'].includes(typeof v)) err(`expect.${k} must be a string, number or boolean`);
      if (t.expectNotIn !== undefined) {
        if (!isObj(t.expectNotIn)) err('expectNotIn must be an object of string lists');
        else for (const [k, v] of Object.entries(t.expectNotIn)) if (!(Array.isArray(v) && v.every((x) => typeof x === 'string'))) err(`expectNotIn.${k} must be a list of strings`);
      }
      needsRollout('an exercise trigger');
      break;
    }
    case 'scenario': {
      const known = usage.get();
      const sc = isStr(t.scenario) ? t.scenario : null;
      if (!sc) err('scenario is required (a scenario id of the usage-analysis config)');
      else if (known && !known.scenarios.has(sc)) err(`scenario "${sc}" is not in the usage-analysis config (known: ${[...known.scenarios.keys()].slice(0, 8).join(', ')}${known.scenarios.size > 8 ? ', ...' : ''})`);
      if (t.on !== undefined && !SCENARIO_ON.includes(t.on)) err(`on must be one of ${SCENARIO_ON.join(', ')}`);
      const cmpSpec = t.comparison === undefined ? 'trailing-7' : t.comparison;
      const win = typeof cmpSpec === 'string' ? /^window:(.+)$/.exec(cmpSpec) : null;
      if (typeof cmpSpec !== 'string' || !(SCENARIO_COMPARISONS.includes(cmpSpec) || win)) err(`comparison must be one of ${SCENARIO_COMPARISONS.join(', ')} or window:<id>`);
      else if (known && sc && Array.isArray(known.scenarios.get(sc))) {
        const list = known.scenarios.get(sc);
        if (win ? !list.some((c) => isObj(c) && c.window === win[1]) : !list.includes(cmpSpec)) err(`scenario "${sc}" does not compare ${cmpSpec} (its comparisons: ${list.map((c) => (typeof c === 'string' ? c : `window:${c && c.window}`)).join(', ') || 'none'}), so this trigger could never fire`);
      }
      break;
    }
    case 'date': {
      const s = typeof t.due === 'string' ? t.due : '';
      const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
      if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) err('due must be a real date as YYYY-MM-DD');
      break;
    }
    default:
      err(`unknown trigger kind ${JSON.stringify(t.kind)} (one of ${TRIGGER_KINDS.join(', ')})`);
  }
}

// { ok, errors[] }. Never throws. `rollout` is the id -> instant table (default: the live
// rolloutTable(); tests inject one).
export function validateRegister(obj, { rollout, scenarioIds } = {}) {
  const errors = [];
  const usage = usageIdsProvider(scenarioIds);
  try {
    let table = rollout;
    if (!isObj(table)) { try { table = rolloutTable(); } catch { table = {}; } }
    if (!isObj(obj)) return { ok: false, errors: ['register must be a JSON object'] };
    if (obj.schema !== REGISTER_SCHEMA) errors.push(`schema must be "${REGISTER_SCHEMA}"`);
    if (obj.version !== REGISTER_VERSION) errors.push(`unsupported version ${JSON.stringify(obj.version)} (this plugin reads version ${REGISTER_VERSION})`);
    if (!Array.isArray(obj.decisions)) { errors.push('decisions must be a list'); return { ok: false, errors }; }
    const seenIds = new Set();
    obj.decisions.forEach((d, i) => {
      const tag = isObj(d) && isStr(d.id) ? `decision "${d.id}"` : `decisions[${i}]`;
      const err = (m) => errors.push(`${tag}: ${m}`);
      if (!isObj(d)) { err('must be an object'); return; }
      if (!isStr(d.id) || !KEBAB.test(d.id)) err(`id must be kebab-case (got ${JSON.stringify(d.id)})`);
      else if (seenIds.has(d.id)) err('duplicate decision id');
      else seenIds.add(d.id);
      if (!isStr(d.title)) err('title is required');
      else if (d.title.length > 60) err(`title is ${d.title.length} chars (max 60)`);
      if (!['active', 'retired'].includes(d.status)) err('status must be "active" or "retired"');
      if (!(typeof d.decided === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.decided))) err('decided must be a UTC date YYYY-MM-DD');
      if (d.reviewedOn !== undefined && !(typeof d.reviewedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.reviewedOn) && Number.isFinite(Date.parse(`${d.reviewedOn}T00:00:00Z`)) && new Date(`${d.reviewedOn}T00:00:00Z`).toISOString().slice(0, 10) === d.reviewedOn)) err('reviewedOn must be a UTC date YYYY-MM-DD');
      if (!isStr(d.decision)) err('decision text is required');
      if (!isStr(d.reverse)) err('reverse text is required');
      if (d.rolloutId !== undefined && !isStr(d.rolloutId)) err('rolloutId must be a string');
      if (d.evidence !== undefined && !(Array.isArray(d.evidence) && d.evidence.every((x) => typeof x === 'string'))) err('evidence must be a list of path strings');
      const premiseIds = new Set();
      if (!Array.isArray(d.premises) || d.premises.length === 0) err('premises must be a non-empty list');
      else {
        d.premises.forEach((p, j) => {
          if (!isObj(p)) { err(`premises[${j}] must be an object`); return; }
          if (!isStr(p.id)) err(`premises[${j}] needs an id`);
          else if (premiseIds.has(p.id)) err(`duplicate premise id "${p.id}"`);
          else premiseIds.add(p.id);
          if (!isStr(p.text)) err(`premise "${p.id}" needs text`);
          if (!['M', 'E'].includes(p.label)) err(`premise "${p.id}" label must be M (measured) or E (estimated)`);
        });
      }
      if (!Array.isArray(d.triggers)) err('triggers must be a list');
      else {
        const tids = new Set();
        d.triggers.forEach((t, j) => {
          const where = `${tag} trigger ${isObj(t) && isStr(t.id) ? `"${t.id}"` : `[${j}]`}`;
          if (isObj(t) && isStr(t.id)) {
            if (tids.has(t.id)) errors.push(`${where}: duplicate trigger id within the decision`);
            tids.add(t.id);
          }
          validateTrigger(t, where, d, table, errors, premiseIds, usage);
        });
      }
    });
  } catch (e) {
    errors.push(`validator failed: ${String((e && e.message) || e).slice(0, 160)}`);
  }
  return { ok: errors.length === 0, errors };
}

// Missing file -> { ok:false, absent:true } (silent). Unreadable or invalid -> { ok:false, errors }.
export function loadRegister(file = registerPath(), opts = {}) {
  try {
    if (!existsSync(file)) return { ok: false, absent: true };
    let obj;
    try { obj = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) {
      return { ok: false, errors: [`not valid JSON: ${String((e && e.message) || e).slice(0, 160)}`] };
    }
    const v = validateRegister(obj, opts);
    return v.ok ? { ok: true, register: obj } : { ok: false, errors: v.errors };
  } catch (e) {
    return { ok: false, errors: [`unreadable: ${String((e && e.message) || e).slice(0, 160)}`] };
  }
}

const activeDecisions = (register) => (register && Array.isArray(register.decisions) ? register.decisions.filter((d) => d && d.status === 'active') : []);

// Hash of a trigger's definition (the note is commentary and does not count). A changed
// rev means the rule was edited and is judged fresh.
export function triggerRev(trigger) {
  const { note, ...rest } = trigger || {};
  return createHash('sha1').update(stableJson(rest)).digest('hex').slice(0, 12);
}

// JSON with object keys sorted at every depth, so equal definitions hash equally.
function stableJson(x) {
  if (Array.isArray(x)) return `[${x.map(stableJson).join(',')}]`;
  if (isObj(x)) return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stableJson(x[k])}`).join(',')}}`;
  return JSON.stringify(x) ?? 'null';
}

// --- 3. the state file ---------------------------------------------------------------

export function emptyState() {
  return {
    v: STATE_VERSION, lastEvalDay: null, lastEvalAt: null, registerRev: null,
    triggers: {}, baselines: {}, changelogHits: {}, flags: {}, seen: [], surfaced: [],
  };
}

// The task type a spawn row routed as: the canonical type when the brief used an alias
// (declared_type_resolved), else the header value as written.
const typeOf = (r) => r.declared_type_resolved ?? r.declared_type;

// Temp file + rename with the bounded retry and direct-write fallback of
// context.mjs writeTextAtomic (a Windows reader holding the file would
// otherwise make the rename fail and the write be lost). Throws when the file
// could not be written at all, so callers keep their boolean/null results.
function atomicWrite(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  if (!writeTextAtomic(file, data)) throw new Error(`could not write ${file}`);
}

// A missing, corrupt or wrong-shaped file reads as an empty state; fields of the wrong type
// are replaced one by one.
export function readState(file = statePath()) {
  const base = emptyState();
  try {
    const j = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
    if (!isObj(j) || j.v !== STATE_VERSION) return base;
    for (const k of ['triggers', 'baselines', 'changelogHits', 'flags']) if (isObj(j[k])) base[k] = j[k];
    for (const k of ['seen', 'surfaced']) if (Array.isArray(j[k])) base[k] = j[k].filter((x) => typeof x === 'string');
    for (const k of ['lastEvalDay', 'lastEvalAt', 'registerRev', 'scenarioRev']) if (typeof j[k] === 'string') base[k] = j[k];
  } catch { /* absent or corrupt: fresh state */ }
  return base;
}

export function writeState(state, file = statePath()) {
  try { atomicWrite(file, JSON.stringify(state, null, 1)); return true; } catch { return false; }
}

// Three writers share the state file (the detached checkup, the scout's changelog scan and the
// SessionStart hook) and none locks. A writer that read the file before another one wrote it
// would drop that writer's additions on its own write. snapshotState() records the keys present
// at read time; writeStateMerged() re-reads the file just before the write and carries over
// whatever another writer ADDED meanwhile (flags, hits, seen and surfaced keys), so a lost write
// can neither re-surface a line nor lose a seen key. Keys this writer deleted on purpose (a
// pruned flag, a cleared trigger) were in the snapshot, so they are not carried back.
export function snapshotState(state) {
  return {
    flags: new Set(Object.keys(state.flags)), triggers: new Set(Object.keys(state.triggers)), baselines: new Set(Object.keys(state.baselines)), changelogHits: new Set(Object.keys(state.changelogHits)),
    seen: new Set(state.seen), surfaced: new Set(state.surfaced),
  };
}

export function writeStateMerged(state, snap, file = statePath()) {
  try {
    const disk = readState(file);
    for (const k of ['flags', 'changelogHits', 'triggers', 'baselines']) {
      if (!snap[k]) continue;
      for (const key of Object.keys(disk[k])) if (!snap[k].has(key) && !(key in state[k])) state[k][key] = disk[k][key];
    }
    for (const k of ['seen', 'surfaced']) {
      for (const key of disk[k]) if (!snap[k].has(key) && !state[k].includes(key)) state[k].push(key);
    }
    state.seen = state.seen.slice(-SEEN_CAP);
    state.surfaced = state.surfaced.slice(-SURFACED_CAP);
  } catch { /* fall through: write what we have */ }
  return writeState(state, file);
}

export function markSeen(state, key) {
  if (!state.seen.includes(key)) state.seen.push(key);
  while (state.seen.length > SEEN_CAP) state.seen.shift();
}

function blankTrigger(rev) {
  return { rev, streak: 0, lastDay: null, episodeStart: null, value: null, pre: null, n: null, flagged: null, flagKey: null };
}

// Drop everything recorded for one trigger: streak, hits, flags, seen and surfaced keys.
function clearTrigger(state, tkey, rev) {
  state.triggers[tkey] = blankTrigger(rev);
  const pre = `${tkey}@`;
  for (const k of Object.keys(state.changelogHits)) if (k.startsWith(pre)) delete state.changelogHits[k];
  for (const k of Object.keys(state.flags)) if (k.startsWith(pre)) delete state.flags[k];
  state.seen = state.seen.filter((k) => !k.startsWith(pre));
  state.surfaced = state.surfaced.filter((k) => !k.startsWith(pre));
}

// Bring the state in line with the register: new triggers get a record, an edited trigger
// (rev changed) is cleared and judged fresh, entries for removed or retired decisions and
// removed triggers are dropped. Frozen baselines survive an edit (history prunes after 16
// days, so a recomputed pre-window could not be rebuilt); only a removal drops them.
export function syncState(state, register) {
  const live = new Set();
  for (const d of activeDecisions(register)) {
    for (const t of Array.isArray(d.triggers) ? d.triggers : []) {
      if (!t || !t.id) continue;
      const tkey = tkeyOf(d.id, t.id);
      live.add(tkey);
      const rev = triggerRev(t);
      const rec = state.triggers[tkey];
      if (!isObj(rec)) state.triggers[tkey] = blankTrigger(rev);
      else if (rec.rev !== rev) clearTrigger(state, tkey, rev);
    }
  }
  const keep = (k) => live.has(k.split('@')[0]);
  for (const k of Object.keys(state.triggers)) if (!live.has(k)) delete state.triggers[k];
  for (const k of Object.keys(state.baselines)) if (!live.has(k)) delete state.baselines[k];
  for (const k of Object.keys(state.changelogHits)) if (!keep(k)) delete state.changelogHits[k];
  for (const k of Object.keys(state.flags)) if (!keep(k)) delete state.flags[k];
  state.surfaced = state.surfaced.filter(keep).slice(-SURFACED_CAP);
  return state;
}

// Store a frozen pre-window baseline once; a later call for the same key is ignored.
// `baseline` = { days:[day keys], pooled, n }. Returns the stored baseline.
export function freezeBaseline(state, tkey, baseline, nowT = nowMs()) {
  if (!isObj(state.baselines[tkey])) {
    state.baselines[tkey] = { days: baseline.days || [], pooled: baseline.pooled, n: baseline.n, frozenAt: new Date(nowT).toISOString() };
  }
  return state.baselines[tkey];
}

// Record a flag (idempotent per key). The key is also the seen-set key.
function addFlag(state, key, info, nowT) {
  if (state.seen.includes(key) || state.flags[key]) return false;
  state.flags[key] = { ...info, key, at: new Date(nowT).toISOString(), day: isoDay(nowT), closed: null };
  markSeen(state, key);
  const keys = Object.keys(state.flags);
  if (keys.length > FLAGS_CAP) {
    keys.sort((a, b) => String(state.flags[a].at).localeCompare(String(state.flags[b].at)));
    for (const k of keys.slice(0, keys.length - FLAGS_CAP)) delete state.flags[k];
  }
  return true;
}

// --- 4. changelog triggers (kind 1) ----------------------------------------------------

// The part of a changelog item the pattern matched, with some context on each side, cut at word
// boundaries (CLAUSE_CHARS or fewer, "..." where cut). The SessionStart line shows this instead
// of the item's first characters, so it says what changed.
export const CLAUSE_CHARS = 72;
export function clauseAround(item, re) {
  // Fetched text reaches model context through the SessionStart line: no control characters
  // (newlines included) and no backticks, so a hostile item cannot break out of the quoted clause.
  const text = String(item).replace(/[\u0000-\u001f\u007f`]/g, ' ').replace(/\s+/g, ' ').trim();
  let m = null;
  try { m = re.exec(text); } catch { m = null; }
  if (!m || text.length <= CLAUSE_CHARS) return text.slice(0, CLAUSE_CHARS);
  const mlen = Math.min(m[0].length, CLAUSE_CHARS);
  const pad = Math.min(Math.floor((CLAUSE_CHARS - mlen) / 2), 14); // little left context: the line is cut from the right
  let start = Math.max(0, m.index - pad);
  let end = Math.min(text.length, start + CLAUSE_CHARS);
  start = Math.max(0, end - CLAUSE_CHARS);
  if (start > 0) { const sp = text.indexOf(' ', start); if (sp >= 0 && sp < m.index) start = sp + 1; }
  if (end < text.length) { const sp = text.lastIndexOf(' ', end); if (sp > m.index + mlen) end = sp; }
  return `${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`;
}

// `parsed` is parseChangelog() output: [{ version, items:[full text] }]. Tests EVERY item (not
// the topic-filtered ones) of releases strictly newer than sinceVersion. A hit is a fact: it
// flags at once, once per (trigger, release version). Returns the new flag keys.
export function scanChangelog(parsed, register, state, { nowT = nowMs() } = {}) {
  const fresh = [];
  try {
    syncState(state, register);
    const releases = Array.isArray(parsed) ? parsed : [];
    for (const d of activeDecisions(register)) {
      for (const t of Array.isArray(d.triggers) ? d.triggers : []) {
        if (!t || t.kind !== 'changelog') continue;
        let re;
        try { re = compilePattern(t.pattern, t.flags); } catch { continue; }
        const tkey = tkeyOf(d.id, t.id);
        const minHits = isInt(t.minHits) && t.minHits >= 1 ? t.minHits : 1;
        for (const r of releases) {
          if (!r || typeof r.version !== 'string' || !Array.isArray(r.items)) continue;
          if (compareVersions(r.version, t.sinceVersion) !== 1) continue;
          const key = `${tkey}@${r.version}`;
          if (state.changelogHits[key] || state.seen.includes(key)) continue;
          const matches = r.items.filter((it) => typeof it === 'string' && re.test(it));
          if (matches.length < minHits) continue;
          const item = matches[0].slice(0, ITEM_CHARS);
          const clause = clauseAround(matches[0], re);
          state.changelogHits[key] = { version: r.version, item, count: matches.length, firstSeen: new Date(nowT).toISOString(), flagged: isoDay(nowT) };
          const made = addFlag(state, key, {
            decision: d.id, title: d.title, trigger: t.id, premise: t.premise, kind: 'changelog', severity: 'changelog',
            summary: `"${clause}" in ${r.version}`, detail: { version: r.version, item, count: matches.length },
          }, nowT);
          if (made) fresh.push(key);
        }
      }
    }
  } catch { /* fail open */ }
  return fresh;
}

// --- 4b. signal triggers (kind 'signal') -------------------------------------------------
// The daily scout raises signals (a pinned model id, a model id that moved in the tier data).
// A signal trigger lists the signal kinds it listens to, with an optional pattern tested
// against the signal's detail text, and flags at once when one is raised: once per distinct
// signal text. This is how a model release the scout sees reaches a decision whose changelog
// window starts after the release. `signals` is the scout's signal list ({ kind, detail }).
// Returns the new flag keys.
export function scanSignals(signals, register, state, { nowT = nowMs() } = {}) {
  const fresh = [];
  try {
    syncState(state, register);
    const list = Array.isArray(signals) ? signals.filter((x) => isObj(x) && isStr(x.kind)) : [];
    if (!list.length) return fresh;
    for (const d of activeDecisions(register)) {
      for (const t of Array.isArray(d.triggers) ? d.triggers : []) {
        if (!t || t.kind !== 'signal' || !Array.isArray(t.signalKinds)) continue;
        let re = null;
        if (isStr(t.pattern)) { try { re = compilePattern(t.pattern, t.flags); } catch { continue; } }
        const tkey = tkeyOf(d.id, t.id);
        for (const sg of list) {
          if (!t.signalKinds.includes(sg.kind)) continue;
          const text = String(sg.detail ?? '');
          if (re && !re.test(text)) continue;
          const key = `${tkey}@${sg.kind}:${createHash('sha1').update(text).digest('hex').slice(0, 10)}`;
          if (state.changelogHits[key] || state.seen.includes(key)) continue;
          const item = text.slice(0, ITEM_CHARS);
          state.changelogHits[key] = { signal: sg.kind, item, count: 1, firstSeen: new Date(nowT).toISOString(), flagged: isoDay(nowT) };
          const made = addFlag(state, key, {
            decision: d.id, title: d.title, trigger: t.id, premise: t.premise, kind: 'signal', severity: 'signal',
            summary: `scout ${sg.kind}: "${clauseAround(text, re || /./)}"`, detail: { signal: sg.kind, item },
          }, nowT);
          if (made) fresh.push(key);
        }
      }
    }
  } catch { /* fail open */ }
  return fresh;
}

// The scout's hook (scripts/detect.mjs): scan this run's signals and record the hits, writing
// the state and the detail file only when a new flag appeared. Never throws.
export function scanSignalsToState(signals, { nowT = nowMs(), registerFile, stateFile, detailFile } = {}) {
  try {
    const loaded = loadRegister(registerFile || registerPath());
    if (!loaded.ok) return { ok: false, newFlags: [] };
    const sFile = stateFile || statePath();
    const state = readState(sFile);
    const snap = snapshotState(state);
    const fresh = scanSignals(signals, loaded.register, state, { nowT });
    if (fresh.length) {
      writeStateMerged(state, snap, sFile);
      writeDetail(state, loaded.register, detailFile || detailPath(), nowT);
    }
    return { ok: true, newFlags: fresh };
  } catch { return { ok: false, newFlags: [] }; }
}

// --- 5. evaluators (dispatch by trigger kind) ------------------------------------------
// See the contract at the top of this file.

// Changelog hits are recorded at fetch time by scanChangelog (one fetch = one observation),
// not by a daily evaluation.
export function evalChangelog() { return null; }

const finite = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const nonEmpty = (x) => (typeof x === 'string' && x.trim() !== '' ? x : null);
const dayStartOfKey = (day) => Date.parse(`${day}T00:00:00Z`) + DAY_OFFSET_MS; // a checkup day starts at 08:00Z
const PRE_LOOKBACK_DAYS = 8; // closed days looked at before the switch (spec 1.4)
const PRE_MIN_DAYS = 3; // a baseline needs at least this many qualifying pre days

function cmp(v, op, thr) {
  switch (op) {
    case '>': return v > thr;
    case '<': return v < thr;
    case '>=': return v >= thr;
    case '<=': return v <= thr;
    default: return false;
  }
}

// Spawn rows with a parseable `at`, grouped by checkup day key.
function rowsByDay(spawnRows) {
  const by = new Map();
  for (const r of Array.isArray(spawnRows) ? spawnRows : []) {
    const ts = r && typeof r.at === 'string' ? Date.parse(r.at) : NaN;
    if (!Number.isFinite(ts)) continue;
    const k = dayKeyOf(dayStartMs(ts));
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  return by;
}

const qualifying = (ds, min) => !ds.gap && ds.den > 0 && ds.sample >= min;
const valueOf = (ds) => (ds.num / ds.den) * ds.scale;

// The metric catalog (spec 1.3) over the checkup history and spawns.jsonl, with the staged-change
// comparison of spec 1.4. Returns the days-style verdict of the contract, or null when it cannot
// judge (a baseline/post trigger whose rollout is unknown or not yet reached).
//   Without `baseline`: each qualifying day (sample >= minSample) is a hit when its value `op`
//   threshold. With `baseline` (pre-window, frozen once into state.baselines): a day's value is the
//   post window pooled up to and including that day, as a ratio to the pre pool when baseline.ratio
//   (else as an absolute); a day qualifies at baseline.minPerDay, in both windows, and minSample
//   is then the pooled post sample the flag needs. A flag waits (ready:false) for >= 3 pre days
//   and post.minDays (default 2) qualifying post days.
export function evalMetric(ctx) {
  try {
    const t = ctx && ctx.trigger;
    if (!isObj(t) || t.kind !== 'metric' || !Array.isArray(ctx.history)) return null;
    const { state, key, nowT } = ctx;
    const af = Number.isFinite(ctx.activeFromMs) ? ctx.activeFromMs : null;
    const staged = isObj(t.baseline) || isObj(t.post);
    if (staged && af === null) return null;
    if (isObj(t.baseline) && !(nowT >= af)) return null;

    // Day table, ascending. History metrics: history days. Spawns metrics: closed days of
    // either source (a history record, when there is one, supplies the gap rules).
    const recs = new Map();
    for (const r of ctx.history) if (r && typeof r.day === 'string') recs.set(r.day, r);
    const rows = t.source === 'spawns' ? rowsByDay(ctx.spawnRows) : new Map();
    const keys = new Set(recs.keys());
    if (t.source === 'spawns') for (const k of rows.keys()) if (dayStartOfKey(k) + DAY_MS <= nowT) keys.add(k);
    let idxMemo = null;
    const denByDay = t.metric === 'leadRoutingDeniesPer100Spawns' ? rowsByDay(ctx.denialRows) : new Map();
    const buildStat = (tr) => {
      const m = new Map();
      for (const k of [...keys].sort()) {
        const x = { idx: () => (idxMemo ||= buildLeadIndex(ctx.spawnRows)), denials: denByDay.get(k) || [] };
        m.set(k, metricDayStat(tr, recs.get(k) || null, rows.get(k), x));
      }
      return m;
    };
    const stat = buildStat(t);
    // baseline.levels (lead-effort metrics): the pre-switch window counts these lead efforts (the
    // old effort) while the post window counts params.levels (the new one).
    const preLevels = isObj(t.baseline) && Array.isArray(t.baseline.levels) && t.baseline.levels.length ? t.baseline.levels : null;
    const preStat = preLevels && LEAD_LEVEL_METRICS.has(t.metric) ? buildStat({ ...t, params: { ...(isObj(t.params) ? t.params : {}), levels: preLevels } }) : stat;

    const minSample = finite(t.minSample) ?? 0;
    const b = isObj(t.baseline) ? t.baseline : null;
    const trec = state && state.triggers ? state.triggers[key] : null;

    if (!b) {
      const days = [];
      // Days before the switch (rollout) or, with no rollout, before the decision date are not
      // evidence about the decision (e.g. haiku spawns from before haiku was retired).
      const decidedMs = af === null && ctx.decision && typeof ctx.decision.decided === 'string' ? Date.parse(`${ctx.decision.decided}T00:00:00Z`) : NaN;
      for (const [k, ds] of stat) {
        if (af !== null && dayStartOfKey(k) < af) continue;
        if (Number.isFinite(decidedMs) && dayStartOfKey(k) < decidedMs) continue;
        if (!qualifying(ds, minSample)) { days.push({ day: k, qualifies: false, hit: false }); continue; }
        const v = valueOf(ds);
        days.push({ day: k, qualifies: true, hit: cmp(v, t.op, t.threshold), value: v, n: ds.sample });
      }
      const q = days.filter((d) => d.qualifies);
      const need = isObj(t.post) ? t.post.minDays : 1;
      const out = { days, ready: q.length >= need };
      if (q.length) { out.value = q[q.length - 1].value; out.n = q[q.length - 1].n; }
      return out;
    }

    // Staged comparison: freeze the pre window once.
    const minPer = finite(b.minPerDay) ?? 0;
    let base = state && state.baselines ? state.baselines[key] : null;
    if (!isObj(base)) {
      const s0 = dayStartMs(af);
      const cand = [...preStat.keys()].filter((k) => {
        const s = dayStartOfKey(k);
        return s >= s0 - PRE_LOOKBACK_DAYS * DAY_MS && s + DAY_MS <= af;
      }).filter((k) => qualifying(preStat.get(k), minPer));
      const pick = cand.slice(-(isInt(b.preDays) && b.preDays >= 1 ? b.preDays : 5));
      let sn = 0; let sd = 0; let ss = 0; let scale = 1;
      for (const k of pick) { const ds = preStat.get(k); sn += ds.num; sd += ds.den; ss += ds.sample; scale = ds.scale; }
      const pooled = sd > 0 ? (sn / sd) * scale : null;
      if (pick.length < PRE_MIN_DAYS || pooled === null || (b.ratio && !(pooled > 0))) {
        if (trec) trec.baselineStatus = 'insufficient';
        return { days: [], ready: false };
      }
      base = freezeBaseline(state, key, { days: pick, pooled, n: ss }, nowT);
    }
    if (trec) delete trec.baselineStatus;
    if (!(base.days && base.days.length >= PRE_MIN_DAYS) || !Number.isFinite(base.pooled) || (b.ratio && !(base.pooled > 0))) {
      if (trec) trec.baselineStatus = 'insufficient';
      return { days: [], ready: false };
    }

    const days = [];
    let cn = 0; let cd = 0; let cs = 0; let last = null; let qDays = 0;
    for (const [k, ds] of stat) {
      if (dayStartOfKey(k) < af) continue;
      if (!qualifying(ds, minPer)) { days.push({ day: k, qualifies: false, hit: false }); continue; }
      cn += ds.num; cd += ds.den; cs += ds.sample; qDays += 1;
      const pooled = (cn / cd) * ds.scale;
      const x = b.ratio ? pooled / base.pooled : pooled;
      last = x;
      days.push({ day: k, qualifies: true, hit: cmp(x, t.op, t.threshold), value: x, n: cs });
    }
    const postNeed = isObj(t.post) ? t.post.minDays : 2;
    const out = { days, ready: qDays >= postNeed && cs >= minSample, pre: base.pooled, n: cs };
    if (last !== null) out.value = last;
    return out;
  } catch { return null; }
}

// Exercise triggers (spec 2.4, 4.3) over spawns.jsonl rows at or after the rollout instant.
// Outcomes: `wrong` (flag at once on the first matching row whose `expect` differs) and
// `unexercised` (no matching row once now >= activeFrom + afterDays; flagged once, and closed
// again if a matching row shows up later).
export function matchesWhere(row, where, ctx = {}) {
  for (const [k, v] of Object.entries(isObj(where) ? where : {})) {
    switch (k) {
      case 'declaredWriterModel': {
        const w = String(row.declared_writer || '');
        if (!(w === v || w.startsWith(`${v}/`))) return false;
        break;
      }
      case 'rungOverride': if (!!row.rung_override !== v) return false; break;
      case 'declaredWriterEffortNotIn': {
        const eff = String(row.declared_writer || '').split('/')[1] || '';
        if (eff && v.includes(eff)) return false;
        break;
      }
      case 'atOrAfter': {
        const a = Date.parse(row.at);
        const b = Date.parse(v);
        if (!(Number.isFinite(a) && Number.isFinite(b) && a >= b)) return false;
        break;
      }
      case 'callerTypeIn': if (!v.includes(row.caller_declared_type)) return false; break;
      case 'callerTypeNotIn': if (v.includes(row.caller_declared_type)) return false; break;
      case 'callerTypeKnown': if ((nonEmpty(row.caller_declared_type) !== null) !== v) return false; break;
      case 'subagentTypeStartsWith': {
        const eff = String(row.subagent_type_rewritten_to || row.subagent_type || '');
        if (!eff.startsWith(v)) return false;
        break;
      }
      case 'repeatForSameCaller': {
        const id = nonEmpty(row.caller_tool_use_id);
        const rep = typeOf(row) === 'code-review' && id !== null && (ctx.reviewCounts?.get(id) || 0) >= 2;
        if (rep !== v) return false;
        break;
      }
      default: if (row[k] !== v) return false;
    }
  }
  return true;
}

export function evalExercise(ctx) {
  try {
    const t = ctx && ctx.trigger;
    if (!isObj(t) || t.kind !== 'exercise' || !Array.isArray(ctx.spawnRows)) return null;
    const af = Number.isFinite(ctx.activeFromMs) ? ctx.activeFromMs : null;
    if (af === null || !(ctx.nowT >= af)) return null;
    const after = ctx.spawnRows.filter((r) => {
      const ts = r && typeof r.at === 'string' ? Date.parse(r.at) : NaN;
      return Number.isFinite(ts) && ts >= af;
    });
    const reviewCounts = new Map();
    for (const r of after) {
      const id = typeOf(r) === 'code-review' ? nonEmpty(r.caller_tool_use_id) : null;
      if (id) reviewCounts.set(id, (reviewCounts.get(id) || 0) + 1);
    }
    const hits = after.filter((r) => matchesWhere(r, t.where, { reviewCounts }));
    const expect = isObj(t.expect) ? t.expect : {};
    // expect: the field must equal the value. expectNotIn: the field must not be any listed value (a row without it passes).
    const notIn = isObj(t.expectNotIn) ? t.expectNotIn : {};
    const wrongOf = (r) => Object.entries(expect).find(([f, want]) => r[f] !== want)
      || Object.entries(notIn).filter(([f, list]) => list.includes(r[f])).map(([f, list]) => [f, `${list.join(' or ')}`, true])[0];
    const wrong = hits.filter((r) => wrongOf(r));
    const events = [];
    const uKey = `${ctx.key}@unexercised`;
    if (hits.length && ctx.state && ctx.state.flags && ctx.state.flags[uKey] && !ctx.state.flags[uKey].closed) {
      ctx.state.flags[uKey].closed = new Date(ctx.nowT).toISOString().slice(0, 10);
    }
    if (wrong.length) {
      const [field, want, banned] = wrongOf(wrong[0]);
      events.push({
        suffix: `wrong-${wrong[0].at}`, severity: 'wrong',
        summary: `${field} ${wrong[0][field] === undefined ? '(none)' : wrong[0][field]} ${banned ? 'is one of' : 'not'} ${want} (${wrong.length} row${wrong.length === 1 ? '' : 's'})`,
        rows: wrong.slice(0, DETAIL_ROWS),
      });
    }
    if (!hits.length && ctx.nowT >= af + t.afterDays * DAY_MS) {
      events.push({ suffix: 'unexercised', severity: 'unexercised', summary: `unexercised after ${t.afterDays} days` });
    }
    return { events };
  } catch { return null; }
}

// Date triggers: a fact, not a measurement. Once the due day (UTC) has begun, one flag per
// (trigger, due date). The flag stops counting once the decision leaves "active" (the
// loops here only visit active decisions, and openFlags drops the rest).
export function evalDate(ctx) {
  try {
    const t = ctx && ctx.trigger;
    if (!isObj(t) || t.kind !== 'date' || typeof t.due !== 'string') return null;
    const dueMs = Date.parse(`${t.due}T00:00:00Z`);
    if (!Number.isFinite(dueMs) || !(ctx.nowT >= dueMs)) return { events: [] };
    return { events: [{ suffix: t.due, severity: 'due', summary: `review date ${t.due} has passed` }] };
  } catch { return null; }
}

// Light readers for the runner's files (same paths and schema as scripts/lib/usage/runner.mjs, which
// is not imported here so the register stays cheap to load; usage-register-lazy.test.mjs pins it).
const USAGE_RESULT_SCHEMA = 'agent-companion/usage-analysis-result';
const usageResultsDir = (root) => join(root, 'state', 'usage-analysis');
function readUsageJson(p) { try { return JSON.parse(readFileSync(p, 'utf8').replace(/^﻿/, '')); } catch { return null; } }
const readStatus = (root) => readUsageJson(join(root, 'state', 'usage-analysis-status.json'));
function readResult(root, day) {
  const j = readUsageJson(join(usageResultsDir(root), `${day}.json`));
  return isObj(j) && j.schema === USAGE_RESULT_SCHEMA ? j : null;
}

// Scenario triggers (batch 8): the usage analysis runner's results, read through the days contract.
// The runner (scripts/usage-analysis.mjs) writes state/usage-analysis/<day>.json; this reads those
// files and recomputes nothing. One entry per checkup day, ascending, from the union of the checkup
// history's days and the result files' days (last SCENARIO_LOOKBACK_DAYS):
//   qualifies  the day has a result, is not deferred in the runner's status file, and the scenario has
//              a usable verdict for the comparison (regression, improvement, ok or unconfirmed)
//   hit        the verdict is the one `on` asks for (default regression; 'any' = regression or improvement)
// A missing result file, a deferred day, a skipped scenario or an unusable comparison (gap,
// insufficient, low-sample, ...) does not qualify: a gap, never a fire and never a streak reset.
// `ready` is false until one day qualified, and the trigger record says so (scenarioStatus).
const SCENARIO_USABLE = new Set(['regression', 'improvement', 'ok', 'unconfirmed']);

export function scenarioComparisonMatches(compare, spec) {
  const name = typeof compare === 'string' ? compare : '';
  const w = /^window:(.+)$/.exec(spec);
  return w ? name.startsWith(`${w[1]} vs `) : name === spec;
}

function scenarioDayVerdict(result, t) {
  const spec = t.comparison || 'trailing-7';
  const want = t.on || 'regression';
  const sc = result && Array.isArray(result.scenarios) ? result.scenarios.find((e) => isObj(e) && e.id === t.scenario) : null;
  if (!sc) return { qualifies: false, why: 'scenario not in the result' };
  if (sc.skipped) return { qualifies: false, why: `scenario skipped: ${sc.skipped}` };
  const cmps = [...(Array.isArray(sc.comparisons) ? sc.comparisons : []), ...(Array.isArray(sc.groups) ? sc.groups.flatMap((g) => (isObj(g) && Array.isArray(g.comparisons) ? g.comparisons : [])) : [])]
    .filter((c) => isObj(c) && scenarioComparisonMatches(c.compare, spec));
  const usable = cmps.filter((c) => SCENARIO_USABLE.has(c.status));
  if (!usable.length) return { qualifies: false, why: cmps.length ? `comparison ${spec}: ${cmps[0].status}` : `no ${spec} comparison in the result` };
  const hits = usable.filter((c) => (want === 'any' ? c.status === 'regression' || c.status === 'improvement' : c.status === want));
  const pick = hits[0] || usable[0];
  const cur = isObj(pick.current) ? pick.current : {};
  return { qualifies: true, hit: hits.length > 0, value: finite(cur.value) ?? undefined, n: finite(cur.sample) ?? undefined };
}

export function evalScenario(ctx) {
  try {
    const t = ctx && ctx.trigger;
    if (!isObj(t) || t.kind !== 'scenario' || !isStr(t.scenario)) return null;
    const root = stateRootPath();
    const resultsDir = usageResultsDir(root);
    const af = Number.isFinite(ctx.activeFromMs) ? ctx.activeFromMs : null;
    const decidedMs = af === null && ctx.decision && typeof ctx.decision.decided === 'string' ? Date.parse(`${ctx.decision.decided}T00:00:00Z`) : NaN;
    const keys = new Set();
    for (const r of Array.isArray(ctx.history) ? ctx.history : []) if (r && typeof r.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.day)) keys.add(r.day);
    try { for (const n of readdirSync(resultsDir)) if (/^\d{4}-\d{2}-\d{2}\.json$/.test(n)) keys.add(n.slice(0, 10)); } catch { /* no results yet */ }
    const status = readStatus(root);
    const dayState = status && isObj(status.days) ? status.days : {};
    const days = [];
    let why = null;
    for (const k of [...keys].sort().slice(-SCENARIO_LOOKBACK_DAYS)) {
      if (af !== null && dayStartOfKey(k) < af) continue;
      if (Number.isFinite(decidedMs) && dayStartOfKey(k) < decidedMs) continue;
      const deferred = isObj(dayState[k]) && dayState[k].state === 'deferred';
      const res = deferred ? null : readResult(root, k);
      const v = res ? scenarioDayVerdict(res, t) : { qualifies: false, why: deferred ? 'day deferred by the runner' : 'no result for the day' };
      if (!v.qualifies) { days.push({ day: k, qualifies: false, hit: false }); why = v.why; continue; }
      days.push({ day: k, qualifies: true, hit: v.hit, ...(v.value !== undefined ? { value: v.value } : {}), ...(v.n !== undefined ? { n: v.n } : {}) });
    }
    const q = days.filter((d) => d.qualifies);
    const rec = ctx.state && ctx.state.triggers ? ctx.state.triggers[ctx.key] : null;
    if (rec) {
      if (q.length) delete rec.scenarioStatus;
      else rec.scenarioStatus = `insufficient: ${why || 'no result days yet'}`.slice(0, 160);
    }
    const out = { days, ready: q.length > 0 };
    if (q.length) { const last = q[q.length - 1]; if (last.value !== undefined) out.value = last.value; if (last.n !== undefined) out.n = last.n; }
    return out;
  } catch { return null; }
}

export const EVALUATORS = { changelog: evalChangelog, metric: evalMetric, exercise: evalExercise, date: evalDate, scenario: evalScenario };

// --- 6. folding verdicts into streaks, flags and the seen-set -----------------------------

// Fold ascending day observations into a trigger record. Only qualifying days newer than
// rec.lastDay count; a non-qualifying day is a gap. Returns true when a streak was reset.
export function foldDays(rec, days) {
  let reset = false;
  for (const d of Array.isArray(days) ? days : []) {
    if (!d || typeof d.day !== 'string' || !d.qualifies) continue;
    if (rec.lastDay && d.day <= rec.lastDay) continue;
    rec.lastDay = d.day;
    if (Number.isFinite(d.value)) rec.value = d.value;
    if (Number.isFinite(d.n)) rec.n = d.n;
    if (d.hit) {
      if (!rec.streak) rec.episodeStart = d.day;
      rec.streak = (rec.streak || 0) + 1;
    } else {
      if (rec.streak) reset = true;
      rec.streak = 0;
      rec.episodeStart = null;
    }
  }
  return reset;
}

function scenarioSummary(t, rec) {
  return `scenario ${t.scenario} ${t.on || 'regression'} vs ${t.comparison || 'trailing-7'} over ${rec.streak} days${Number.isFinite(rec.value) ? ` (value ${fmt(rec.value)})` : ''}`;
}

function metricSummary(t, rec) {
  return `${t.metric} ${fmt(rec.value)} vs ${t.op} ${fmt(t.threshold)} over ${rec.streak} days (n=${rec.n === null ? 'n/a' : fmt(rec.n)})`;
}

// Run every active trigger's evaluator and fold the verdicts into `state`. Pure over its
// inputs (no I/O). Returns { newFlags: [key, ...] }.
export function evaluateTriggers({ register, history = [], spawnRows = [], denialRows = [], nowT = nowMs(), state, evaluators = EVALUATORS }) {
  const newFlags = [];
  syncState(state, register);
  for (const d of activeDecisions(register)) {
    for (const t of Array.isArray(d.triggers) ? d.triggers : []) {
      try {
        if (!t || !t.id) continue;
        const fn = evaluators[t.kind];
        if (typeof fn !== 'function') continue;
        const tkey = tkeyOf(d.id, t.id);
        const rec = state.triggers[tkey];
        const ms = d.rolloutId ? rolloutStartMs(d.rolloutId) : null;
        const v = fn({ decision: d, trigger: t, key: tkey, history, spawnRows, denialRows, nowT, state, activeFromMs: Number.isFinite(ms) ? ms : null });
        if (!isObj(v)) continue;
        if (Array.isArray(v.days)) {
          const reset = foldDays(rec, v.days);
          if (Number.isFinite(v.value)) rec.value = v.value;
          if (Number.isFinite(v.pre)) rec.pre = v.pre;
          if (Number.isFinite(v.n)) rec.n = v.n;
          if (reset && rec.flagKey && state.flags[rec.flagKey]) { state.flags[rec.flagKey].closed = isoDay(nowT); rec.flagKey = null; rec.flagged = null; }
          const need = isInt(t.minDays) && t.minDays >= 1 ? t.minDays : 2;
          if (rec.streak >= need && v.ready !== false && rec.episodeStart) {
            const key = `${tkey}@${rec.episodeStart}`;
            const made = addFlag(state, key, {
              decision: d.id, title: d.title, trigger: t.id, premise: t.premise, kind: t.kind, severity: 'metric',
              summary: t.kind === 'scenario' ? scenarioSummary(t, rec) : metricSummary(t, rec),
              detail: t.kind === 'scenario'
                ? { scenario: t.scenario, on: t.on || 'regression', comparison: t.comparison || 'trailing-7', value: rec.value, n: rec.n, days: rec.streak, episodeStart: rec.episodeStart }
                : { metric: t.metric, op: t.op, threshold: t.threshold, value: rec.value, pre: rec.pre, n: rec.n, days: rec.streak, episodeStart: rec.episodeStart },
            }, nowT);
            if (made) { rec.flagged = isoDay(nowT); rec.flagKey = key; newFlags.push(key); }
          }
        }
        if (Array.isArray(v.events)) {
          for (const e of v.events) {
            if (!e || typeof e.suffix !== 'string') continue;
            const key = `${tkey}@${e.suffix}`;
            const made = addFlag(state, key, {
              decision: d.id, title: d.title, trigger: t.id, premise: t.premise, kind: t.kind,
              severity: e.severity === 'wrong' ? 'wrong' : (e.severity === 'due' ? 'due' : 'unexercised'),
              summary: String(e.summary || e.suffix).slice(0, 200),
              detail: { afterDays: t.afterDays, ...(t.kind === 'date' ? { due: t.due } : {}), rows: Array.isArray(e.rows) ? e.rows.slice(0, DETAIL_ROWS) : [] },
            }, nowT);
            if (made) { rec.flagged = isoDay(nowT); rec.flagKey = key; newFlags.push(key); }
          }
        }
      } catch { /* one bad trigger never stops the rest */ }
    }
  }
  return { newFlags };
}

// --- 7. the detail file -----------------------------------------------------------------

const TRIGGER_DESC = (t) => {
  if (!t) return '(trigger no longer in the register)';
  if (t.kind === 'changelog') return `changelog, pattern /${t.pattern}/${t.flags || ''}, newer than ${t.sinceVersion}`;
  if (t.kind === 'metric') return `metric ${t.metric} ${t.op} ${t.threshold} (minSample ${t.minSample}, minDays ${t.minDays || 2})`;
  if (t.kind === 'signal') return `scout signal ${(t.signalKinds || []).join(' or ')}${t.pattern ? `, pattern /${t.pattern}/${t.flags || ''}` : ''}`;
  if (t.kind === 'date') return `date, due ${t.due}`;
  if (t.kind === 'scenario') return `usage scenario ${t.scenario}, ${t.on || 'regression'} against ${t.comparison || 'trailing-7'} (minDays ${t.minDays || 2})`;
  return `exercise, after ${t.afterDays} days, where ${JSON.stringify(t.where)}, expect ${JSON.stringify(t.expect)}`;
};

// Flags that count as open now: not closed, fresh enough, decision still active.
export function openFlags(state, register, nowT = nowMs()) {
  const active = new Map(activeDecisions(register).map((d) => [d.id, d]));
  return Object.values(state.flags || {}).filter((f) => {
    if (!f || f.closed || !active.has(f.decision)) return false;
    const at = Date.parse(f.at);
    if (!Number.isFinite(at)) return false;
    // A settled review (reviewedOn) closes every flag raised on or before that UTC day; a later flag opens again.
    const rv = active.get(f.decision).reviewedOn;
    if (typeof rv === 'string' && at <= Date.parse(`${rv}T23:59:59.999Z`)) return false;
    return nowT - at <= OPEN_FLAG_DAYS * DAY_MS;
  });
}

export function detailMarkdown(state, register, nowT = nowMs()) {
  const flags = openFlags(state, register, nowT);
  if (!flags.length) return null;
  const order = new Map(activeDecisions(register).map((d, i) => [d.id, i]));
  const byDecision = new Map();
  for (const f of flags) { if (!byDecision.has(f.decision)) byDecision.set(f.decision, []); byDecision.get(f.decision).push(f); }
  const out = ['# Decision register: reviews due', '', `Written ${new Date(nowT).toISOString()}. No model call has been made to produce this file.`, ''];
  for (const id of [...byDecision.keys()].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))) {
    const d = activeDecisions(register).find((x) => x.id === id);
    out.push(`## ${d.title} (${d.id})`, '', `- Status: ${d.status}, decided ${d.decided}`, `- Decision: ${d.decision}`, `- To reverse: ${d.reverse}`, '');
    for (const f of byDecision.get(id)) {
      const t = (d.triggers || []).find((x) => x && x.id === f.trigger);
      const p = (d.premises || []).find((x) => x && x.id === f.premise);
      out.push(`### Trigger ${f.trigger} (${f.kind}, ${f.severity}), flagged ${f.day}`, '');
      if (p) out.push(`- Premise ${p.id} [${p.label}]: ${p.text}`);
      out.push(`- Trigger: ${TRIGGER_DESC(t)}`, `- What happened: ${f.summary}`);
      const x = f.detail || {};
      if (f.kind === 'changelog') out.push(`- Matched changelog item (${x.version}, ${x.count} matching item(s)): ${x.item}`);
      if (f.kind === 'signal') out.push(`- Scout signal ${x.signal}: ${x.item}`);
      if (f.kind === 'scenario') out.push(`- Scenario ${x.scenario}: ${x.on} against ${x.comparison}, value ${fmt(x.value)}, sample n=${x.n === null || x.n === undefined ? 'n/a' : fmt(x.n)}, ${x.days} qualifying day(s) since ${x.episodeStart}`);
      if (f.kind === 'metric') out.push(`- Value ${fmt(x.value)}, pre pool ${fmt(x.pre)}, sample n=${x.n === null || x.n === undefined ? 'n/a' : fmt(x.n)}, ${x.days} qualifying day(s) since ${x.episodeStart}`);
      if (Array.isArray(x.rows) && x.rows.length) {
        out.push('- Offending spawn rows (up to 5):');
        for (const r of x.rows.slice(0, DETAIL_ROWS)) out.push(`  - at ${r.at}, subagent_type ${r.subagent_type}, effective_effort ${r.effective_effort}, caller_declared_type ${r.caller_declared_type || '(none)'}`);
      }
      out.push('');
    }
    if (Array.isArray(d.evidence) && d.evidence.length) { out.push('Evidence:', ...d.evidence.map((e) => `- ${e}`), ''); }
    out.push('To review, ask for one worker on this file (no model call has been made).', '');
  }
  const thin = Object.entries(state.triggers || {}).filter(([k, r]) => r && r.baselineStatus === 'insufficient' && order.has(k.split('/')[0])).map(([k]) => k);
  if (thin.length) out.push('Baselines not usable yet (fewer than 3 qualifying pre-switch days, so these triggers stay silent): ' + thin.join(', '), '');
  const waiting = Object.entries(state.triggers || {}).filter(([k, r]) => r && r.scenarioStatus && order.has(k.split('/')[0])).map(([k, r]) => `${k} (${r.scenarioStatus})`);
  if (waiting.length) out.push('Scenario triggers without usable results yet (they stay silent until a result day qualifies): ' + waiting.join('; '), '');
  return out.join('\n');
}

// Writes the file when a flag is open; removes it when none is. Returns the path or null.
export function writeDetail(state, register, file = detailPath(), nowT = nowMs()) {
  try {
    const md = detailMarkdown(state, register, nowT);
    if (md === null) { try { unlinkSync(file); } catch { /* absent */ } return null; }
    atomicWrite(file, md);
    return file;
  } catch { return null; }
}

// --- 8. what the SessionStart hook calls -------------------------------------------------

const SEVERITY_RANK = { wrong: 0, metric: 1, changelog: 2, signal: 2, due: 3, unexercised: 4 };

// Unsurfaced open flags, fresh within 72 h, ordered: wrong > metric > changelog > unexercised,
// then by decision order in the register.
export function pendingFlags({ state, register, nowT = nowMs() }) {
  const order = new Map(activeDecisions(register).map((d, i) => [d.id, i]));
  const shown = new Set(state.surfaced || []);
  return openFlags(state, register, nowT)
    .filter((f) => !shown.has(f.key) && nowT - Date.parse(f.at) <= SURFACE_MAX_AGE_MS)
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
      || (order.get(a.decision) ?? 0) - (order.get(b.decision) ?? 0) || String(a.at).localeCompare(String(b.at)));
}

// One line, LINE_MAX chars or fewer in total. The path is the last element; the head is
// truncated with "..." to make room.
export function formatRegisterLine(flags, detailFile) {
  const f = flags[0];
  const more = flags.length > 1 ? ` +${flags.length - 1} more.` : '';
  let tail = ` Details: ${detailFile}`;
  if (tail.length > 150) tail = ` Details: ...${String(detailFile).slice(-130)}`;
  const lead = `[agent-companion] Decision review due: ${f.title} (${f.decision}), premise ${f.premise} hit: `;
  const end = `.${more}`;
  const room = LINE_MAX - tail.length;
  // Shorten the trigger summary first; only a lead that is itself too long is cut.
  const sumRoom = room - lead.length - end.length;
  let head;
  if (String(f.summary).length <= sumRoom) head = `${lead}${f.summary}${end}`;
  else if (sumRoom >= 12) head = `${lead}${String(f.summary).slice(0, sumRoom - 3)}...${end}`;
  else head = `${lead}${f.summary}${end}`.slice(0, Math.max(0, room - 3)) + '...';
  return `${head}${tail}`;
}

// { line, keys, count } or null. Reads only the state file and the (small) register; no scan,
// no network. keys = the flag key the line shows (mark it with markFlagsSurfaced, last, so a
// hook that dies has not marked anything). The other pending flags stay unsurfaced and show
// on later session starts.
export function pendingLine({ nowT = nowMs(), stateFile = statePath(), registerFile = registerPath(), detailFile = detailPath() } = {}) {
  try {
    const loaded = loadRegister(registerFile);
    if (!loaded.ok) return null;
    const state = readState(stateFile);
    const flags = pendingFlags({ state, register: loaded.register, nowT });
    if (!flags.length) return null;
    return { line: formatRegisterLine(flags, detailFile), keys: [flags[0].key], count: flags.length };
  } catch { return null; }
}

export function markFlagsSurfaced(keys, stateFile = statePath()) {
  try {
    const state = readState(stateFile);
    const snap = snapshotState(state);
    for (const k of keys || []) if (typeof k === 'string' && !state.surfaced.includes(k)) state.surfaced.push(k);
    state.surfaced = state.surfaced.slice(-SURFACED_CAP);
    return writeStateMerged(state, snap, stateFile);
  } catch { return false; }
}

// --- 9. the entry point the daily checkup calls ----------------------------------------------

// Rows of spawns.jsonl; corrupt lines are skipped; a file over SPAWNS_MAX_BYTES is read from
// its tail.
export function readSpawnRows(file = spawnsPath(), { foldVerdicts = true } = {}) {
  try {
    const size = statSync(file).size;
    let text;
    if (size <= SPAWNS_MAX_BYTES) text = readFileSync(file, 'utf8');
    else {
      const fd = openSync(file, 'r');
      try {
        const buf = Buffer.alloc(SPAWNS_MAX_BYTES);
        readSync(fd, buf, 0, SPAWNS_MAX_BYTES, size - SPAWNS_MAX_BYTES);
        text = buf.toString('utf8').split('\n').slice(1).join('\n');
      } finally { closeSync(fd); }
    }
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { const j = JSON.parse(line); if (isObj(j) && !j.denied) rows.push(j); } catch { /* corrupt row: skipped */ } // 0.31.91: a review-round denial row (denied: true) is not a spawn
    }
    return foldVerdicts ? withReviewVerdicts(rows, file) : rows;
  } catch { return []; }
}

// Fold telemetry/review-verdicts.jsonl (hooks/lib/review-verdict.mjs, beside the spawns file)
// into the reviewer rows as `review_verdict`, matched on session_id + the row's tool_use_id.
// A row that already carries the field keeps it. Fail open: unreadable verdicts change nothing.
// Counts file reads of review-verdicts.jsonl (a test asserts one read per evaluation).
export const verdictReadStats = { reads: 0, outcomeReads: 0 };
function withReviewVerdicts(rows, file) {
  try {
    const vf = join(dirname(file), 'review-verdicts.jsonl');
    const by = new Map();
    if (existsSync(vf)) {
      verdictReadStats.reads += 1;
      for (const line of readFileSync(vf, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line);
          if (isObj(j) && nonEmpty(j.review_of_tool_use_id) && typeof j.review_verdict === 'string') by.set(`${j.session_id}|${j.review_of_tool_use_id}`, j.review_verdict);
        } catch { /* corrupt row: skipped */ }
      }
    }
    // telemetry/review-outcomes.jsonl (0.31.17): PASS verdicts later followed by a FIX/BLOCK on the same
    // branch, folded as post_pass_defect:true (absent = unknown). One read per evaluation.
    const defects = new Set();
    const of = join(dirname(file), 'review-outcomes.jsonl');
    if (existsSync(of)) {
      verdictReadStats.outcomeReads += 1;
      for (const line of readFileSync(of, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line);
          if (isObj(j) && nonEmpty(j.review_of_tool_use_id) && j.post_pass_defect === true) defects.add(`${j.session_id}|${j.review_of_tool_use_id}`);
        } catch { /* corrupt row: skipped */ }
      }
    }
    if (!by.size && !defects.size) return rows;
    return rows.map((r) => {
      if (!nonEmpty(r.tool_use_id)) return r;
      const key = `${r.session_id}|${r.tool_use_id}`;
      let out = r;
      if (r.review_verdict === undefined && by.has(key)) out = { ...out, review_verdict: by.get(key) };
      if (r.post_pass_defect === undefined && defects.has(key)) out = { ...out, post_pass_defect: true };
      return out;
    });
  } catch { return rows; }
}

// The scout's changelog hook (release-watch `onParsed`): scan a freshly parsed changelog and
// record the hits, without evaluating the metric triggers (no history or spawns read). Writes
// the state and the detail file only when a new flag appeared. Never throws.
export function scanChangelogToState(parsed, { nowT = nowMs(), registerFile, stateFile, detailFile } = {}) {
  try {
    const loaded = loadRegister(registerFile || registerPath());
    if (!loaded.ok) return { ok: false };
    const sFile = stateFile || statePath();
    const state = readState(sFile);
    const snap = snapshotState(state);
    const fresh = scanChangelog(parsed, loaded.register, state, { nowT });
    if (fresh.length) {
      writeStateMerged(state, snap, sFile);
      writeDetail(state, loaded.register, detailFile || detailPath(), nowT);
    }
    return { ok: true, newFlags: fresh };
  } catch { return { ok: false }; }
}

// The scout's date check: evaluate only the date triggers (no history or spawns read) so a
// review date that passed between checkups still flags. Writes state and the detail file only
// when a new flag appeared. Never throws.
export function scanDatesToState({ nowT = nowMs(), registerFile, stateFile, detailFile } = {}) {
  try {
    const loaded = loadRegister(registerFile || registerPath());
    if (!loaded.ok) return { ok: false };
    const sFile = stateFile || statePath();
    const state = readState(sFile);
    const snap = snapshotState(state);
    const { newFlags } = evaluateTriggers({ register: loaded.register, nowT, state, evaluators: { date: evalDate } });
    if (newFlags.length) {
      writeStateMerged(state, snap, sFile);
      writeDetail(state, loaded.register, detailFile || detailPath(), nowT);
    }
    return { ok: true, newFlags };
  } catch { return { ok: false }; }
}

// A short hash of the usage-analysis result files (names, sizes, mtimes), only when the register
// holds an active scenario trigger, else null. A result the runner computed or revised after the last
// evaluation changes it, so the "nothing new" skip cannot hide a fresh result day.
function scenarioResultsRev(register) {
  try {
    if (!activeDecisions(register).some((d) => Array.isArray(d.triggers) && d.triggers.some((t) => t && t.kind === 'scenario'))) return null;
    const dir = usageResultsDir(stateRootPath());
    const parts = [];
    for (const n of readdirSync(dir).sort()) { if (!n.endsWith('.json')) continue; const st = statSync(join(dir, n)); parts.push(`${n}:${st.size}:${Math.floor(st.mtimeMs)}`); }
    return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12);
  } catch { return null; }
}

// Loads the register, evaluates, writes the state and the detail file. Never throws.
// Skips when nothing is new: same latest history day, same register, no fresh changelog
// (`parsed`) and no `force`. Returns a small summary.
export function runRegister({
  nowT = nowMs(), historyFile, spawnsFile, registerFile, stateFile, detailFile, parsed = null, force = false, evaluators = EVALUATORS,
} = {}) {
  try {
    const loaded = loadRegister(registerFile || registerPath());
    if (!loaded.ok) return loaded.absent ? { ok: false, absent: true } : { ok: false, invalid: true, errors: loaded.errors };
    const register = loaded.register;
    const sFile = stateFile || statePath();
    const state = readState(sFile);
    const snap = snapshotState(state);
    const history = readHistory(historyFile || checkupPaths().history);
    const lastDay = history.length ? history[history.length - 1].day : null;
    const regRev = createHash('sha1').update(stableJson(register)).digest('hex').slice(0, 12);
    const scenRev = scenarioResultsRev(register);
    if (!force && !parsed && lastDay === state.lastEvalDay && regRev === state.registerRev && scenRev === (state.scenarioRev ?? null)) return { ok: true, skipped: 'nothing new' };
    const fresh = parsed ? scanChangelog(parsed, register, state, { nowT }) : [];
    const spawnRows = readSpawnRows(spawnsFile || spawnsPath());
    const denialRows = readSpawnRows(denialsPath(), { foldVerdicts: false }); // denial rows carry no tool_use_id: the verdict file is read once, for the spawn rows
    const { newFlags } = evaluateTriggers({ register, history, spawnRows, denialRows, nowT, state, evaluators });
    state.lastEvalDay = lastDay;
    state.lastEvalAt = new Date(nowT).toISOString();
    state.registerRev = regRev;
    state.scenarioRev = scenRev;
    writeStateMerged(state, snap, sFile);
    const detail = writeDetail(state, register, detailFile || detailPath(), nowT);
    return { ok: true, evaluated: true, newFlags: [...fresh, ...newFlags], open: openFlags(state, register, nowT).length, detail };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) };
  }
}
