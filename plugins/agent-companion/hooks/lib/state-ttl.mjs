// Expiry for the small per-agent state files under state/ (long-runs, step-budget, allowance): one TTL, one sweep, one read rule.
//
// 0.36.12: a file past the TTL counts as absent, whether or not the sweep has reached it yet. The sweep itself no longer runs on the hook
// path (a detached child does it, hourly: hooks/lib/subagent-context-prune-run.mjs), so a reader must not depend on it for its answer.
// The read-side check is one stat of the one file the reader already names; nothing here scales with the number of files in a directory.
import { statSync, rmSync, readdirSync, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { join } from 'node:path';

export const STATE_TTL_MS = 7 * 86400000;

// Delete the file when it is past the TTL (so an append or an exclusive create starts clean). Absent or fresh: nothing happens.
export function dropIfExpired(file, now = Date.now()) {
  try { if (now - statSync(file).mtimeMs > STATE_TTL_MS) rmSync(file, { force: true }); } catch { /* absent or best effort */ }
}

// The size of the file, 0 when it is absent or past the TTL.
export function freshSize(file, now = Date.now()) {
  try {
    const st = statSync(file);
    return now - st.mtimeMs > STATE_TTL_MS ? 0 : st.size;
  } catch { return 0; }
}

// true when the file exists and is within the TTL.
export function freshExists(file, now = Date.now()) {
  try { return now - statSync(file).mtimeMs <= STATE_TTL_MS; } catch { return false; }
}

// readFileSync(file, 'utf8') that also refuses an expired file: it throws like a missing one, so the caller's existing catch applies.
// One open and one fstat on the same descriptor, so the check adds no path lookup.
export function readFreshText(file, now = Date.now()) {
  const fd = openSync(file, 'r');
  try {
    if (now - fstatSync(fd).mtimeMs > STATE_TTL_MS) throw Object.assign(new Error(`expired state file: ${file}`), { code: 'ENOENT' });
    return readFileSync(fd, 'utf8');
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

// The sweep: every entry of ONE directory past the TTL. The caller resolves `dir` once, as a plain path; this never creates anything and
// never looks the directory up again per entry.
export function sweepDir(dir, { now = Date.now(), recursive = false } = {}) {
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    const f = join(dir, n);
    try { if (now - statSync(f).mtimeMs > STATE_TTL_MS) rmSync(f, { recursive, force: true }); } catch { /* best effort */ }
  }
}
