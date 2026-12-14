// The hook dispatcher: one process per hook event instead of one per registered handler (docs/adr/0013-hook-dispatcher.md).
//
//   node dispatch.mjs --event <HookEventName> [--group rules|start] [--trace]
//
// Reads the hook JSON from stdin once, selects the rows of hooks/handlers.json for that event (matcher, and for SessionStart the
// group), runs each handler's script in its own worker thread (hook_dispatch_mode = processes: its own child process), merges
// their replies the way Claude Code merges separate hooks (lib/dispatch-merge.mjs), prints the result and exits.
//
// Fail open, like every hook: a registry that is missing or bad, a payload that is not JSON, any error in here prints nothing and
// exits 0. The only non-zero exit is 2, when a handler exited 2 (today's blocking verdict for that handler), and the kill code (1 on
// Windows) when a worker thread is stuck in a native call and the process is ended by force after the reply (see finish() below).
//
// Before the reply is printed this file imports node built-ins, lib/hook-io.mjs, lib/redact.mjs and lib/dispatch-*.mjs only; lib/context.mjs
// (3,600 lines) loads afterwards, to write the dispatcher's own hook-timing rows. The one exception: a merged context over the
// 10,000-character cap (rare) loads it first, through lib/dispatch-spill.mjs, to find the state directory for the spill file.
// After the reply, the sweep of earlier dispatchers' markers queues the hook cutoff notice (fs only, in lib/dispatch-run.mjs) in the same
// synchronous step that claims the marker, before any await: the 4 s backstop below can end the process at an await, and no notice may be lost to it.
//
// A registry row may carry `isolate: "process"`: that handler runs in a child process even in threads mode (lib/dispatch-run.mjs).
//
// --trace (the equivalence tests): print ONE JSON object { reply, stderr, exit, results, meta } instead of the reply, and exit 0 (1 when a stuck worker made it a forced exit).
// AC_DISPATCH_REGISTRY: a registry file other than hooks/handlers.json; its directory is then the handlers' directory (tests).
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readStdinRaw } from './lib/hook-io.mjs';
import {
  dispatch, timingRows, clearStart, sweepAborted, liveWorkerCount, handlerProgress, drainWorkers, forceExit, FORCE_EXIT_GRACE_MS,
  queueCutoffNotice, cutoffNoticeText, hookTimeoutSeconds,
} from './lib/dispatch-run.mjs';
import { applySpills } from './lib/dispatch-spill.mjs';
import { startProbe } from './lib/dispatch-probe.mjs';

const T0 = performance.timeOrigin;
/** After the reply is flushed, how long to wait for a worker that is still stopping before the timing row says the run was forced. */
const STUCK_CHECK_MS = 150;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : '';
}

// Write one stream and call back when it has been handed to the OS (a pipe may take a few turns of the event loop for a big reply).
const write = (stream, text) => new Promise((resolve) => {
  if (!text) { resolve(); return; }
  try { stream.write(text, () => resolve()); } catch { resolve(); }
});

// The end. process.exit() joins every worker thread, and a thread stuck in a blocking native call (a spawnSync that outlives its row
// timeout) cannot be stopped, so exit() would wait for it (30 s for a 30 s child, measured). When a worker is still alive the reply
// is already flushed (finish() runs after it) and the only exit that does not join is a kill (forceExit): its code is not 0 or 2,
// but Claude Code applies a valid JSON reply whatever the exit code (docs/adr/0013-hook-dispatcher.md, "A stuck worker").
let done = false;
function finish(code) {
  if (done) return;
  done = true;
  if (liveWorkerCount() > 0) forceExit(code);
  else process.exit(code);
}

