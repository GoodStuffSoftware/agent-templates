// The slow-run record of the hook dispatcher (hooks/dispatch.mjs).
//
// A dispatcher that takes over 2 s, or ends a handler at its time-out, was waiting more than computing. Two causes fit that:
// waiting on file access (disk, antivirus) or waiting for the processor or memory. This module tells them apart by writing
// one small record for slow runs only, to telemetry/slow-hook.jsonl:
//
//   probe   written when the run reaches 2 s and is still going, from a timer in the main thread (the handlers run in
//           worker threads or child processes, so the main thread is free). Fields: timer_late_ms (the largest lateness of
//           a 50 ms timer so far), file_ms (one stat and read of a small fixed file, timed), cpu_ms, free_mb, load1 (not on
//           Windows, which has none), version, event, the handlers still running and the slowest finished one.
//   cutoff  written 500 ms before the hook's own time-out, if the run is still going: the handlers Claude Code is about to
//           kill. Claude Code's kill leaves no JS behind, so this is the only record of what was cut off in that case.
//   end     written after the reply, for a run over 2 s or with a handler ended at its time-out: wall time, slowest handler,
//           handlers cut off. A run whose main thread was blocked past 2 s gets its probe here instead.
//
// What it costs on a fast run: one 50 ms interval and two unref'd timers, cleared at the end; nothing is read or written and no
// process starts. The read and the write happen only once a run is already slow, and after the numbers are taken. It never
// changes a verdict or the output, and every failure is swallowed. AC_SLOW_HOOK_RECORD=0 switches it off.
//
// Reading the record (scripts/lib/hook-slow.mjs): a slow file read with a timely timer is the file side; a late timer with a
// quick read is the processor or memory side. docs/TELEMETRY.md.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { freemem, totalmem, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateRoot } from './dispatch-state.mjs';

/** A run at least this long (ms) is slow. */
export const SLOW_MS = 2000;
export const TICK_MS = 50;
/** How long before the hook's own time-out the cutoff record is written. */
export const CUTOFF_LEAD_MS = 500;
export const SLOW_FILE = 'slow-hook.jsonl';
export const SLOW_ROTATED = 'slow-hook.1.jsonl';
/** The live file is moved aside at this size; one older copy is kept (about 1,000 records each). */
export const SLOW_MAX_BYTES = 256 * 1024;

const HOOKS_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const PLUGIN_JSON = join(dirname(HOOKS_DIR), '.claude-plugin', 'plugin.json');
const HOOKS_JSON = join(HOOKS_DIR, 'hooks.json');

const r1 = (x) => Math.round(x * 10) / 10;

/** The time-out in seconds of the dispatcher entry for this event (and group, for SessionStart), or 0. Read only when a run is slow. */
export function entryTimeoutSeconds(event, group, file = HOOKS_JSON) {
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8')).hooks?.[event] || [];
    const want = group ? String(group) : '';
    for (const e of entries) {
      const h = e && e.hooks && e.hooks[0];
      if (!h) continue;
      const args = Array.isArray(h.args) ? h.args : [];
      const i = args.indexOf('--group');
      const g = i >= 0 ? String(args[i + 1] || '') : '';
      if (g === want || entries.length === 1) { const t = Number(h.timeout); return t > 0 ? t : 0; }
    }
  } catch { /* unreadable: no cutoff record */ }
  return 0;
}

function writeRecord(env, rec) {
  const dir = join(stateRoot(env), 'telemetry');
  const file = join(dir, SLOW_FILE);
  try { mkdirSync(dir, { recursive: true }); } catch { /* the append decides */ }
  try { if (statSync(file).size >= SLOW_MAX_BYTES) renameSync(file, join(dir, SLOW_ROTATED)); } catch { /* no file yet, or another process rotated it */ }
  appendFileSync(file, `${JSON.stringify(rec)}\n`);
}

const NOOP = Object.freeze({ end() {}, stop() {}, fire() {} });

/**
 * Start watching this dispatcher run. `status()` returns [{ id, started, ms, outcome }] (lib/dispatch-run.mjs handlerProgress).
 * Returns { end(run), stop() }; both are safe to call when nothing was written. Never throws.
 * Test seams: slowMs, env, status, entryTimeout, payload, t0 (the performance.now() reading that counts as the start of the run).
 */
