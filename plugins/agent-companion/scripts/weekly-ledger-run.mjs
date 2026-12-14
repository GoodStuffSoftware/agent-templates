#!/usr/bin/env node
// The weekly background run (started by scripts/lib/ledger-weekly.mjs): first the knowledge repeat list, <state>/ledger/repeats-<date>.json,
// then the feature ledger with the arguments given here. A failure in the list never stops the ledger; it leaves a note in the ledger folder (repeats-failed.json) that the scout shows until a good run removes it. No model call, nothing printed.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerDir, noteRepeatsFailure, clearRepeatsFailure } from './lib/ledger-weekly.mjs';
import { writeRepeats } from './lib/knowledge-repeats.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const feature = (args) => spawnSync(process.execPath, [join(here, 'feature-ledger.mjs'), ...args], { stdio: 'inherit', windowsHide: true }).status ?? 1;

// -> the exit code of the ledger.
export function weeklyRun(args, { dir = ledgerDir(), now = Date.now(), repeatsFn = writeRepeats, ledgerFn = feature } = {}) {
  try { repeatsFn({ dir, now }); clearRepeatsFailure(dir); } catch (e) {
    process.stderr.write(`repeat list: ${e.message}\n`);
    noteRepeatsFailure(dir, e.message, now); // the run has no visible output: the scout reads this note
  }
  return ledgerFn(args);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(weeklyRun(process.argv.slice(2)));
