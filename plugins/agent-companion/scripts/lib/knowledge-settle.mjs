// knowledge-settle: the daily job that confirms agent lessons when they recur, and cleans up the rest.
// Works only on records with source.by 'agent', kind 'lesson', enforce 'inform', not guard-refusal proposals (id guard-refusals-*).
// Operator records, built-in records and guard-refusal proposals are never touched: they are not even read for editing.
//
//   settleRecords(records, ctx)   mutate the raw record array in place (and ctx.archive), return a report
//   restoreArchivedIn(records, archiveFile, id)   bring an archived lesson back
//   archive helpers, backup, undo
//
// Steps: filter (migration only), withdraw failing or contradicted lessons, cluster at 0.35, merge a cluster into its best
// member, confirm when two lead sessions saw it unprompted and a trigger can be derived, scope, expire, cap, archive.

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tokenize } from '../../hooks/lib/memory-index.mjs';
import { validateRecord, similarity, supersedeIn, isLive, KnowledgeError } from '../../hooks/lib/knowledge-store.mjs';
import { builtinRecords } from '../../hooks/lib/knowledge-builtins.mjs';
import { acceptLesson, deriveAnchor, triggersFor, independentSessions, isIndependent } from '../../hooks/lib/knowledge-lesson.mjs';

export const CLUSTER_THRESHOLD = 0.35;
export const PENDING_EXPIRY_DAYS = 7;
export const CLOSED_WINDOW_DAYS = 60; // archived lessons this recent still join clusters; confirmed lessons idle this long leave
export const MAX_CONFIRMED = 60;
export const MAX_SIGHTINGS = 100;
export const ARCHIVE_FILE = 'knowledge-archive.jsonl';
const DAY = 86_400_000;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export const isAgentLesson = (r) => isObj(r) && r.source?.by === 'agent' && r.kind === 'lesson' && r.enforce === 'inform'
  && typeof r.id === 'string' && !r.id.startsWith('guard-refusals-');

const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : 0; };
const tokenSet = (s) => new Set(tokenize(s));
function jaccard(A, B) {
  if (!A.size || !B.size) return 0;
  let n = 0; for (const t of A) if (B.has(t)) n += 1;
  return n / (A.size + B.size - n);
}

// ---- sightings --------------------------------------------------------------------------------------

// The sightings of a lesson: its own list, else one built from where it came from (plus corroboration entries).
export function sightingsOf(rec, { projectOf } = {}) {
  if (Array.isArray(rec.sightings) && rec.sightings.length) return rec.sightings;
  const mk = (src, at) => {
    const session = String(src?.session ?? '');
    const resolved = projectOf && session ? projectOf(session) : undefined;
    return { at: src?.at || at || rec.valid_from || '', session, agent_id: src?.agent_id, agent_type: src?.agent_type, role: src?.role,
      project: resolved !== undefined ? resolved : (src?.project || ''), shown: false };
  };
  const out = [mk(rec.source, rec.valid_from)];
  for (const c of Array.isArray(rec.corroboration) ? rec.corroboration : []) if (isObj(c) && c.by === 'agent') out.push(mk(c, c.at));
  return out;
}

const sightKey = (s) => `${s.session}|${s.agent_id || ''}|${s.at}`;
function mergeSightings(lists) {
  const seen = new Set(); const out = [];
  for (const s of lists.flat()) { const k = sightKey(s); if (!seen.has(k)) { seen.add(k); out.push(s); } }
  out.sort((a, b) => ms(a.at) - ms(b.at));
  return out.slice(-MAX_SIGHTINGS);
}
const lastSeen = (rec, sightings) => Math.max(ms(rec.last_shown_at), ms(rec.confirmed_at), ...sightings.map((s) => ms(s.at)), ms(rec.source?.at));

// Scope from sightings: one known project -> project, two or more -> global (none known -> global).
export function scopeFor(sightings) {
  const projects = [...new Set(sightings.map((s) => s.project).filter(Boolean))];
  return projects.length === 1 ? { level: 'project', projects } : { level: 'global' };
}
// One known role shared by every sighting -> that role; otherwise none.
export function sharedRoles(sightings) {
  const roles = new Set(sightings.map((s) => s.role || ''));
  return roles.size === 1 && [...roles][0] ? [[...roles][0]] : undefined;
}

// ---- archive ----------------------------------------------------------------------------------------

