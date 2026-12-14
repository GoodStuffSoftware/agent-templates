// knowledge-archive: move the lessons that workers wrote into the rule store (source.by === 'agent') out of knowledge.json and into the
// lesson log (knowledge-lessons.jsonl beside it), and move them back. Backs `knowledge.mjs archive-lessons [--apply | --undo] [--store <file>]`.
//
//   apply  backup folder first (knowledge.json, the log if there is one, a manifest with each moved record's neighbour), then one write
//          under the store's own lock: the log gets the rows, the store loses the records, every other record keeps its place and bytes.
//          When the store write fails, the log is cut back to its old length. Nothing is lost at any point.
//   undo   puts the moved records back at their old place (or at the end), takes exactly those rows out of the log, and keeps every
//          record and log line added since. With nothing added since, knowledge.json has its original bytes again.
//
// A row is { at, session, agent_type, project, text, record }; `record` is the whole old record.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { editKnowledge, readKnowledgeFile, KnowledgeError } from '../../hooks/lib/knowledge-store.mjs';
import { appendLessons, logPathFor } from '../../hooks/lib/knowledge-lesson-log.mjs';
import { writeTextAtomic } from '../../hooks/lib/context.mjs';
import { readLinesCounted, unreadWhy } from './read-lines.mjs';

// A file that exists but cannot be read is named and stops the run before anything is written (a missing file is no data). Every read
// below goes into an `unread` list first; the writes start only when it is empty.
const stopped = (unread) => `${unreadWhy(unread)}; nothing was written`;

export const BACKUP_PREFIX = 'knowledge-archive-backup-';
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
export const isAgentRecord = (r) => isObj(r) && isObj(r.source) && r.source.by === 'agent';
// An agent record that undo can find again: its id is a string and no other record in the store has that id. Any other agent
// record (no id, a numeric id, a duplicated id) stays in the store, and the plan and the result say how many.
export const movableAgents = (recs) => {
  const seen = new Map();
  for (const r of recs) if (isObj(r) && typeof r.id === 'string') seen.set(r.id, (seen.get(r.id) || 0) + 1);
  return recs.filter((r) => isAgentRecord(r) && typeof r.id === 'string' && seen.get(r.id) === 1);
};
const stampOf = (d) => d.toISOString().replace(/[:.]/g, '-');
const sizeOf = (f) => { try { return statSync(f).size; } catch { return null; } };

export function rowOf(rec) {
  const s = isObj(rec.source) ? rec.source : {};
  const project = Array.isArray(rec.scope?.projects) && rec.scope.projects.length ? String(rec.scope.projects[0]) : '';
  return {
    at: s.at || rec.valid_from || rec.updated_at || '',
    session: s.session || '',
    agent_type: s.agent_type || '',
    project,
    text: typeof rec.text === 'string' && rec.text ? rec.text : String(rec.id ?? ''),
    record: rec,
  };
}

const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v, null, 2), 'utf8');

// What apply would do. Reads only.
export function planArchive(file) {
  const logFile = logPathFor(file);
  const unread = [];
  const f = readKnowledgeFile(file); // a store that exists but cannot be read comes back with `error`, not as an empty one
  if (f.error) unread.push({ file, why: f.error });
  const logRows = archivedRows(logFile, unread).length;
  if (unread.length) return { ok: false, unread, reason: stopped(unread) };
  if (f.state === 'invalid') return { ok: false, reason: `${file} is not valid JSON with a top-level "records" array (${f.reason}); nothing was read further` };
  const recs = f.doc.records;
  const agents = movableAgents(recs);
  const skipped = recs.filter(isAgentRecord).length - agents.length;
  const byStatus = {};
  for (const r of agents) byStatus[r.status || 'active'] = (byStatus[r.status || 'active'] || 0) + 1;
  const keep = recs.filter((r) => !agents.includes(r));
  const before = sizeOf(file) ?? 0;
  const after = f.state === 'missing' ? 0 : Buffer.byteLength(`${JSON.stringify({ ...f.doc, records: keep }, null, 2)}\n`, 'utf8');
  return {
    ok: true, file, logFile, state: f.state, total: recs.length, moved: agents.length, skipped, kept: keep.length, byStatus,
    storeBytes: before, storeBytesAfter: after, movedBytes: agents.reduce((n, r) => n + jsonBytes(r), 0),
    logRows, logBytes: sizeOf(logFile) ?? 0,
  };
}

