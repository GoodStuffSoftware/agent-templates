// archive-lessons: move the lessons workers wrote into the rule store out of knowledge.json and into the lesson log (or back).
import { knowledgePath } from '../../../hooks/lib/knowledge-store.mjs';
import { planArchive, applyArchive, undoArchive } from '../knowledge-archive.mjs';

const USAGE = 'archive-lessons [--apply | --undo] [--store <file>] [--json]';
const HELP = [
  `usage: ${USAGE}`,
  '  no flag   dry run: counts and sizes, writes nothing',
  '  --apply   backup folder first, then every record with source.by "agent" (any status) moves to the lesson log;',
  '            all other records stay exactly as they are. Running it again moves only new ones.',
  '  --undo    puts the moved records back and takes those rows out of the log; keeps everything added since',
  '  --store   another knowledge.json (default: the configured one); the log is knowledge-lessons.jsonl beside it',
];
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

export const command = {
  name: 'archive-lessons',
  summary: 'move worker lessons out of the rule store into the lesson log (dry run by default)',
  usage: USAGE,
  booleans: ['apply', 'undo', 'help'],
  run({ flags, json, out, err }) {
    if (flags.help) { for (const l of HELP) out(l); return 0; }
    if (flags.apply && flags.undo) { err('archive-lessons: --apply and --undo cannot be used together'); return 1; }
    if (flags.store === true) { err('archive-lessons: --store needs a file path'); return 1; }
    const file = typeof flags.store === 'string' ? flags.store : knowledgePath();
    if (flags.apply) {
      const before = planArchive(file);
      if (!before.ok) { err(`archive-lessons: ${before.reason}`); return 1; }
      const r = applyArchive({ file });
      if (!r.ok) { err(`archive-lessons: ${r.reason}${r.backup ? ` (backup: ${r.backup})` : ''}`); return 1; }
      out(json ? JSON.stringify({ ...r, before }) : r.moved
        ? `moved ${r.moved} lesson record${r.moved === 1 ? '' : 's'} to ${r.logFile}; ${file} went from ${kb(before.storeBytes)} to ${kb(planArchive(file).storeBytes)}; backup: ${r.backup}`
        : `nothing to move: no record with source.by "agent" in the store${r.skipped ? ` (${r.skipped} left in place: no unique string id, so --undo could not find ${r.skipped === 1 ? 'it' : 'them'})` : ''}`);
      return 0;
    }
    if (flags.undo) {
      const r = undoArchive({ file });
      if (!r.ok) { err(`archive-lessons: ${r.reason}`); return 1; }
      out(json ? JSON.stringify(r) : `put back ${r.restored} record${r.restored === 1 ? '' : 's'}${r.present ? `; ${r.present} already in the store, left alone` : ''}${r.backup ? `; backup: ${r.backup}` : ''}${r.warning ? `; ${r.warning}` : ''}`);
      return 0;
    }
    const p = planArchive(file);
    if (!p.ok) { err(`archive-lessons: ${p.reason}`); return 1; }
    if (json) { out(JSON.stringify(p)); return 0; }
    out(`dry run, nothing written. Store: ${p.file}`);
    out(`records: ${p.total}; would move ${p.moved} (source.by "agent": ${Object.entries(p.byStatus).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}); would keep ${p.kept}`);
    if (p.skipped) out(`left in place: ${p.skipped} agent record${p.skipped === 1 ? '' : 's'} with no unique string id (--undo could not find them again)`);
    out(`store size: ${kb(p.storeBytes)} now, ${kb(p.storeBytesAfter)} after; moved records are ${kb(p.movedBytes)}`);
    out(`log: ${p.logFile}, ${p.logRows} migrated row${p.logRows === 1 ? '' : 's'} already, ${kb(p.logBytes)}`);
    out('run with --apply to move them; --undo puts them back');
    return 0;
  },
};
