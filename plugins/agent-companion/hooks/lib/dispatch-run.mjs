// The hook dispatcher's runner: starts the handlers of one hook event, each in its own worker thread (or, in the `processes`
// fallback mode, its own child process), waits for them under per-handler timeouts and a dispatcher self-deadline, and hands back
// one result per started handler for dispatch-merge.mjs. hooks/dispatch.mjs is the entry point; docs/adr/0013-hook-dispatcher.md
// says why. Imports node built-ins and dispatch-*.mjs only: nothing here may load context.mjs before the reply is printed. (The notice
// gate, notice-gate.mjs, is imported only for a prompt that carries a paused-worker notice or when notices are held for the session.)
//
// A handler's failure is its own result and nothing else: a throw, a hang past its timeout, a process.exit, an exit code, more
// than MAX_OUT_BYTES of output each end that handler's worker (or child) and mark that handler's result, while the others run to
// the end. The dispatcher never throws out of runHandlers().
import { readFileSync, readdirSync, writeFileSync, unlinkSync, mkdirSync, statSync, renameSync, appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { selectHandlers } from './dispatch-match.mjs';
import { mergeResults } from './dispatch-merge.mjs';
import { redact } from './redact.mjs';
import { heldDir, hasLiveFiles } from './dispatch-held.mjs';
import { stateRoot } from './dispatch-state.mjs';

export const PY_WORD = /(?:^|[^A-Za-z0-9_.])(?:python|pythonw|py|pyw)\d*(?:\.\d+)?(?:-(?:32|64|arm64))?(?:\.exe)?(?![A-Za-z0-9_])/i; // 0.36.22: a python launcher as a word (python3, py -3, C:\x\python.exe), not the letters in copy or happy; same test as netCandidate

/** A handler's stdout (and, separately, its stderr) past this many bytes ends the handler: its result is a crash, not a reply. */
export const MAX_OUT_BYTES = 3 * 1024 * 1024;
/** A row without a usable timeout gets this many seconds (the largest timeout hooks.json ever carried). */
export const DEFAULT_TIMEOUT_S = 15;
/** The dispatcher answers at the largest handler timeout of the event plus this many ms, with what it has. */
export const SELF_DEADLINE_MARGIN_MS = 1000;
/** After a worker exits, how long to wait for the last of its stdout to arrive. */
const DRAIN_WAIT_MS = 250;
/** After terminate()/kill(), how long to wait for the exit event before giving the handler up. Kept below SELF_DEADLINE_MARGIN_MS, so a
 * handler its own row timer stopped gives up before the dispatcher's self-deadline, which then finds nothing left to wait for. */
export const TERMINATE_WAIT_MS = 800;

/** After the reply is flushed, how long the dispatcher waits for worker threads that are still stopping before it ends the process by force. */
export const FORCE_EXIT_GRACE_MS = 700;

export const MODES = Object.freeze(['threads', 'processes']);

// ---- worker threads still alive ---------------------------------------------------------------------------------------------------
// process.exit() joins every worker thread, and a thread stuck in a blocking native call (spawnSync, sync I/O) never ends:
// worker.terminate() cannot interrupt it. Measured on Windows (Node 26): process.exit() and process.reallyExit() both wait for the
// stuck thread (30 s for a 30 s child). So the entry point asks here before it exits.
const liveWorkers = new Set();
export const liveWorkerCount = () => liveWorkers.size;

// Which handlers of this dispatch are still running, for the slow-run record (lib/dispatch-probe.mjs). Bookkeeping only: it never
// changes a result, and the `.then` below has a rejection handler so it cannot raise one of its own.
const progress = new Map();
/** [{ id, started, ms, outcome }] for every handler this process started; `ms` is null while it runs. */
export const handlerProgress = () => [...progress.entries()].map(([id, s]) => ({ id, started: s.started, ms: s.ms, outcome: s.outcome }));
function trackProgress(row, run) {
  try {
    const s = { started: Date.now(), ms: null, outcome: null };
    progress.set(row.id, s);
    run.promise.then((r) => { s.ms = r && Number.isFinite(r.ms) ? r.ms : Date.now() - s.started; s.outcome = (r && r.outcome) || 'ok'; }, () => {});
  } catch { /* bookkeeping only */ }
}
/** Resolve true once every worker thread has ended, false after `ms` with some still alive. */
export function drainWorkers(ms) {
  if (!liveWorkers.size) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => { clearInterval(iv); resolve(liveWorkers.size === 0); }, ms);
    const iv = setInterval(() => { if (!liveWorkers.size) { clearTimeout(t); clearInterval(iv); resolve(true); } }, 10);
  });
}
/**
 * End this process now without waiting for stuck worker threads. A kill is the only exit that does not join them; its exit code is
 * the platform's kill result (code 1 on Windows, measured; elsewhere the process dies by signal SIGKILL, not measured against the
 * harness), not 0 or 2. The reply is already flushed, and Claude Code applies the fields of a valid JSON reply whatever the exit
 * code ("Exit code output", hooks reference). Plain-text output counts only on exit 0 and an empty reply is a non-blocking error
 * on any other code: dispatch.mjs prints `{}` first in that case. Falls back to process.exit().
 */