// The rows in the log that hold a whole record. A missing log is no rows; a log that cannot be read to its end is added to `unread`.
function archivedRows(logFile, unread) {
  const out = [];
  for (const line of readLinesCounted(logFile, { unread })) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (isObj(r) && isObj(r.record) && typeof r.record.id === 'string') out.push(r); } catch { /* torn line */ }
  }
  return out;
}

function rollbackLog(logFile, oldSize) {
  try {
    if (oldSize === null) { if (existsSync(logFile)) unlinkSync(logFile); } else truncateSync(logFile, oldSize);
    return true;
  } catch { return false; }
}

// -> { ok:true, moved, backup, ... } | { ok:false, reason }. `edit` and `append` are for tests (a write that fails half way).
export function applyArchive({ file, now = new Date(), edit = editKnowledge, append = appendLessons } = {}) {
  const logFile = logPathFor(file);
  // Nothing to move (or no store): do not take the lock and write; a missing store must not turn into an empty file.
  const plan = planArchive(file);
  if (!plan.ok && plan.unread) return { ok: false, reason: plan.reason, backup: null };
  if (plan.ok && !plan.moved) return { ok: true, moved: 0, skipped: plan.skipped, backup: null, logFile };
  const backup = join(dirname(file), `${BACKUP_PREFIX}${stampOf(now)}`);
  let oldLogSize = null; let appended = 0; let moved = 0; let made = false; let skipped = 0;
  const r = edit((recs) => {
    const agents = movableAgents(recs);
    skipped = recs.filter(isAgentRecord).length - agents.length;
    if (!agents.length) return { moved: 0 };
    // 0. read the log before the first write: a log that cannot be read stops the run with the backup folder not yet made
    const unread = [];
    const have = new Set(archivedRows(logFile, unread).map((x) => x.record.id));
    if (unread.length) throw new KnowledgeError(stopped(unread));
    // 1. backup, inside the lock so it matches the bytes about to change
    mkdirSync(backup, { recursive: true }); made = true;
    copyFileSync(file, join(backup, basename(file)));
    if (existsSync(logFile)) copyFileSync(logFile, join(backup, basename(logFile)));
    const manifestRows = [];
    const movable = new Set(agents);
    const idCount = new Map();
    for (const x of recs) if (isObj(x) && typeof x.id === 'string') idCount.set(x.id, (idCount.get(x.id) || 0) + 1);
    // `after`: the id of the record before it, when that id is a string no other record shares (else the place is found by `index`).
    const prevId = (i) => (i > 0 && isObj(recs[i - 1]) && typeof recs[i - 1].id === 'string' && idCount.get(recs[i - 1].id) === 1 ? recs[i - 1].id : undefined);
    recs.forEach((rec, i) => { if (movable.has(rec)) manifestRows.push({ id: rec.id, after: i === 0 ? null : prevId(i), index: i }); });
    writeFileSync(join(backup, 'manifest.json'), JSON.stringify({ at: now.toISOString(), store: file, moved: manifestRows }, null, 2));
    // 2. log rows first; a row already in the log (an earlier half-finished run) is not written twice
    oldLogSize = sizeOf(logFile);
    const rows = agents.filter((a) => !have.has(a.id)).map(rowOf);
    append(rows, logFile);
    appended = rows.length;
    // 3. the store loses them (in place; the order of the others is untouched)
    for (let i = recs.length - 1; i >= 0; i -= 1) if (movable.has(recs[i])) recs.splice(i, 1);
    moved = agents.length;
    return { moved };
  }, { builtins: false, file });
  if (!r.ok) {
    const cut = appended ? rollbackLog(logFile, oldLogSize) : true;
    return { ok: false, reason: `${r.reason}${appended && !cut ? ' (the log rows could not be cut back; a second run will not write them twice)' : ''}`, backup: made ? backup : null };
  }
  return { ok: true, moved: r.result.moved, skipped, backup: r.result.moved ? backup : null, logFile };
}

