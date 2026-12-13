// settle: confirm agent lessons that recur, expire the rest, move closed ones to the archive.
//   settle [--store <file>] [--migrate] [--apply] [--effect <file.json>] [--projects <dir>]
//   settle --undo <backup folder> [--store <file>]
// A dry run unless --apply. --apply writes a timestamped backup first. See scripts/lib/knowledge-settle.mjs for the rules.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { withFileLock } from '../../../hooks/lib/file-lock.mjs';
import { writeTextAtomic } from '../../../hooks/lib/context.mjs';
import { editKnowledge, readKnowledgeFile, knowledgePath, KNOWLEDGE_VERSION } from '../../../hooks/lib/knowledge-store.mjs';
import { settleWithArchive, backupStore, undoFromBackup } from '../knowledge-settle.mjs';

// Project of a session from the folder its transcript sits in (the folder name is the cwd with separators turned into dashes).
export const projectFromFolder = (name) => String(name)
  .replace(/--claude-worktrees-.*$/, '').replace(/^[A-Za-z]--Users-[^-]+-?/, '').replace(/^dev-/, '');

export function transcriptProjectResolver(root) {
  let dirs = [];
  try { dirs = readdirSync(root); } catch { /* none */ }
  const memo = new Map();
  return (session) => {
    if (memo.has(session)) return memo.get(session);
    let found; // undefined: no local transcript, keep what the record says
    for (const d of dirs) if (existsSync(join(root, d, `${session}.jsonl`))) { found = projectFromFolder(d); break; }
    memo.set(session, found);
    return found;
  };
}

export const summarize = (rep) => ({
  confirmed: rep.confirmed.length, merged: rep.merged, expired: rep.expired.length, rejected: rep.rejected,
  withdrawn: rep.withdrawn.length, recurringNoTrigger: rep.noTrigger.length, chained: rep.chained, clusters: rep.clusters,
  capped: rep.capped.length, storeConfirmed: rep.confirmedCount, storePending: rep.pendingCount, archived: rep.archiveCount,
});

export const command = {
  name: 'settle',
  summary: 'confirm agent lessons that recur, expire the rest, archive closed ones (dry run unless --apply)',
  usage: 'settle [--store <file>] [--migrate] [--apply] [--effect <file>] [--projects <dir>] | settle --undo <backup folder> [--store <file>]',
  booleans: ['migrate', 'apply', 'json-report'],
  run({ flags, json, out, err }) {
    const store = typeof flags.store === 'string' ? flags.store : null;
    const file = store || knowledgePath();
    try {
      if (typeof flags.undo === 'string') {
        undoFromBackup(file, flags.undo);
        out(`restored ${file} and its archive from ${flags.undo}`);
        return 0;
      }
      const effect = typeof flags.effect === 'string' ? JSON.parse(readFileSync(flags.effect, 'utf8')) : undefined;
      const migrate = flags.migrate === true;
      const projectOf = migrate ? transcriptProjectResolver(typeof flags.projects === 'string' ? flags.projects : join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')) : undefined;
      const ctx = { storeFile: file, effect, migrate, projectOf, now: new Date().toISOString() };
      let rep;
      if (flags.apply !== true) {
        const f = readKnowledgeFile(file);
        if (f.state === 'invalid') { err(`settle: ${file} is not valid knowledge JSON`); return 1; }
        rep = settleWithArchive(structuredClone(f.doc.records), { ...ctx, write: false });
      } else {
        const backup = backupStore(file, ctx.now);
        if (store) {
          rep = withFileLock(`${file}.lock`, () => {
            const f = readKnowledgeFile(file);
            if (f.state === 'invalid') throw new Error(`${file} is not valid knowledge JSON`);
            const doc = structuredClone(f.doc);
            const r = settleWithArchive(doc.records, { ...ctx, write: true });
            doc.version = KNOWLEDGE_VERSION;
            if (!writeTextAtomic(file, `${JSON.stringify(doc, null, 2)}\n`)) throw new Error(`could not write ${file}`);
            return r;
          }, { failOpen: false });
        } else {
          const res = editKnowledge((recs) => settleWithArchive(recs, { ...ctx, write: true }));
          if (!res.ok) { err(`settle: ${res.reason}`); return 1; }
          rep = res.result;
        }
        out(`backup: ${backup} (undo with: settle --undo "${backup}")`);
      }
      if (json || flags['json-report']) { out(JSON.stringify({ apply: flags.apply === true, ...summarize(rep), report: rep }, null, 2)); return 0; }
      const s = summarize(rep);
      out(`${flags.apply === true ? 'did' : 'would'}: confirm ${s.confirmed}, merge ${s.merged}, expire ${s.expired}, withdraw ${s.withdrawn}, rejected ${JSON.stringify(s.rejected)}`);
      out(`recurring but no trigger: ${s.recurringNoTrigger}; store after: ${s.storeConfirmed} confirmed, ${s.storePending} pending; archive: ${s.archived}`);
      for (const c of rep.confirmed) out(`confirm ${c.id} (${c.sessions.length} sessions, ${c.scope.level}): ${c.text}`);
      return 0;
    } catch (e) {
      err(`settle: ${e?.message || e}`);
      return 1;
    }
  },
};
