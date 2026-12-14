// Reads the slow-run record of the hook dispatcher (telemetry/slow-hook.jsonl and .1; written by hooks/lib/dispatch-probe.mjs)
// and says, for the slow runs, what they look like: waiting on files, waiting for the processor or memory, or unclear.
//
// The two tests, on the probe row of a run (the run reached 2 s and was still going):
//   timer late    timer_late_ms >= 100: a 50 ms timer in the main thread fired at least 100 ms late. Nothing was reading a file
//                 there, so the thread was not given the processor, or memory had to be paged in.
//   file slow     file_ms >= 50: reading one small file (about 1 KB, in the cache the whole time) took at least 50 ms.
// File slow with a timely timer: files. Timer late with a quick read: processor or memory. Both, or neither, or no probe at all
// (the main thread was blocked, so only the end row exists): unclear. A run counts once, by its `id`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readLines } from './read-lines.mjs';

export const SLOW_FILE = 'slow-hook.jsonl';
export const SLOW_ROTATED = 'slow-hook.1.jsonl';
export const TIMER_LATE_MS = 100;
export const FILE_SLOW_MS = 50;

/** One probe row: 'files' | 'cpu-memory' | 'unclear'. */
export function classifyProbe(p) {
  const late = Number(p && p.timer_late_ms) >= TIMER_LATE_MS;
  const slow = Number(p && p.file_ms) >= FILE_SLOW_MS;
  if (slow && !late) return 'files';
  if (late && !slow) return 'cpu-memory';
  return 'unclear';
}

/** Rows of the slow-run record in `dir`, oldest first. Unreadable or torn lines are skipped. */
export function readSlowRows(dir, { sinceMs = -Infinity, untilMs = Infinity } = {}) {
  const rows = [];
  for (const name of [SLOW_ROTATED, SLOW_FILE]) {
    const f = join(dir, name);
    if (!existsSync(f)) continue;
    try {
      for (const line of readLines(f)) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line);
          const t = Date.parse(r && r.at);
          if (r && typeof r === 'object' && Number.isFinite(t) && t >= sinceMs && t < untilMs) rows.push(r);
        } catch { /* torn line */ }
      }
    } catch { /* unreadable: the rows before the error stand */ }
  }
  return rows;
}

/** { slow, files, cpuMemory, unclear, cutOff }: slow runs counted once each by id; cutOff = runs with a handler cut off. */
export function slowCauses(rows) {
  const runs = new Map();
  for (const r of rows) {
    if (!r || typeof r.id !== 'string') continue;
    let e = runs.get(r.id);
    if (!e) { e = { probe: null, end: false, cut: false }; runs.set(r.id, e); }
    if (r.kind === 'probe') e.probe = r;
    else if (r.kind === 'end') { e.end = true; if (Array.isArray(r.cutoff) && r.cutoff.length) e.cut = true; } else if (r.kind === 'cutoff') e.cut = true;
  }
  const out = { slow: 0, files: 0, cpuMemory: 0, unclear: 0, cutOff: 0 };
  for (const e of runs.values()) {
    if (!e.probe && !e.end && !e.cut) continue;
    out.slow++;
    const c = e.probe ? classifyProbe(e.probe) : 'unclear';
    if (c === 'files') out.files++; else if (c === 'cpu-memory') out.cpuMemory++; else out.unclear++;
    if (e.cut) out.cutOff++;
  }
  return out;
}

/** The status line. */
export function slowCausesLine(c) {
  if (!c || !c.slow) return 'Slow runs (over 2 s or cut off): none recorded in this window';
  return `Slow runs (over 2 s or cut off): ${c.slow}; look like waiting on files ${c.files}, waiting for processor or memory ${c.cpuMemory}, unclear ${c.unclear}${c.cutOff ? `; ${c.cutOff} with a handler cut off` : ''}`;
}