// The neighbour each moved record had, from every backup manifest (newest wins).
// A folder or manifest that exists but cannot be read is added to `unread`; a missing one, or one with bad JSON, only costs the place.
function slotHints(dir, unread) {
  const hints = new Map();
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.startsWith(BACKUP_PREFIX)).sort(); } catch (e) { if (e?.code !== 'ENOENT') unread.push({ file: dir, why: e?.code || e?.message || 'read error' }); }
  for (const n of names) {
    const mf = join(dir, n, 'manifest.json');
    let text;
    try { text = readFileSync(mf, 'utf8'); } catch (e) { if (e?.code !== 'ENOENT') unread.push({ file: mf, why: e?.code || e?.message || 'read error' }); continue; }
    try { for (const m of JSON.parse(text).moved || []) hints.set(m.id, { after: m.after, index: m.index }); } catch { /* bad manifest: that batch goes to the end */ }
  }
  return hints;
}

export function undoArchive({ file, now = new Date(), edit = editKnowledge } = {}) {
  const logFile = logPathFor(file);
  const unread = [];
  const rows = archivedRows(logFile, unread);
  if (unread.length) return { ok: false, reason: stopped(unread) };
  if (!rows.length) return { ok: true, restored: 0, kept: 0 };
  const sf = readKnowledgeFile(file); // an unread store is not an empty one: the rows would go into it
  if (sf.error) unread.push({ file, why: sf.error });
  const hints = slotHints(dirname(file), unread);
  if (unread.length) return { ok: false, reason: stopped(unread) };
  const backup = join(dirname(file), `knowledge-undo-backup-${stampOf(now)}`);
  const removable = new Set(); // record ids whose log row can go
  const r = edit((recs) => {
    mkdirSync(backup, { recursive: true });
    copyFileSync(file, join(backup, basename(file)));
    if (existsSync(logFile)) copyFileSync(logFile, join(backup, basename(logFile)));
    let restored = 0; let present = 0;
    for (const row of rows) {
      const id = row.record.id;
      const there = recs.find((x) => isObj(x) && x.id === id);
      if (there) {
        if (JSON.stringify(there) === JSON.stringify(row.record)) removable.add(id); // an earlier half-finished undo
        present += 1; continue;
      }
      let at = recs.length;
      if (hints.has(id)) {
        const { after, index } = hints.get(id);
        if (after === null) at = 0;
        else if (after !== undefined) { const k = recs.findIndex((x) => isObj(x) && x.id === after); if (k >= 0) at = k + 1; else if (Number.isInteger(index)) at = Math.min(index, recs.length); }
        else if (Number.isInteger(index)) at = Math.min(index, recs.length);
      }
      recs.splice(at, 0, row.record);
      removable.add(id); restored += 1;
    }
    return { restored, present };
  }, { builtins: false, file });
  if (!r.ok) return { ok: false, reason: r.reason };
  // The store is done. Now the log: drop exactly the restored rows, keep every other line as it is. The log has no lock: a line that a
  // worker's stop hook appends in the few milliseconds between this read and the write below is lost. Accepted for a command run by hand.
  // Read as one string on purpose: the file is written back whole, and every kept line keeps its own bytes (a CR included).
  let text = '';
  try { text = readFileSync(logFile, 'utf8'); } catch (e) {
    if (e?.code === 'ENOENT') return { ok: true, ...r.result, backup, logRewritten: false };
    return { ok: false, reason: `${unreadWhy([{ file: logFile, why: e?.code || e?.message || 'read error' }])}; the store was already put back, the log rows are still there: run --undo again`, backup };
  }
  const kept = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let drop = false;
    try { const p = JSON.parse(line); drop = isObj(p) && isObj(p.record) && removable.has(p.record.id); } catch { /* keep a torn line */ }
    if (!drop) kept.push(line);
  }
  let ok = true;
  if (!kept.length) { try { unlinkSync(logFile); } catch { ok = false; } } else ok = writeTextAtomic(logFile, `${kept.join('\n')}\n`);
  return { ok: true, ...r.result, backup, logRewritten: ok, ...(ok ? {} : { warning: 'the log could not be rewritten; run --undo again' }) };
}
