// code_index use figures for the feature ledger (0.36.19). Counts only: no saving is claimed here, the holdout reader decides that.
// Inputs: scan.calls (per session, time-sorted entries { t, k, s, a, w }: k i = a code-index call, k g = a Grep/Glob/shell search,
// s = 1 for a worker, a = the worker's own id, w = search terms) and the telemetry/code-index.jsonl rows (with _t = row time in ms).
// A repeat search is worked out here, from the transcripts, so the hooks pay nothing for it.

const MATCH_MS = 10000; // a query row matches the code-index call nearest in time inside this tolerance
const REPEAT_CALLS = 5; // the same agent's next tool calls looked at after a query

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const rate = (events, opportunities) => ({ events, opportunities, rate: opportunities ? events / opportunities : null });

function nearestIndexCall(cs, t) {
  let best = -1; let bd = MATCH_MS + 1;
  for (let i = 0; i < cs.length; i++) { const d = Math.abs(cs[i].t - t); if (cs[i].k === 'i' && d < bd) { bd = d; best = i; } }
  return best;
}

export function codeIndexUse({ calls = {}, rows = [] } = {}) {
  const sess = (r) => r.session || r.session_id || '';
  const outcomeOf = (r) => r.outcome || (r.empty ? 'empty' : r.ambiguous ? 'ambiguous' : 'answered');
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const searches = { n: 0, answered: 0, ambiguous: 0, empty: 0, off: 0 };
  const bySource = { worker: { n: 0, answered: 0 }, main: { n: 0, answered: 0 }, unknown: { n: 0, answered: 0 } };
  const chars = []; const ms = [];
  let repeats = 0; let matched = 0;
  for (const r of rows) {
    if (r.action !== 'query' || r.source === 'rewrite') continue;
    const o = outcomeOf(r);
    searches.n++; bump(searches, o in searches ? o : 'answered');
    if (Number.isFinite(Number(r.out_chars))) chars.push(Number(r.out_chars));
    if (Number.isFinite(Number(r.ms))) ms.push(Number(r.ms));
    const cs = calls[sess(r)] || []; const i = o === 'off' ? -1 : nearestIndexCall(cs, r._t);
    const src = i < 0 ? 'unknown' : cs[i].s ? 'worker' : 'main';
    bySource[src].n++; if (o === 'answered') bySource[src].answered++;
    if (i < 0) continue;
    matched++;
    const agent = cs[i].a || ''; const w = cs[i].w || [];
    const next = []; for (let j = i + 1; j < cs.length && next.length < REPEAT_CALLS; j++) if ((cs[j].a || '') === agent) next.push(cs[j]);
    if (next.some((c) => c.k === 'g' && (c.w || []).some((x) => w.includes(x)))) repeats++;
  }
  const searched = searches.n - searches.off;
  // Rewrites of a grep: the hook row (agent id, key of the command) joined to the CLI rows of the same command in the same session.
  const key = (r) => `${sess(r)}|${r.cmd || ''}`;
  const queries = new Map(); const fallbacks = new Map();
  for (const r of rows) {
    if (!r.cmd) continue;
    if (r.action === 'query' && r.source === 'rewrite') queries.set(key(r), r);
    else if (r.action === 'fallback-exec' && r.source === 'rewrite') fallbacks.set(key(r), r);
  }
  const rewrites = { rewritten: 0, answered: 0, fell_back: 0, unjoined: 0, chars_returned: 0, fallback_reasons: {}, workers: 0 };
  for (const r of rows) {
    if (r.action !== 'rewrite' || r.kind !== 'grep-compat' || r.outcome !== 'rewritten') continue;
    rewrites.rewritten++; if (r.agent) rewrites.workers++;
    const q = queries.get(key(r)); const f = fallbacks.get(key(r));
    if (q) { rewrites.answered++; rewrites.chars_returned += Number(q.out_chars) || 0; } else if (f) { rewrites.fell_back++; bump(rewrites.fallback_reasons, String(f.reason || 'unknown')); } else rewrites.unjoined++;
  }
  return {
    searches: { ...searches, share_answered: searched ? searches.answered / searched : null, chars_returned: chars.reduce((a, b) => a + b, 0), median_chars: median(chars), median_ms: median(ms), by_source: bySource },
    repeat: { ...rate(repeats, matched), window_calls: REPEAT_CALLS, note: 'same agent, same term, Grep/Glob/shell search in its next calls; searches with no matching transcript call are left out' },
    rewrites,
    saving: 'not measured (no comparison of treated and control sessions yet)',
  };
}
