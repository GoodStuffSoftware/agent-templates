// Feature ledger HTML report (0.34.0, ADR 0010): one self-contained file, inline CSS, no scripts, readable on a phone, light and
// dark. Every figure is a percent of usage. Report-only: nothing here switches a feature off.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const p2 = (n) => (n == null || !Number.isFinite(n) ? '-' : `${n.toFixed(2)}%`);
const range = (lo, hi) => (lo == null || hi == null ? '' : ` <span class="dim">(${p2(lo)} to ${p2(hi)})</span>`);

export const STATUS_WORDS = {
  proven: 'Proven', unproven: 'Not proven yet', negative: 'Costs more than it saves', 'no-metric': 'No measure yet', 'cant-tell': "Can't tell yet",
};
const METHOD_WORDS = { estimator: 'priced estimate', holdout: 'held-out comparison', none: 'none yet', observed: 'counted outcomes' };

const CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--dim:#5b6570;--line:#d5dae0;--card:#f5f7f9;--ok:#1a7f37;--bad:#b42318;--warn:#9a6700}
@media(prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e6e9ec;--dim:#98a2ad;--line:#2f353c;--card:#1d2226;--ok:#56d364;--bad:#ff7b72;--warn:#e3b341}}
*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;max-width:1100px;margin-inline:auto}
h1{font-size:1.35rem;margin:.2em 0}h2{font-size:1.1rem;margin:1.6em 0 .4em}.dim{color:var(--dim)}.small{font-size:.85rem}
.cards{display:flex;flex-wrap:wrap;gap:8px}.card{flex:1 1 140px;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 10px}
.card b{display:block;font-size:1.3rem}.wrap{overflow-x:auto;border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%;min-width:640px}th,td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{background:var(--card);font-size:.8rem;text-transform:uppercase;letter-spacing:.03em}td.n{text-align:right;white-space:nowrap}
.warn{color:var(--warn);font-weight:600}.proven{color:var(--ok)}.negative{color:var(--bad)}.unproven,.no-metric,.cant-tell{color:var(--warn)}.cand{font-weight:600;color:var(--bad)}
ul{padding-left:1.2em}dl{margin:0}dt{font-weight:600;margin-top:.5em}dd{margin:0 0 0 1em;color:var(--dim)}`;

function benefitText(f) {
  if (!f.benefit) return '<span class="dim">-</span>';
  const b = f.benefit;
  if (b.activity) return `<span class="dim">${esc(b.count)} ${esc(b.metric)} (activity, not a benefit)</span>`;
  const src = b.source ? ` <span class="dim small">counted from ${esc(b.source)}, filter ${esc(b.filter)}${b.lower != null ? `; at least ${esc(b.lower)} with 90% confidence` : ''}</span>` : '';
  return `${esc(b.count)} ${esc(b.metric)}${b.handoff_sessions != null ? ` <span class="dim">(in ${esc(b.handoff_sessions)} session(s))</span>` : ''}${src}`;
}

export const proposedWords = (p) => (typeof p !== 'string' ? '' : p === 'deprecate' ? 'proposed: deprecate' : p.startsWith('merge:') ? `proposed: merge into ${p.slice(6)}` : `proposed: ${p}`);
const num = (n, d = 2) => (n == null || !Number.isFinite(n) ? '-' : n.toFixed(d));
const rate = (n) => (n == null || !Number.isFinite(n) ? '-' : p2(100 * n));

// One row per held-out pair that names an outcome counter: what the counter did with the feature off and on, and what that is worth.
function outcomeRows(holds) {
  const rows = [];
  for (const { holdout: top } of holds) for (const h of top.pairs || [top]) {
    const o = h.outcome; if (!o) continue;
    const diff = o.treated_mean != null && o.control_mean != null ? o.treated_mean - o.control_mean : null;
    rows.push(`<tr><td>${esc(h.feature)}${h.pair ? ` <span class="dim small">${esc(h.pair)}</span>` : ''}</td><td>${esc(o.counter)} <span class="dim small">(${esc(o.kind === 'rate' ? 'rate per review' : 'count per session')}; each event priced ${esc(o.unit_source)})</span></td>`
      + `<td class="n">${num(o.treated_mean)}</td><td class="n">${num(o.control_mean)}</td><td class="n">${diff == null ? '-' : (diff > 0 ? '+' : '') + num(diff)}</td>`
      + `<td>${p2(o.saving?.share_pct)}${range(o.saving?.lo_pct, o.saving?.hi_pct)}</td><td class="n">${p2(o.cost_pct)}</td><td>${p2(o.net?.share_pct)}${range(o.net?.lo_pct, o.net?.hi_pct)}</td>`
      + `<td>${esc(h.net?.driver === 'outcome' ? 'the counter' : h.net?.driver === 'usage' ? (o.report_only ? 'total usage (counter report-only: estimated unit)' : 'total usage') : '-')}</td></tr>`);
  }
  return rows;
}

function savingText(f) {
  const s = f.saving;
  if (!s || s.method === 'none') return `<span class="dim">${s ? esc(s.metric) : '-'}</span>`;
  if (s.method === 'holdout' && !f.holdout?.mature) return `<span class="dim">${esc(s.metric)}: ${f.holdout?.status === 'cant-tell' ? 'the held-out sessions so far cannot show it' : 'waiting for held-out sessions'}</span>`;
  if (s.share_pct == null) return `<span class="dim">${esc(s.metric)}</span>`;
  return `${p2(s.share_pct)}${range(s.lo_pct, s.hi_pct)}`;
}

function methodText(f) {
  const parts = [];
  if (f.saving && f.saving.method !== 'none') parts.push(METHOD_WORDS[f.saving.method] || f.saving.method);
  if (f.benefit) parts.push(f.benefit.activity ? 'activity count' : METHOD_WORDS.observed);
  return esc(parts.join(' + ') || METHOD_WORDS.none);
}

export function renderHtml(ledger) {
  const w = ledger.window; const t = ledger.totals;
  const counts = {};
  for (const f of ledger.features) counts[f.status] = (counts[f.status] || 0) + 1;
  const cands = ledger.features.filter((f) => f.deprecation?.candidate);
  const out = [];
  out.push(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Feature ledger ${esc(w.since.slice(0, 10))} to ${esc(w.until.slice(0, 10))}</title><style>${CSS}</style></head><body>`);
  out.push(`<h1>Feature ledger</h1><p class="dim">${esc(w.since.slice(0, 10))} to ${esc(w.until.slice(0, 10))} (${esc(w.days)} days). Report only: nothing is switched off by this page. All figures are percent of usage.</p>`);
  if (t.incomplete) out.push(`<p><strong>Incomplete:</strong> ${esc(t.unread_files)} file(s) could not be read, so these figures leave them out${t.unread_note ? ` (${esc(t.unread_note)})` : ''}. This ledger is not used as earlier history.</p>`);

  out.push('<div class="cards">');
  out.push(`<div class="card"><b>${p2(t.feature_cost_pct)}</b>total feature cost</div>`);
  out.push(`<div class="card"><b>${esc(cands.length)}</b>deprecation candidate(s)</div>`);
  for (const k of ['proven', 'unproven', 'cant-tell', 'negative', 'no-metric']) out.push(`<div class="card"><b class="${k}">${esc(counts[k] || 0)}</b>${esc(STATUS_WORDS[k])}</div>`);
  out.push('</div>');
  if (cands.length) {
    out.push('<h2>Deprecation candidates</h2><ul>');
    for (const f of cands) out.push(`<li class="cand">${esc(f.id)} <span class="dim" style="font-weight:400">${esc(f.deprecation.reason)}</span></li>`);
    out.push('</ul>');
  } else out.push('<p>No deprecation candidates.</p>');
  // a trial that can't tell but sees a difference far outside chance: nothing is marked, but someone must look
  const looks = ledger.features.filter((f) => f.needs_look);
  if (looks.length) {
    out.push('<h2>Needs a look</h2><ul>');
    for (const f of looks) out.push(`<li class="cand">${esc(f.id)} <span class="dim" style="font-weight:400">${esc(f.needs_look)}</span></li>`);
    out.push('</ul>');
  }

  out.push('<h2>Per feature</h2><div class="wrap"><table><thead><tr><th>Feature</th><th>Cost</th><th>Saving (90% range)</th><th>Benefit</th><th>Net</th><th>Status</th><th>How measured</th></tr></thead><tbody>');
  for (const f of ledger.features) {
    out.push(`<tr><td>${esc(f.id)}${f.deprecation.candidate ? ' <span class="cand">candidate</span>' : ''}${f.proposed ? ` <span class="warn small">${esc(proposedWords(f.proposed))}</span>` : ''}</td><td class="n">${p2(f.cost.share_pct)}</td><td>${savingText(f)}</td><td>${benefitText(f)}</td>`
      + `<td class="n">${f.net ? `${p2(f.net.share_pct)}${range(f.net.lo_pct, f.net.hi_pct)}` : '-'}</td><td class="${esc(f.status)}">${esc(STATUS_WORDS[f.status] || f.status)}<div class="dim small">${esc(f.status_reason)}</div>${f.needs_look ? '<div class="cand small">Needs a look</div>' : ''}</td><td>${methodText(f)}</td></tr>`);
  }
  out.push('</tbody></table></div>');

  out.push('<h2>Per project</h2><div class="wrap"><table><thead><tr><th>Project</th><th>Share of usage</th><th>Feature cost in it</th><th>Top 3 features</th></tr></thead><tbody>');
  for (const p of ledger.projects) {
    const top = Object.entries(p.features).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${esc(k)} ${p2(v)}`).join('; ') || '-';
    out.push(`<tr><td>${esc(p.project)}</td><td class="n">${p2(p.usage_share_pct)}</td><td class="n">${p2(p.feature_cost_pct_of_project)}</td><td>${top}</td></tr>`);
  }
  out.push('</tbody></table></div>');

  const holds = ledger.features.filter((f) => f.holdout);
  if (holds.length) {
    out.push('<h2>Held-out sessions</h2><p class="dim small">A few sessions run with one feature off. Net is what the feature saves per session, usage with it off minus on.</p><div class="wrap"><table><thead><tr><th>Feature</th><th>Held out</th><th>Normal</th><th>Net (90% range)</th><th>Result</th><th>Safety check</th></tr></thead><tbody>');
    for (const { holdout: top } of holds) for (const h of top.pairs || [top]) {
      const g = h.guardrail; const r = (x) => (x == null ? '-' : x.toFixed(2));
      out.push(`<tr><td>${esc(h.feature)}${h.pair ? ` <span class="dim small">${esc(h.pair)}${h.pair === top.pair && (top.pairs || []).length > 1 ? ', sets status' : ''}</span>` : ''}</td><td class="n">${esc(h.paired?.treated ?? h.treated_n)} of ${esc(h.needed)} needed</td><td class="n">${esc(h.paired?.control ?? h.control_n)} of ${esc(h.needed)} needed</td><td>${p2(h.net.share_pct)}${range(h.net.lo_pct, h.net.hi_pct)}</td>`
        + `<td>${esc(STATUS_WORDS[h.status] || h.status)}<div class="dim small">${esc(h.reason)}</div></td><td>${esc(g.metric)}: held out ${r(g.treated)}, normal ${r(g.control)} <span class="dim">(report only)</span></td></tr>`);
    }
    out.push('</tbody></table></div>');
  }

  const oRows = outcomeRows(holds);
  if (oRows.length) {
    out.push('<h2>Held-out outcome counters</h2><p class="dim small">The counter a feature is meant to move, compared between held-out and normal sessions. Held out minus normal: a negative number means the feature lowers the counter. Saving and net are percent of usage; the last column says which comparison sets the status.</p><div class="wrap"><table><thead><tr><th>Feature</th><th>Counter</th><th>Held out</th><th>Normal</th><th>Difference</th><th>Saving (90% range)</th><th>Cost</th><th>Net (90% range)</th><th>Status set by</th></tr></thead><tbody>');
    out.push(...oRows);
    out.push('</tbody></table></div>');
  }
  const al = ledger.features.filter((f) => f.allowance);
  if (al.length) {
    out.push('<h2>Plan allowance</h2><p class="dim small">Workers given a budget, counted at their last allowance row. The option cannot be held out, so this is a count beside the feature, not a saving.</p><div class="wrap"><table><thead><tr><th>Feature</th><th>Workers</th><th>Over budget</th><th>Share over budget</th><th>Notice at 80%</th><th>Notice at 100%</th></tr></thead><tbody>');
    for (const f of al) { const a = f.allowance; out.push(`<tr><td>${esc(f.id)}</td><td class="n">${esc(a.workers)}</td><td class="n">${esc(a.overruns)}</td><td class="n">${rate(a.overrun_rate)}</td><td class="n">${esc(a.notice_80)}</td><td class="n">${esc(a.notice_100)}</td></tr>`); }
    out.push('</tbody></table></div>');
  }
  const proposals = ledger.features.filter((f) => f.proposed);
  if (proposals.length) {
    out.push('<h2>Proposed changes</h2><p class="dim small">The maintainer\'s proposals after the metric review. Nothing is removed until the maintainer decides.</p><ul>');
    for (const f of proposals) out.push(`<li>${esc(f.id)}: ${esc(proposedWords(f.proposed))} <span class="dim">(${esc(STATUS_WORDS[f.status] || f.status)})</span></li>`);
    out.push('</ul>');
  }
  if (ledger.apiBudget || ledger.projectTierGuardrail) {
    const a = ledger.apiBudget; const g = ledger.projectTierGuardrail;
    out.push('<h2>Beside the features</h2><div class="cards">');
    if (a) out.push(`<div class="card"><b>$${esc(num(a.usd))}</b>API review dollars (${esc(a.reviews)} review(s)); dollars, not usage</div>`);
    if (g) out.push(`<div class="card"><b class="${g.high_risk_unreviewed > 0 ? 'negative' : 'proven'}">${esc(g.high_risk_unreviewed)}</b>high-risk landings without a review (must be 0)</div>`);
    out.push('</div>');
  }

  out.push(`<h2>Unattributed</h2><p>Injected text no feature owns: ${p2(t.unattributed_pct)} of usage (${esc(t.unattributed_injections)} injection(s)). Sessions covered: ${esc(t.sessions)}.</p>`);
  out.push('<h2>Words used</h2><dl><dt>Cost</dt><dd>Usage spent on text a feature adds to a prompt, plus turns spent after a block.</dd>'
    + '<dt>Saving</dt><dd>Usage the feature avoids. A priced estimate counts events and prices them; a held-out comparison measures sessions with the feature off.</dd>'
    + '<dt>Benefit</dt><dd>For a safety feature, a count of incidents prevented, such as blocked actions. Never turned into usage.</dd>'
    + '<dt>Activity</dt><dd>How often a token feature fired (a block, a handoff notice). Shown for context; it never proves the feature.</dd>'
    + '<dt>Net</dt><dd>Saving minus cost. The range is 90% likely to hold the true value.</dd>'
    + '<dt>Candidate</dt><dd>Not proven for 3 periods in a row, or costing more than it saves for 2. Periods are 28 days.</dd></dl>');
  out.push(`<p class="dim small">Generated ${esc(ledger.generated_at)}.</p></body></html>`);
  return out.join('\n');
}
