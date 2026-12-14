// repeats: the repeat list. Lessons that two or more lead sessions reported, from the lesson log, at most ten, with a suggested permanent fix.
import { logPathFor } from '../../../hooks/lib/knowledge-lesson-log.mjs';
import { knowledgePath } from '../../../hooks/lib/knowledge-store.mjs';
import { WINDOW_DAYS, repeatsFromFiles, recordFix, renderRepeats, UnreadError } from '../knowledge-repeats.mjs';

const USAGE = 'repeats [--days n] [--json] [--store <file>] | repeats --fixed <key> --how "<what was done>"';

export const command = {
  name: 'repeats',
  summary: 'the repeat list: what two or more lead sessions hit again, with a suggested permanent fix (no model call)',
  usage: USAGE,
  booleans: [],
  run({ flags, json, out, err }) {
    const days = flags.days === undefined ? WINDOW_DAYS : Number(flags.days);
    if (!Number.isFinite(days) || days <= 0 || days > 365) { err('repeats: --days needs a number from 1 to 365'); return 1; }
    if (flags.store === true) { err('repeats: --store needs a file path'); return 1; }
    const logFile = typeof flags.store === 'string' ? logPathFor(flags.store) : logPathFor(knowledgePath());
    if (flags.fixed !== undefined) {
      const r = recordFix({ key: typeof flags.fixed === 'string' ? flags.fixed : '', how: typeof flags.how === 'string' ? flags.how : '', logFile, days });
      if (!r.ok) { err(`repeats: ${r.reason}`); return 1; }
      out(json ? JSON.stringify(r.fix) : `recorded the fix for ${r.fix.key}: it leaves the list, and comes back marked if two leads report it again`);
      return 0;
    }
    let res;
    try { res = repeatsFromFiles({ logFile, days }); } catch (e) { if (e instanceof UnreadError) { err(`repeats: ${e.message}`); return 1; } throw e; }
    out(json ? JSON.stringify(res, null, 2) : renderRepeats(res));
    return 0;
  },
};
