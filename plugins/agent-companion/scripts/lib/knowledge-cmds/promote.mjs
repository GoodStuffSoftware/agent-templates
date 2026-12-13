// promote: `promote <id> --to global` moves a project or role record up to global (the original is superseded). Operator records only:
// nothing an agent reports is promoted, activated or swept.
import { editKnowledge } from '../../../hooks/lib/knowledge-store.mjs';
import { promoteIn, logRow, PROMOTIONS_FILE } from '../knowledge-lifecycle.mjs';

export const command = {
  name: 'promote',
  summary: 'promote a project or role record to global',
  usage: 'promote <id> --to global [--reason <t>]',
  booleans: [],
  run({ args, flags, json, out, err }) {
    const reason = typeof flags.reason === 'string' ? flags.reason : undefined;
    const id = args[0];
    if (!id) { err('promote needs <id> --to global'); return 1; }
    if (flags.to !== 'global') { err('promote needs --to global'); return 1; }
    const r = editKnowledge((recs) => promoteIn(recs, [id], { reason }));
    if (!r.ok) { err(`promote: ${r.reason}`); return 1; }
    logRow(PROMOTIONS_FILE, { action: 'promote', id: r.result.id, from: [id], ...(reason ? { reason } : {}) });
    out(json ? JSON.stringify(r.result) : `promoted ${id} -> ${r.result.id} (global); undo with: demote ${r.result.id}`);
    return 0;
  },
};
