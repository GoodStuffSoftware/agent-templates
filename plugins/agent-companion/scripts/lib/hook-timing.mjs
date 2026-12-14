// Hook-process timing report: reads telemetry/hook-timing.jsonl (written by every
// hook process as it exits; see hooks/lib/context.mjs) and answers "what does one
// Node process per registered hook cost, and what would one process per event save?".
// Read-only. No model call, no network.
//
// Vocabulary.
//   process    one row: one hook script start-to-exit.
//   event      one hook event of one tool call (PreToolUse, PostToolUse ...): the
//              processes sharing session_id + call id + event name. The harness
//              waits for all of them before the tool runs (Pre) or the turn goes on.
//   tool call  every process sharing session_id + call id (tool_use_id): its Pre
//              event plus its Post event.
//
// Wall time of an event is judged from the recorded start and end times (t0, t1):
//   parallel    all processes share one instant (latest start before earliest end):
//               the event's wall is its span, latest end minus earliest start.
//   sequential  no two overlap (each starts at or after the previous one ended):
//               the event's wall is the SUM of the process walls (the gaps between
//               them are harness time, not process time).
//   mixed       anything else: the span.
// A tool call's wall is the sum of its events' walls.
//
// Estimate E (what one process per event would save). A dispatcher still pays the
// shared floor of a Node process (startup plus loading context.mjs) once per event,
// and still does each hook's own work. The floor is the cheapest hook's median CPU
// and wall in the window, taken as "a process that does nothing". For an event of n
// processes:
//   processes saved  n - 1
//   CPU saved        (n - 1) x floor CPU, at most the event's CPU
//   wall saved       event wall now - (floor wall + sum of each process's wall above
//                    the floor); negative means the dispatcher would be slower
//                    (a parallel event with little work per hook)
// It is an estimate: it assumes in-process hooks cost what their out-of-process
// work costs, no extra cost for loading all the hook code in one process, and the
// same harness spawn cost per process. Everything it produces is labelled E.
//
// Dispatcher rows (0.36.4, hooks/dispatch.mjs: one process per event runs the plugin's handlers in worker threads).
// Three kinds of row share the file:
//   standalone   no `via`: one hook script in its own process (a hook run outside a dispatcher, or before 0.36.4).
//   dispatcher   `hook: "dispatch"`: one row per dispatcher process (event, group, handlers started, emitters, chars,
//                over, conflict, cpu_ms and wall_ms of the whole process).
//   handler      `via: "dispatch"` and any other hook name: one handler's run inside a dispatcher thread (out, outcome,
//                chars, thread cpu_ms, handler). A thread is not a process: these rows are never counted as processes,
//                and their cpu_ms (thread CPU) is already part of the dispatcher row's process CPU, so it is not summed.
// Process count of any window = dispatcher rows + standalone rows. The no-op rate and the outcomes come from handler
// rows. A handler row the dispatcher wrote for a handler that timed out or crashed may lack cpu_ms and t0; it is kept.
// A log with no dispatcher and no handler rows reads exactly as before: `dispatch` is null and nothing else changes.

import { existsSync } from 'node:fs';
import { readLinesCounted } from './read-lines.mjs';
import { join } from 'node:path';
import { telemetryDir, hookTimingFiles } from '../../hooks/lib/context.mjs';
import { slowCausesLine } from './hook-slow.mjs';