async function main() {
  const event = argValue('--event');
  const group = argValue('--group');
  const trace = process.argv.includes('--trace');
  let stdin = '';
  try { stdin = readStdinRaw(); } catch { /* no stdin: handlers get none either */ }
  const registryPath = process.env.AC_DISPATCH_REGISTRY || join(dirname(fileURLToPath(import.meta.url)), 'handlers.json');
  // Slow-run record (lib/dispatch-probe.mjs): timers only until a run is over 2 s; fails open, changes no output.
  let probe = { end() {} };
  try { probe = startProbe({ event, group, status: handlerProgress, payload: () => JSON.parse(stdin) }); } catch { /* fail open */ }
  const run = await dispatch({ event, group, stdin, registryPath, mark: true });

  // Backstop: nothing below may hold the process open for long (a stuck pipe, a slow import).
  setTimeout(() => finish(run.exit === 2 ? 2 : 0), 4000).unref();

  // A merged context over the 10,000-character cap: write the overflow to a file and put its path in the pointer line (rare).
  if (run.meta && run.meta.spilled > 0) { try { await applySpills(run, { event }); } catch { /* fail open */ } }

  if (trace) {
    const slim = run.results.map((r) => ({ id: r.id, exit: r.exit, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, crashed: r.crashed, ms: r.ms, outcome: r.outcome }));
    await write(process.stdout, JSON.stringify({ reply: run.stdout, stderr: run.stderr, exit: run.exit, results: slim, meta: run.meta }));
  } else {
    if (run.stderr) await write(process.stderr, run.stderr);
    await write(process.stdout, run.stdout);
  }

  // The reply is out: this run is no longer in flight. A marker left behind is how a killed or aborted run is told apart later.
  clearStart(run.marker);
  // Give worker threads that are still stopping a moment to end; one that is stuck in a native call will not, and finish() kills.
  const flushedAt = Date.now();
  const stuck = !(await drainWorkers(STUCK_CHECK_MS));
  try { probe.end(run, { forced: stuck }); } catch { /* fail open */ }
  // An empty reply on a non-zero exit is a hook error to Claude Code, and the kill below is one: print an empty JSON object, which
  // is a valid reply that decides nothing. (Only when a worker is stuck; an ordinary empty run prints nothing, as before.)
  if (stuck && !trace && !run.stdout) await write(process.stdout, '{}');

  // The dispatcher's own timing rows, after the reply: a failure here changes nothing.
  // Every dispatcher process that read a registry writes one, even when no row matched: the process count of a window is the
  // dispatch rows plus the rows without `via`. Markers of earlier dispatchers that never finished become `aborted` rows here.
  if (run.registry) {
    try {
      const nowMs = Date.now();
      const wallMs = performance.now();
      const cpu = process.cpuUsage();
      const rows = timingRows({ event, group, run, payload: run.payload, started: run.started, nowMs, t0: T0, cpuMs: cpu.user + cpu.system, wallMs, forced: stuck });
      if (run.meta && run.meta.spilled > 0) {
        const d = rows.find((r) => r.hook === 'dispatch');
        const lost = run.meta.spillFailed || 0;
        if (d && run.meta.spilled - lost > 0) d.spilled = run.meta.spilled - lost;
        if (d && lost > 0) d.spill_failed = lost;
      }
      // A PreToolUse dispatcher that was killed (Claude Code's timeout) let its tool call run without the checks, and nobody told the
      // model: each such marker gets one notice, queued for that session and agent in the cutoff queue, delivered once at their next
      // PostToolUse (hooks/advisory-b.mjs tick). The notice is written by sweepAborted's notify, synchronously (fs only, no import and no
      // await) BEFORE the marker is removed, so the 4 s backstop cannot drop it; the rows are built from what was queued.
      const queued = [];
      rows.push(...sweepAborted({
        self: run.marker, nowMs,
        notify: (o) => {
          const text = cutoffNoticeText(o, { timeoutS: hookTimeoutSeconds(o.event) });
          const ok = queueCutoffNotice(o.session_id, text, o.agent_id);
          if (ok) queued.push({ o, text });
          return ok;
        },
      }));
      for (const { o, text } of queued) {
        // One row per notice queued, in the shape of the aborted row (scripts/lib/hook-timing.mjs counts it under outcome "queued").
        rows.push({
          at: new Date(nowMs).toISOString(), hook: 'cutoff-notice', handler: 'cutoff-notice', event: o.event, tool: o.tool, call: o.call,
          session_id: o.session_id, ...(o.agent_id ? { agent_id: o.agent_id } : {}), group: null, handlers: 0, via: 'dispatch', mode: null,
          outcome: 'queued', out: true, chars: text.length, wall_ms: 0, t0: Math.round(nowMs), t1: Math.round(nowMs),
        });
      }
      const { appendHookTimingRows } = await import('./lib/context.mjs');
      appendHookTimingRows(rows);
    } catch { /* fail open */ }
  }
  // The rows took their share of the grace period; a worker that is still alive now is stuck.
  await drainWorkers(Math.max(0, FORCE_EXIT_GRACE_MS - (Date.now() - flushedAt)));
  finish(trace ? 0 : run.exit === 2 ? 2 : 0);
}

process.on('uncaughtException', () => finish(0));
process.on('unhandledRejection', () => finish(0));
main().catch(() => finish(0));
