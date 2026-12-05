// knowledge.mjs cost: rule-delivery cost, today (baseline) and projected (spec section H). Wires scripts/knowledge-cost.mjs.
import { baseline, project } from '../knowledge-cost.mjs';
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
    out(json ? JSON.stringify(r, null, 2) : render(r));
    // Gate (section H): going active needs the projection at or below the baseline.
    if (flags.gate === true) {
      if (mode !== 'project' || r.available === false || !r.vs_baseline) { err('cost gate: needs a projection over at least one measured session (is there a fire log and a transcript in the window?)'); return 1; }
      return r.vs_baseline.at_or_below ? 0 : 1;
    }
    return 0;
  },
};