export function forceExit(code) {
  try { process.kill(process.pid, 'SIGKILL'); } catch { /* fall through */ }
  try { process.reallyExit(code); } catch { /* fall through */ }
  process.exit(code);
}

// ---- the in-flight marker ---------------------------------------------------------------------------------------------------------
// A dispatcher the V8 worker abort (nodejs/node#67550) or a kill ends leaves no JS behind. So each dispatcher writes one small file
// before it starts the handlers and removes it when it has printed its reply; the next dispatcher's post-reply step turns a marker
// whose process is gone (or very old) into a hook-timing row `{ hook: "dispatch-aborted", via: "dispatch", outcome: "aborted" }`.
// `node scripts/hook-timing.mjs` counts those. The state root (dispatch-state.mjs) is resolved the way context.mjs stateRootPath() does, and
// tests/dispatch-worker-safety.test.mjs checks the two agree.
export { stateRoot };
export function inflightDir(env = process.env) {
  return join(stateRoot(env), 'telemetry', 'dispatch-inflight');
}
/** How many characters of the command the marker keeps. */
export const MARKER_CMD_HEAD = 60;
/**
 * The first MARKER_CMD_HEAD characters of a command, on one line, with secrets redacted: the WHOLE command is redacted first (redact()
 * looks at 64 KB at most), then cut, so a token or a quoted value that straddles the cut is replaced whole. Backticks are dropped (the
 * notice wraps the head in them). '' when there is no command.
 */
export function commandHead(command) {
  if (typeof command !== 'string' || !command) return '';
  try {
    const one = redact(command).replace(/\s+/g, ' ').replace(/`/g, "'").trim();
    return one.length > MARKER_CMD_HEAD ? `${one.slice(0, MARKER_CMD_HEAD - 3)}...` : one;
  } catch { return ''; }
}
/** Write the marker; returns its path, or '' when it could not be written (fail open). */
export function markStart({ event, group, payload, rows, mode, env = process.env, now = Date.now(), pid = process.pid }) {
  try {
    const dir = inflightDir(env);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${pid}-${now}.json`);
    const p = payload || {};
    // agent_id and the command head tell the cutoff notice (sweepAborted) whom to warn and what ran unchecked. Only a PreToolUse call has a
    // command worth naming, so the head is built for that event alone.
    const head = event === 'PreToolUse' && p.tool_input ? commandHead(p.tool_input.command) : '';
    writeFileSync(file, JSON.stringify({
      at: now, pid, event, group: group || null, mode,
      tool: typeof p.tool_name === 'string' ? p.tool_name : null,
      call: typeof p.tool_use_id === 'string' && p.tool_use_id ? p.tool_use_id : null,
      session_id: String(p.session_id ?? ''),
      ...(typeof p.agent_id === 'string' && p.agent_id ? { agent_id: p.agent_id } : {}),
      ...(head ? { cmd: head } : {}),
      handlers: (rows || []).map((r) => r.id),
    }));
    return file;
  } catch { return ''; }
}
export function clearStart(file) {
  if (!file) return;
  // A virus scanner or indexer can hold a just-created file for a few ms on Windows (EBUSY, EPERM): a marker that stayed would turn
  // a good run into a false `aborted` row, so those codes are retried a few times (a missing file is done).
  for (let i = 0; i < 4; i++) {
    try { unlinkSync(file); return; } catch (e) {
      if (!e || e.code === 'ENOENT' || i === 3) return;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (i + 1)); } catch { /* no wait: retry at once */ }
    }
  }
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!e && e.code === 'EPERM'; } };
/** A marker older than this is aborted even if its pid is alive (the pid may have been reused). The longest entry timeout is 30 s (PreToolUse). */
export const INFLIGHT_STALE_MS = 120000;
/** How long a marker whose cutoff notice could not be queued stays for the next sweep to try again. */
const CUTOFF_RETRY_MS = 600000;
/**
 * Markers of other dispatchers that are gone, as hook-timing rows; their files are removed. `self` is this process's own marker.
 * `notify(orphan)` is called once for each gone PreToolUse marker (the call ran without its checks), with
 * `{ at, event, tool, call, session_id, agent_id, cmd, nowMs }`; the dispatcher passes the one that queues the cutoff notice. It runs
 * BEFORE the marker is removed and must be synchronous: nothing may await between the claim of a marker and its notice, because the
 * dispatcher's 4 s backstop can end the process at any await. A marker is claimed by renaming it (one sweeper wins, so a notice is queued
 * once even when two dispatchers sweep together), the notice is queued, then the claim is removed. A throw from `notify` is ignored;
 * a return of exactly `false` (the queue could not be written) puts the marker back so the next sweep tries again, for 10 minutes.
 */
