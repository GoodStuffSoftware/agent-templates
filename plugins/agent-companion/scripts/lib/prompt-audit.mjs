// prompt_audit_due: when the texts that steer every session are due for a review, and the record of the last review.
//
// The prompt texts (standing rules, the orchestration skill, CLAUDE.md files, plugin skills) drift out of date in two ways: the
// plugin changes around them, and a new model reads them differently. This file says which SET of texts is due and why. It
// only reports; the audit itself is Claude Code's own `/doctor prompt-audit <path>` (a command of Claude Code, not of this plugin; it needs
// Claude Code 2.1.283 or later), and this file never runs it.
//
// The sets and their cadence are plain data (DEFAULT_SETS below). An operator can replace or add sets in
// <state root>/config/prompt-audit-sets.json: { "sets": [ { "id", "label", "paths": [...], "due": {...}, "enabled": false? } ] }.
// An entry with a shipped id replaces it; any other id is added. A path may start with {claude} (the Claude config folder),
// {plugin} (this plugin) or {rules} (the standing-rules file), and a whole path segment may be `*` (every folder at that level).
// A set is due only when the user has files in it: paths that start with {plugin} ship with the plugin and exist on every machine,
// so they never count for that test (they are still listed once the set is due). A machine without a CLAUDE.md or a rules file
// of its own never hears about the set.
//
// `due` holds the triggers; a set is due when any one fires:
//   afterRelease    the installed plugin version is newer than the one recorded at the last audit
//   afterDays       that many days passed since the last audit
//   newModelFamily  the model lineup (config/model-tiers.json) names a model family (5.5, 6, ...) the last audit did not see
// A set with no record is "never audited": reported, but at most once a week (the caller keeps that clock).
//
// The record is <state dir>/prompt-audits.json, written by `scout-ack.mjs prompt-audited <set>`:
// { version: 1, sets: { <id>: { at, pluginVersion, families: [...] } }, runs: [{ at, sets: [...], found, fixed }] }.
// `runs` keeps the newest RUNS_KEPT audit runs; found and fixed are null when the run did not give them.

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeDir, stateFile, stateRoot, configFilePath, versionBelow, pluginVersion, modelTiers } from '../../hooks/lib/context.mjs';
import { rulesPath } from '../../hooks/lib/rules.mjs';

export const RECORD_FILE = 'prompt-audits.json';
export const SETS_FILE = 'prompt-audit-sets.json';
export const NEVER_REPEAT_DAYS = 7;
export const RUNS_KEPT = 200;
export const AUDIT_COMMAND = '/doctor prompt-audit <path>';
export const AUDIT_COMMAND_NOTE = "Claude Code's own command, not part of this plugin; needs Claude Code 2.1.283 or later";

export const DEFAULT_SETS = [
  {
    id: 'orchestration-rules',
    label: 'the orchestration skill and the standing rules',
    paths: ['{claude}/skills/team-orchestration/SKILL.md', '{plugin}/skills/orchestration-doctrine/SKILL.md', '{rules}'],
    due: { afterRelease: true, afterDays: 30 },
  },
  {
    id: 'claude-md-skills',
    label: 'the CLAUDE.md files and the plugin skills',
    paths: ['{claude}/CLAUDE.md', '{plugin}/skills/*/SKILL.md'],
    due: { newModelFamily: true },
  },
];

const pluginRoot = () => dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

// The shipped sets, with the operator's file laid over them. Never throws: a missing or unreadable file means the defaults.
export function loadSets({ file = configFilePath(SETS_FILE, stateRoot()) } = {}) {
  const byId = new Map(DEFAULT_SETS.map((s) => [s.id, s]));
  const user = readJson(file);
  for (const s of Array.isArray(user?.sets) ? user.sets : []) {
    if (s && typeof s === 'object' && typeof s.id === 'string' && s.id) byId.set(s.id, { ...(byId.get(s.id) || {}), ...s });
  }
  return [...byId.values()].filter((s) => s.enabled !== false && Array.isArray(s.paths) && s.paths.length && s.due && typeof s.due === 'object');
}

// The files a path template names that exist. `*` as a whole segment lists the folders (or files) at that level.
export function expandPaths(template, vars = {}) {
  const t = String(template)
    .replace('{claude}', vars.claude ?? claudeDir())
    .replace('{plugin}', vars.plugin ?? pluginRoot())
    .replace('{rules}', vars.rules ?? rulesPath())
    .replace(/\\/g, '/');
  const segs = t.split('/');
  let bases = [`${segs[0]}/`]; // "" for a POSIX root, "C:" for a drive: join() would otherwise make "C:Users"
  for (const seg of segs.slice(1)) {
    const next = [];
    for (const b of bases) {
      if (seg === '*') {
        try { for (const e of readdirSync(b)) next.push(join(b, e)); } catch { /* not a folder */ }
      } else next.push(join(b, seg));
    }
    bases = next;
  }
  return bases.filter((p) => existsSync(p));
}

