// Weekly feature ledger run (0.34.0, ADR 0010). The scout has no weekly cadence of its own, so the run is a 7-day freshness check:
// when the newest ledger-*.json under <state>/ledger is older than 7 days (or none exists), the scout starts
// scripts/weekly-ledger-run.mjs as a detached, hidden background process through the resource queue and never waits for it. That process
// writes the knowledge repeat list (scripts/lib/knowledge-repeats.mjs, no model call) and then runs scripts/feature-ledger.mjs --html.
// At most one attempt per 6 hours. The scout then reports the deprecation candidates of the newest ledger as a signal.
// AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH (the suite sets it) forbids the launch; the plugin option feature_ledger (default true) switches it off.
// The queue run waits at most 3600 s for the box, so a busy box never stacks up ledger runs.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir, opt } from '../../hooks/lib/context.mjs';
import { REGISTRY } from './feature-registry.mjs';

export const LEDGER_FRESH_MS = 7 * 864e5;
export const LEDGER_RETRY_MS = 6 * 36e5;
const here = dirname(fileURLToPath(import.meta.url));

export const ledgerDir = () => join(stateDir(), 'ledger');

// Newest ledger-*.json: { file, mtimeMs } or null.
export function newestLedger(dir = ledgerDir()) {
  let best = null;
  try {
    for (const f of readdirSync(dir)) {
      if (!/^ledger-.*\.json$/.test(f)) continue;
      const m = statSync(join(dir, f)).mtimeMs;
      if (!best || m > best.mtimeMs) best = { file: join(dir, f), mtimeMs: m };
    }
  } catch { /* none yet */ }
  return best;
}

export function ledgerDue(nowT, dir = ledgerDir()) {
  const n = newestLedger(dir);
  if (n && nowT - n.mtimeMs < LEDGER_FRESH_MS) return false;
  try { if (nowT - JSON.parse(readFileSync(join(dir, 'weekly-attempt.json'), 'utf8')).at < LEDGER_RETRY_MS) return false; } catch { /* no attempt yet */ }
  return true;
}

export function launchLedger({ nowT = Date.now(), spawnFn = spawn, dir = ledgerDir(), enabled = null } = {}) {
  if (process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH || process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH) return { launched: false, reason: 'disabled-by-env' };
  if (!(enabled ?? opt('feature_ledger', true))) return { launched: false, reason: 'option-off' }; // plugin option feature_ledger, read before the due check
  if (!ledgerDue(nowT, dir)) return { launched: false, reason: 'fresh' };
  try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'weekly-attempt.json'), JSON.stringify({ at: nowT })); } catch { return { launched: false, reason: 'state-unwritable' }; }
  try {
    const child = spawnFn(process.execPath, [join(here, '..', 'resource-queue.mjs'), 'run', '--resource', 'box:4', '--max-wait', '3600', '--label', 'feature-ledger-weekly', '--',
      process.execPath, join(here, '..', 'weekly-ledger-run.mjs'), '--html'], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
    if (child && typeof child.unref === 'function') child.unref();
    return { launched: true };
  } catch { return { launched: false, reason: 'spawn-failed' }; }
}

// The scout signal text for the newest ledger, or null (none, unreadable, or no candidate). Only features the registry still has count:
// a ledger written before a feature was removed (0.36.18) still lists it, and a removed feature is no candidate for anything.
export function candidateSignal(dir = ledgerDir(), registry = REGISTRY) {
  const n = newestLedger(dir);
  if (!n) return null;
  let l; try { l = JSON.parse(readFileSync(n.file, 'utf8')); } catch { return null; }
  if (l.totals?.incomplete) return null; // candidates drawn from figures that left files out are not reported
  const c = (l.features || []).filter((f) => f.deprecation?.candidate && registry.some((e) => e.id === f.id));
  if (!c.length) return null;
  return `${c.length} feature(s) are deprecation candidates in the ledger ending ${String(l.window?.until || '').slice(0, 10)}: ${c.map((f) => `${f.id} (${f.deprecation.reason})`).join('; ')}. Report: ${n.file.replace(/\.json$/, '.html')}`;
}

// The background run has no output anyone sees (stdio 'ignore'), so a failed repeat list leaves a small note in the ledger folder: time and
// reason. The next good run removes it. Never throws: it must not stop the ledger.
export const REPEATS_FAILED_FILE = 'repeats-failed.json';
export function noteRepeatsFailure(dir, reason, now = Date.now()) {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, REPEATS_FAILED_FILE), JSON.stringify({ at: new Date(now).toISOString(), reason: String(reason ?? '').replace(/\s+/g, ' ').slice(0, 300) }));
  } catch { /* the note is advisory */ }
}
export function clearRepeatsFailure(dir) {
  try { rmSync(join(dir, REPEATS_FAILED_FILE), { force: true }); } catch { /* advisory */ }
}

// One plain sentence for the scout while the note exists, else null. A separate signal: the candidate signal text is not touched.
export function repeatsFailureSignal(dir = ledgerDir()) {
  let n; try { n = JSON.parse(readFileSync(join(dir, REPEATS_FAILED_FILE), 'utf8')); } catch { return null; }
  if (!n || typeof n.reason !== 'string') return null;
  return `The weekly list of repeated lessons could not be written on ${String(n.at || '').slice(0, 10)}: ${n.reason}. The feature ledger ran as usual; the next good weekly run clears this.`;
}

// A ledger built while files could not be read (totals.incomplete) leaves a note the same way: time, count and the one-line reason, until a
// complete default-window run removes it. Never throws.
export const LEDGER_INCOMPLETE_FILE = 'ledger-incomplete.json';
export function noteLedgerIncomplete(dir, note, count, now = Date.now()) {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LEDGER_INCOMPLETE_FILE), JSON.stringify({ at: new Date(now).toISOString(), files: Number(count) || 0, note: String(note ?? '').replace(/\s+/g, ' ').slice(0, 300) }));
  } catch { /* the note is advisory */ }
}
export function clearLedgerIncomplete(dir) {
  try { rmSync(join(dir, LEDGER_INCOMPLETE_FILE), { force: true }); } catch { /* advisory */ }
}
export function ledgerIncompleteSignal(dir = ledgerDir()) {
  let n; try { n = JSON.parse(readFileSync(join(dir, LEDGER_INCOMPLETE_FILE), 'utf8')); } catch { return null; }
  if (!n || typeof n.note !== 'string') return null;
  return `The feature ledger run on ${String(n.at || '').slice(0, 10)} could not read some files (${n.note || n.files}), so its figures are incomplete and it is kept out of the history. The next complete run clears this.`;
}
