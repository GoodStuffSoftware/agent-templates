// Per-lease temp folder for the resource queue. A `run` lease gives its command a private temp folder
// (<base>/ac-lease-<lease id>) through TEMP, TMP and TMPDIR, and the queue removes it when the lease ends.
// The operator points the base at a folder their antivirus already excludes. Spec: docs/resource-queue.md,
// "Per-lease temp folder". Pure helpers plus small fs steps; every fs step is best effort and never throws.
// The same pattern as Bazel's TEST_TMPDIR and the CI runners' RUNNER_TEMP: one scratch folder per job, deleted after it.

import { mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, lstatSync, existsSync, unlinkSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';

export const LEASE_TMP_PREFIX = 'ac-lease-';
export const LEASE_TMP_ENV = 'AC_LEASE_TMP';
export const TMP_VARS = ['TEMP', 'TMP', 'TMPDIR'];
export const DEFAULT_STALE_HOURS = 24;
export const SWEEP_EVERY_MS = 3_600_000; // machine-wide: at most one stale sweep an hour
export const SWEEP_STAMP = 'leasetmp-sweep.stamp';
const OFF = new Set(['off', '0', 'false', 'no', 'none']);

/** Sidecar in the ledger dir naming a live lease's temp folder (read by status). */
export const tmpNoteFile = (dir, id) => join(dir, `lease-${id}.tmpdir`);

/**
 * Settings from the plugin options (`lease_tmp_dir`, `lease_tmp_stale_hours`); `get` is opt() or a test double.
 * dir: "" = os.tmpdir(); "off" (also 0, false, no, none) = leave TEMP alone. Returns {on, base, staleMs}.
 */
export function leaseTmpSettings(get, { tmp = tmpdir } = {}) {
  let raw = ''; let hours = DEFAULT_STALE_HOURS;
  try { raw = String(get('lease_tmp_dir', '') ?? '').trim(); } catch { raw = ''; }
  try { hours = Number(get('lease_tmp_stale_hours', DEFAULT_STALE_HOURS)); } catch { hours = DEFAULT_STALE_HOURS; }
  if (!(hours > 0) || !Number.isFinite(hours)) hours = DEFAULT_STALE_HOURS;
  if (OFF.has(raw.toLowerCase())) return { on: false, base: '', staleMs: hours * 3_600_000 };
  let base = raw;
  if (!base) { try { base = tmp(); } catch { base = ''; } }
  // Only an absolute path counts: a relative or unexpanded value (".", "~/x", "%TEMP%\x") would put the folders in the
  // run's working directory. Such a value turns the feature off for the run, with a reason for one log line.
  if (base && !isAbsolute(base)) return { on: false, base: '', staleMs: hours * 3_600_000, reason: `lease_tmp_dir must be an absolute path (got "${base}"); the run keeps its normal temp folder.` };
  return { on: Boolean(base), base: base ? resolve(base) : '', staleMs: hours * 3_600_000 };
}

export const leaseTmpPath = (base, id) => join(base, `${LEASE_TMP_PREFIX}${id}`);

/**
 * Create <base>/ac-lease-<id> and prove it is writable. Returns the path, or null after one `log` line: the run then
 * goes on with its normal temp folder. Never throws.
 */
export function prepareLeaseTmp({ base, id, log = () => {} }) {
  const dir = leaseTmpPath(base, id);
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, '.ac-probe');
    writeFileSync(probe, '');
    unlinkSync(probe);
    return dir;
  } catch (e) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* nothing to undo */ }
    try { log(`resource-queue: the lease temp base ${base} is not usable (${e.code || e.message}); the command keeps its normal temp folder.`); } catch { /* best effort */ }
    return null;
  }
}