export function startProbe({ event = '', group = '', env = process.env, status = () => [], slowMs = SLOW_MS, entryTimeout = entryTimeoutSeconds, payload = null, t0 = 0 } = {}) {
  if (String((env && env.AC_SLOW_HOOK_RECORD) ?? '') === '0') return NOOP;
  try {
    if (!Number.isFinite(slowMs)) slowMs = SLOW_MS;
    const id = `${process.pid}-${Math.round(performance.timeOrigin)}`;
    const wall = () => performance.now() - t0; // time since the run began: Node's own start for the dispatcher (t0 = 0)
    let maxLate = 0;
    let last = performance.now();
    let written = false;
    let cutoffTimer = null;
    let version = null;
    const tick = setInterval(() => {
      const now = performance.now();
      const late = now - last - TICK_MS;
      if (late > maxLate) maxLate = late;
      last = now;
    }, TICK_MS);
    tick.unref();

    // The payload is parsed only for a slow run (a function, so a fast run never pays for it).
    const sessionId = () => { try { const p = typeof payload === 'function' ? payload() : payload; return p && typeof p.session_id === 'string' ? p.session_id : ''; } catch { return ''; } };
    const base = (kind, now) => {
      const rec = {
        at: new Date().toISOString(), kind, id, version, event, group: group || null,
        session_id: sessionId(), wall_ms: r1(now),
      };
      return rec;
    };
    const pendingNow = () => {
      let st = [];
      try { st = status(); } catch { /* none */ }
      const running = st.filter((s) => s.ms === null).map((s) => s.id);
      const done = st.filter((s) => s.ms !== null).sort((a, b) => b.ms - a.ms);
      return { running, slowest: done.length ? { handler: done[0].id, ms: done[0].ms } : null };
    };

    // The probe: numbers first (the read is timed before anything is written), then the write.
    function probe(now) {
      if (written) return;
      written = true;
      try {
        const lateNow = performance.now() - last - TICK_MS;
        const t = performance.now();
        let text = '';
        try { text = readFileSync(PLUGIN_JSON, 'utf8'); } catch { /* the time is still the time */ }
        const fileMs = performance.now() - t;
        try { version = JSON.parse(text).version || null; } catch { version = null; }
        const cpu = process.cpuUsage();
        const p = pendingNow();
        const rec = base('probe', now);
        rec.timer_late_ms = r1(Math.max(maxLate, lateNow, 0));
        rec.file_ms = r1(fileMs);
        rec.cpu_ms = r1((cpu.user + cpu.system) / 1000);
        rec.free_mb = Math.round(freemem() / 1048576);
        rec.total_mb = Math.round(totalmem() / 1048576);
        if (process.platform !== 'win32') rec.load1 = r1(loadavg()[0]);
        rec.running = p.running.slice(0, 16);
        if (p.slowest) rec.slowest = p.slowest;
        writeRecord(env, rec);
        // The hook's own limit comes next: the handlers still running 500 ms before it are the ones that get cut off.
        const limitS = entryTimeout(event, group);
        const delay = limitS * 1000 - CUTOFF_LEAD_MS - wall();
        if (limitS > 0 && delay > 0) {
          cutoffTimer = setTimeout(() => {
            try {
              const q = pendingNow();
              if (!q.running.length) return;
              const c = base('cutoff', wall());
              c.limit_s = limitS;
              c.running = q.running.slice(0, 16);
              writeRecord(env, c);
            } catch { /* fail open */ }
          }, delay);
          cutoffTimer.unref();
        }
      } catch { /* fail open */ }
    }

    const wd = setTimeout(() => probe(wall()), Math.max(0, slowMs - wall()));
    wd.unref();

    const stop = () => { clearInterval(tick); clearTimeout(wd); if (cutoffTimer) clearTimeout(cutoffTimer); };
    return {
      stop,
      fire() { probe(wall()); },
      /** After the reply: `run` is the dispatch result. Writes the end record when the run was slow or a handler was cut off. */
      end(run, { forced = false } = {}) {
        try {
          const now = wall();
          const results = (run && Array.isArray(run.results)) ? run.results : [];
          const cut = results.filter((r) => r && (r.outcome === 'timeout' || (r.outcome === 'crash' && r.reason === 'deadline'))).map((r) => r.id);
          const hitDeadline = !!(run && run.deadlineHit);
          if (now < slowMs && !cut.length && !hitDeadline) return; // finally: stop() clears the timers
          probe(now);
          const e = base('end', now);
          const top = results.filter((r) => r && Number.isFinite(r.ms)).sort((a, b) => b.ms - a.ms)[0];
          if (top) e.slowest = { handler: top.id, ms: top.ms };
          e.cutoff = cut.slice(0, 16);
          if (hitDeadline) e.deadline = true;
          if (forced) e.forced = true;
          writeRecord(env, e);
        } catch { /* fail open */ } finally { stop(); }
      },
    };
  } catch { return NOOP; }
}
