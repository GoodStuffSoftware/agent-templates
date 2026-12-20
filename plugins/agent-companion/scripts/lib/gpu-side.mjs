/**
 * The side file `lease-<id>.gpu` as the ledger reads it (the run command writes it; see lib/gpu-run.mjs).
 *
 *   {v:1, at, pid, phase:'running'|'paused', program, text, pausedSince, pausedMs, memMb, peakMb, undeclared, entries:[{pid,start}]}
 *
 * `pausedMs` is the paused time as of `at`, the pause that is running then included. A file older than STALE_MS says nothing
 * about "now": it counts as not paused, with pausedMs as last written. A missing, broken or odd file never throws: it means
 * "no pause". Also here: "time running = held - paused", the one figure every time limit and estimate of the ledger uses.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FUTURE_SKEW_MS } from './gpu-card.mjs';

export const GPU_STALE_MS = 5 * 60_000; // a running controller writes at least every 60 s
export const gpuSideFile = (dir, id) => join(dir, `lease-${id}.gpu`);

const fin = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);

/** The parsed side file, or null (missing, unreadable, not a JSON object). */
export function readGpuRaw(file, readFile = readFileSync) {
  try {
    const d = JSON.parse(readFile(file, 'utf8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch { return null; }
}

/** The valid entries of a side file: [{pid, start}] with a whole pid and a numeric start. Anything else is left out. */
export function gpuEntries(raw) {
  if (!raw || !Array.isArray(raw.entries)) return [];
  const out = [];
  for (const e of raw.entries) {
    const pid = Number(e?.pid); const start = Number(e?.start);
    if (Number.isInteger(pid) && pid > 0 && Number.isFinite(start)) out.push({ pid, start });
  }
  return out;
}

/**
 * What the ledger shows of a side file at `now`: {phase, program, pausedMs, pausedSince, memMb} or null (no readable file).
 * `phase` is 'paused' only for a fresh file that says paused. `pausedMs` is the total up to now.
 */
export function gpuView(raw, now) {
  if (!raw) return null;
  const at = fin(raw.at);
  const fresh = at !== null && now - at <= GPU_STALE_MS && at - now <= FUTURE_SKEW_MS; // a file dated ahead of the clock says nothing about now
  const paused = fresh && raw.phase === 'paused';
  const written = Math.max(0, fin(raw.pausedMs) ?? 0);
  return {
    phase: paused ? 'paused' : 'running',
    program: typeof raw.program === 'string' && raw.program ? raw.program.slice(0, 80) : null,
    pausedMs: Math.round(written + (paused ? Math.max(0, now - at) : 0)),
    pausedSince: paused ? fin(raw.pausedSince) : null,
    memMb: Math.max(0, Math.round(fin(raw.memMb) ?? 0)),
  };
}

/** The lease's gpu view straight from the folder, or null. */
export function gpuOf(dir, id, now, readFile = readFileSync) { return gpuView(readGpuRaw(gpuSideFile(dir, id), readFile), now); }

/**
 * Time running = held - paused, for a lease record that carries `startedAt` and (optional) `pausedMs`. Never negative.
 * A lease that was never paused gets exactly `now - startedAt`.
 */
export function runningMs(lease, now) {
  const held = now - Number(lease?.startedAt || now);
  const paused = Number(lease?.pausedMs);
  return Math.max(0, paused > 0 ? held - paused : held);
}

/** Does a side file with entries have to stay? (entries left, or unreadable and younger than a day). */
export function gpuFileMustStay(file, now, { readFile = readFileSync, stat = statSync } = {}) {
  let text;
  try { text = readFile(file, 'utf8'); } catch (err) { return err?.code !== 'ENOENT' ? true : false; }
  let raw = null;
  try { const d = JSON.parse(text); raw = d && typeof d === 'object' && !Array.isArray(d) ? d : null; } catch { raw = null; }
  if (raw) return gpuEntries(raw).length > 0;
  try { return now - stat(file).mtimeMs <= 24 * 3600_000; } catch { return false; }
}