/** A copy of env with TEMP, TMP, TMPDIR and AC_LEASE_TMP set to dir, one key each (any other casing of those names is dropped first). */
export function applyLeaseTmpEnv(env, dir) {
  const want = new Set([...TMP_VARS, LEASE_TMP_ENV].map((k) => k.toUpperCase()));
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!want.has(k.toUpperCase())) out[k] = v;
  for (const k of TMP_VARS) out[k] = dir;
  out[LEASE_TMP_ENV] = dir;
  return out;
}

/**
 * Is any process that belonged to the lease still running? `table` is a fresh process table (null/unreadable counts as
 * alive: the safe answer). `jobPids`: the Job Object's live members (Windows); `tree`: the recorded tree (pid + creation
 * time). `selfPids` (the wrapper and its helper) never count.
 */
export function leaseProcsAlive({ table, jobPids = null, tree = null, selfPids = [] }) {
  if (!Array.isArray(table)) return true;
  const self = new Set(selfPids);
  const byPid = new Map(table.map((r) => [r.pid, r]));
  for (const pid of jobPids ?? []) if (!self.has(pid) && byPid.has(pid)) return true;
  for (const p of tree?.procs ?? []) {
    if (self.has(p.pid) || p.pid === tree?.root?.pid) continue;
    const r = byPid.get(p.pid);
    if (r && (p.creationTime == null || r.creationTime == null || r.creationTime === p.creationTime)) return true;
  }
  return false;
}

/** Remove a lease temp folder. A locked file (Windows) or any other failure leaves it and returns false; never throws. */
export function removeLeaseTmp(dir, rm = rmSync) {
  try {
    if (!existsSync(dir)) return true;
    rm(dir, { recursive: true, force: true });
    return !existsSync(dir);
  } catch { return false; }
}

/**
 * The stale sweep. Removes <base>/ac-lease-<12 hex> folders (and nothing else in base) that are older than staleMs, whose
 * lease file is gone and whose recorded tree is gone (no recorded process is left to use it). Rate limit: a stamp file in
 * the ledger dir, at most once per `everyMs`; the stamp is written before the scan so a concurrent wrapper skips. Also drops
 * orphaned `lease-<id>.tmpdir` notes. Returns {ran, removed: [names], kept: number}. Never throws.
 */
export function sweepStaleLeaseTmp({ base, ledgerDir, staleMs, now = Date.now(), everyMs = SWEEP_EVERY_MS, skip = [], rm = rmSync }) {
  const res = { ran: false, removed: [], kept: 0 };
  try {
    if (!base || !ledgerDir) return res;
    const stamp = join(ledgerDir, SWEEP_STAMP);
    let last = 0;
    try { last = Number(readFileSync(stamp, 'utf8')) || 0; } catch { last = 0; }
    if (last > 0 && now >= last && now - last < everyMs) return res;
    try { writeFileSync(stamp, String(now)); } catch { return res; }
    res.ran = true;
    const live = (id) => existsSync(join(ledgerDir, `lease-${id}.json`)) || existsSync(join(ledgerDir, `lease-${id}.tree`)) || skip.includes(id);
    let ledgerNames = [];
    try { ledgerNames = readdirSync(ledgerDir); } catch { /* no ledger listing */ }
    for (const n of ledgerNames) {
      const m = /^lease-([0-9a-f]{12})\.tmpdir$/.exec(n);
      if (m && !live(m[1])) { try { unlinkSync(join(ledgerDir, n)); } catch { /* best effort */ } }
    }
    let names = [];
    try { names = readdirSync(base); } catch { return res; }
    for (const n of names) {
      const m = /^ac-lease-([0-9a-f]{12})$/.exec(n);
      if (!m) continue;
      const full = join(base, n);
      try {
        const st = lstatSync(full);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (live(m[1]) || !(now - st.mtimeMs > staleMs)) { res.kept += 1; continue; }
        rm(full, { recursive: true, force: true });
        if (existsSync(full)) res.kept += 1; else res.removed.push(n);
      } catch { res.kept += 1; }
    }
  } catch { /* best effort */ }
  return res;
}