export function sweepAborted({ self = '', env = process.env, nowMs = Date.now(), limit = 50, notify = null } = {}) {
  const rows = [];
  try {
    const dir = inflightDir(env);
    const names = readdirSync(dir).filter((n) => n.endsWith('.json'));
    for (const n of names.slice(0, limit)) {
      const f = join(dir, n);
      if (f === self) continue;
      let m = null;
      try { m = JSON.parse(readFileSync(f, 'utf8')); } catch { /* torn write or foreign file: treat as empty */ }
      const at = m && Number.isFinite(m.at) ? m.at : (() => { try { return statSync(f).mtimeMs; } catch { return nowMs; } })();
      const gone = !(m && Number.isInteger(m.pid) && pidAlive(m.pid));
      if (!gone && nowMs - at < INFLIGHT_STALE_MS) continue;
      if (gone && nowMs - at < 2000) continue; // a marker still being written, or a process mid-exit
      const claim = `${f}.claimed`;
      try { renameSync(f, claim); } catch { continue; }
      let retry = false;
      if (m && notify && m.event === 'PreToolUse') {
        try {
          retry = notify({
            at, event: m.event, tool: m.tool ?? null, call: m.call ?? null, session_id: String(m.session_id ?? ''),
            agent_id: typeof m.agent_id === 'string' ? m.agent_id : '', cmd: typeof m.cmd === 'string' ? m.cmd : '', nowMs,
          }) === false;
        } catch { /* the notice is best effort */ }
      }
      if (retry && nowMs - at < CUTOFF_RETRY_MS) { try { renameSync(claim, f); continue; } catch { /* could not put it back: drop it */ } }
      try { unlinkSync(claim); } catch { /* a leftover .claimed file is not a marker: it is never swept again */ }
      if (!m) continue;
      // A handler-shaped row (via dispatch, a hook other than "dispatch"): scripts/lib/hook-timing.mjs keeps it with only an end
      // time, counts it by outcome and never mistakes it for a process of the window. Its time is the event's, not the sweep's.
      rows.push({
        at: new Date(nowMs).toISOString(), hook: 'dispatch-aborted', handler: 'dispatch-aborted', event: m.event ?? null,
        tool: m.tool ?? null, call: m.call ?? null, session_id: String(m.session_id ?? ''), group: m.group ?? null,
        handlers: Array.isArray(m.handlers) ? m.handlers.length : 0, via: 'dispatch', mode: m.mode ?? null, outcome: 'aborted',
        out: false, chars: 0, wall_ms: 0, t0: Math.round(at), t1: Math.round(at), pid: m.pid,
      });
    }
  } catch { /* no directory: nothing aborted */ }
  return rows;
}

// ---- the hook cutoff notice ------------------------------------------------------------------------------------------------------
// Claude Code kills a command hook at its timeout and tells only the transcript, never the model; a timed-out PreToolUse hook does not
// block, so the call ran without the dispatcher's checks. sweepAborted finds the marker the killed dispatcher left behind and the
// dispatcher queues the notice below, keyed to that session and agent, in a queue file of its own next to the runaway queue
// (state/runaway-queue/<session>[.agent-<id>].cutoff.jsonl). The next PostToolUse of the same session and agent delivers it once
// (hooks/advisory-b.mjs tick, lib/advisory-b.mjs cutoffNotices). Nothing here imports lib/context.mjs or lib/runaway.mjs: it is fs and
// path only, so the notice is on disk before the dispatcher's first await after its sweep. tests/hook-cutoff-notice.test.mjs checks
// that the file name agrees with the one lib/advisory-b.mjs drains.
const queueSafe = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
export function cutoffQueueFile(sessionId, agentId = '', env = process.env) {
  const base = queueSafe(sessionId);
  return join(stateRoot(env), 'state', 'runaway-queue', agentId ? `${base}.agent-${queueSafe(agentId)}.cutoff.jsonl` : `${base}.cutoff.jsonl`);
}
/** Queue one cutoff notice synchronously. true: queued; false: the file could not be written; null: no session, nobody to tell. */
export function queueCutoffNotice(sessionId, text, agentId = '', env = process.env) {
  if (!sessionId) return null;
  try {
    const f = cutoffQueueFile(sessionId, agentId, env);
    mkdirSync(dirname(f), { recursive: true });
    appendFileSync(f, `${JSON.stringify({ at: new Date().toISOString(), text })}\n`);
    return true;
  } catch { return false; }
}
/** The timeout in seconds hooks/hooks.json gives an event's dispatcher entry, or 0 when it cannot be read. */
export function hookTimeoutSeconds(event, file = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks.json')) {
  try {
    const g = JSON.parse(readFileSync(file, 'utf8')).hooks?.[event];
    const t = Number(g?.[0]?.hooks?.[0]?.timeout);
    return t > 0 ? t : 0;
  } catch { return 0; }
}
/** The notice for one orphaned PreToolUse marker (fields as sweepAborted passes them to notify). */
export function cutoffNoticeText(o, { timeoutS = 0 } = {}) {
  const age = Math.max(0, Math.round(((Number(o.nowMs) || Date.now()) - (Number(o.at) || Date.now())) / 1000));
  const secs = timeoutS > 0 ? Math.min(age, timeoutS) : age; // stopped at its limit; a shorter age means it ended sooner
  const hms = new Date(Number(o.at) || Date.now()).toISOString().slice(11, 19);
  const what = `${o.tool || 'tool'} call at ${hms}Z${o.cmd ? ` (\`${o.cmd}\`)` : ''}`;
  return `Your ${what} ran without agent-companion's safety checks: the check was stopped after ${secs} s, by a stall or an abort. Check that it did what you meant.`;
}

