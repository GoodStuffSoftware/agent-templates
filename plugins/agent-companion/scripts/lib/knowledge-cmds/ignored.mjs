// ignored: note that an agent saw a record and did not follow it. Two or more in 14 days make the digest propose an upgrade.
import { loadKnowledge } from '../../../hooks/lib/knowledge-store.mjs';
import { logRow, IGNORED_FILE } from '../knowledge-lifecycle.mjs';

export const command = {
  name: 'ignored',
  summary: 'log that a record was ignored (feeds the digest\'s enforce-upgrade proposals)',
  usage: 'ignored <id> [--note <t>] [--session <id>]',
  booleans: [],
  run({ args, flags, out, err }) {
    const id = args[0];
    if (!id) { err('ignored needs <id>'); return 1; }
    if (!loadKnowledge().records.some((r) => r.id === id)) { err(`no record "${id}"`); return 1; }
    const note = typeof flags.note === 'string' ? flags.note.slice(0, 200) : undefined;
    logRow(IGNORED_FILE, { id, ...(note ? { note } : {}), ...(typeof flags.session === 'string' ? { session_id: flags.session } : {}) });
    out(`logged: ${id} ignored`);
    return 0;
  },
};