// A model id's family: the version after the name, "5.5" for claude-sonnet-5-5, "6" for claude-opus-6. null when it has none.
export function modelFamily(modelId) {
  const m = /^claude-(?:[a-z]+-)?(\d+)(?:-(\d{1,2}))?(?![\d])/.exec(String(modelId || ''));
  if (!m) return null;
  return m[2] !== undefined ? `${m[1]}.${m[2]}` : m[1];
}

// The families the routing table's available models belong to, sorted. Empty when the config cannot be read.
export function currentFamilies(cfg) {
  const out = new Set();
  try {
    for (const spec of Object.values((cfg ?? modelTiers())?.tiers || {})) {
      if (spec?.available === false) continue;
      const f = modelFamily(spec?.resolvesTo?.modelId);
      if (f) out.add(f);
    }
  } catch { /* unreadable config: no families */ }
  return [...out].sort();
}

export function readRecord(file = stateFile(RECORD_FILE)) {
  const j = readJson(file);
  return j && typeof j === 'object' && j.sets && typeof j.sets === 'object' && !Array.isArray(j.sets) ? j : { version: 1, sets: {} };
}

const count = (n) => (Number.isInteger(n) && n >= 0 ? n : null);

// Record that the given sets were audited now, with the run's counts of problems found and fixed (one pair for the whole run).
// Returns the ids written. The only writer of the record.
export function recordAudit(ids, { now = new Date(), file = stateFile(RECORD_FILE), version = pluginVersion(), families = currentFamilies(), found = null, fixed = null } = {}) {
  const rec = readRecord(file);
  for (const id of ids) rec.sets[id] = { at: now.toISOString(), pluginVersion: version ?? null, families };
  rec.runs = [...(Array.isArray(rec.runs) ? rec.runs : []), { at: now.toISOString(), sets: [...ids], found: count(found), fixed: count(fixed) }].slice(-RUNS_KEPT);
  rec.version = 1;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(rec, null, 2));
  return ids;
}

// Which sets are due and why: [{ id, label, never, reasons: [string], paths: [existing files] }]. Pure but for the file
// checks, which `expand` lets a test replace. A set with no file of the user's own is left out (see the top of this file).
export function promptAuditFindings({
  sets = loadSets(), record = readRecord(), now = new Date(), version = pluginVersion(), families = currentFamilies(), expand = expandPaths,
} = {}) {
  const out = [];
  for (const set of sets) {
    const own = set.paths.filter((p) => !String(p).startsWith('{plugin}'));
    if (!own.some((p) => expand(p).length)) continue;
    const paths = [...new Set(set.paths.flatMap((p) => expand(p)))];
    const last = record.sets?.[set.id];
    if (!last || typeof last.at !== 'string' || Number.isNaN(Date.parse(last.at))) {
      out.push({ id: set.id, label: set.label || set.id, never: true, reasons: ['never audited'], paths });
      continue;
    }
    const reasons = [];
    const due = set.due || {};
    if (due.afterRelease && version && last.pluginVersion && versionBelow(last.pluginVersion, version)) {
      reasons.push(`agent-companion went from ${last.pluginVersion} to ${version} since the last audit`);
    }
    const days = Number(due.afterDays);
    if (days > 0) {
      const age = (now.getTime() - Date.parse(last.at)) / 86400000;
      if (age >= days) reasons.push(`${Math.floor(age)} days since the last audit (every ${days})`);
    }
    if (due.newModelFamily && Array.isArray(last.families)) {
      const fresh = families.filter((f) => !last.families.includes(f));
      if (fresh.length) reasons.push(`a new model family is in the lineup (${fresh.join(', ')}) that the last audit did not see`);
    }
    if (reasons.length) out.push({ id: set.id, label: set.label || set.id, never: false, reasons, paths, lastAt: last.at.slice(0, 10) });
  }
  return out;
}

// The scout signal text for one finding. No file paths: the scout scrubs paths out of every signal, and the set id is
// what the record command takes (scripts/scout-ack.mjs, the plugin's scripts folder).
export function findingDetail(f) {
  const why = f.never ? 'never audited' : `${f.reasons.join('; ')} (last audit ${f.lastAt})`;
  const n = f.paths.length;
  return `${f.label}: ${why}. Audit the ${n} file${n === 1 ? '' : 's'} of set ${f.id} with \`${AUDIT_COMMAND}\` (${AUDIT_COMMAND_NOTE}), then record it with \`scout-ack.mjs prompt-audited ${f.id} --found <n> --fixed <n>\``;
}