// A copy of REVIEWER_OFF_HOOKS in context.mjs (that file cannot be loaded before the reply is printed). tests/dispatch-run.test.mjs
// fails when the two lists differ.
export const REVIEWER_OFF_HOOKS = Object.freeze([
  'delegation-guard', 'standing-rules', 'advisory-b', 'session-delta', 'struggle-detector', 'settings-journal',
  'self-update', 'scout-surface', 'ladder-check', 'git-brief', 'telemetry-send',
  'spawn-guard', 'spawn-log', 'resume-guard', 'coordinator-gate', 'subagent-brevity', 'review-verdict', 'runaway-check', 'runaway-notice',
  'question-dialog', 'cloud-routine-pin', 'routine-placement', 'routine-pin-check',
]);

// ---- the hook_dispatch_mode option ------------------------------------------------------------------------------------------------
// Read the way context.mjs opt() reads every option, without loading context.mjs: the environment first
// (CLAUDE_PLUGIN_OPTION_<KEY> uppercased, then the verbatim key), then the settings home <state root>/config/settings.json. Anything
// but a known mode, an unreadable file and a missing key all resolve to `threads`.
export function dispatchMode(env = process.env) {
  const key = 'hook_dispatch_mode';
  let raw;
  for (const name of [`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`, `CLAUDE_PLUGIN_OPTION_${key}`]) {
    if (env[name] !== undefined && env[name] !== '') { raw = env[name]; break; }
  }
  if (raw === undefined) {
    try {
      const root = env.AGENT_COMPANION_STATE_DIR || join(env.CLAUDE_CONFIG_DIR || join(env.USERPROFILE || env.HOME || '', '.claude'), 'agent-companion');
      const v = JSON.parse(readFileSync(join(root, 'config', 'settings.json'), 'utf8').replace(/^﻿/, ''))[key];
      if (typeof v === 'string') raw = v;
    } catch { /* no file, or not JSON: the default */ }
  }
  const mode = String(raw ?? '').trim().toLowerCase();
  return MODES.includes(mode) ? mode : 'threads';
}

// ---- the registry ----------------------------------------------------------------------------------------------------------------
// hooks/handlers.json: a JSON array of rows { id, event, matcher, args, timeout, group?, updatesInputFor?, isolate? } in registration order.
// `isolate: "process"` runs that row in a child process in every mode. It is the escape hatch for a handler script that has no
// top-level await of its own but imports a module that has one: such a script aborts the whole dispatcher inside a worker thread
// (V8 bug, nodejs/node#67550; docs/adr/0013-hook-dispatcher.md, "Worker entry modules"). tests/dispatch-worker-safety.test.mjs
// fails for a script that needs the flag and does not carry it.
// null when the file is missing, unreadable, not an array, or holds no usable row; the dispatcher then prints nothing and exits 0.
// A row that is not an object with a string id, a string event and a non-empty args array starting with a string is dropped.
export function loadRegistry(file) {
  let rows;
  try { rows = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const ok = rows.filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && r.id && typeof r.event === 'string'
    && Array.isArray(r.args) && r.args.length > 0 && typeof r.args[0] === 'string' && r.args[0]);
  return ok.length ? ok : null;
}

// The script of a row: its name without a directory part (a row never reaches outside the hooks directory).
export const scriptName = (row) => basename(String(row.args[0]));
export const handlerName = (row) => scriptName(row).replace(/\.mjs$/i, '');

export const isolatesProcess = (row) => !!row && row.isolate === 'process';

