// demote: undo a promotion. Retires the global record and restores the project record it replaced.
import { editKnowledge } from '../../../hooks/lib/knowledge-store.mjs';
import { demoteIn, logRow, PROMOTIONS_FILE } from '../knowledge-lifecycle.mjs';

export const command = {
  name: 'demote',
  summary: 'undo a promotion: retire the global record, restore the project record it replaced',
  usage: 'demote <id>',
  booleans: [],
  run({ args, json, out, err }) {
    if (!args[0]) { err('demote needs <id>'); return 1; }
    const r = editKnowledge((recs) => demoteIn(recs, args[0]));
    if (!r.ok) { err(`demote: ${r.reason}`); return 1; }
    logRow(PROMOTIONS_FILE, { action: 'demote', id: args[0], restored: r.result.restored });
    out(json ? JSON.stringify(r.result) : `retired ${args[0]}, restored ${r.result.restored} (${r.result.status})${r.result.leftSuperseded.length ? `; still superseded: ${r.result.leftSuperseded.join(', ')}` : ''}`);
    return 0;
  },
};