export function readArchive(file) {
  if (!file || !existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (isObj(r) && r.id) out.push(r); } catch { /* skip a torn line */ }
  }
  return out;
}
export function writeArchive(file, rows) {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

function closeRecord(rec, now, reason, extra = {}) {
  const from = rec.status === 'active' ? 'active' : 'pending';
  const out = { ...rec, ...extra, retired_from: from, status: 'retired', retired_by: 'settle', valid_to: now, archived_at: now, archive_reason: reason };
  delete out.superseded_by;
  return out;
}

// Bring an archived lesson back into the store as the status it had. Throws KnowledgeError when absent or it would duplicate a live lesson.
export function restoreArchivedIn(records, archiveFile, id) {
  const rows = readArchive(archiveFile);
  const row = rows.find((r) => r.id === id);
  if (!row) throw new KnowledgeError(`no record "${id}" in the store or the archive`);
  if (records.some((r) => isObj(r) && r.id === id)) throw new KnowledgeError(`"${id}" is already in the store`);
  const back = { ...row };
  for (const k of ['archived_at', 'archive_reason', 'retired_by', 'valid_to', 'withdrawn', 'merged_into']) delete back[k];
  back.status = row.retired_from === 'active' ? 'active' : 'pending';
  delete back.retired_from;
  const clash = records.find((r) => isLive(r) && isAgentLesson(r) && similarity(r.text, back.text) >= CLUSTER_THRESHOLD);
  if (clash) throw new KnowledgeError(`restoring "${id}" would leave two live copies (overlaps "${clash.id}"): retire that one first`);
  const v = validateRecord(back);
  if (!v.ok) throw new KnowledgeError(`archived record "${id}" is not valid: ${v.errors.join('; ')}`);
  records.push({ ...back, ...v.record });
  writeArchive(archiveFile, rows.filter((r) => r.id !== id));
  return { id, status: back.status };
}

// ---- the settle -------------------------------------------------------------------------------------

// ctx: { now, archive: [] (mutated), rules: [{id,text}] (operator and built-in records, for the filter and for contradiction),
//        effect?: { perLesson: { [id]: { shownSessions, failedSessions } } }, migrate?: bool, projectOf?: (session)=>string|undefined,
//        pendingDays, confirmedIdleDays, maxConfirmed }
export function settleRecords(records, ctx = {}) {
  const now = ctx.now || new Date().toISOString();
  const nowMs = ms(now);
  const archive = ctx.archive || [];
  const rules = ctx.rules || [];
  const pendingDays = ctx.pendingDays ?? PENDING_EXPIRY_DAYS;
  const idleDays = ctx.confirmedIdleDays ?? CLOSED_WINDOW_DAYS;
  const report = { confirmed: [], merged: 0, expired: [], rejected: {}, rejectedIds: [], withdrawn: [], noTrigger: [], chained: 0, capped: [], clusters: 0 };
  const sightCache = new Map();
  const sights = (r) => { if (!sightCache.has(r.id)) sightCache.set(r.id, sightingsOf(r, { projectOf: ctx.projectOf })); return sightCache.get(r.id); };
  const archived = (rec, reason, extra) => {
    const i = records.indexOf(rec);
    if (i >= 0) records.splice(i, 1);
    archive.push(closeRecord({ ...rec, sightings: sights(rec) }, now, reason, extra));
  };

  // 0. the set this run owns
  const inScope = (r) => isAgentLesson(r) && (ctx.migrate ? true : isLive(r));
  let lessons = records.filter(inScope);
  // Migration: 0.36.19 already closed some lessons (superseded by a later repeat, retired by its sweep). Their evidence counts, so
  // they re-enter as pending and the normal steps decide; sightings are rebuilt first, from the record's own source.
  if (ctx.migrate) {
    for (const r of lessons) {
      sights(r);
      if (!isLive(r)) { r.migrated_from = r.status; r.status = 'pending'; for (const k of ['superseded_by', 'valid_to', 'retired_by', 'retired_from']) delete r[k]; }
    }
  }
  const rejectedLive = lessons;

  // 1. filter (migration, or when asked)
  if (ctx.migrate || ctx.filter) {
    for (const r of rejectedLive) {
      if (r.status === 'active') continue;
      const res = acceptLesson({ text: r.text, anchor: r.anchor }, { rules });
      if (res.ok) { r.anchor = res.anchor; continue; }
      report.rejected[res.reason] = (report.rejected[res.reason] || 0) + 1;
      report.rejectedIds.push({ id: r.id, reason: res.reason });
      archived(r, `rejected:${res.reason}`);
    }
    lessons = records.filter(inScope);
  }

  // 2. withdraw confirmed lessons that fail or that the operator contradicts
  for (const r of records.filter((x) => isAgentLesson(x) && x.status === 'active')) {
    const e = ctx.effect?.perLesson?.[r.id];
    let why = '';
    if (e && e.failedSessions >= 3 && e.shownSessions > 0 && e.failedSessions * 2 >= e.shownSessions) why = 'failing';
    if (!why) {
      const since = ms(r.confirmed_at) || ms(r.valid_from);
      const op = rules.find((o) => ms(o.valid_from || o.source?.at) > since && similarity(o.text, r.text) >= CLUSTER_THRESHOLD && o.source?.by === 'operator');
      if (op) why = 'contradicted';
    }
    if (why) { report.withdrawn.push({ id: r.id, reason: why }); archived(r, why, { withdrawn: true }); }
  }
  lessons = records.filter(inScope);

  // 3. candidates: live lessons (all statuses on migration) plus recently archived expired ones; blockers = withdrawn archive rows
  const cutoff = nowMs - CLOSED_WINDOW_DAYS * DAY;
  const archivedPool = archive.filter((a) => isAgentLesson(a) && a.archive_reason === 'expired' && ms(a.archived_at) >= cutoff && !a.withdrawn);
  const blockers = archive.filter((a) => a.withdrawn).map((a) => tokenSet(a.text));
  const items = [...lessons.map((r) => ({ rec: r, inArchive: false })), ...archivedPool.map((r) => ({ rec: r, inArchive: true }))];
  items.forEach((it) => { it.set = tokenSet(it.rec.text); it.sights = sights(it.rec); });

  // 4. cluster (connected components at 0.35)
  const parent = items.map((_, i) => i);
  const root = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      if (jaccard(items[i].set, items[j].set) >= CLUSTER_THRESHOLD) parent[root(i)] = root(j);
    }
  }
  const comps = new Map();
  items.forEach((it, i) => { const k = root(i); comps.set(k, [...(comps.get(k) || []), it]); });

  const keptSet = new Set(); // ids that stay in the store after this step and are subject to expiry
  for (const comp of comps.values()) {
    if (comp.length === 1) { keptSet.add(comp[0].rec.id); continue; }
    // keeper: a confirmed one if there is one, else the highest mean similarity to the others, then the shorter text
    const meanSim = (it) => comp.reduce((s, o) => s + (o === it ? 0 : jaccard(it.set, o.set)), 0) / (comp.length - 1);
    const active = comp.filter((c) => !c.inArchive && c.rec.status === 'active');
    const pool = active.length ? active : comp.filter((c) => !c.inArchive);
    const keeper = (pool.length ? pool : comp).slice().sort((a, b) => meanSim(b) - meanSim(a) || a.rec.text.length - b.rec.text.length || a.rec.id.localeCompare(b.rec.id))[0];
    const group = comp.filter((c) => c === keeper || jaccard(c.set, keeper.set) >= CLUSTER_THRESHOLD);
    for (const c of comp) if (!group.includes(c)) { keptSet.add(c.rec.id); report.chained += 1; }
    report.clusters += 1;
    mergeGroup(group, keeper);
  }

  function mergeGroup(group, keeper) {
    const all = mergeSightings(group.map((g) => g.sights));
    const kr = keeper.rec;
    const wasActive = kr.status === 'active';
    const indep = independentSessions(all);
    const blocked = group.some((g) => blockers.some((b) => jaccard(g.set, b) >= CLUSTER_THRESHOLD));
    // trigger: from the keeper's anchor, else another member's
    let anchor = kr.anchor || deriveAnchor(kr.text); let triggers = [];
    const roles = sharedRoles(all);
    const tryAnchors = [anchor, ...group.map((g) => g.rec.anchor || deriveAnchor(g.rec.text))];
    for (const a of tryAnchors) { triggers = triggersFor(a, { roles }); if (triggers.length) { anchor = a; break; } }
    const confirm = !wasActive && !blocked && indep.size >= 2 && triggers.length > 0;
    if (!wasActive && !blocked && indep.size >= 2 && !triggers.length) report.noTrigger.push(kr.id);

    // keeper becomes a live record in the store
    if (kr.status !== 'pending' && kr.status !== 'active') {
      for (const k of ['superseded_by', 'valid_to', 'retired_by', 'retired_from']) delete kr[k];
      kr.status = 'pending';
    }
    kr.sightings = all; kr.anchor = anchor;
    // others: absorbed
    for (const g of group) {
      if (g === keeper) continue;
      const rec = g.rec;
      if (g.inArchive) { archive.splice(archive.indexOf(rec), 1); report.merged += 1; continue; }
      if (isLive(rec)) { try { supersedeIn(records, rec.id, kr.id, { now }); } catch { rec.status = 'superseded'; rec.superseded_by = kr.id; } }
      else { rec.status = 'superseded'; rec.superseded_by = kr.id; }
      archived(rec, 'merged', { merged_into: kr.id });
      report.merged += 1;
    }
    if (keeper.inArchive) { // an archived keeper (nothing live in the group): bring it back as the live record
      archive.splice(archive.indexOf(kr), 1);
      for (const k of ['archived_at', 'archive_reason', 'retired_by', 'valid_to', 'retired_from']) delete kr[k];
      kr.status = 'pending'; records.push(kr);
    }
    if (confirm) {
      const scope = scopeFor(all);
      const next = { ...kr, status: 'active', scope, triggers, confirmed_at: now, sightings: all, anchor };
      const v = validateRecord(next);
      if (!v.ok) { report.noTrigger.push(kr.id); }
      else {
        records[records.indexOf(kr)] = { ...next, ...v.record };
        report.confirmed.push({ id: kr.id, text: kr.text, anchor, scope, triggers, sightings: all, sessions: [...indep], merged: group.length - 1 });
      }
    } else if (wasActive) {
      records[records.indexOf(kr)] = { ...kr, scope: scopeFor(all), updated_at: now };
    }
    keptSet.add(kr.id);
  }

  // 5. expire: pending past the window; confirmed idle too long; cap on confirmed
  for (const r of records.filter(isAgentLesson)) {
    if (!keptSet.has(r.id)) continue;
    if (r.status === 'pending') {
      const last = lastSeen(r, sights(r));
      if (nowMs - last > pendingDays * DAY) { report.expired.push(r.id); archived(r, 'expired'); }
    } else if (r.status === 'active') {
      if (nowMs - lastSeen(r, sights(r)) > idleDays * DAY) { report.expired.push(r.id); archived(r, 'unused'); }
    }
  }
  const confirmedNow = records.filter((r) => isAgentLesson(r) && r.status === 'active');
  const cap = ctx.maxConfirmed ?? MAX_CONFIRMED;
  if (confirmedNow.length > cap) {
    const weakest = confirmedNow.slice().sort((a, b) => (sights(a).length - sights(b).length) || (lastSeen(a, sights(a)) - lastSeen(b, sights(b))));
    for (const r of weakest.slice(0, confirmedNow.length - cap)) { report.capped.push(r.id); archived(r, 'cap'); }
  }

  report.confirmedCount = records.filter((r) => isAgentLesson(r) && r.status === 'active').length;
  report.pendingCount = records.filter((r) => isAgentLesson(r) && r.status === 'pending').length;
  report.archiveCount = archive.length;
  return report;
}

