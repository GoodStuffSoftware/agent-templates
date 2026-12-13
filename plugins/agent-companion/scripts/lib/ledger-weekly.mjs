// Weekly feature ledger run (0.34.0, ADR 0010). The scout has no weekly cadence of its own, so the run is a 7-day freshness check:
// when the newest ledger-*.json under <state>/ledger is older than 7 days (or none exists), the scout starts
// scripts/feature-ledger.mjs --html as a detached, hidden background process through the resource queue and never waits for it.
// At most one attempt per 6 hours. The scout then reports the deprecation candidates of the newest ledger as a signal.
// The same moment writes <dir>/repeats-<date>.json, the knowledge repeat list (scripts/lib/knowledge-repeats.mjs): no model call, nothing printed.
// AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH (the suite sets it) forbids the launch; the plugin option feature_ledger (default true) switches it off.
// The queue run waits at most 3600 s for the box, so a busy box never stacks up ledger runs.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir, opt } from '../../hooks/lib/context.mjs';
import { REGISTRY } from './feature-registry.mjs';
import { writeRepeats } from './knowledge-repeats.mjs';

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

export function launchLedger({ nowT = Date.now(), spawnFn = spawn, dir = ledgerDir(), enabled = null, repeatsFn = writeRepeats } = {}) {
  if (process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH || process.env.AGENT_COMPANION_LEDGER_NO_LAUNCH) return { launched: false, reason: 'disabled-by-env' };
  if (!(enabled ?? opt('feature_ledger', true))) return { launched: false, reason: 'option-off' }; // plugin option feature_ledger, read before the due check
  if (!ledgerDue(nowT, dir)) return { launched: false, reason: 'fresh' };
  try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'weekly-attempt.json'), JSON.stringify({ at: nowT })); } catch { return { launched: false, reason: 'state-unwritable' }; }
  // The same weekly moment: the repeat list of the lesson log (<dir>/repeats-<date>.json). A failure here never stops the ledger.
  try { repeatsFn({ dir, now: nowT }); } catch { /* the ledger run goes on */ }
  try {
    const child = spawnFn(process.execPath, [join(here, '..', 'resource-queue.mjs'), 'run', '--resource', 'box:4', '--max-wait', '3600', '--label', 'feature-ledger-weekly', '--',
      process.execPath, join(here, '..', 'feature-ledger.mjs'), '--html'], { detached: true, stdio: 'ignore', windowsHide: true, env: process.env });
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
  const c = (l.features || []).filter((f) => f.deprecation?.candidate && registry.some((e) => e.id === f.id));
  if (!c.length) return null;
  return `${c.length} feature(s) are deprecation candidates in the ledger ending ${String(l.window?.until || '').slice(0, 10)}: ${c.map((f) => `${f.id} (${f.deprecation.reason})`).join('; ')}. Report: ${n.file.replace(/\.json$/, '.html')}`;
}
