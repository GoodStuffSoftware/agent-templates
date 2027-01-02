#!/usr/bin/env node
// Feature ledger CLI (0.34.0, ADR 0010): what each feature costs and what it saves or prevents, over a window.
// Report-only: nothing is switched off by this script.
//   node scripts/feature-ledger.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--project-prefix <p>] [--json] [--html [path]] [--out-dir <dir>]
// Default window: the 28 days ending now. Writes ledger-<until>.json under <state>/ledger/ (a run with --project-prefix or a custom --since/--until goes to <state>/ledger/adhoc/ instead);
// --html also writes one self-contained report (default <state>/ledger/ledger-<until>.html).
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { stateDir, telemetryDir, persistedHoldoutSettings } from '../hooks/lib/context.mjs';
import { renderHtml } from './lib/feature-ledger-html.mjs';
import { budgetDir } from './ci-budget.mjs';
import { scanTranscripts, collectTelemetry, priorHistory, buildLedger, writeLedger } from './lib/feature-ledger-lib.mjs';
import { unreadNote } from './lib/read-lines.mjs';
import { noteLedgerIncomplete, clearLedgerIncomplete } from './lib/ledger-weekly.mjs';

const DAY = 864e5;

export function parseArgs(argv, now = Date.now()) {
  const a = { json: false, html: null, projectPrefix: '', since: null, until: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') a.json = true;
    else if (k === '--html') a.html = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else if (k === '--since') a.since = argv[++i];
    else if (k === '--until') a.until = argv[++i];
    else if (k === '--project-prefix') a.projectPrefix = argv[++i] || '';
    else if (k === '--no-cache') a.noCache = true;
    else if (k === '--out-dir') { a.outDir = argv[++i]; if (!a.outDir) throw new Error('--out-dir needs a directory'); }
    else throw new Error(`unknown argument: ${k}`);
  }
  // a bare date is a whole UTC day: --until includes it
  const day = (s, end) => { const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s); if (!Number.isFinite(t)) throw new Error(`bad date: ${s}`); return end && /^\d{4}-\d{2}-\d{2}$/.test(s) ? t + DAY - 1 : t; };
  const until = a.until ? day(a.until, true) : now;
  const since = a.since ? day(a.since, false) : until - 28 * DAY;
  if (since >= until) throw new Error('--since must be before --until');
  return { ...a, since, until, custom: !!(a.since || a.until) };
}

// The hold-out settings "now", for the change dating: the saved configuration, and only for a window that ends at the present
// (a window that ended earlier says nothing about what was set since).
export const holdoutNowFor = (until, now) => (until >= now ? persistedHoldoutSettings() : null);

const f2 = (n) => (n == null ? '   -  ' : n.toFixed(2).padStart(6));

