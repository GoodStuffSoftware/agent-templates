// knowledge-lifecycle: promotion, demotion, and the small telemetry log the digest reads.
// Every function that changes records runs INSIDE an editKnowledge mutate and goes through the store API
// (upsertInto, supersedeIn, retireIn, restoreIn); nothing here writes knowledge.json itself.

import { existsSync } from 'node:fs';
import { readLines, readLinesCounted } from './read-lines.mjs';
import { join } from 'node:path';
import {
  upsertInto, supersedeIn, retireIn, restoreIn, isLive, KnowledgeError,
} from '../../hooks/lib/knowledge-store.mjs';
import { originAllowed } from '../../hooks/lib/knowledge-hook-mode.mjs';
import { appendLog, telemetryDir } from '../../hooks/lib/context.mjs';

export const IGNORED_FILE = 'knowledge-ignored.jsonl';
export const PROMOTIONS_FILE = 'knowledge-promotions.jsonl';
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const find = (records, id) => records.find((r) => isObj(r) && r.id === id);

export const logRow = (file, row) => appendLog(file, { ts: new Date().toISOString(), ...row });
export function readRows(file, sinceMs = 0, unread = null) {
  const p = join(telemetryDir(), file);
  if (!existsSync(p)) return [];
  const rows = [];
  for (const line of unread ? readLinesCounted(p, { unread }) : readLines(p)) {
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
    if (!originAllowed(r)) throw new KnowledgeError(`"${id}" was not written by the operator; the remember route stores a rule, nothing promotes a report to one`);
    if (!isLive(r)) throw new KnowledgeError(`"${id}" is ${r.status}; only a live record can be promoted`);
    if ((r.scope?.level || 'global') === 'global') throw new KnowledgeError(`"${id}" is already global`);
  }
  const incoming = {
    id: freshId(records, src.id), text: src.text, kind: src.kind, scope: { level: 'global' }, triggers: src.triggers, enforce: src.enforce,
    unless: src.unless, repeat: src.repeat, deny_first: src.deny_first, gate: src.gate, examples: src.examples,
    source: { by: src.source.by, at: now, promoted_from: ids, ...(reason ? { reason } : {}) },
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