export function timeoutMs(row) {
  const s = Number(row && row.timeout);
  return (Number.isFinite(s) && s > 0 ? s : DEFAULT_TIMEOUT_S) * 1000;
}

// ---- one handler -----------------------------------------------------------------------------------------------------------------
// Both runners return { promise, abort(reason) }. The promise always resolves (never rejects) to
//   { id, exit, stdout, stderr, timedOut, crashed, ms, outcome, started, reason?, updatesInputFor? }
// outcome: ok | timeout | crash | exit:<n>. `exit` is the handler's exit code (1 for a crash or a timeout).
function makeCollector(row, startedAt) {
  const st = {
    out: [], err: [], outBytes: 0, errBytes: 0, exit: null, timedOut: false, crashed: false, reason: null, done: false,
  };
  const result = () => {
    const ms = Date.now() - startedAt;
    const stdout = st.crashed || st.timedOut ? '' : Buffer.concat(st.out).toString('utf8');
    const stderr = Buffer.concat(st.err).toString('utf8').slice(0, 64 * 1024);
    const exit = st.exit === null || st.crashed || st.timedOut ? 1 : st.exit;
    const outcome = st.timedOut ? 'timeout' : st.crashed ? 'crash' : exit === 0 ? 'ok' : `exit:${exit}`;
    const r = { id: row.id, exit, stdout, stderr, timedOut: st.timedOut, crashed: st.crashed, ms, outcome, started: startedAt, chars: st.outBytes };
    if (st.reason) r.reason = st.reason;
    if (row.updatesInputFor !== undefined) r.updatesInputFor = row.updatesInputFor;
    return r;
  };
  return { st, result };
}

function runInWorker(row, ctx) {
  const startedAt = Date.now();
  const { st, result } = makeCollector(row, startedAt);
  let resolveIt;
  const promise = new Promise((r) => { resolveIt = r; });
  let worker = null;
  let timer = null;
  let giveUp = null;
  const finish = () => {
    if (st.done) return;
    st.done = true;
    clearTimeout(timer); clearTimeout(giveUp);
    resolveIt(result());
  };
  const stop = () => {
    if (!worker) { finish(); return; }
    if (giveUp) return; // idempotent: a second stop (the self-deadline's abort) must not push an armed give-up later
    try { worker.terminate().catch(() => {}); } catch { /* already gone */ }
    giveUp = setTimeout(finish, TERMINATE_WAIT_MS); // a worker that will not die must not hold the reply
  };
  try {
    worker = new Worker(join(ctx.hooksDir, scriptName(row)), {
      argv: row.args.slice(1).map(String),
      workerData: { acDispatch: { stdin: ctx.stdin, handlerId: row.id, event: ctx.event } },
      stdout: true,
      stderr: true,
      env: ctx.env,
    });
  } catch (e) {
    st.crashed = true; st.reason = 'start-failed'; st.err.push(Buffer.from(String((e && e.message) || e)));
    finish();
    return { promise, abort() { finish(); } };
  }
  liveWorkers.add(worker);
  worker.once('exit', () => { liveWorkers.delete(worker); });
  let stdoutEnded = false;
  worker.stdout.on('data', (c) => {
    if (st.done) return;
    st.outBytes += c.length;
    if (st.outBytes > MAX_OUT_BYTES) { st.crashed = true; st.reason = 'output-cap'; st.out = []; stop(); return; }
    st.out.push(c);
  });
  worker.stdout.on('end', () => { stdoutEnded = true; });
  worker.stderr.on('data', (c) => {
    if (st.done) return;
    st.errBytes += c.length;
    if (st.errBytes > MAX_OUT_BYTES) { st.crashed = true; st.reason = 'output-cap'; st.err = []; stop(); return; }
    st.err.push(c);
  });
  worker.on('error', (e) => {
    st.crashed = true; st.reason = st.reason || 'uncaught';
    try { st.err.push(Buffer.from(String((e && e.stack) || e))); } catch { /* best effort */ }
  });
  worker.on('exit', (code) => {
    st.exit = code;
    // The stdout stream delivers what was written before the exit a moment later: wait for its end (bounded), then answer.
    if (stdoutEnded) { setImmediate(finish); return; }
    const t = setTimeout(finish, DRAIN_WAIT_MS);
    worker.stdout.once('end', () => { clearTimeout(t); setImmediate(finish); });
  });
  timer = setTimeout(() => { if (st.done) return; st.timedOut = true; st.reason = 'timeout'; stop(); }, ctx.timeoutMs ?? timeoutMs(row));
  return {
    promise,
    abort(reason) { if (st.done) return; st.timedOut = true; st.reason = reason || 'deadline'; stop(); },
  };
}