export function renderTable(ledger) {
  const out = [`Feature ledger ${ledger.window.since.slice(0, 10)} .. ${ledger.window.until.slice(0, 10)} (${ledger.window.days} days), report-only`,
    `Total feature cost ${ledger.totals.feature_cost_pct.toFixed(2)}% of usage; unattributed injections ${ledger.totals.unattributed_pct.toFixed(2)}%; sessions ${ledger.totals.sessions}`,
    ...(ledger.totals.incomplete ? [`INCOMPLETE: ${ledger.totals.unread_note || `${ledger.totals.unread_files} files not read`}; these figures leave them out and this ledger is not used as earlier history`] : []), '',
    'feature                 cost%  saving%  net%    status      deprecation'];
  for (const f of ledger.features) {
    out.push(`${f.id.padEnd(22)} ${f2(f.cost.share_pct)} ${f2(f.saving?.share_pct)}  ${f2(f.net?.share_pct)}  ${f.status.padEnd(10)}  ${f.deprecation.candidate ? `CANDIDATE: ${f.deprecation.reason}` : f.deprecation.reason}${f.proposed ? ` [proposed: ${f.proposed}]` : ''}`);
  }
  const ci = ledger.features.find((f) => f.id === 'code_index')?.outcome_reader?.use;
  if (ci) {
    const pc = (x) => (x == null ? '-' : `${(x * 100).toFixed(0)}%`);
    out.push('', `code_index use: ${ci.searches.searched ?? ci.searches.n} searches, ${pc(ci.searches.share_answered)} answered, ${pc(ci.repeat.rate)} followed by a repeat search (${ci.repeat.events} of ${ci.repeat.opportunities}), ${ci.searches.chars_returned} characters returned; ${ci.rewrites.rewritten} grep rewrites (${ci.rewrites.answered} answered, ${ci.rewrites.fell_back} fell back${ci.rewrites.unjoined ? `, ${ci.rewrites.unjoined} could not be joined` : ''}); saving: ${ci.saving}`);
  }
  const nh = ledger.features.find((f) => f.id === 'notice_hold');
  if (nh?.notice_hold) {
    const h = nh.notice_hold; const why = Object.entries(h.let_through).map(([k, v]) => `${k} ${v}`).join(', ');
    out.push('', `notice_hold: ${h.held} notices held; let through ${Object.values(h.let_through).reduce((a, b) => a + b, 0)}${why ? ` (${why})` : ''}; ${h.handed_over} texts handed over (${h.confirmed} confirmed); ${h.dropped} dropped or never confirmed; saving ${f2(nh.saving?.share_pct).trim()}% of usage (estimate: context not re-read at the cache-read price; the handed-over text is charged as a cost through its marker; counts measured)`);
  }
  const hs = ledger.features.filter((f) => f.holdout);
  if (hs.length) {
    out.push('', 'Holdout (treated = held out; net = what the feature saves per session, from usage with it off minus on)');
    for (const { holdout: top } of hs) for (const h of top.pairs || [top]) {
      const g = h.guardrail; const r = (x) => (x == null ? '-' : x.toFixed(2));
      out.push(`${(h.feature + (h.pair ? ` ${h.pair}` : '')).padEnd(22)} treated ${h.paired?.treated ?? h.treated_n}/${h.needed} control ${h.paired?.control ?? h.control_n}/${h.needed}  net ${f2(h.net.share_pct)}% [${f2(h.net.lo_pct)}, ${f2(h.net.hi_pct)}]  ${h.status}: ${h.reason}`,
        `${''.padEnd(22)} guardrail (report-only) ${g.metric}: held out ${r(g.treated)}, on ${r(g.control)}`);
    }
  }
  return out.join('\n');
}

async function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2), startedAt);
  const root = process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, 'projects') : join(homedir(), '.claude', 'projects');
  const dir = args.outDir ? resolve(args.outDir) : join(stateDir(), 'ledger'); // --out-dir: the ledger files, history and scan cache all live there
  const t0 = Date.now();
  const scan = await scanTranscripts({ root, since: args.since, until: args.until, projectPrefix: args.projectPrefix, cacheDir: args.noCache ? null : join(dir, 'scan-cache') });
  process.stderr.write(`feature-ledger: scanned ${scan.files} transcripts in ${((Date.now() - t0) / 1000).toFixed(1)}s (cache ${scan.cache.hits} hit, ${scan.cache.misses} miss)\n`);
  if (scan.unreadNote) process.stderr.write(`feature-ledger: ${scan.unreadNote}\n`);
  const telemetryUnread = [];
  const telemetry = await collectTelemetry(telemetryDir(), args.since, args.until, { grantsDir: budgetDir(), unread: telemetryUnread });
  if (telemetryUnread.length) process.stderr.write(`feature-ledger: telemetry ${unreadNote(telemetryUnread)}\n`);
  const adhoc = args.custom || !!args.projectPrefix; // a filtered or custom-window run never enters history
  const ledger = buildLedger({ scan, telemetry, since: args.since, until: args.until, history: adhoc ? {} : priorHistory(dir, args.since), projectPrefix: args.projectPrefix, windowKind: args.custom ? 'custom' : 'default', unread: telemetryUnread, holdoutNow: holdoutNowFor(args.until, startedAt) });
  const file = writeLedger(dir, ledger);
  if (!adhoc) { if (ledger.totals.incomplete) noteLedgerIncomplete(dir, ledger.totals.unread_note, ledger.totals.unread_files); else clearLedgerIncomplete(dir); } // the weekly run prints nothing anyone reads: the scout shows this note
  let htmlFile = null;
  if (args.html) {
    htmlFile = args.html === true ? file.replace(/\.json$/, '.html') : resolve(args.html);
    mkdirSync(dirname(htmlFile), { recursive: true });
    writeFileSync(htmlFile, renderHtml(ledger));
    process.stderr.write(`feature-ledger: html ${htmlFile}\n`);
  }
  if (args.json) process.stdout.write(`${JSON.stringify(ledger, null, 2)}\n`);
  else process.stdout.write(`${renderTable(ledger)}\n\nwritten: ${file}${htmlFile ? `\nhtml: ${htmlFile}` : ''}\n`);
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { process.stderr.write(`feature-ledger: ${e.message}\n`); process.exit(1); });
}
