#!/usr/bin/env node
// oss-watch.mjs: the npm library watch the daily scout runs, by hand.
//
//   node oss-watch.mjs run [--json] [--force]   check the registry now (once a day unless --force); prints the new flags
//   node oss-watch.mjs list [--json]            every flag not yet acknowledged
//   node oss-watch.mjs ack <pkg> adopt|evaluate|ignore   record what you decided (adopt and evaluate also keep the package on the watchlist)
//
// Config: config/oss-watch.json (the maintainer's defaults) merged with <state root>/config/oss-watch.json.
// State: <state root>/state/oss-watch.json. Metric rows: <state root>/telemetry/oss-watch.jsonl.
// Network: GETs to registry.npmjs.org only. Exit codes: 0 ok (also unreachable), 2 bad usage.

import { runOssWatch, readState, pendingEvents, flagLine, flagReport, ack, DECISIONS, statePath } from './lib/oss-watch.mjs';

const args = process.argv.slice(2);
const cmd = args[0];
const json = args.includes('--json');
const out = (s) => process.stdout.write(`${s}\n`);

if (cmd === 'run') {
  let r;
  if (process.env.AGENT_COMPANION_OSS_WATCH_NO_NET) r = { status: 'unreachable', events: [], reason: 'network disabled' };
  else r = await runOssWatch({ force: args.includes('--force'), report: 'manual' }); // a manual run writes no telemetry; the scout reports what it finds later
  if (json) out(JSON.stringify(r));
  else if (r.status === 'unreachable') out(`[oss-watch] npm registry unreachable (${r.reason}); nothing checked`);
  else if (r.status === 'skipped') out('[oss-watch] already checked in the last 24 hours (use --force to check again)');
  else out(r.events.length ? flagReport(r.events, { maxLines: r.events.length }).text : '[oss-watch] no new releases, deprecations or packages');
} else if (cmd === 'list') {
  const pending = pendingEvents(readState());
  if (json) out(JSON.stringify(pending));
  else out(pending.length ? pending.map(flagLine).join('\n') : '[oss-watch] no open flags');
} else if (cmd === 'ack') {
  const [pkg, decision] = [args[1], args[2]];
  if (!pkg || !DECISIONS.includes(decision)) { process.stderr.write(`usage: oss-watch.mjs ack <pkg> ${DECISIONS.join('|')}\n`); process.exit(2); }
  try { ack(pkg, decision); } catch (e) { process.stderr.write(`[oss-watch] ${e.message}\n`); process.exit(2); }
  out(`[oss-watch] ${pkg}: ${decision}`);
} else {
  process.stderr.write(`usage: oss-watch.mjs run [--json] [--force] | list [--json] | ack <pkg> ${DECISIONS.join('|')}\nstate: ${statePath()}\n`);
  process.exit(2);
}
