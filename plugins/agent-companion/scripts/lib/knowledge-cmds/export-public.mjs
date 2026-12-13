// export-public: public-safe proposals from the user's global knowledge records. Writes ONE state-dir file, never a repo.
//   knowledge.mjs export-public [--dry-run] [--json]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadKnowledge } from '../../../hooks/lib/knowledge-store.mjs';
import { originAllowed } from '../../../hooks/lib/knowledge-hook-mode.mjs';
import { stateDir } from '../../../hooks/lib/context.mjs';
import { operatorLeakContext, sanitizeRecord, sanitizeText } from '../knowledge-public.mjs';

export const PROPOSALS_FILE = 'knowledge-public-proposals.json';

export function buildProposals(records, ctx = operatorLeakContext()) {
  const proposals = []; const refused = [];
  for (const r of records) {
    if (r.builtin || !originAllowed(r) || r.status !== 'active' || (r.scope?.level || 'global') !== 'global') continue;
    const res = sanitizeRecord(r, ctx);
    if (res.ok) proposals.push({ from: sanitizeText(r.id, ctx).text, proposal: res.proposal, changes: res.changes });
    else refused.push({ id: r.id, reason: res.reason });
  }
  return { proposals, refused };
}

export const command = {
  name: 'export-public',
  summary: 'sanitized proposals from global records (written to a state-dir file only, never to a repo)',
  usage: 'export-public [--dry-run] [--json]',
  booleans: ['dry-run'],
  run({ flags, json, out }) {
    const { proposals, refused } = buildProposals(loadKnowledge().records);
    let file = null;
    if (flags['dry-run'] !== true) {
      file = join(stateDir(), PROPOSALS_FILE);
      writeFileSync(file, JSON.stringify({ generated: new Date().toISOString(), proposals }, null, 2));
    }
    if (json) { out(JSON.stringify({ file, proposals, refused }, null, 2)); return 0; }
    for (const p of proposals) out(`ok       ${p.from}${p.changes.length ? `  (rewritten: ${p.changes.join(', ')})` : ''}`);
    for (const r of refused) out(`refused  ${r.id}  ${r.reason}`);
    out(`${proposals.length} proposal${proposals.length === 1 ? '' : 's'}, ${refused.length} refused${file ? `; written to ${file}` : ' (dry run, nothing written)'}`);
    return 0;
  },
};
