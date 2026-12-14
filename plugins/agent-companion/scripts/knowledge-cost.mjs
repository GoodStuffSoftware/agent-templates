#!/usr/bin/env node
// knowledge-cost.mjs: what rule delivery costs per session (0.31.92, spec section H).
//
//   node knowledge-cost.mjs baseline [--since 14d] [--json]
//       Read-only. Measures today's rule delivery from the telemetry directory
//       and the Claude Code transcripts; writes knowledge-baseline.json to the
//       plugin's local state directory (never committed).
//   node knowledge-cost.mjs project --since <window> [--json]
//       Projects the new design's cost from telemetry/knowledge-fires.jsonl with
//       the same model and compares it with the baseline file when one exists.
//
// Options: --chars-per-token N (2.4)  --read-weight N (0.1)  --write-weight N (1.25)
//          --deny-cap N (3)  --root <transcripts dir>  --max-files N  --no-write
//
// The functions live in lib/knowledge-cost.mjs; `knowledge.mjs cost` calls them.

import { baseline, project, DEFAULTS } from './lib/knowledge-cost.mjs';
import { isMain } from './lib/is-main.mjs';

export function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2);
    if (['json', 'no-write'].includes(k)) { o[k] = true; continue; }
    o[k] = argv[++i];
  }
  return o;
}

export function cfgFrom(o) {
  const cfg = {};
  const n = (k, name) => { if (o[k] != null) { const v = Number(o[k]); if (!(v > 0)) throw new Error(`--${k} must be a positive number`); cfg[name] = v; } };
  n('chars-per-token', 'charsPerToken'); n('read-weight', 'readWeight'); n('write-weight', 'writeWeight'); n('deny-cap', 'denyCap');
  return cfg;
}

const fmt = (r) => `n=${r.sessions} median=${r.median} p90=${r.p90} total=${r.total}`;

export function render(r) {
  if (r.available === false) return `${r.kind}: ${r.reason}`;
  const L = [`${r.kind} (window ${r.window.since}, units = base-input token equivalents)`];
  L.push(`lead sessions   ${fmt(r.lead)}  turns_median=${r.lead.turns_median} ctx_median=${r.lead.ctx_median}`);
  L.push(`worker sessions ${fmt(r.worker)}  turns_median=${r.worker.turns_median} ctx_median=${r.worker.ctx_median}`);
  L.push(`deny turns ${r.deny_turns} (${r.deny_units} units); window total ${r.window_total_units}; weekly total ${r.weekly_total_units}`);
  for (const [ch, c] of Object.entries(r.channels)) L.push(`  ${ch}: ${c.n} injections, ${c.chars} chars, ${c.units} units`);
  if (r.vs_baseline) L.push(`vs baseline: at_or_below=${r.vs_baseline.at_or_below}`);
  if (r.top_records?.length) L.push(`dearest records: ${r.top_records.map((t) => `${t.id} (${t.total_units} units, ${t.denies} denies)`).join(', ')}`);
  if (r.inject_instead?.length) L.push(`deny costs more than carrying (switched to injection): ${r.inject_instead.map((t) => `${t.id} (deny ${t.deny_units} > carry ${t.carry_units})`).join(', ')}`);
  if (r.unread_note) L.push(`NOTE: ${r.unread_note}; the figures above leave out what they held`);
  return L.join('\n');
}

export async function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  const cfg = cfgFrom(o);
  let r;
  if (cmd === 'baseline') r = await baseline({ since: o.since || '14d', root: o.root, cfg, write: !o['no-write'], maxFiles: o['max-files'] ? Number(o['max-files']) : undefined });
  else if (cmd === 'project') {
    if (!o.since) throw new Error('project needs --since <window>');
    r = await project({ since: o.since, root: o.root, cfg });
  } else throw new Error(`usage: knowledge-cost.mjs baseline [--since 14d] | project --since <window>  (defaults: ${JSON.stringify(DEFAULTS)})`);
  process.stdout.write(`${o.json ? JSON.stringify(r, null, 2) : render(r)}\n`);
  return r;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { process.stderr.write(`knowledge-cost: ${e.message}\n`); process.exit(1); });
}