const num = (x) => typeof x === 'number' && Number.isFinite(x);

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Nearest-rank percentile (p in 0..100).
export function percentile(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

const round1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const stat = (xs) => ({ median: round1(median(xs)), p90: round1(percentile(xs, 90)) });

// The dispatcher's own per-process row.
export const isDispatcherRow = (r) => !!r && r.hook === 'dispatch';
// One handler's run inside a dispatcher (a worker thread, not a process).
export const isHandlerRow = (r) => !!r && r.via === 'dispatch' && r.hook !== 'dispatch';
// A process: a dispatcher row or a standalone row (no `via`). Handler rows are not.
export const isProcessRow = (r) => !isHandlerRow(r);
const isStandaloneRow = (r) => !isHandlerRow(r) && !isDispatcherRow(r);

// A row the readers can use. Every row needs cpu_ms, wall_ms, t0 and t1 as numbers, except a handler row, which the
// dispatcher may write for a handler that timed out or crashed: that one needs only an end time (t1, else `at`), and
// gets t0 and wall_ms filled in when absent. cpu_ms may stay absent on it. Anything else is dropped (null).
function usable(r) {
  if (!r || typeof r !== 'object') return null;
  if (num(r.cpu_ms) && num(r.wall_ms) && num(r.t0) && num(r.t1)) return r;
  if (!isHandlerRow(r)) return null;
  const t1 = num(r.t1) ? r.t1 : Date.parse(r.at);
  if (!Number.isFinite(t1)) return null;
  const wall = num(r.wall_ms) ? r.wall_ms : num(r.t0) ? Math.max(0, t1 - r.t0) : 0;
  return { ...r, t1, t0: num(r.t0) ? r.t0 : t1 - wall, wall_ms: wall };
}

// Rows from every rotated file (oldest first) then the live file. A malformed line is skipped.
export function readTimingRows({ dir = telemetryDir(), files, unread = null } = {}) {
  const paths = files || hookTimingFiles(dir);
  const rows = [];
  for (const f of paths) {
    if (!existsSync(f)) continue;
    // Line by line, whatever the size. A file that cannot be read is added to `unread` (when given) and the lines before the error stand.
    for (const line of readLinesCounted(f, { unread })) {
      if (!line.trim()) continue;
      try {
        const r = usable(JSON.parse(line));
        if (r) rows.push(r);
      } catch { /* torn or foreign line */ }
    }
  }
  return rows;
}

// Rows whose end time falls in [sinceMs, untilMs).
export function inWindow(rows, { sinceMs = -Infinity, untilMs = Infinity } = {}) {
  return rows.filter((r) => r.t1 >= sinceMs && r.t1 < untilMs);
}

// How one event's processes ran, and the event's wall time under that reading.
export function judgeEvent(procs) {
  if (procs.length === 1) return { kind: 'single', wallMs: procs[0].wall_ms };
  const s = [...procs].sort((a, b) => a.t0 - b.t0);
  const spanMs = Math.max(...s.map((p) => p.t1)) - s[0].t0;
  const maxStart = Math.max(...s.map((p) => p.t0));
  const minEnd = Math.min(...s.map((p) => p.t1));
  if (maxStart < minEnd) return { kind: 'parallel', wallMs: spanMs };
  let seq = true;
  for (let i = 1; i < s.length; i += 1) if (s[i].t0 < s[i - 1].t1) { seq = false; break; }
  if (seq) return { kind: 'sequential', wallMs: sum(s.map((p) => p.wall_ms)) };
  return { kind: 'mixed', wallMs: spanMs };
}

// The shared per-process floor: the lowest per-hook median (hooks with at least
// MIN_FLOOR_ROWS rows), CPU and wall separately; with no such hook, the lowest row.
const MIN_FLOOR_ROWS = 5;
export function processFloor(rows) {
  if (!rows.length) return { cpuMs: 0, wallMs: 0, hook: null, basis: 'none' };
  const byHook = new Map();
  for (const r of rows) {
    if (!byHook.has(r.hook)) byHook.set(r.hook, []);
    byHook.get(r.hook).push(r);
  }
  let cpu = null; let wall = null; let hook = null;
  for (const [h, rs] of byHook) {
    if (rs.length < MIN_FLOOR_ROWS) continue;
    const c = median(rs.map((r) => r.cpu_ms));
    const w = median(rs.map((r) => r.wall_ms));
    if (cpu === null || c < cpu) { cpu = c; hook = h; }
    if (wall === null || w < wall) wall = w;
  }
  if (cpu !== null) return { cpuMs: cpu, wallMs: wall, hook, basis: `lowest per-hook median over hooks with at least ${MIN_FLOOR_ROWS} rows` };
  return {
    cpuMs: Math.min(...rows.map((r) => r.cpu_ms)), wallMs: Math.min(...rows.map((r) => r.wall_ms)),
    hook: null, basis: 'lowest single row (no hook has enough rows)',
  };
}

// Estimate E for one event of n >= 2 processes.
function eventSaving(procs, ev, floor) {
  const n = procs.length;
  if (n < 2) return { procs: 0, cpuMs: 0, wallMs: 0 };
  const cpuNow = sum(procs.map((p) => p.cpu_ms));
  const dispatcherWall = floor.wallMs + sum(procs.map((p) => Math.max(0, p.wall_ms - floor.wallMs)));
  return {
    procs: n - 1,
    cpuMs: Math.min((n - 1) * floor.cpuMs, cpuNow),
    wallMs: ev.wallMs - dispatcherWall,
  };
}

// Dispatcher view (null when the window has no dispatcher and no handler rows, so an old log reads exactly as before).
//   noOp.rate   percent of handler runs that printed nothing (`out: false`) among handler runs that say (`out` is a
//               boolean). A row without `out` is left out of both counts.
//   outcomes    handler runs by `outcome` (ok, timeout, crash, aborted, exit:<n>); a row without one counts as `unknown`.
//   byHandler   the same per handler (`handler`, else `hook`). A timeout or crash row the dispatcher wrote itself has
//               cpu_ms 0 (unknown), so it stays out of the CPU figures.
//   byEvent     dispatcher processes per event: wall ms, handlers started, and the sums of `over` and `conflict`
//               (both expected 0).
const flagN = (x) => (num(x) ? x : x ? 1 : 0);
function dispatchSummary(procs, handlerRows) {
  const dispatchers = procs.filter(isDispatcherRow);
  if (!dispatchers.length && !handlerRows.length) return null;
  const outcomesOf = (rs) => {
    const o = {};
    for (const r of rs) { const k = typeof r.outcome === 'string' && r.outcome ? r.outcome : 'unknown'; o[k] = (o[k] || 0) + 1; }
    return o;
  };
  const noOpOf = (rs) => {
    const known = rs.filter((r) => typeof r.out === 'boolean');
    const noOp = known.filter((r) => r.out === false).length;
    return { runs: known.length, noOp, rate: known.length ? round1((100 * noOp) / known.length) : null };
  };
  const byHandlerMap = new Map();
  for (const r of handlerRows) {
    const h = r.handler || r.hook;
    if (!byHandlerMap.has(h)) byHandlerMap.set(h, []);
    byHandlerMap.get(h).push(r);
  }
  const byHandler = [...byHandlerMap].map(([handler, rs]) => ({
    handler, runs: rs.length, noOp: noOpOf(rs), outcomes: outcomesOf(rs),
    cpuMs: stat(rs.filter((r) => num(r.cpu_ms) && r.outcome !== 'timeout' && r.outcome !== 'crash').map((r) => r.cpu_ms)), wallMs: stat(rs.map((r) => r.wall_ms)),
    chars: median(rs.filter((r) => num(r.chars)).map((r) => r.chars)),
  })).sort((a, b) => b.runs - a.runs);
  const evMap = new Map();
  for (const r of dispatchers) {
    const k = r.event || '(no event recorded)';
    if (!evMap.has(k)) evMap.set(k, []);
    evMap.get(k).push(r);
  }
  const byEvent = [...evMap].map(([event, rs]) => ({
    event, processes: rs.length, wallMs: stat(rs.map((r) => r.wall_ms)), cpuMs: stat(rs.map((r) => r.cpu_ms)),
    handlersMedian: median(rs.filter((r) => num(r.handlers)).map((r) => r.handlers)),
    over: sum(rs.map((r) => flagN(r.over))), conflict: sum(rs.map((r) => flagN(r.conflict))),
    spilledRuns: rs.filter((r) => num(r.spilled) && r.spilled > 0).length, spilledChars: sum(rs.map((r) => (num(r.spilled) ? r.spilled : 0))),
  })).sort((a, b) => b.processes - a.processes);
  return {
    dispatcherProcesses: dispatchers.length,
    standaloneProcesses: procs.length - dispatchers.length,
    handlerRuns: handlerRows.length,
    noOp: noOpOf(handlerRows),
    outcomes: outcomesOf(handlerRows),
    byHandler,
    byEvent,
  };
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function analyze(rowsIn) {
  const rows = rowsIn.map(usable).filter(Boolean);
  // Processes are dispatcher and standalone rows; handler rows (threads inside a dispatcher) are read apart, below.
  const handlerRows = rows.filter(isHandlerRow);
  // A dispatcher row that carries no call id takes the call id and tool of a handler row of the same session and event
  // that ran inside its span, so its tool call still counts as one call (and its two dispatcher processes as two).
  const hByKey = new Map();
  for (const h of handlerRows) {
    if (!h.call) continue;
    const k = `${h.session_id}\u0000${h.event ?? ''}`;
    if (!hByKey.has(k)) hByKey.set(k, []);
    hByKey.get(k).push(h);
  }
  const SLACK_MS = 5;
  const adopt = (r) => {
    if (!isDispatcherRow(r) || r.call) return r;
    const h = (hByKey.get(`${r.session_id}\u0000${r.event ?? ''}`) || []).find((x) => x.t0 >= r.t0 - SLACK_MS && x.t1 <= r.t1 + SLACK_MS);
    return h ? { ...r, call: h.call, tool: r.tool || h.tool } : r;
  };
  const procs = rows.filter(isProcessRow).map(adopt);
  // The floor is the cost of a standalone hook process (what a dispatcher replaces), so a dispatcher row never sets it.
  const floor = processFloor(rows.filter(isStandaloneRow));

  // Events and tool calls (rows with a call id) versus the rest.
  const events = new Map(); // sid|call|event -> procs
  const other = [];
  for (const r of procs) {
    if (!r.call) { other.push(r); continue; }
    const k = `${r.session_id}\u0000${r.call}\u0000${r.event ?? ''}`;
    if (!events.has(k)) events.set(k, []);
    events.get(k).push(r);
  }
  const calls = new Map(); // sid|call -> { tool, events: [...] }
  for (const [k, procs] of events) {
    const [sid, call, event] = k.split('\u0000');
    const ck = `${sid}\u0000${call}`;
    if (!calls.has(ck)) calls.set(ck, { tool: null, events: [] });
    const c = calls.get(ck);
    c.tool = c.tool || procs.find((p) => p.tool)?.tool || null;
    const j = judgeEvent(procs);
    c.events.push({ event, procs, ...j, saving: eventSaving(procs, j, floor) });
  }

  const callRows = [];
  for (const c of calls.values()) {
    const procs = c.events.flatMap((e) => e.procs);
    callRows.push({
      tool: c.tool || '(unknown)',
      processes: procs.length,
      events: c.events.length,
      cpuMs: sum(procs.map((p) => p.cpu_ms)),
      wallMs: sum(c.events.map((e) => e.wallMs)),
      savedProcs: sum(c.events.map((e) => e.saving.procs)),
      savedCpuMs: sum(c.events.map((e) => e.saving.cpuMs)),
      savedWallMs: sum(c.events.map((e) => e.saving.wallMs)),
      endMs: Math.max(...procs.map((p) => p.t1)),
    });
  }

  // By tool.
  const byToolMap = new Map();
  for (const c of callRows) {
    if (!byToolMap.has(c.tool)) byToolMap.set(c.tool, []);
    byToolMap.get(c.tool).push(c);
  }
  const byTool = [...byToolMap].map(([tool, cs]) => ({
    tool,
    calls: cs.length,
    processesPerCall: { mean: round1(sum(cs.map((c) => c.processes)) / cs.length), median: median(cs.map((c) => c.processes)), max: Math.max(...cs.map((c) => c.processes)) },
    eventsPerCall: round1(sum(cs.map((c) => c.events)) / cs.length),
    cpuMsPerCall: stat(cs.map((c) => c.cpuMs)),
    wallMsPerCall: stat(cs.map((c) => c.wallMs)),
    estimate: {
      label: 'E',
      processesSavedPerCall: round1(sum(cs.map((c) => c.savedProcs)) / cs.length),
      cpuMsSavedPerCall: round1(median(cs.map((c) => c.savedCpuMs))),
      wallMsSavedPerCall: round1(median(cs.map((c) => c.savedWallMs))),
    },
  })).sort((a, b) => b.calls - a.calls);

  // Parallel or sequential, per event name (events of two or more processes).
  const parMap = new Map();
  for (const c of calls.values()) {
    for (const e of c.events) {
      if (e.procs.length < 2) continue;
      if (!parMap.has(e.event)) parMap.set(e.event, { event: e.event || '(unknown)', multiProcessEvents: 0, parallel: 0, sequential: 0, mixed: 0, spanMs: [], sumMs: [] });
      const g = parMap.get(e.event);
      g.multiProcessEvents += 1;
      g[e.kind] += 1;
      g.spanMs.push(Math.max(...e.procs.map((p) => p.t1)) - Math.min(...e.procs.map((p) => p.t0)));
      g.sumMs.push(sum(e.procs.map((p) => p.wall_ms)));
    }
  }
  const parallelism = [...parMap.values()].map((g) => {
    const verdict = g.parallel >= g.sequential && g.parallel >= g.mixed ? 'parallel'
      : g.sequential >= g.mixed ? 'sequential' : 'mixed';
    return {
      event: g.event, multiProcessEvents: g.multiProcessEvents, parallel: g.parallel, sequential: g.sequential, mixed: g.mixed, verdict,
      medianSpanMs: round1(median(g.spanMs)), medianSumOfWallsMs: round1(median(g.sumMs)),
    };
  }).sort((a, b) => b.multiProcessEvents - a.multiProcessEvents);

  // Each hook's own cost.
  const hookMap = new Map();
  for (const r of procs) {
    if (!hookMap.has(r.hook)) hookMap.set(r.hook, []);
    hookMap.get(r.hook).push(r);
  }
  const byHook = [...hookMap].map(([hook, rs]) => ({
    hook, processes: rs.length, cpuMs: stat(rs.map((r) => r.cpu_ms)), wallMs: stat(rs.map((r) => r.wall_ms)),
  })).sort((a, b) => b.processes - a.processes);

  // Processes with no call id: session events, prompt events, and any hook that
  // read no input (no event name either).
  const otherMap = new Map();
  for (const r of other) {
    const k = r.event || '(no event recorded)';
    if (!otherMap.has(k)) otherMap.set(k, []);
    otherMap.get(k).push(r);
  }
  const otherEvents = [...otherMap].map(([event, rs]) => ({
    event, processes: rs.length, cpuMs: stat(rs.map((r) => r.cpu_ms)), wallMs: stat(rs.map((r) => r.wall_ms)),
  })).sort((a, b) => b.processes - a.processes);

  // Per-day totals. A process counts on the day it ended; a call on the day its last process ended.
  const dayMap = new Map();
  const dayOfRow = (ms) => {
    const d = dayOf(ms);
    if (!dayMap.has(d)) dayMap.set(d, { day: d, processes: 0, toolCalls: 0, cpuMs: 0, processWallMs: 0, toolCallWallMs: 0, estimate: { label: 'E', processesSaved: 0, cpuMsSaved: 0, wallMsSaved: 0 } });
    return dayMap.get(d);
  };
  for (const r of procs) {
    const d = dayOfRow(r.t1);
    d.processes += 1; d.cpuMs += r.cpu_ms; d.processWallMs += r.wall_ms;
  }
  for (const c of callRows) {
    const d = dayOfRow(c.endMs);
    d.toolCalls += 1; d.toolCallWallMs += c.wallMs;
    d.estimate.processesSaved += c.savedProcs; d.estimate.cpuMsSaved += c.savedCpuMs; d.estimate.wallMsSaved += c.savedWallMs;
  }
  const perDay = [...dayMap.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).map((d) => ({
    ...d, cpuMs: round1(d.cpuMs), processWallMs: round1(d.processWallMs), toolCallWallMs: round1(d.toolCallWallMs),
    estimate: { ...d.estimate, cpuMsSaved: round1(d.estimate.cpuMsSaved), wallMsSaved: round1(d.estimate.wallMsSaved) },
  }));

  const tot = {
    processes: procs.length,
    toolCalls: callRows.length,
    cpuMs: round1(sum(procs.map((r) => r.cpu_ms))),
    estimate: {
      label: 'E',
      processesSaved: sum(callRows.map((c) => c.savedProcs)),
      cpuMsSaved: round1(sum(callRows.map((c) => c.savedCpuMs))),
      wallMsSaved: round1(sum(callRows.map((c) => c.savedWallMs))),
    },
  };

  return {
    from: rows.length ? new Date(rows.reduce((m, r) => Math.min(m, r.t0), Infinity)).toISOString() : null,
    to: rows.length ? new Date(rows.reduce((m, r) => Math.max(m, r.t1), -Infinity)).toISOString() : null,
    floor: { cpuMs: round1(floor.cpuMs), wallMs: round1(floor.wallMs), hook: floor.hook, basis: floor.basis },
    totals: tot,
    byTool,
    parallelism,
    byHook,
    otherEvents,
    perDay,
    dispatch: dispatchSummary(procs, handlerRows),
  };
}

const f1 = (x) => (x === null || x === undefined ? '-' : String(round1(x)));
const pad = (s, n) => String(s).padEnd(n);
const rpad = (s, n) => String(s).padStart(n);

export function renderText(res, windowLabel = '') {
  const L = [];
  L.push(`hook-timing${windowLabel ? ` — ${windowLabel}` : ''}`);
  if (!res.totals.processes && !res.dispatch) {
    L.push('no hook-timing rows in this window (option hook_timing_telemetry on? file: telemetry/hook-timing.jsonl)');
    if (res.slowCauses) { L.push(''); L.push(slowCausesLine(res.slowCauses)); }
    return L.join('\n');
  }
  L.push(`rows: ${res.totals.processes} processes, ${res.totals.toolCalls} tool calls, ${res.from} to ${res.to}`);
  if (res.dispatch) L.push(`processes = ${res.dispatch.dispatcherProcesses} dispatcher + ${res.dispatch.standaloneProcesses} standalone; ${res.dispatch.handlerRuns} handler runs inside dispatchers are threads, not counted`);
  L.push('Time is process start to exit, Node startup included (OS process creation not counted).');
  L.push('');
  L.push('Processes and cost per tool call, by tool (a call = its Pre and Post events together)');
  L.push(`${pad('tool', 22)}${rpad('calls', 7)}${rpad('proc/call', 11)}${rpad('events', 8)}${rpad('cpu med', 9)}${rpad('cpu p90', 9)}${rpad('wall med', 10)}${rpad('wall p90', 10)}`);
  for (const t of res.byTool) {
    L.push(`${pad(t.tool, 22)}${rpad(t.calls, 7)}${rpad(`${f1(t.processesPerCall.mean)}`, 11)}${rpad(f1(t.eventsPerCall), 8)}${rpad(f1(t.cpuMsPerCall.median), 9)}${rpad(f1(t.cpuMsPerCall.p90), 9)}${rpad(f1(t.wallMsPerCall.median), 10)}${rpad(f1(t.wallMsPerCall.p90), 10)}`);
  }
  L.push('(cpu and wall in ms per call)');
  L.push('');
  L.push('Did an event\'s hooks run in parallel or in sequence? (judged from recorded start and end times)');
  if (!res.parallelism.length) L.push('  no event had two or more processes in this window');
  for (const p of res.parallelism) {
    L.push(`  ${pad(p.event, 20)}${p.verdict.toUpperCase()}: of ${p.multiProcessEvents} multi-hook events, ${p.parallel} parallel, ${p.sequential} sequential, ${p.mixed} mixed; median span ${f1(p.medianSpanMs)} ms, sum of process walls ${f1(p.medianSumOfWallsMs)} ms`);
  }
  L.push('  Wall rule: parallel = span (latest end - earliest start); sequential = sum of process walls; mixed = span.');
  L.push('');
  L.push(`Estimate E: one process per event instead of one per hook (per call, median; floor = ${f1(res.floor.cpuMs)} ms CPU / ${f1(res.floor.wallMs)} ms wall${res.floor.hook ? `, from ${res.floor.hook}` : ''})`);
  L.push(`${pad('tool', 22)}${rpad('procs saved', 13)}${rpad('cpu ms saved', 14)}${rpad('wall ms saved', 15)}`);
  for (const t of res.byTool) {
    L.push(`${pad(t.tool, 22)}${rpad(f1(t.estimate.processesSavedPerCall), 13)}${rpad(f1(t.estimate.cpuMsSavedPerCall), 14)}${rpad(f1(t.estimate.wallMsSavedPerCall), 15)}   (E)`);
  }
  L.push('  E assumes a dispatcher pays the floor once per event plus each hook\'s work above the floor; negative wall = slower.');
  L.push('');
  L.push('Per-day totals (UTC)');
  L.push(`${pad('day', 12)}${rpad('processes', 10)}${rpad('calls', 8)}${rpad('cpu ms', 11)}${rpad('proc wall ms', 14)}${rpad('call wall ms', 14)}${rpad('E procs', 9)}${rpad('E cpu ms', 11)}${rpad('E wall ms', 11)}`);
  for (const d of res.perDay) {
    L.push(`${pad(d.day, 12)}${rpad(d.processes, 10)}${rpad(d.toolCalls, 8)}${rpad(f1(d.cpuMs), 11)}${rpad(f1(d.processWallMs), 14)}${rpad(f1(d.toolCallWallMs), 14)}${rpad(d.estimate.processesSaved, 9)}${rpad(f1(d.estimate.cpuMsSaved), 11)}${rpad(f1(d.estimate.wallMsSaved), 11)}`);
  }
  L.push('');
  L.push('Per hook');
  L.push(`${pad('hook', 22)}${rpad('processes', 10)}${rpad('cpu med', 9)}${rpad('cpu p90', 9)}${rpad('wall med', 10)}${rpad('wall p90', 10)}`);
  for (const h of res.byHook) {
    L.push(`${pad(h.hook, 22)}${rpad(h.processes, 10)}${rpad(f1(h.cpuMs.median), 9)}${rpad(f1(h.cpuMs.p90), 9)}${rpad(f1(h.wallMs.median), 10)}${rpad(f1(h.wallMs.p90), 10)}`);
  }
  if (res.otherEvents.length) {
    L.push('');
    L.push('Processes with no tool-call id (session, prompt and subagent events)');
    for (const o of res.otherEvents) {
      L.push(`  ${pad(o.event, 24)}${rpad(o.processes, 7)} processes, cpu med ${f1(o.cpuMs.median)} ms, wall med ${f1(o.wallMs.median)} ms`);
    }
  }
  const d = res.dispatch;
  if (d) {
    L.push('');
    L.push('Dispatcher (measured, not an estimate: processes per call above already count one per event)');
    L.push('  E above covers standalone processes only; a dispatcher event is one process and saves nothing more.');
    const oc = Object.entries(d.outcomes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
    L.push(`  handler runs ${d.handlerRuns}; no-op rate ${d.noOp.rate === null ? '-' : `${d.noOp.rate}%`} (${d.noOp.noOp} of ${d.noOp.runs} runs printed nothing); outcomes: ${oc || '-'}`);
    if (d.byEvent.length) {
      L.push(`  ${pad('event', 20)}${rpad('processes', 10)}${rpad('wall med', 10)}${rpad('wall p90', 10)}${rpad('handlers', 10)}${rpad('over', 6)}${rpad('conflict', 10)}`);
      for (const e of d.byEvent) L.push(`  ${pad(e.event, 20)}${rpad(e.processes, 10)}${rpad(f1(e.wallMs.median), 10)}${rpad(f1(e.wallMs.p90), 10)}${rpad(f1(e.handlersMedian), 10)}${rpad(e.over, 6)}${rpad(e.conflict, 10)}`);
    }
    const spilledRuns = sum(d.byEvent.map((e) => e.spilledRuns));
    if (spilledRuns > 0) L.push(`  spilled: ${spilledRuns} dispatcher runs moved ${sum(d.byEvent.map((e) => e.spilledChars))} characters of over-cap context to files`);
    if (d.byHandler.length) {
      L.push(`  ${pad('handler', 22)}${rpad('runs', 7)}${rpad('no-op %', 9)}${rpad('cpu med', 9)}${rpad('wall med', 10)}  outcomes`);
      for (const h of d.byHandler) {
        const o = Object.entries(h.outcomes).map(([k, v]) => `${k} ${v}`).join(', ');
        L.push(`  ${pad(h.handler, 22)}${rpad(h.runs, 7)}${rpad(h.noOp.rate === null ? '-' : h.noOp.rate, 9)}${rpad(f1(h.cpuMs.median), 9)}${rpad(f1(h.wallMs.median), 10)}  ${o}`);
      }
    }
  }
  if (res.slowCauses) { L.push(''); L.push(slowCausesLine(res.slowCauses)); }
  return L.join('\n');
}