const STDIO_BLOCKING = fileURLToPath(new URL('./stdio-blocking.cjs', import.meta.url));
/**
 * Node flags for a handler's child process. On macOS and Linux a child's stdout pipe is written asynchronously, so a handler that
 * prints a large reply with process.stdout.write() and then calls process.exit() loses the part still queued (measured on Linux CI:
 * a 2 MB reply arrived as about 140 KB). The preload makes those writes blocking; Windows needs none (its pipes are synchronous).
 */
export function childNodeArgs(platform = process.platform) {
  return platform === 'win32' ? [] : ['--require', STDIO_BLOCKING];
}

function runInProcess(row, ctx) {
  const startedAt = Date.now();
  const { st, result } = makeCollector(row, startedAt);
  let resolveIt;
  const promise = new Promise((r) => { resolveIt = r; });
  let child = null;
  let timer = null;
  let giveUp = null;
  const finish = () => {
    if (st.done) return;
    st.done = true;
    clearTimeout(timer); clearTimeout(giveUp);
    resolveIt(result());
  };
  const stop = () => {
    if (giveUp) return; // idempotent, as in runInWorker
    try { if (child) child.kill(); } catch { /* already gone */ }
    giveUp = setTimeout(finish, TERMINATE_WAIT_MS);
  };
  try {
    child = spawn(process.execPath, [...childNodeArgs(), join(ctx.hooksDir, scriptName(row)), ...row.args.slice(1).map(String)], {
      env: ctx.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    st.crashed = true; st.reason = 'start-failed'; st.err.push(Buffer.from(String((e && e.message) || e)));
    finish();
    return { promise, abort() { finish(); } };
  }
  child.stdin.on('error', () => { /* a handler that never reads its input */ });
  try { child.stdin.end(ctx.stdin); } catch { /* the child is gone */ }
  child.stdout.on('data', (c) => {
    if (st.done) return;
    st.outBytes += c.length;
    if (st.outBytes > MAX_OUT_BYTES) { st.crashed = true; st.reason = 'output-cap'; st.out = []; stop(); return; }
    st.out.push(c);
  });
  child.stderr.on('data', (c) => {
    if (st.done) return;
    st.errBytes += c.length;
    if (st.errBytes > MAX_OUT_BYTES) { st.crashed = true; st.reason = 'output-cap'; st.err = []; stop(); return; }
    st.err.push(c);
  });
  child.on('error', (e) => {
    st.crashed = true; st.reason = st.reason || 'start-failed';
    try { st.err.push(Buffer.from(String((e && e.message) || e))); } catch { /* best effort */ }
    finish();
  });
  child.on('close', (code, signal) => { st.exit = code === null && signal ? 1 : code; finish(); });
  timer = setTimeout(() => { if (st.done) return; st.timedOut = true; st.reason = 'timeout'; stop(); }, ctx.timeoutMs ?? timeoutMs(row));
  return {
    promise,
    abort(reason) { if (st.done) return; st.timedOut = true; st.reason = reason || 'deadline'; stop(); },
  };
}

// ---- one event -------------------------------------------------------------------------------------------------------------------
// Which rows of `rows` run for this call: the event, matcher and group filter of selectHandlers(), minus the reviewer-session skip
// (a handler on REVIEWER_OFF_HOOKS is not started when AC_REVIEWER_SESSION=1; today it exits 0 at import with no output).
export function planHandlers({ rows, event, payload, group, env = process.env }) {
  const picked = selectHandlers(rows, event, payload, { group });
  const reviewer = String((env && env.AC_REVIEWER_SESSION) || '') === '1';
  if (!reviewer) return { run: picked, skipped: [] };
  const run = []; const skipped = [];
  for (const r of picked) (REVIEWER_OFF_HOOKS.includes(handlerName(r)) ? skipped : run).push(r);
  return { run, skipped };
}

// Start every row at once (the handlers run in parallel, as separate hooks do), wait for all of them or for the self-deadline, and
// return { results (registry order), deadlineHit, wallMs, mode }. Never throws.
export async function runHandlers({ rows, stdin, event, hooksDir, mode = 'threads', env = process.env, deadlineMs }) {
  const t0 = Date.now();
  // A row with `isolate: "process"` always gets its own child process, even in threads mode (see isolatesProcess()).
  const starter = (row) => (mode === 'processes' || isolatesProcess(row) ? runInProcess : runInWorker);
  const runs = [];
  for (const row of rows) {
    try { const run = starter(row)(row, { stdin, event, hooksDir, env }); runs.push(run); trackProgress(row, run); } catch (e) {
      const r = { id: row.id, exit: 1, stdout: '', stderr: String((e && e.message) || e), timedOut: false, crashed: true, ms: 0, outcome: 'crash', started: Date.now(), chars: 0, reason: 'start-failed' };
      if (row.updatesInputFor !== undefined) r.updatesInputFor = row.updatesInputFor;
      runs.push({ promise: Promise.resolve(r), abort() {} });
    }
  }
  const limit = deadlineMs ?? (rows.reduce((m, r) => Math.max(m, timeoutMs(r)), 0) + SELF_DEADLINE_MARGIN_MS);
  let deadlineHit = false;
  let deadlineTimer = null;
  const deadline = new Promise((res) => { deadlineTimer = setTimeout(() => { deadlineHit = true; res(); }, limit); });
  await Promise.race([Promise.all(runs.map((r) => r.promise)), deadline]);
  clearTimeout(deadlineTimer);
  // Every runner resolves within TERMINATE_WAIT_MS of an abort, so waiting for them all stays bounded.
  if (deadlineHit) for (const r of runs) r.abort('deadline');
  const results = await Promise.all(runs.map((r) => r.promise));
  return { results, deadlineHit, wallMs: Date.now() - t0, mode };
}

// ---- the whole dispatch ----------------------------------------------------------------------------------------------------------
function parsePayload(stdin) {
  try {
    let raw = typeof stdin === 'string' ? stdin : '';
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const p = raw.trim() ? JSON.parse(raw) : null;
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch { return {}; }
}

// registry rows + one stdin text -> { stdout, stderr, exit, results, meta, payload, started, skipped, deadlineHit, mode }
// stdout/stderr/exit are what the dispatcher prints and exits with. A registry that is missing or bad: nothing printed, exit 0.
// ---- the notice gate (UserPromptSubmit) ------------------------------------------------------------------------------------------
// Both calls fail open: whatever goes wrong, the prompt is handled as if the gate were not there.
const PAUSED_SUMMARY = 'is waiting on its own background work';
async function holdPrompt(payload, env) {
  try {
    const p = payload && payload.prompt;
    if (typeof p !== 'string' || !p.includes(PAUSED_SUMMARY)) return null; // the common prompt: one string search, nothing loaded
    const { holdNotice } = await import('./notice-gate.mjs');
    return await holdNotice(payload, { root: stateRoot(env), env });
  } catch { return null; }
}

// After the handlers: held texts go out as one more additionalContext piece, last, in the room the others left. Skipped when a handler
// blocked the prompt (it is not a turn then, nothing may be marked handed over).
async function addHandover(payload, results, env) {
  try {
    const sid = payload && payload.session_id;
    if (typeof sid !== 'string' || !sid) return;
    const root = stateRoot(env);
    try { if (!hasLiveFiles(readdirSync(heldDir(root, sid)))) return; } catch { return; } // nothing to hand over for this session: no import
    if (results.some((r) => r.exit === 2 || /"decision"\s*:\s*"block"/.test(r.stdout || ''))) return;
    const { takeHeld } = await import('./notice-gate.mjs');
    const othersChars = results.reduce((n, r) => n + (r.stdout || '').length, 0);
    const text = await takeHeld(payload, { root, othersChars });
    if (!text) return;
    const stdout = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });
    results.push({ id: 'notice-hold.handover', exit: 0, stdout, stderr: '', timedOut: false, crashed: false, ms: 0, outcome: 'ok', started: Date.now(), chars: stdout.length });
  } catch { /* fail open */ }
}

export async function dispatch({ event, group, stdin, registryPath, rows, hooksDir, env = process.env, mode, mark = false }) {
  const empty = { stdout: '', stderr: '', exit: 0, results: [], meta: null, payload: {}, started: [], skipped: [], deadlineHit: false, mode: mode || 'threads', registry: false };
  if (!event) return empty;
  const reg = rows || (registryPath ? loadRegistry(registryPath) : null);
  if (!reg) return empty;
  const payload = parsePayload(stdin);
  const dir = hooksDir || (registryPath ? dirname(registryPath) : '.');
  const useMode = mode || dispatchMode(env);
  // The hold decision comes before every other handler: a held prompt runs none of them and writes no state of theirs.
  if (event === 'UserPromptSubmit') {
    const held = await holdPrompt(payload, env);
    if (held) {
      const chars = held.stdout.length;
      return { ...empty, payload, mode: useMode, registry: true, stdout: held.stdout, meta: { mode: 'single', emitters: ['notice-hold'], ignored: [], conflicts: [], droppedUpdatedInput: false, over: false, chars, blockedBy: [], spilled: 0, spills: [] } };
    }
  }
  const { run, skipped } = planHandlers({ rows: reg, event, payload, group, env });
  const out = { ...empty, payload, skipped, mode: useMode, registry: true };
  if (!run.length) return out;
  out.started = run;
  if (mark) out.marker = markStart({ event, group, payload, rows: run, mode: useMode, env });
  const ran = await runHandlers({ rows: run, stdin, event, hooksDir: dir, mode: useMode, env });
  out.results = ran.results;
  out.deadlineHit = ran.deadlineHit;
  if (event === 'UserPromptSubmit') await addHandover(payload, ran.results, env);
  try {
    const merged = mergeResults({ event, toolName: typeof payload.tool_name === 'string' ? payload.tool_name : undefined, results: ran.results });
    out.stdout = merged.stdout; out.stderr = merged.stderr; out.exit = merged.exit; out.meta = merged.meta;
  } catch { /* a merge that throws prints nothing: fail open */ }
  // The python_stdin_guard safety net (lib/python-stdin-net.mjs): poll-guard stands down for an empty heredoc on `python3 -` because
  // bash-tail rewrites it; when the merged reply does not carry that fix (a handler lost, a served call, a rewrite that did not
  // happen) the call is refused here. Only a Bash call whose command has a heredoc and "py" in it loads the module.
  if (event === 'PreToolUse' && payload.tool_name === 'Bash') {
    try {
      const c = payload.tool_input && payload.tool_input.command;
      if (typeof c === 'string' && c.includes('<<') && PY_WORD.test(c)) {
        const { pythonStdinNet } = await import('./python-stdin-net.mjs');
        const net = pythonStdinNet(payload, out.stdout);
        if (net) {
          const extra = { id: 'python-stdin.net', exit: 0, stdout: net.reply, stderr: '', timedOut: false, crashed: false, ms: 0, outcome: 'ok', started: Date.now(), chars: net.reply.length };
          out.results = [...ran.results, extra];
          const m2 = mergeResults({ event, toolName: payload.tool_name, results: out.results });
          out.stdout = m2.stdout; out.stderr = m2.stderr; out.exit = m2.exit; out.meta = m2.meta;
        }
      }
    } catch { /* fail open: the merged reply stands */ }
  }
  return out;
}

// ---- telemetry rows --------------------------------------------------------------------------------------------------------------
// The rows the dispatcher itself writes, as plain objects (context.mjs appendHookTimingRows() adds `v` and writes them):
//  - one per handler the dispatcher ended itself, which therefore never reached its own exit listener (a terminated worker runs
//    none): outcome timeout, or crash for the output cap and a worker that did not start;
//  - one `hook: "dispatch"` row for the process: event, group, handlers (started), emitters, chars (printed), over, conflict,
//    cpu_ms and wall_ms of the whole process, mode, exit, plus deadline and skipped when set.
// `nowMs` is the end of the process, `t0` its start (both epoch ms), `cpuMs` the process's CPU.
export function timingRows({ event, group, run, payload, started, nowMs, t0, cpuMs, wallMs, forced = false }) {
  const sid = String((payload && payload.session_id) ?? '');
  const tool = payload && typeof payload.tool_name === 'string' ? payload.tool_name : null;
  const call = payload && typeof payload.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : null;
  const rows = [];
  const byId = new Map((started || []).map((r) => [r.id, r]));
  for (const r of run.results) {
    // A worker that throws runs its own exit listener (context.mjs writes outcome exit:1 from the thread), so only the endings
    // the dispatcher itself caused have no row of the handler's own: a timeout, the output cap, a worker that did not start.
    if (r.outcome !== 'timeout' && !(r.outcome === 'crash' && (r.reason === 'output-cap' || r.reason === 'start-failed'))) continue;
    const row = byId.get(r.id);
    rows.push({
      at: new Date(r.started + r.ms).toISOString(),
      hook: row ? handlerName(row) : r.id,
      event,
      tool,
      call,
      session_id: sid,
      cpu_ms: 0,
      wall_ms: Math.round(r.ms * 10) / 10,
      t0: r.started,
      t1: r.started + r.ms,
      handler: r.id,
      via: 'dispatch',
      out: r.chars > 0 && !r.timedOut && !r.crashed,
      outcome: r.outcome,
      chars: r.chars || 0,
    });
  }
  const meta = run.meta || {};
  const d = {
    at: new Date(nowMs).toISOString(),
    hook: 'dispatch',
    event,
    tool,
    call,
    session_id: sid,
    group: group || null,
    handlers: (started || []).length,
    emitters: Array.isArray(meta.emitters) ? meta.emitters.length : 0,
    chars: Number.isFinite(meta.chars) ? meta.chars : 0,
    over: !!meta.over,
    conflict: Array.isArray(meta.conflicts) ? meta.conflicts.length : 0,
    cpu_ms: Math.round(cpuMs / 100) / 10,
    wall_ms: Math.round(wallMs * 10) / 10,
    t0: Math.round(t0),
    t1: Math.round(t0 + wallMs),
    via: 'dispatch',
    mode: run.mode,
    exit: run.exit,
  };
  if (run.deadlineHit) d.deadline = true;
  if (forced) d.forced = true;
  if (run.skipped && run.skipped.length) d.skipped = run.skipped.length;
  rows.push(d);
  return rows;
}
