// knowledge.mjs cost: rule-delivery cost, today (baseline) and projected (spec section H). Wires scripts/knowledge-cost.mjs.
import { baseline, project, saveLatest } from '../knowledge-cost.mjs';
import { addDenyOverrides } from '../../../hooks/lib/knowledge-store.mjs';
import { cfgFrom, render } from '../../knowledge-cost.mjs';

export const command = {
  name: 'cost',
  summary: 'project the knowledge-record rule-delivery cost against the baseline (or measure the baseline)',
  usage: 'cost [project|baseline] [--since 14d] [--root <dir>] [--max-files N] [--no-write] [--gate] [--chars-per-token N] [--read-weight N] [--write-weight N] [--deny-cap N] [--json]',
  booleans: ['no-write', 'gate'],
  async run({ args, flags, json, out, err }) {
    const mode = args[0] || 'project';
    const str = (v) => (typeof v === 'string' ? v : undefined);
    const cfg = cfgFrom(flags);
    let r;
    if (mode === 'baseline') r = await baseline({ since: str(flags.since) || '14d', root: str(flags.root), cfg, write: flags['no-write'] !== true, maxFiles: flags['max-files'] ? Number(flags['max-files']) : undefined });
    else if (mode === 'project') r = await project({ since: str(flags.since) || '14d', root: str(flags.root), cfg });
    else { err(`cost: unknown mode "${mode}" (project or baseline)`); return 1; }
    // A projection built while a file could not be read to its end is partial: it is shown with its note, but it is never kept for the
    // digest, never switches a record to injection, and never passes the gate (the replay gate refuses the same way).
    const partial = mode === 'project' && Array.isArray(r.files_unread) && r.files_unread.length > 0;
    // A projection is kept for the digest (H.5), and deny_first records whose denies cost more than carrying them are switched to
    // injection (H.3: the deny-overrides file the hook honours). --no-write leaves both alone.
    if (partial && flags['no-write'] !== true) err(`cost: ${r.unread_note || 'a file was not read'}; nothing was saved and no record was switched to injection`);
    if (mode === 'project' && r.available !== false && !partial && flags['no-write'] !== true) {
      saveLatest(r);
      const sw = addDenyOverrides(r.inject_instead.map((x) => x.id));
      r.switched_to_injection = sw.added;
      if (sw.error) err(`cost: ${sw.error}`);
    }
    out(json ? JSON.stringify(r, null, 2) : render(r));
    // Gate (section H): going active needs the projection at or below the baseline.
    if (flags.gate === true) {
      if (partial) { err(`cost gate: ${r.unread_note || 'a file was not read'}; the projection is incomplete`); return 1; }
      if (mode !== 'project' || r.available === false || !r.vs_baseline) { err('cost gate: needs a projection over at least one measured session (is there a fire log and a transcript in the window?)'); return 1; }
      return r.vs_baseline.at_or_below ? 0 : 1;
    }
    return 0;
  },
};
