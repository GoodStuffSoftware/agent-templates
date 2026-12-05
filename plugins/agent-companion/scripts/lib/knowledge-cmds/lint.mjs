// lint: read-only checks over knowledge.json (overlaps, stale project copies, invalid regexes, over-length text,
// triggers that can never fire, failing examples). Exit 1 when any error-severity finding exists.
import { lintRecords } from '../knowledge-lint.mjs';

export const command = {
  name: 'lint',
  summary: 'check the records: overlaps, stale project copies, bad regexes, over-length text, triggers that never fire',
  usage: 'lint [--scope global|project|role] [--json]',
  booleans: [],
  run({ flags, json, out }) {
    const findings = lintRecords({ scope: typeof flags.scope === 'string' ? flags.scope : undefined });
    if (json) out(JSON.stringify({ findings }, null, 2));
    else {
      for (const f of findings) out(`${f.severity.padEnd(5)} ${f.kind}  ${f.ids.join(', ')}  ${f.detail}`);
      out(findings.length ? `${findings.length} finding${findings.length === 1 ? '' : 's'}` : 'clean');
    }
    return findings.some((f) => f.severity === 'error') ? 1 : 0;
  },
};
