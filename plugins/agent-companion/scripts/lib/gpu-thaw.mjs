/**
 * The thaw pass: a graphics-card job whose wrapper died while its processes were paused must never stay frozen.
 *
 * The run command lists every process it has frozen in `lease-<id>.gpu` (`entries`, on disk before the first suspend). The sweep
 * keeps that file while it has entries (see gpuFileMustStay), the way it keeps `.tree`. This pass runs where the orphan pass runs,
 * also with the reaper off or in warn mode: for each file with entries whose lease is gone and whose wrapper is not running
 * (`pid` dead, or `at` older than GPU_STALE_MS) it resumes the entries and deletes the file.
 *
 *  - No file with entries: no process call at all.
 *  - Claim first: the file is renamed to `lease-<id>.gpu.claim-<pid>`, so of two passes at once only one resumes. A claim whose
 *    claimer is dead is claimed again.
 *  - Rows `resumed`, `gone`, `other_start` are done; anything else keeps the entries that are left in `lease-<id>.gpu` for the
 *    next pass. After 24 h the file is dropped with one log line naming the pids.
 *  - One log line when something was resumed. Never throws.
 *
 * Seams: `resume(entries) -> rows|null` (synchronous), `isAlive(pid)`, `now()`, `log(line)`, `readdir`.
 */
import { existsSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { GPU_STALE_MS, gpuEntries, readGpuRaw } from './gpu-side.mjs';
import { ensureHelper } from './win-proc.mjs';

export const THAW_GIVE_UP_MS = 24 * 3600_000;
const DONE = new Set(['resumed', 'gone', 'other_start']);
const FILE_RE = /^lease-([0-9a-f]+)\.gpu$/;
const CLAIM_RE = /^lease-([0-9a-f]+)\.gpu\.claim-(\d+)$/;

/** The real resume: one synchronous call of the native helper (it checks pid and start time on one handle). Rows or null. */
export function resumeSync(entries, { spawn = spawnSync, ensure = ensureHelper, platform = process.platform, timeoutMs = 15_000 } = {}) {
  try {
    if (platform !== 'win32' || !Array.isArray(entries) || !entries.length) return null;
    const exe = ensure({ platform });
    if (!exe) return null;
    const r = spawn(exe, ['resume', ...entries.map((e) => `${e.pid}:${Math.round(e.start)}`)], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) return null;
    const rows = JSON.parse(r.stdout);
    if (!Array.isArray(rows) || rows.length !== entries.length) return null;
    return rows.map((x, i) => ({ pid: entries[i].pid, result: typeof x?.r === 'string' ? x.r : 'failed' }));
  } catch { return null; }
}

function isPidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } }

/**
 * One pass over the folder. Returns {resumed: [{id, program, pids}], kept: [id], dropped: [id]}; never throws.
 */
export function thawPass({
  dir, now = Date.now, isAlive = isPidAlive, resume = resumeSync, log = () => {}, readdir = readdirSync, selfPid = process.pid,
} = {}) {
  const out = { resumed: [], kept: [], dropped: [] };
  try {
    let names = [];
    try { names = readdir(dir); } catch { return out; }
    const todo = [];
    for (const n of names) {
      let m = FILE_RE.exec(n);
      if (m) { todo.push({ id: m[1], name: n, claimer: 0 }); continue; }
      m = CLAIM_RE.exec(n);
      if (m) todo.push({ id: m[1], name: n, claimer: Number(m[2]) });
    }
    for (const t of todo) {
      try { one(t); } catch { /* one broken file never stops the pass */ }
    }
  } catch { /* best effort */ }
  return out;

  function one({ id, name, claimer }) {
    const file = join(dir, name);
    const t0 = now();
    if (claimer && claimer !== selfPid && isAlive(claimer)) return; // someone is on it
    const pre = readGpuRaw(file);
    if (!pre) { // unreadable: nothing to resume; the sweep drops it after a day
      return;
    }
    if (!gpuEntries(pre).length) return; // nothing frozen: no process call
    if (existsSync(join(dir, `lease-${id}.json`))) return; // the lease is there: its wrapper handles it
    const at = Number.isFinite(Number(pre.at)) ? Number(pre.at) : fileTime(file, t0);
    const pid = Number(pre.pid);
    const wrapperGone = Number.isInteger(pid) && pid > 0 && pid !== selfPid && !isAlive(pid);
    if (!wrapperGone && t0 - at <= GPU_STALE_MS) return; // a running wrapper writes at least every 60 s
    // Claim: of several passes only one rename succeeds.
    const mine = join(dir, `lease-${id}.gpu.claim-${selfPid}`);
    if (file !== mine) { try { renameSync(file, mine); } catch { return; } }
    const claimed = readGpuRaw(mine);
    const entries = gpuEntries(claimed);
    if (!claimed || !entries.length) { try { unlinkSync(mine); } catch { /* gone */ } return; }
    let rows = null;
    try { rows = resume(entries); } catch { rows = null; }
    const done = new Set();
    if (Array.isArray(rows)) for (const r of rows) if (r && DONE.has(r.result)) done.add(Number(r.pid));
    const left = entries.filter((e) => !done.has(e.pid));
    const freed = entries.filter((e) => done.has(e.pid));
    if (freed.length) {
      out.resumed.push({ id, program: claimed.program ?? null, pids: freed.map((e) => e.pid) });
      log(`resource-queue: resumed ${freed.length} frozen process${freed.length === 1 ? '' : 'es'} of the graphics-card job ${id}${claimed.program ? ` (paused for ${String(claimed.program).slice(0, 60)})` : ''}; its wrapper had ended while it was paused`);
    }
    if (!left.length) { try { unlinkSync(mine); } catch { /* gone */ } return; }
    if (now() - at > THAW_GIVE_UP_MS) {
      log(`resource-queue: gave up resuming process${left.length === 1 ? '' : 'es'} ${left.map((e) => e.pid).join(', ')} of the graphics-card job ${id} after 24 h; the side file is dropped`);
      out.dropped.push(id);
      try { unlinkSync(mine); } catch { /* gone */ }
      return;
    }
    // Put the rest back for the next pass: written aside, then moved over the file.
    try {
      const tmp = `${join(dir, `lease-${id}.gpu`)}.${selfPid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...claimed, entries: left }));
      renameSync(tmp, join(dir, `lease-${id}.gpu`));
      unlinkSync(mine);
      out.kept.push(id);
    } catch { /* the claim stays; a later pass picks it up once this process is gone */ }
  }
}

function fileTime(file, fallback) { try { return statSync(file).mtimeMs; } catch { return fallback; } }
