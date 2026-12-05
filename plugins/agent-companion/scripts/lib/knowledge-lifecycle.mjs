// knowledge-lifecycle: promotion, demotion, the pending sweep, and the small telemetry log the digest reads.
// Every function that changes records runs INSIDE an editKnowledge mutate and goes through the store API
// (upsertInto, supersedeIn, retireIn, restoreIn); nothing here writes knowledge.json itself.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  upsertInto, supersedeIn, retireIn, restoreIn, similarity, isLive, KnowledgeError, OVERLAP_THRESHOLD,
} from '../../hooks/lib/knowledge-store.mjs';
import { appendLog, telemetryDir } from '../../hooks/lib/context.mjs';

export const PENDING_DAYS = 30;
export const IGNORED_FILE = 'knowledge-ignored.jsonl';
export const PROMOTIONS_FILE = 'knowledge-promotions.jsonl';
const DAY = 86_400_000;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const find = (records, id) => records.find((r) => isObj(r) && r.id === id);

export const logRow = (file, row) => appendLog(file, { ts: new Date().toISOString(), ...row });
export function readRows(file, sinceMs = 0) {
  const p = join(telemetryDir(), file);
  if (!existsSync(p)) return [];
  const rows = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (Date.parse(r.ts) >= sinceMs) rows.push(r); } catch { /* skip a torn line */ }
  }
  return rows;
}

const freshId = (records, base) => {
  const taken = new Set(records.filter(isObj).map((r) => r.id));
  let id = `${base}-global`; let n = 2;
  while (taken.has(id)) { id = `${base}-global-${n}`; n += 1; }
  return id;
};

// Copy a project or role record to a global one and close the original(s). `ids[0]` is the template.
export function promoteIn(records, ids, { now = new Date().toISOString(), reason } = {}) {
  const src = find(records, ids[0]);
  if (!src) throw new KnowledgeError(`no record "${ids[0]}"`);
  for (const id of ids) {
    const r = find(records, id);
    if (!r) throw new KnowledgeError(`no record "${id}"`);
    if (!isLive(r)) throw new KnowledgeError(`"${id}" is ${r.status}; only a live record can be promoted`);
    if ((r.scope?.level || 'global') === 'global') throw new KnowledgeError(`"${id}" is already global`);
  }
  const incoming = {
    id: freshId(records, src.id), text: src.text, kind: src.kind, scope: { level: 'global' }, triggers: src.triggers, enforce: src.enforce,
    unless: src.unless, repeat: src.repeat, deny_first: src.deny_first, gate: src.gate, examples: src.examples,
    source: { by: 'operator', at: now, promoted_from: ids, ...(reason ? { reason } : {}) },
  };
  const added = upsertInto(records, incoming, { mode: 'add', now });
  for (const id of ids) supersedeIn(records, id, added.id, { now });
  find(records, added.id).promoted_from = ids[0];
  return { id: added.id, supersededIds: ids };
}

// Undo a promotion: retire the global record and bring back the project record it replaced (the first one; the store
// refuses two live overlapping copies, so other copies of a group promotion stay superseded).
export function demoteIn(records, id) {
  const g = find(records, id);
  if (!g) throw new KnowledgeError(`no record "${id}"`);
  const origin = g.promoted_from || (Array.isArray(g.supersedes) ? g.supersedes[0] : null);
  const orig = origin && find(records, origin);
  if (!orig || (orig.scope?.level || 'global') === 'global') throw new KnowledgeError(`"${id}" does not replace a project or role record; nothing to demote to`);
  retireIn(records, id);
  const back = restoreIn(records, origin);
  return { id, restored: back.id, status: back.status, leftSuperseded: (g.supersedes || []).filter((s) => s !== origin) };
}

// ---- pending sweep -------------------------------------------------------------------------------

// A second independent source: a corroboration entry from a different session, or from anyone but an agent.
export function independentlyCorroborated(rec) {
  const first = rec.source || {};
  return (Array.isArray(rec.corroboration) ? rec.corroboration : [])
    .some((c) => isObj(c) && ((c.by && c.by !== 'agent') || (c.session && c.session !== first.session)));
}
export function pendingAgeDays(rec, nowMs) {
  const t = Date.parse(rec.valid_from || rec.source?.at || '');
  return Number.isFinite(t) ? (nowMs - t) / DAY : 0;
}
// Plan only (no write): which pending records would activate or retire.
export function planPending(records, now = new Date().toISOString()) {
  const nowMs = Date.parse(now);
  const activate = []; const retire = [];
  for (const r of records.filter((x) => isObj(x) && x.status === 'pending')) {
    if (independentlyCorroborated(r)) activate.push(r.id);
    else if (pendingAgeDays(r, nowMs) > PENDING_DAYS) retire.push(r.id);
  }
  return { activate, retire };
}
export function activateIn(records, id, { now } = {}) {
  const r = find(records, id);
  if (!r) throw new KnowledgeError(`no record "${id}"`);
  if (r.status !== 'pending') throw new KnowledgeError(`"${id}" is ${r.status}, not pending`);
  upsertInto(records, { id, text: r.text, status: 'active' }, { mode: 'update', now });
  return { id };
}
export function sweepPendingIn(records, { now = new Date().toISOString() } = {}) {
  const plan = planPending(records, now);
  for (const id of plan.activate) activateIn(records, id, { now });
  for (const id of plan.retire) retireIn(records, id, { now });
  return plan;
}

// ---- cross-project recurrence ----------------------------------------------------------------------

const projectsOf = (r) => new Set((r.scope?.projects || []).map((p) => String(p).toLowerCase()));
// -> [{ids, projects, via: 'records'|'memory', evidence}] for active project-scoped records that recur elsewhere.
// `memoryChunks`: [{project, file, text}] from the memory index (may be empty).
export function recurrenceCandidates(records, memoryChunks = [], threshold = OVERLAP_THRESHOLD) {
  const proj = records.filter((r) => isObj(r) && r.status === 'active' && r.scope?.level === 'project' && r.scope.projects?.length);
  const parent = new Map(proj.map((r) => [r.id, r.id]));
  const root = (x) => { while (parent.get(x) !== x) x = parent.get(x); return x; };
  for (let i = 0; i < proj.length; i += 1) {
    for (let j = i + 1; j < proj.length; j += 1) {
      const a = proj[i]; const b = proj[j];
      const pa = projectsOf(a); const pb = projectsOf(b);
      if ([...pb].every((p) => pa.has(p))) continue; // same project set: not recurrence
      if (similarity(a.text, b.text) >= threshold) parent.set(root(a.id), root(b.id));
    }
  }
  const groups = new Map();
  for (const r of proj) { const k = root(r.id); groups.set(k, [...(groups.get(k) || []), r]); }
  const out = [];
  for (const g of groups.values()) {
    const projects = new Set(g.flatMap((r) => [...projectsOf(r)]));
    if (g.length >= 2 && projects.size >= 2) { out.push({ ids: g.map((r) => r.id), projects: [...projects], via: 'records', evidence: g.map((r) => r.id) }); continue; }
    const r = g[0]; const own = projectsOf(r);
    const hit = memoryChunks.find((c) => c.project && !own.has(String(c.project).toLowerCase()) && similarity(r.text, c.text) >= threshold);
    if (hit) out.push({ ids: [r.id], projects: [...own, String(hit.project).toLowerCase()], via: 'memory', evidence: [hit.file || hit.project] });
  }
  return out;
}