// The operator's live records and the built-in records: what the filter and the contradiction check compare lessons to.
export function rulesFrom(records) {
  const out = [];
  const seen = new Set();
  for (const r of [...records, ...(() => { try { return builtinRecords(); } catch { return []; } })()]) {
    if (!isObj(r) || typeof r.text !== 'string' || seen.has(r.id)) continue;
    const by = r.source?.by;
    if (by === 'operator' || by === 'builtin' || r.builtin) { if (isLive(r) || r.builtin || by === 'builtin') { seen.add(r.id); out.push({ id: r.id, text: r.text, source: r.source, valid_from: r.valid_from }); } }
  }
  return out;
}

// settleRecords with the archive file read first and (when write is true) written after. `records` is the raw array.
export function settleWithArchive(records, { storeFile, write = false, ...ctx }) {
  const archiveFile = archivePathFor(storeFile);
  const archive = readArchive(archiveFile);
  const report = settleRecords(records, { rules: rulesFrom(records), ...ctx, archive });
  if (write) writeArchive(archiveFile, archive);
  return report;
}

// ---- backup and undo --------------------------------------------------------------------------------

export const archivePathFor = (storeFile) => join(dirname(storeFile), ARCHIVE_FILE);

// Copy the store and the archive into <dir>/knowledge-backups/<timestamp>/ . Returns the backup folder.
export function backupStore(storeFile, now = new Date().toISOString()) {
  const dir = join(dirname(storeFile), 'knowledge-backups', now.replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const arch = archivePathFor(storeFile);
  if (existsSync(storeFile)) copyFileSync(storeFile, join(dir, 'knowledge.json'));
  if (existsSync(arch)) copyFileSync(arch, join(dir, ARCHIVE_FILE)); else writeFileSync(join(dir, 'no-archive'), '');
  return dir;
}
// Put the store and the archive back exactly as the backup holds them.
export function undoFromBackup(storeFile, dir) {
  if (!existsSync(join(dir, 'knowledge.json'))) throw new KnowledgeError(`${dir} holds no knowledge.json backup`);
  copyFileSync(join(dir, 'knowledge.json'), storeFile);
  const arch = archivePathFor(storeFile);
  if (existsSync(join(dir, ARCHIVE_FILE))) copyFileSync(join(dir, ARCHIVE_FILE), arch);
  else if (existsSync(arch)) rmSync(arch);
  return { restored: storeFile };
}

export { isIndependent };
