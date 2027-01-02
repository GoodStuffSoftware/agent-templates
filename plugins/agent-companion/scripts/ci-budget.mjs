#!/usr/bin/env node
// plugins/agent-companion/scripts/ci-budget.mjs: the machine-wide shared budget and
// resource queue. One implementation, shared by the repo's scripts/ci-local.mjs
// (kinds 'full' and 'targeted'; box units) and the cross-project CLI
// scripts/resource-queue.mjs (kind 'run': box units, named resources, RAM).
// Spec: docs/resource-queue.md (the one spec of the ledger format, the queue, the
// status schema and the sweep rules).
//
// Below is the original design note for ci-local.
//
// Replaces the one-run mutex (scripts/ci-lock.mjs, removed). Several ci-local and
// pre-push runs may go at once; the TOTAL number of test workers across all of
// them, plus the load from outside our runs that goes beyond the machine's
// headroom, stays under one budget that scales with the machine. A run that finds the box busy starts with fewer workers or
// waits in a fair queue. It never fails.
//
// The lease format and protocol (file names, fields, atomic rules, stale rules,
// units) are specified ONCE, in docs/resource-queue.md (CONTRIBUTING.md, "Shared
// CI budget", points there); other repos follow that spec. Ledger: budgetDir() below (machine-wide, repo-neutral,
// not in any worktree). One JSON file per holder:
//   lease-<id>.json   {id, pid, startedAt, heartbeatAt, repo, worktree, kind, units, heavy, heavyCost, label}
//   lease-<id>.hb     heartbeat sidecar: a timestamp, rewritten by a worker thread
//   ticket-<id>.json  a queued full run: {id, pid, createdAt, heartbeatAt, worktree, desired}
//   admit.lock        short mutex around "read the ledger, then write a lease"
// Create is an exclusive open ('wx'); update is write-temp-then-rename.
//
// Nothing here spawns a process, so nothing can open a window. The admission
// path reads os.cpus() twice (about 300 ms apart) and the ledger directory;
// that is all. Heartbeats come from a worker THREAD, not a child process.
//
// Units. A lease holds `units` plain workers and `heavy` heavy workers (test
// files that spawn many git/sh processes). It is charged
//   charge = units + heavy * heavyCost
// against the budget, and `heavy` counts toward the machine-wide heavy cap.
//
// Admission, full run (kind 'full'; takes a ticket and queues):
//   free  = budget - held - counted           (held = sum of live charges)
//   counted = max(0, external - (cores - budget)): the budget already leaves
//   `cores - budget` cores to outside work, so only outside load beyond that
//   headroom is charged again (counting all of it twice stalled a 12-slot job
//   behind a busy desktop for the full queue wait).
//   admit only when this run's ticket is the head of the queue (ordered by
//   (createdAt, pid)), fewer than maxFull full leases are live, and free >= 1;
//   grant = min(desired, free) plain units.
//   A run that finds NO live lease may always start with at least 1 unit, so
//   external load alone can never starve it.
// Admission, targeted run (kind 'targeted', "express"): 1 unit, no ticket,
//   admitted at once while held + 1 <= budget + express; otherwise it polls
//   (still with no ticket, so it never queues behind full suites).
// External load: busy = sum over cores of (1 - idleDelta/totalDelta) between
//   two os.cpus() samples; external = max(0, round(busy - held)), i.e. the
//   busy cores that our held units do not explain; admission charges only
//   `counted` of it (see above). The sampler is injectable.
// Load guard (reserve and re-sample). busy = the sampled busy cores, ours
//   included. The machine is "loaded" when busy > min(cores - reserve, cores *
//   loadPct / 100): fewer than `reserve` cores idle (interactive work and hooks
//   need them), or over loadPct percent busy. A loaded machine admits slowly: a
//   new full lease gets one worker, and a resize grants at most one worker per lane
//   (a lease already larger is cut to one). Every grow re-samples, and a resize
//   with {resample: true} re-samples even when it asks for no more than it holds,
//   which ci-local does between slices of a long pass. Not loaded: admission is
//   as above. See also lowerOwnPriority().
// Transition: a worktree on 0.31.17 or earlier still takes the old mutex's slot
//   files and never asks this budget. Each live holder counts as one full run at
//   the default concurrency (legacyRunUnits), read-only. See readLegacy().
// Reclaim: a lease or ticket is stale when its pid is not alive OR its
//   heartbeat (the newer of heartbeatAt and the sidecar) is older than staleMs
//   (90 s). Stale entries are removed by whoever notices.

import {
  mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync, renameSync, unlinkSync, statSync, existsSync, openSync, readSync, closeSync, linkSync,
} from 'node:fs';
import {
  BOX, ruleOf, limitsFor, loadRules, capacityOf, claudeHome, ramReserveMb, liveVerdict, liveCeilingMs, appendClear, appendRotatingJsonl, recentClears, appendGrant, appendEnd, readGrants, summarizeGrants, scanStrays, NAME_RE, processTable, nativeSamplerOn,
} from './lib/resource-rules.mjs';
import { snapOnce, gpuOnce } from './lib/win-proc.mjs';
import { makeCardGate, ownProcessesOf, cardMarked, cardShown, markRefreshMs } from './lib/gpu-wait.mjs';
import { gpuOf, gpuFileMustStay, gpuSideFile, runningMs } from './lib/gpu-side.mjs';
import { thawPass } from './lib/gpu-thaw.mjs';
import {
  ALERT_DEFAULTS, runAlertCheck, recordAlertEvent, readAlertsState, openAlerts, lastGrantAt, minText,
} from './lib/queue-alerts.mjs';
import {
  reapTree, reapOrphans, readTree, writeTree, removeTree, listTrees, recordTree, normalizePolicy, parseNever,
  processSnapshot, realKill, treeFile, planReap,
} from './lib/reaper.mjs';
import {
  LIVE_DEFAULTS, overDeclared, sustainedPeak, hardCapRate, normalizeLive, usageKeys, readUse, writeUse, removeUse, measureOf, ramDiffers, makeUseTracker, appendUsage, expectedFor, holdLimitFor, effectiveBox, useFile,
  PROG_DEFAULTS, progFile, readProg, writeProg, procIo, makeProgressTracker, stuckOf,
} from './lib/live-capacity.mjs';
import { opt } from '../hooks/lib/context.mjs';
import { tmpNoteFile } from './lib/lease-tmp.mjs';
import { CANCEL_WAIT_MAX_MS } from './lib/run-control.mjs'; // one definition of the 10-minute limit (run-control imports no ledger code: no circle)
import { cloudQueueHint } from '../hooks/lib/cloud-runners.mjs';
import { join, basename, dirname, resolve } from 'node:path';
import {
  tmpdir, availableParallelism, cpus, constants as osConstants, getPriority, setPriority, freemem, totalmem,
} from 'node:os';
import { randomBytes } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export const DEFAULT_HEAVY_COST = 3;
export const DEFAULT_HEAVY_MAX = 2;
export const DEFAULT_EXPRESS = 2;
export const DEFAULT_POLL_MS = 1500;
export const DEFAULT_ANNOUNCE_MS = 60_000;
export const DEFAULT_STALE_MS = 90_000;
export const DEFAULT_HEARTBEAT_MS = 20_000;
export const DEFAULT_SAMPLE_MS = 300;
export const STATUS_SAMPLE_MS = 1000; // `status` can afford a longer window than admission's 300 ms
// Smoothing of the cpu-busy figure (cpu.busyHalfLifeS, cpu.busyStaleS in the rules file). Tuned on this project's 32-core
// Windows dev box, where one 300 ms sample swung 19.8 to 31.8 busy cores around a true 25: a 10 s half-life brings that
// within about 1.5 cores, and a file older than 30 s no longer describes the machine. Other hosts can change both.
export const DEFAULT_BUSY_HALF_LIFE_S = 10;
export const DEFAULT_BUSY_STALE_S = 30;
export const DEFAULT_HEAVY_MAX_WAIT_MS = 600_000;
export const DEFAULT_LOAD_PCT = 90; // busy share of the cores above which admission slows
export const DEFAULT_SLICE_FILES = 6; // test files per worker in one slice of a long pass
export const DEFAULT_QUEUE_MAX_WAIT_MS = 30 * 60_000; // a full run's queue wait
// How long a ledger that errors with a transient code is retried before the queue fails open. 60 s is a chosen default,
// long enough for an antivirus scan or indexer pass over the ledger folder to finish; CI_LOCAL_LEDGER_RETRY_MS changes it.
export const DEFAULT_LEDGER_RETRY_MS = 60_000;
export const DEFAULT_EXPRESS_MAX_WAIT_MS = 5 * 60_000; // a targeted run's wait
const LEGACY_MAX_AGE_MS = 45 * 60 * 1000; // the old mutex's own age cap
// A live holder's lock is never stolen inside this window. The slowest thing done under the lock is the
// hidden PowerShell process-table call (20 s timeout, resource-rules.mjs), once per unverified lease, so the
// holder also refreshes the lock's `at` before each such call (touchAdmit); the window only has to cover one call.
// A lock whose pid is dead is recovered at once whatever its age.
const ADMIT_STALE_MS = 60_000;
// A later ticket may start ahead of a blocked head only when it cannot delay it (see evaluateFit). After a head has
// been passed over this many times it blocks every later box user again (strict FIFO). 6: with a 16-unit budget
// and 2-4 unit lints that is about one full turnover of the box, enough to use the idle gap behind a lane-blocked
// head, and finite so a stream of small jobs can never keep a head waiting past that turnover.
export const BACKFILL_MAX_PASSES = 6;
// The tombstone of a cleared lease outlives 300 s for as long as the old holder's pid lives (see readState).
const TOMBSTONE_MAX_AGE_MS = 7 * 24 * 3600_000;
const DEBRIS_MAX_AGE_MS = 600_000; // *.tmp-* / *.stale-* left by a crash between write and rename
// Transient on Windows: an antivirus scanner, the search indexer or a reader without share-delete holds the file or folder
// for a moment, and open, rename and unlink fail with one of these (graceful-fs retries rename for the same three).
// Anything else (ENOSPC, EROFS, ENOENT of the ledger root, a bug) will not clear by waiting.
// EACCES is transient on Windows only: on Linux and macOS it is a permission setting that waiting will not change.
// An error from one ledger entry that is still inside its 10 s window (`ledgerEntry`, see readEntry) is retried the same way.
export const isTransientFsError = (err, platform = process.platform) => err?.ledgerEntry === true
  || ['EPERM', 'EBUSY', ...(platform === 'win32' ? ['EACCES'] : [])].includes(err?.code);

// Run a sync ledger step; on a transient error retry with backoff (50 ms doubling to 2 s) until `ctx.ledgerRetryMs` has
// passed, then rethrow with `retriedMs` set. A non-transient error is rethrown at once (retriedMs 0).
function retryLedgerStep(ctx, fn) {
  const start = ctx.now();
  for (let attempt = 0; ; attempt += 1) {
    try { return fn(); } catch (err) {
      const elapsed = ctx.now() - start;
      if (!isTransientFsError(err) || elapsed >= ctx.ledgerRetryMs) { err.retriedMs = isTransientFsError(err) ? elapsed : 0; throw err; }
      ctx.sleep(Math.max(1, Math.min(50 * 2 ** attempt, 2000, ctx.ledgerRetryMs - elapsed)));
    }
  }
}
export const MAX_RESERVATION_MS = 4 * 3600_000; // a reservation never lasts longer than this
export const MAX_PAUSE_MS = 4 * 3600_000; // nor does a hold on one's own queued entries

// The default `repo` label: the basename of the git top-level directory above
// `start` (the nearest ancestor holding `.git`, a directory or, in a linked
// worktree, a file), else the basename of `start`. Only fs calls, no process.
export function repoLabel(start) {
  const from = resolve(start || process.cwd());
  for (let d = from; ;) {
    if (existsSync(join(d, '.git'))) return basename(d) || 'unknown';
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return basename(from) || 'unknown';
}

// The project a path belongs to: like repoLabel, but a linked worktree (its .git
// is a file reading "gitdir: <main>/.git/worktrees/<name>") names the MAIN
// checkout, so every worktree of one repo shows the same project. Only fs calls.
export function projectLabel(start) {
  const from = resolve(start || process.cwd());
  for (let d = from; ;) {
    const g = join(d, '.git');
    if (existsSync(g)) {
      try {
        if (statSync(g).isFile()) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(g, 'utf8'));
          if (m) {
            const gd = resolve(d, m[1]).split(/[\\/]/);
            const i = gd.lastIndexOf('worktrees');
            if (i > 1 && gd[i - 1] === '.git') return gd[i - 2] || basename(d);
          }
        }
      } catch { /* fall back to the directory name */ }
      return basename(d) || 'unknown';
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return basename(from) || 'unknown';
}

// Repo-neutral and machine-wide, so other repos can take leases from the same
// budget. CI_BUDGET_DIR wins; else <claude home>/agent-companion/ci-budget on Windows,
// $XDG_RUNTIME_DIR/ci-budget elsewhere, else os.tmpdir()/ci-budget.
// Windows: NOT under %LOCALAPPDATA%. The Claude desktop app is MSIX-packaged, so its sessions' writes to
// %LOCALAPPDATA% land in the package's private copy (%LOCALAPPDATA%\Packages\<pkg>\LocalCache\Local) while
// Task Scheduler daemons see only the real folder: two ledgers, so nothing was counted across the split
// (confirmed live, 2026-11). The claude home is outside AppData and seen identically by both. It is the
// durable config root (a sibling of config/, which holds the resource rules), not state/, which is derived
// and deletable: a ledger deleted under live holders would let everyone over-admit.
export function budgetDir(env = process.env) {
  if (env.CI_BUDGET_DIR) return env.CI_BUDGET_DIR;
  if (process.platform === 'win32') return join(claudeHome(env), 'agent-companion', 'ci-budget');
  return env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, 'ci-budget') : join(tmpdir(), 'ci-budget');
}

// Ledgers older versions wrote on Windows (read-only here, counted toward capacity while those versions still
// run): the real %LOCALAPPDATA%\ci-budget and each MSIX package's private copy of it. A packaged process
// reading the real folder already sees the merged view; an unpackaged one sees only the real folder, so the
// private copies are listed too. Empty off Windows.
export function legacyLedgerDirs(env = process.env) {
  if (process.platform !== 'win32' || !env.LOCALAPPDATA) return [];
  const out = [join(env.LOCALAPPDATA, 'ci-budget')];
  const pk = join(env.LOCALAPPDATA, 'Packages');
  try {
    for (const name of readdirSync(pk)) out.push(join(pk, name, 'LocalCache', 'Local', 'ci-budget'));
  } catch { /* no packages */ }
  return out;
}

export function defaultBudget(cores) {
  return Math.max(2, Math.floor(cores * 0.5));
}

// Cores kept idle for interactive work and hooks: an eighth of the machine, at least one.
export function defaultReserve(cores) {
  return Math.max(1, Math.round(cores / 8));
}

// The busy-core count above which the machine counts as loaded and admission
// slows: the tighter of "fewer than `reserve` cores idle" and "more than
// `loadPct` percent busy".
export function overloadThreshold({ cores, reserve, loadPct }) {
  return Math.min(cores - reserve, (cores * loadPct) / 100);
}

// Run the calling process, and so every child it spawns, below normal priority
// (children inherit the class on Windows and the nice value elsewhere), so that
// interactive work and hooks win the cpu when tests compete with them. Never
// raises a process that is already nicer, never throws, logs nothing.
// Returns 'lowered' | 'kept' | 'failed'. `os` is a test seam.
export function lowerOwnPriority(os = { getPriority, setPriority, constants: osConstants }) {
  try {
    const target = os.constants.priority.PRIORITY_BELOW_NORMAL;
    if (!Number.isInteger(target)) return 'failed';
    if (os.getPriority(0) >= target) return 'kept';
    os.setPriority(0, target);
    return 'lowered';
  } catch {
    return 'failed';
  }
}

// What one run of the OLD ci-local (0.31.17 and earlier, which still takes the
// scripts/ci-lock.mjs mutex and never asks this budget) is charged while it
// holds that mutex: its default test concurrency, half the cores clamped to 1..8.
export function legacyRunUnits(cores) {
  return Math.min(8, Math.max(1, Math.floor(cores / 2)));
}

// Where the old mutex kept its slot files (it used os.tmpdir()/agent-templates-ci-local).
export function legacyLockDir(env = process.env) {
  return env.CI_LOCAL_LOCK_DIR || join(tmpdir(), 'agent-templates-ci-local');
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists, owned by someone else
  }
}

// A process's start time (epoch ms), or null when the process table cannot say. One process-table
// call (a hidden PowerShell on Windows, about 0.4 to 1 s), so a result is cached per pid for 60 s: a
// waiter that polls every 1.5 s never spawns it twice a minute. Only the stale-heartbeat path asks.
const PROC_START_TTL_MS = 60_000;
const procStartCache = new Map();
// `sweep` ({rows, read}) is shared by one readState: the table is read at most once there, however many leases ask.
// A table that could not be read is "unknown": not cached, so the next sweep asks again.
function defaultProcStart(pid, sweep) {
  const hit = procStartCache.get(pid);
  if (hit && Date.now() - hit.at < PROC_START_TTL_MS) return hit.startedAt;
  let rows = sweep?.rows;
  if (rows === undefined) {
    try { rows = (sweep?.read ?? processTable)(); } catch { rows = null; }
    if (!Array.isArray(rows)) rows = null;
    if (sweep) sweep.rows = rows;
  }
  if (!rows) return null;
  const p = rows.find((x) => x.pid === pid);
  const startedAt = p && Number.isFinite(Number(p.startedAt)) ? Number(p.startedAt) : null;
  if (procStartCache.size > 64) procStartCache.clear();
  procStartCache.set(pid, { at: Date.now(), startedAt });
  return startedAt;
}

export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

// ---------------------------------------------------------------- config

function posInt(env, name, fallback, warnings, { min = 1 } = {}) {
  const raw = String(env[name] ?? '').trim();
  if (!raw) return fallback;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isInteger(n) && n >= min) return n;
  warnings.push(`ci-budget: ${name}="${raw}" is not an integer >= ${min}; using ${fallback}.`);
  return fallback;
}

/** Read the knobs from the environment. `cores` is injectable for tests. */
export function resolveBudgetConfig(env = process.env, { cores = availableParallelism() } = {}) {
  const warnings = [];
  const off = String(env.CI_LOCAL_LOCK ?? '').trim() === '0';
  const budget = posInt(env, 'CI_LOCAL_BUDGET', defaultBudget(cores), warnings);
  const heavyCost = Math.min(posInt(env, 'CI_LOCAL_HEAVY_COST', DEFAULT_HEAVY_COST, warnings), budget);
  const heavyMax = posInt(env, 'CI_LOCAL_HEAVY_MAX', DEFAULT_HEAVY_MAX, warnings, { min: 0 });
  const express = posInt(env, 'CI_LOCAL_EXPRESS', DEFAULT_EXPRESS, warnings, { min: 0 });
  const maxFull = posInt(env, 'CI_LOCAL_MAX_PARALLEL', Infinity, warnings);
  const pollMs = posInt(env, 'CI_LOCAL_BUDGET_POLL_MS', DEFAULT_POLL_MS, warnings);
  const staleMs = posInt(env, 'CI_LOCAL_BUDGET_STALE_MS', DEFAULT_STALE_MS, warnings);
  const heavyMaxWaitMs = posInt(env, 'CI_LOCAL_HEAVY_MAX_WAIT_MS', DEFAULT_HEAVY_MAX_WAIT_MS, warnings);
  const queueMaxWaitMs = posInt(env, 'CI_LOCAL_QUEUE_MAX_WAIT_MS', DEFAULT_QUEUE_MAX_WAIT_MS, warnings);
  const ledgerRetryMs = posInt(env, 'CI_LOCAL_LEDGER_RETRY_MS', DEFAULT_LEDGER_RETRY_MS, warnings, { min: 0 });
  const expressMaxWaitMs = posInt(env, 'CI_LOCAL_EXPRESS_MAX_WAIT_MS', DEFAULT_EXPRESS_MAX_WAIT_MS, warnings);
  const reserve = Math.min(posInt(env, 'CI_LOCAL_RESERVE', defaultReserve(cores), warnings, { min: 0 }), Math.max(0, cores - 1));
  const loadPct = Math.min(100, posInt(env, 'CI_LOCAL_LOAD_PCT', DEFAULT_LOAD_PCT, warnings));
  const sliceFactor = posInt(env, 'CI_LOCAL_SLICE', DEFAULT_SLICE_FILES, warnings, { min: 0 });
  return {
    off, cores, budget, heavyCost, heavyMax, express, maxFull, pollMs, staleMs, heavyMaxWaitMs, queueMaxWaitMs, ledgerRetryMs, expressMaxWaitMs,
    reserve, loadPct, sliceFactor,
    heartbeatMs: DEFAULT_HEARTBEAT_MS, announceMs: DEFAULT_ANNOUNCE_MS, sampleMs: DEFAULT_SAMPLE_MS,
    dir: budgetDir(env), warnings,
  };
}

const CTX_KEYS = [
  'dir', 'budget', 'heavyCost', 'heavyMax', 'express', 'maxFull', 'pollMs', 'staleMs',
  'heartbeatMs', 'announceMs', 'sampleMs', 'off', 'legacyDir', 'foreignDirs', 'legacyUnits', 'heavyMaxWaitMs',
  'queueMaxWaitMs', 'ledgerRetryMs', 'expressMaxWaitMs', 'reserve', 'loadPct', 'sliceFactor', 'rules', 'session', 'project', 'freemem', 'totalmem', 'delay',
  'reap', 'reapSeams', 'live', 'liveCfg', 'stuck', 'procTable', 'readdir', 'readFile', 'writeFile', 'jobCpu', 'sampleNote', 'jobReap', 'helperPid', 'snapCostMs', 'jobRate', 'rateControl',
  'busyHalfLifeS', 'busyStaleS', 'rawSample', 'thaw',
];

// ---------------------------------------------------------------- live capacity (scripts/lib/live-capacity.mjs)
//
// Option `live_capacity` (on | off, default on); `ctx.live` (boolean) takes precedence over it, `ctx.liveCfg` replaces the numbers.
// Off = the declared charge everywhere (the pre-0.31.62 behaviour). Read lazily, once per ctx.
function liveOn(ctx) {
  if (ctx.live === undefined) {
    let v = 'on';
    try { v = opt('live_capacity', 'on'); } catch { /* default */ }
    ctx.live = normalizeLive(v);
  }
  return !!ctx.live;
}
const lc = (ctx) => (ctx._lc ??= { ...LIVE_DEFAULTS, ...(ctx.liveCfg ?? {}) });

// ---------------------------------------------------------------- stuck holders (scripts/lib/live-capacity.mjs, section "progress")
//
// Option `stuck_holder_policy` (flag | release, default flag); `ctx.stuck` {policy} takes precedence over it. A live holder with no
// progress for the "stuck" rule's quiet window, past its expected hold, is always FLAGGED (STUCK in status and the
// session line). With `release` the sweep also frees its lease (never the process). Unknown text = flag. Read lazily.
function stuckPolicy(ctx) {
  if (ctx._stuckPolicy === undefined) {
    let v = ctx.stuck?.policy;
    if (v === undefined) { v = 'flag'; try { v = opt('stuck_holder_policy', 'flag'); } catch { /* default */ } }
    ctx._stuckPolicy = String(v ?? '').trim().toLowerCase() === 'release' ? 'release' : 'flag';
  }
  return ctx._stuckPolicy;
}

// ---------------------------------------------------------------- reaping a lease's children (scripts/lib/reaper.mjs)
//
// Settings: `ctx.reap` {policy, never, trackMs} when given, else the plugin options reap_policy / reap_never.
// Seams: `ctx.reapSeams` {table, kill}: table is a function returning process rows (or an array), kill the reaper's
// kill seam; defaults are the real process snapshot and realKill. Resolved lazily, once per ctx, so a ledger call
// that never reaps never reads an option. The process snapshot is slow (about 1.2 s on Windows) and is NEVER taken
// while the admit lock is held: every call below runs after the ledger call that needed the lock has returned.
// Tick schedule (queue timers, C.2): warm-up ticks at 3, 13, 23 and 33 s so the first measured use is ready at about
// 33 s, then every 25 s while the lease changes. After 4 quiet steady ticks the delay goes to 40 s, then 60 s, and it
// never exceeds REAP_MAX_TICK_MS. Any change snaps it back to 25 s. Bound: an orphan is swept within 60 s while any
// lease is live, because every live lease ticks at least that often and every tick runs the orphan pass; .use and .prog
// stay well inside their 150 s staleMs, so stuck flagging (prog.n >= 2) keeps two fresh readings.
const REAP_FIRST_TICK_MS = 3_000;
const REAP_WARM_STEP_MS = 10_000;
const REAP_WARM_TICKS = 4; // ticks at 3, 13, 23, 33 s
const REAP_TICK_MS = 25_000;
const REAP_MAX_TICK_MS = 60_000;
const REAP_QUIET_TICKS = 4; // quiet steady ticks before the delay grows

/**
 * Read-only plan for `resource-queue.mjs reap --dry-run`: one snapshot, then for every recorded tree whose lease is
 * gone what the orphan pass would do. Writes nothing and kills nothing (planReap, never reapTree). Takes no lock.
 * Returns {policy, dir, tableOk, entries: [{id, rootPid, skipped?: 'wrapper-running', plan?}]}.
 */
export function reapPlan(opts = {}) {
  const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
  const cfg = reapCfg(ctx);
  const out = { policy: cfg.policy, dir: ctx.dir, tableOk: true, entries: [] };
  const orphans = listTrees(ctx.dir).filter((t) => t.tree && !existsSync(join(ctx.dir, `lease-${t.id}.json`)));
  if (!orphans.length) return out;
  const table = cfg.table();
  if (!Array.isArray(table)) { out.tableOk = false; return out; }
  for (const { id, tree } of orphans) {
    const live = table.find((r) => r.pid === tree.root.pid);
    if (live && tree.root.creationTime != null && live.creationTime === tree.root.creationTime) {
      out.entries.push({ id, rootPid: tree.root.pid, skipped: 'wrapper-running' });
      continue;
    }
    out.entries.push({ id, rootPid: tree.root.pid, plan: planReap({ table, tree, selfPid: process.pid, never: cfg.never }) });
  }
  return out;
}

/** The reaper's own snapshot: the native helper's one-shot on Windows (unless rules.cpu.nativeSampler is false), else the PowerShell / ps path. */
export function defaultReapTable({ native = snapOnce, fallback = processSnapshot, on = nativeSamplerOn, platform = process.platform } = {}) {
  if (platform === 'win32' && on()) {
    let rows = null;
    try { rows = native(); } catch { rows = null; }
    if (Array.isArray(rows)) return rows;
  }
  return fallback();
}

export function reapSettings(o = {}) {
  let r = o.reap ?? null;
  if (!r) {
    r = {};
    try { r.policy = opt('reap_policy', 'on'); r.never = opt('reap_never', ''); } catch { /* defaults: on, nothing extra */ }
  }
  const seam = o.reapSeams?.table;
  const tableFn = typeof seam === 'function' ? seam : Array.isArray(seam) ? () => seam : () => defaultReapTable();
  return {
    policy: normalizePolicy(r.policy),
    never: parseNever(r.never ?? ''),
    firstTickMs: r.firstTickMs ?? REAP_FIRST_TICK_MS,
    trackMs: r.trackMs ?? REAP_TICK_MS,
    // A trackMs value set by tests without the new fields keeps one flat cadence.
    warmStepMs: r.warmStepMs ?? r.trackMs ?? REAP_WARM_STEP_MS,
    maxTrackMs: r.maxTrackMs ?? r.trackMs ?? REAP_MAX_TICK_MS,
    table: tableFn,
    kill: o.reapSeams?.kill ?? realKill,
  };
}

/**
 * The reap tick schedule: `first()` is the delay before the first tick, `next(changed)` the delay after a tick that did
 * (`changed` true) or did not see the lease change. Warm-up, steady, back-off: see the note at REAP_FIRST_TICK_MS.
 * No timer of its own: the caller reschedules its one setTimeout with these delays.
 */
export function makeTickSchedule(cfg) {
  const trackMs = cfg.trackMs; const maxMs = Math.max(trackMs, cfg.maxTrackMs ?? trackMs);
  const midMs = Math.min(maxMs, Math.round(trackMs * 1.6));
  let ticks = 0; let quiet = 0;
  return {
    first: () => cfg.firstTickMs,
    next(changed) {
      ticks += 1;
      if (ticks < REAP_WARM_TICKS) return cfg.warmStepMs; // still warming up: a change does not shorten a 10 s step
      if (ticks === REAP_WARM_TICKS) { quiet = 0; return trackMs; }
      if (changed) { quiet = 0; return trackMs; }
      quiet += 1;
      return quiet < REAP_QUIET_TICKS ? trackMs : quiet === REAP_QUIET_TICKS ? midMs : maxMs;
    },
    get quiet() { return quiet; },
  };
}

function reapCfg(ctx) {
  if (!ctx._reapCfg) ctx._reapCfg = reapSettings(ctx);
  return ctx._reapCfg;
}

function reapLog(ctx, results) {
  for (const { result } of results) {
    if (!result) continue;
    alertReap(ctx, result);
    const killed = result.targets.filter((t) => t.ok);
    if (result.policy === 'on' && killed.length) {
      ctx.log(`resource-queue: stopped ${killed.length} leftover process${killed.length === 1 ? '' : 'es'} of lease ${result.lease} (${[...new Set(killed.map((t) => t.image))].join(', ')}); logged in reaps.jsonl`);
    }
  }
}

/** The orphan pass: recorded trees whose lease is gone and whose wrapper is not running. `table` reuses a snapshot already taken. */
function reapOrphanPass(ctx, why, table = null) {
  const out = reapOrphansOnly(ctx, why, table);
  thawLedger(ctx);
  return out;
}

/** The thaw pass (lib/gpu-thaw.mjs): processes a dead graphics-card wrapper left frozen are resumed. No file with entries: no process call. ctx.thaw {resume, readdir} are test seams. */
function thawLedger(ctx) {
  if (heldAdmit) return null; // never under the admit lock: a resume call can take seconds
  try { return thawPass({ dir: ctx.dir, now: ctx.now, isAlive: ctx.isAlive, log: ctx.log, ...(ctx.thaw ?? {}) }); } catch { return null; /* best effort */ }
}

function reapOrphansOnly(ctx, why, table = null) {
  try {
    const cfg = reapCfg(ctx);
    if (cfg.policy === 'off') return [];
    const leaseExists = (id) => existsSync(join(ctx.dir, `lease-${id}.json`));
    if (!listTrees(ctx.dir).some((t) => !leaseExists(t.id))) return []; // nothing orphaned: no process-table read
    const rows = table ?? cfg.table();
    if (!Array.isArray(rows)) return [];
    const out = reapOrphans({
      dir: ctx.dir, table: rows, leaseExists, selfPid: process.pid, policy: cfg.policy, never: cfg.never, kill: cfg.kill, now: ctx.now(), why,
    });
    reapLog(ctx, out);
    return out;
  } catch { return []; /* best effort: reaping never fails a ledger call */ }
}

// Environment config, then explicit options on top, plus the injectable seams.
export function makeCtx(o = {}) {
  const cfg = resolveBudgetConfig(o.env ?? process.env, { cores: o.cores ?? availableParallelism() });
  const ctx = { ...cfg };
  for (const k of CTX_KEYS) if (o[k] !== undefined) ctx[k] = o[k];
  ctx.heavyCost = Math.min(ctx.heavyCost, ctx.budget);
  ctx.legacyDir ??= legacyLockDir(o.env ?? process.env);
  // Only the default ledger counts the pre-0.31.62 AppData ledgers; an explicit dir or CI_BUDGET_DIR is a chosen,
  // self-contained ledger (tests, other tools) and never reads the machine's real folders.
  const eenv = o.env ?? process.env;
  ctx.foreignDirs ??= (o.dir || eenv.CI_BUDGET_DIR) ? [] : legacyLedgerDirs(eenv);
  ctx.legacyUnits = Math.min(ctx.legacyUnits ?? legacyRunUnits(ctx.cores), ctx.budget);
  ctx.now = o.now ?? Date.now;
  ctx.sleep = o.sleep ?? sleepMs;
  ctx.isAlive = o.isAlive ?? isPidAlive;
  ctx.procStart = o.procStart ?? defaultProcStart;
  ctx.log = o.log ?? ((l) => console.error(l));
  ctx.pid = o.pid ?? process.pid;
  ctx.worktree = o.worktree ?? process.cwd();
  ctx.repo = o.repo ?? ((o.env ?? process.env).CI_BUDGET_REPO || repoLabel(ctx.worktree));
  ctx.env = o.env ?? process.env;
  // The lease this process already runs under (the queue sets AC_RESOURCE_LEASE on a leased command's children): a lease taken here is nested in it.
  ctx.parentLease = /^[0-9a-f]{12}$/.test(String(ctx.env[REENTRY_ENV] ?? '')) ? String(ctx.env[REENTRY_ENV]) : '';
  ctx.rules ??= loadRules(ctx.env);
  // cpu.busyHalfLifeS: 0 or null is the kill switch (raw samples, no file). Absent means the default.
  const cpuRules = ctx.rules?.cpu ?? {};
  if (ctx.busyHalfLifeS === undefined) ctx.busyHalfLifeS = 'busyHalfLifeS' in cpuRules ? cpuRules.busyHalfLifeS : DEFAULT_BUSY_HALF_LIFE_S;
  if (ctx.busyStaleS === undefined) ctx.busyStaleS = 'busyStaleS' in cpuRules ? cpuRules.busyStaleS : DEFAULT_BUSY_STALE_S;
  ctx.session = o.session ?? (ctx.env.CLAUDE_CODE_SESSION_ID || '');
  ctx.project = o.project ?? projectLabel(ctx.worktree);
  ctx.freemem = o.freemem ?? freemem;
  ctx.totalmem = o.totalmem ?? totalmem;
  ctx.delay = o.delay ?? ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  // An injected `sampler` stays raw. The default smooths the sample (see smoothedBusy); `rawSample(ms)` is a test seam.
  const rawSample = ctx.rawSample ?? ((ms) => sampleBusyCores({ ms }));
  ctx.sampler = o.sampler ?? (() => smoothedBusy(ctx, rawSample(ctx.sampleMs)));
  ctx.registerExit = o.registerExit ?? true;
  ctx.timeoutMs = o.timeoutMs ?? Infinity;
  ctx.heartbeat = o.heartbeat ?? 'worker';
  if (!o.log) for (const w of cfg.warnings) console.error(w);
  return ctx;
}

// ---------------------------------------------------------------- external load

/**
 * Busy cores over a window: sum over cores of (1 - idle share). Spawns nothing.
 * `read` and `sleep` are injectable so a test can feed fixed cpu times.
 */
export function sampleBusyCores({ ms = DEFAULT_SAMPLE_MS, sleep = sleepMs, read = cpus, platform = process.platform } = {}) {
  const a = read();
  sleep(ms);
  const b = read();
  let busy = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const ta = a[i].times; const tb = b[i].times;
    // libuv's `sys` on Windows is KernelTime - IdleTime, which already contains interrupt time, so adding `irq` there
    // counts it twice and inflates the total. Other systems report irq separately.
    const sum = (t) => t.user + t.nice + t.sys + t.idle + (platform === 'win32' ? 0 : t.irq);
    const total = sum(tb) - sum(ta);
    const idle = tb.idle - ta.idle;
    if (total > 0) busy += Math.min(1, Math.max(0, 1 - idle / total));
  }
  return busy;
}

/**
 * Steady cpu-busy figure: an exponentially weighted moving average of the raw samples, shared by every process through
 * `<ledger>/cpu-sample.json` = {v:1, ts, busy, ewma}. alpha = 1 - 2^(-dt / halfLife), so a burst reaches half its size after
 * one half-life. A missing, corrupt or stale (older than busyStaleS) file restarts the average at the raw sample.
 * busyHalfLifeS 0 or null: returns the raw sample and touches no file. Concurrent writers: the last rename wins, which is
 * harmless because each has folded in a fresh sample. The file is advisory; any fs error falls back to the raw sample.
 */
export function smoothedBusy(ctx, raw) {
  const half = Number(ctx.busyHalfLifeS);
  if (!ctx.busyHalfLifeS || !(half > 0) || !Number.isFinite(raw)) return raw;
  const file = join(ctx.dir, 'cpu-sample.json');
  const now = ctx.now();
  let ewma = raw;
  try {
    const prev = JSON.parse(readFileSync(file, 'utf8'));
    const dt = (now - prev.ts) / 1000;
    const stale = Number(ctx.busyStaleS);
    if (prev.v === 1 && Number.isFinite(prev.ewma) && Number.isFinite(dt) && dt >= 0 && dt <= (stale > 0 ? stale : DEFAULT_BUSY_STALE_S)) {
      ewma = prev.ewma + (1 - 2 ** (-dt / half)) * (raw - prev.ewma);
    }
  } catch { /* missing or corrupt: start from the raw sample */ }
  try {
    mkdirSync(ctx.dir, { recursive: true });
    writeAtomic(ctx, file, { v: 1, ts: now, busy: raw, ewma });
  } catch { /* advisory */ }
  return ewma;
}

/**
 * The part of the outside load that admission charges against the budget: only
 * what exceeds the cores the budget leaves to outside work (cores - budget).
 * Never negative; a budget at or above the core count (a small host, or a
 * setting) has no headroom, so all of the outside load counts there.
 */
export function countedExternal(ctx, external) {
  const cores = Number(ctx.cores);
  const headroom = Number.isFinite(cores) ? Math.max(0, cores - ctx.budget) : 0;
  const ext = Number(external);
  return Number.isFinite(ext) ? Math.max(0, ext - headroom) : 0;
}

// One fresh sample of the machine: `busy` cores (ours included), `external` (the
// busy cores our held units do not explain), `counted` (the part of `external`
// that admission charges, see countedExternal) and `over` (busy is above the load
// threshold: fewer than `reserve` cores idle, or more than `loadPct` percent busy).
function measureLoad(ctx) {
  const busy = Number(ctx.sampler());
  const held = totals(ctx, readState(ctx, { reclaim: false })).held;
  const load = !Number.isFinite(busy) ? { busy: NaN, external: 0, counted: 0, over: false }
    : (() => { const external = Math.max(0, Math.round(busy - held)); return { busy, external, counted: countedExternal(ctx, external), over: busy > overloadThreshold(ctx) }; })();
  lastLoads.set(ctx, { at: ctx.now(), load });
  return load;
}
// The last sample per process (per ctx), so a waiter's pre-check can skip the sample and the admit lock when a request
// cannot pass anyway. Fresh for one poll interval (plus the half second the poll's own work takes); the check under the lock
// always takes a fresh sample.
const lastLoads = new WeakMap();
function recentLoad(ctx) {
  const c = lastLoads.get(ctx);
  if (!c) return null;
  const age = ctx.now() - c.at;
  return age >= 0 && age <= num(ctx.pollMs) + 500 && Number.isFinite(c.load.busy) ? c.load : null;
}

// ---------------------------------------------------------------- files

function newId() {
  return randomBytes(6).toString('hex');
}

function tryUnlink(file) {
  try { unlinkSync(file); } catch { /* already gone */ }
}

function writeAtomic(ctx, file, obj) {
  const tmp = `${file}.tmp-${newId()}`;
  writeFileSync(tmp, JSON.stringify(obj));
  for (let attempt = 0; ; attempt += 1) {
    try { renameSync(tmp, file); return; } catch (err) {
      if (attempt >= 8 || !isTransientFsError(err)) { tryUnlink(tmp); throw err; }
      ctx.sleep(10 + attempt * 10); // Windows: a reader holds the target for a moment
    }
  }
}

// Move aside first: of several reclaimers, only one rename succeeds. Returns true only for that one (this process removed
// the entry), so a caller logs the clear once, not once per poller that saw the same stale entry.
function dropFile(file, ...extra) {
  let won = false;
  try {
    const aside = `${file}.stale-${newId()}`;
    renameSync(file, aside);
    won = true;
    tryUnlink(aside);
  } catch { /* lost the race, or already gone */ }
  for (const f of extra) tryUnlink(f);
  return won;
}

// A sync ledger read that survives a moment of antivirus or indexer interference: a transient error is tried again
// a few times (10, 20 ms), then thrown. Short on purpose; a persistent failure goes the way other ledger errors go.
function ledgerRead(ctx, fn) {
  for (let attempt = 0; ; attempt += 1) {
    try { return fn(); } catch (err) {
      if (attempt >= 2 || !isTransientFsError(err)) throw err;
      ctx.sleep(10 * (attempt + 1));
    }
  }
}

// With `ctx`, a file that exists but cannot be read throws (a missing one is null), so the ledger never looks smaller than it
// is. `noDrop`: never remove debris (reads of folders this process does not own).
function readJson(file, { ctx = null, noDrop = false } = {}) {
  let raw;
  try { raw = ctx ? ledgerRead(ctx, () => (ctx.readFile ?? readFileSync)(file, 'utf8')) : readFileSync(file, 'utf8'); } catch (err) {
    if (ctx && err?.code !== 'ENOENT') throw err;
    return null;
  }
  try {
    const d = JSON.parse(raw);
    return d && typeof d === 'object' ? d : null;
  } catch {
    // A partial write or crash debris. Debris older than 30 s is removed.
    if (!noDrop) { try { if (Date.now() - statSync(file).mtimeMs > 30_000) dropFile(file); } catch { /* gone */ } }
    return null;
  }
}

// One ledger entry that stays unreadable must not stop the whole queue. Per process (per ctx): the last good content of each
// entry file, and when its reading first failed. A failing entry is read from that memory; with none, the read throws (the
// caller's turn is tried again) for ENTRY_FAIL_MS, then readEntry returns UNREADABLE and the caller decides.
const ENTRY_FAIL_MS = 10_000;
const UNREADABLE = Symbol('unreadable');
const entryMemos = new WeakMap();
function entryMemoOf(ctx, listed) {
  let m = entryMemos.get(ctx);
  if (!m) { m = { good: new Map(), failAt: new Map() }; entryMemos.set(ctx, m); }
  const gone = new Set(listed);
  for (const map of [m.good, m.failAt]) for (const k of [...map.keys()]) if (!gone.has(k)) map.delete(k);
  return m;
}
function readEntry(ctx, memo, dir, name) {
  try {
    const d = readJson(join(dir, name), { ctx });
    memo.failAt.delete(name);
    if (d) memo.good.set(name, d); else memo.good.delete(name);
    return d;
  } catch (err) {
    const good = memo.good.get(name);
    if (good) return good;
    const at = memo.failAt.get(name) ?? ctx.now();
    memo.failAt.set(name, at);
    if (ctx.now() - at < ENTRY_FAIL_MS) { err.ledgerEntry = true; throw err; }
    return UNREADABLE;
  }
}

// The heartbeat time: 0 for a file that is missing; for one that is empty, not a number or unreadable, its modification time
// (a writer caught half way through must not make a live lease look stale); null only when that cannot be read either.
function readHb(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8').trim(); } catch (err) { if (err?.code === 'ENOENT') return 0; return mtimeOf(file); }
  const n = Number(raw);
  return raw !== '' && Number.isFinite(n) ? n : mtimeOf(file);
}
// The file's modification time (what a cut-off or unreadable heartbeat file still says), null when that cannot be read either.
function mtimeOf(file) {
  try { const t = statSync(file).mtimeMs; return Number.isFinite(t) ? t : null; } catch { return null; }
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function staleReason(ctx, e) {
  // A pid-bound lease (a daemon such as an emulator) lives exactly as long as the
  // bound pid: its wrapper has gone, so there is no heartbeat to expire.
  if (e.boundPid > 0) return ctx.isAlive(e.boundPid) ? null : 'process is gone';
  if (!ctx.isAlive(e.pid)) return 'process is gone';
  if (e.hbSide === null) return null; // heartbeat file unreadable or empty: unknown, not stale
  const hb = Math.max(num(e.heartbeatAt), num(e.hbSide), num(e.startedAt), num(e.createdAt));
  if (ctx.now() - hb > ctx.staleMs) return 'heartbeat is stale';
  return null;
}

// A lease whose heartbeat is stale but whose wrapper pid is alive is kept (flagged) only when that
// pid is VERIFIED to be the holder: a process that started no later than the grant (plus clock
// slack) is the wrapper itself, since a reused pid belongs to a process started after the original
// died, which is after the grant. The verified start is cached in lease-<id>.live ({pid, startedAt}),
// so status (which never spawns) and every later sweep read it for free; only a sweep (`ask`) may
// call ctx.procStart (one process-table call). Returns { pid, startedAt } or null (unverified: the
// stale rule releases it as before).
const LIVE_SLACK_MS = 5000;
function verifiedLive(ctx, e, ask, cacheFile, sweep) {
  const file = cacheFile ?? join(ctx.dir, `lease-${e.id}.live`);
  const grant = num(e.startedAt) || num(e.createdAt);
  const fits = (s) => Number.isFinite(s) && s > 0 && grant > 0 && s <= grant + LIVE_SLACK_MS;
  const d = readJson(file);
  if (d && d.pid === e.pid && fits(num(d.startedAt))) return { pid: e.pid, startedAt: num(d.startedAt) };
  if (!ask) return null;
  let s = null;
  touchAdmit(ctx); // the call may take 20 s: keep a lock held around it from looking stale
  try { s = ctx.procStart(e.pid, sweep); } catch { /* unknown */ }
  touchAdmit(ctx);
  s = s === null || s === undefined ? NaN : Number(s);
  if (!fits(s)) return null;
  try { writeFileSync(file, JSON.stringify({ pid: e.pid, startedAt: s, verifiedAt: ctx.now() })); } catch { /* best effort */ }
  return { pid: e.pid, startedAt: s };
}

// Named resources of a record: { name: units }, only valid names and units >= 1.
function normResources(v) {
  const out = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, n] of Object.entries(v)) {
      const u = Math.trunc(num(n));
      if (k !== BOX && NAME_RE.test(k) && u >= 1) out[k] = u;
    }
  }
  return out;
}

// The test workers a run lease was told to start (cpu.testWorkers): lease-<id>.tw holds one integer. A later run counts them
// for the lease until it is warm (scripts/lib/test-workers.mjs); a lease without the file, or an old one, counts as before.
const twFile = (dir, id) => join(dir, `lease-${id}.tw`);
function readTw(file) {
  try { const n = Math.trunc(Number(readFileSync(file, 'utf8').trim())); return n > 0 && n < 100_000 ? n : null; } catch { return null; }
}

// The activity sidecar of a monitored run lease: "<sampledAt> <activeAt>" in epoch ms.
function readAct(file) {
  try {
    const [head, ...rest] = readFileSync(file, 'utf8').split('\n');
    const [a, b] = head.trim().split(/\s+/).map(Number);
    if (!(Number.isFinite(a) && Number.isFinite(b))) return null;
    let ev = null;
    try { const d = JSON.parse(rest.join('\n')); if (d && typeof d === 'object' && !Array.isArray(d)) ev = d; } catch { /* no sample record */ }
    return { sampledAt: a, activeAt: b, ...(ev ? { ev } : {}) };
  } catch { return null; }
}

function ruleFor(why, type) {
  if (why === 'process is gone') return type === 'ticket' ? 'requester-gone' : 'pid-dead';
  return type === 'ticket' ? 'ticket-heartbeat-stale' : 'heartbeat-stale';
}

// One record per cleared entry: the rules (data: config/resource-rules.json) say
// which entries are dead; this writes the evidence down. Never kills anything.
function noteClear(ctx, e, type, rule, evidence) {
  appendClear(ctx.dir, {
    at: Date.now(), rule, type, id: e.id, pid: e.pid, label: e.label || '', project: e.project || '',
    repo: e.repo || '', worktree: e.worktree || '', session: e.session || '',
    resources: { ...(e.units > 0 ? { [BOX]: e.units } : {}), ...(e.resources ?? {}) }, evidence,
  });
  if (type === 'lease') { // the end row for this lease: ends.jsonl holds every lease end, whatever way it came
    try {
      const at = ctx.now();
      appendEnd(ctx.dir, { ts: at, id: e.id, label: e.label || '', project: e.project || e.repo || '', durMs: num(e.startedAt) > 0 ? runningMs(e, at) : 0, how: rule });
    } catch { /* a log failure never blocks the queue */ }
  }
}

const declaredOf = (ctx, l) => l.units + l.heavy * (l.heavyCost ?? ctx.heavyCost);
// What a held lease costs the budget: its declared units, or (live capacity, a tracked run lease past warm-up with a
// fresh measure) what its tree really uses, never above declared and never below the floor.
// While it warms up (no sample yet, first warmingMs) a lease whose job has a history costs its expected usage; a
// measure that went stale, or a lease still unmeasured after warmingMs (reaping off, wrapper stalled), costs declared.
const charge = (ctx, l) => {
  const d = declaredOf(ctx, l);
  if (l.kind !== 'run' || l.boundPid > 0 || !liveOn(ctx)) return d;
  const m = l.measure;
  if (m?.charge != null) return Math.min(d, m.charge);
  if (l.expCpu != null && !m?.warm && ctx.now() - num(l.startedAt) < lc(ctx).warmingMs) return effectiveBox(d, l.expCpu, lc(ctx));
  // A measure that went stale, but the job has a cpu history: its expected size, not the declared one.
  if (l.expCpu != null && m?.warm && !m.fresh) return effectiveBox(d, l.expCpu, lc(ctx));
  return d;
};

// Overage (status only; admission never reads it): a lease whose warm, fresh measure is above its declared size uses more
// than it is charged (the charge is capped at declared). `inJob` is what its job uses now, or its charge while there is
// no trusted measure; `overageOf` is the part above declared, 0 while warming or stale.
const trustedMeasure = (l) => l.measure != null && l.measure.warm === true && l.measure.fresh === true && Number.isFinite(Number(l.measure.cpu));
const inJob = (ctx, l) => (trustedMeasure(l) ? Math.max(0, Number(l.measure.cpu)) : charge(ctx, l));
const overageOf = (ctx, l) => (trustedMeasure(l) ? Math.max(0, Number(l.measure.cpu) - declaredOf(ctx, l)) : 0);

/**
 * Our own cpu, from the ledger only (no sample): over the live box leases (and old run locks, at their flat cost),
 * `ours` = what the jobs use, `charged` = what admission charges for them, `overage` = the sum of each lease's use above
 * its declared size. `ours - charged` is not the overage: a lease under its declared size lowers it.
 * A lease nested in another live lease's job (it recorded that lease as its `parent`) adds nothing to `ours` or `overage`
 * while the parent has a trusted measure: that measure already holds the nested processes, and counting them again
 * would read the outside load too low. Its charge is unchanged (admission still counts every held unit). While the
 * parent has no trusted measure, the nested lease's own figure stands, as the parent's figure is only its charge.
 */
export function ourCpu(ctx, state) {
  const legacy = state.legacy.length * ctx.legacyUnits;
  let ours = legacy; let charged = legacy; let overage = 0;
  const byId = new Map(state.leases.map((l) => [l.id, l]));
  for (const l of state.leases) {
    if (declaredOf(ctx, l) <= 0) continue; // a named-resource lease does not use the box
    charged += charge(ctx, l);
    let inside = false; // inside a measured job somewhere up the parent chain (depth-capped: a cycle cannot loop)
    for (let up = l.parent, n = 0; up && n < 4 && !inside; n += 1) {
      const outer = up !== l.id ? byId.get(up) : null;
      if (!outer) break;
      inside = trustedMeasure(outer); up = outer.parent;
    }
    if (inside) continue; // counted in that job's measure
    ours += inJob(ctx, l); overage += overageOf(ctx, l);
  }
  return { ours, charged, overage };
}

// ---------------------------------------------------------------- queue-raised alerts (lib/queue-alerts.mjs)

/** The alert input from the ledger state and an optional cpu load ({busy, ageMs}); reads no process table and spawns nothing. */
function alertInput(ctx, state, load, now, whyById = {}) {
  const t = totals(ctx, state);
  const tickets = state.tickets.map((q) => ({
    id: q.id, label: q.label || '', waitedMs: Math.max(0, now - num(q.createdAt)), wantsBox: usesBox(q), paused: Boolean(q.paused),
    ...(whyById[q.id] ? { why: whyById[q.id] } : {}),
  }));
  let cpu = null;
  if (load && Number.isFinite(Number(load.busy))) {
    const our = ourCpu(ctx, state);
    const top = state.leases.filter((l) => declaredOf(ctx, l) > 0)
      .map((l) => ({ id: l.id, label: l.label || '', declared: declaredOf(ctx, l), measured: Math.round(inJob(ctx, l) * 100) / 100 }))
      .sort((a, b) => b.measured - a.measured).slice(0, 3);
    cpu = {
      busy: Number(load.busy), ours: our.ours, charged: our.charged, overage: our.overage,
      outside: Math.max(0, Number(load.busy) - our.ours), sampleAgeMs: Math.max(0, Math.round(load.ageMs ?? 0)), top,
    };
  }
  const needGrant = tickets.some((q) => q.waitedMs >= ALERT_DEFAULTS.freezeWaitMs);
  // Leases the wrapper flagged as far over their declared size (use.over), with the action taken: the lease-over-declared alert.
  const over = state.leases.filter((l) => l.measure?.over === true && trustedMeasure(l)).map((l) => ({
    id: l.id, label: l.label || '', declared: declaredOf(ctx, l), measured: Math.round(inJob(ctx, l) * 100) / 100, ...(l.measure.trig != null ? { triggered: l.measure.trig } : {}), action: rateActionText(ctx, l.measure),
    ...(l.cls ? { cls: l.cls } : {}),
  }));
  return { box: { held: t.held, capacity: ctx.budget }, queue: tickets, cpu, over, overloadThreshold: overloadThreshold(ctx), lastGrantAt: needGrant ? lastGrantAt(ctx.dir) : null };
}

/**
 * One alert evaluation, at most once a minute machine-wide (the guard is alerts-state.json's own timestamp). `getLoad()`
 * gives the cpu load or null and runs only when the check will happen. Best effort: it never throws and never waits
 * beyond what `getLoad` does. Returns the open alerts for a status, or null when unavailable.
 */
function maybeAlerts(ctx, state, { getLoad = () => null, withCpu = false, whyById = {} } = {}) {
  try {
    const now = ctx.now();
    runAlertCheck({ dir: ctx.dir, now, withCpu, build: () => alertInput(ctx, state, getLoad(), now, whyById) });
    return openAlerts(readAlertsState(ctx.dir, now), now);
  } catch { return null; /* an alert never fails or delays the queue */ }
}

/** The shared cpu sample file, when it is younger than busyStaleS: {busy, ageMs} (the smoothed figure admission uses), else null. */
function freshCpuSample(ctx, now) {
  try {
    const d = JSON.parse(readFileSync(join(ctx.dir, 'cpu-sample.json'), 'utf8'));
    const age = now - Number(d.ts);
    const stale = Number(ctx.busyStaleS) > 0 ? Number(ctx.busyStaleS) : DEFAULT_BUSY_STALE_S;
    if (d.v === 1 && Number.isFinite(Number(d.ewma)) && age >= 0 && age <= stale * 1000) return { busy: Number(d.ewma), ageMs: age };
  } catch { /* none */ }
  return null;
}

/** A reap that is not the routine release (or one that failed): an alert event keyed by its lease. */
function alertReap(ctx, result) {
  try {
    if (!result || result.policy !== 'on' || !Array.isArray(result.targets) || !result.targets.length) return;
    if (result.why === 'release' && !result.targets.some((t) => t.ok === false)) return;
    const killed = result.targets.filter((t) => t.ok);
    const failed = result.targets.filter((t) => t.ok === false);
    const images = [...new Set(result.targets.map((t) => t.image))].slice(0, 4).join(', ');
    recordAlertEvent({
      dir: ctx.dir, now: ctx.now(),
      event: {
        kind: 'reap', key: `reap:${result.lease ?? 'unknown'}`,
        summary: `${result.why} reap of lease ${result.lease ?? 'unknown'}: stopped ${killed.length}${failed.length ? `, ${failed.length} failed` : ''} (${images})`,
        evidence: { why: result.why, lease: result.lease ?? null, killed: killed.length, failed: failed.length, images },
      },
    });
  } catch { /* best effort */ }
}

// ---------------------------------------------------------------- reservations and holds

// reservation-<id>.json: {id, resource, forGroup, owner:{pid, session}, createdAt, expiresAt, reason}.
// Valid only with a resource, a group, a creation time and an expiry; the effective
// end is min(expiresAt, createdAt + 4 h), so no file can reserve for longer than 4 h.
function readReservation(ctx, id, file, d) {
  const created = num(d.createdAt); const expires = num(d.expiresAt);
  const owner = d.owner && typeof d.owner === 'object' ? d.owner : {};
  const r = {
    id, file, resource: typeof d.resource === 'string' ? d.resource : '', forGroup: typeof d.forGroup === 'string' ? d.forGroup : '',
    owner: { pid: Math.max(0, Math.trunc(num(owner.pid))), session: typeof owner.session === 'string' ? owner.session : '' },
    createdAt: created, expiresAt: expires, reason: typeof d.reason === 'string' ? d.reason : '',
  };
  r.endsAt = created > 0 && expires > 0 ? Math.min(expires, created + MAX_RESERVATION_MS) : 0;
  let rule = null;
  if (!(r.resource === BOX || NAME_RE.test(r.resource)) || !NAME_RE.test(r.forGroup) || !r.endsAt) rule = 'reservation-invalid';
  else if (ctx.now() >= r.endsAt) rule = 'reservation-expired';
  else if (r.owner.pid > 0 && !ctx.isAlive(r.owner.pid)) rule = 'reservation-owner-gone';
  return { r, rule };
}

function noteReservationClear(ctx, r, rule, by = null, extra = null) {
  appendClear(ctx.dir, {
    at: Date.now(), rule, type: 'reservation', id: r.id, pid: r.owner.pid, label: `reserve ${r.resource} for ${r.forGroup}`,
    project: '', repo: '', worktree: '', session: r.owner.session, resources: r.resource ? { [r.resource]: 0 } : {},
    evidence: { forGroup: r.forGroup, createdAt: r.createdAt, expiresAt: r.expiresAt, endsAt: r.endsAt, ...(by ? { by } : {}), ...(extra ?? {}) },
  });
}

// Use-it-or-lose-it: a reservation lapses when no job of its group has held or waited for the
// resource for reservationIdleLapseMinutes (config; default 20; 0 or null = off). The last matching
// activity lives in reservation-<id>.active ({lastMatchAt}), so it survives the wrapper exiting.
export const DEFAULT_RESERVATION_IDLE_LAPSE_MINUTES = 20;
function idleLapseMs(rules) {
  const v = rules?.reservationIdleLapseMinutes;
  const m = v === undefined ? DEFAULT_RESERVATION_IDLE_LAPSE_MINUTES : Number(v);
  return Number.isFinite(m) && m > 0 ? m * 60_000 : 0;
}
const activeFile = (dir, id) => join(dir, `reservation-${id}.active`);
function readLastMatch(dir, id) {
  const d = readJson(activeFile(dir, id));
  return d ? num(d.lastMatchAt) : 0;
}
function writeLastMatch(ctx, id, at) {
  try { writeAtomic(ctx, activeFile(ctx.dir, id), { lastMatchAt: at }); } catch { /* best effort */ }
}
// A job of `group` that used `names` just ended: restart the idle clock of the matching reservations.
function touchReservations(ctx, group, names) {
  if (!group) return;
  let files = [];
  try { files = readdirSync(ctx.dir); } catch { return; }
  for (const name of files) {
    const m = /^reservation-([0-9a-f]+)\.json$/.exec(name);
    const d = m ? readJson(join(ctx.dir, name)) : null;
    if (d && d.forGroup === group && names.includes(d.resource)) writeLastMatch(ctx, m[1], ctx.now());
  }
}
const namesOfLease = (l) => [...(l.units > 0 ? [BOX] : []), ...Object.keys(l.resources ?? {})];

// ticket-<id>.paused: {by, at, until}. A sidecar, so the waiter's own ticket rewrites cannot undo it.
// `by` is the holding session's id, or "operator" when the queue app wrote it (a session's hold, resume and unreserve leave
// those alone). Either ends by itself after MAX_PAUSE_MS.
function pauseOf(ctx, d) {
  if (!d) return null;
  const until = Math.min(num(d.until), num(d.at) + MAX_PAUSE_MS);
  return until > ctx.now() ? { by: typeof d.by === 'string' ? d.by : '', at: num(d.at), until } : null;
}
function readPause(ctx, file) { return pauseOf(ctx, readJson(file)); }

// hold-<session>.json {by, at, until}: written by "hold --until"; a job of that session reads it once when it queues and writes its own
// ticket-<id>.paused with the same end time (the pause path above). "resume" removes it. Older versions never look at it.
const HOLD_SESSION_RE = /^[A-Za-z0-9_-]{1,80}$/;
const holdFileOf = (dir, session) => join(dir, `hold-${session}.json`);
// The live hold in `file`, or null. A file that parses and is past its time is removed here (the next command that meets it).
function readHoldPeek(ctx, file) {
  const d = readJson(file);
  if (!d || typeof d !== 'object') return null;
  const until = Math.min(num(d.until), num(d.at) + MAX_PAUSE_MS);
  return until > ctx.now() ? { by: typeof d.by === 'string' ? d.by : '', at: num(d.at), until } : null;
}
function liveHold(ctx, file) {
  const d = readJson(file);
  if (!d || typeof d !== 'object') return null;
  const until = Math.min(num(d.until), num(d.at) + MAX_PAUSE_MS);
  if (until > ctx.now()) return { by: typeof d.by === 'string' ? d.by : '', at: num(d.at), until };
  tryUnlink(file);
  return null;
}

// ---- queue controls (ctl 1)
// New tickets and leases carry ctl: 1 (a lease also tid, the id of the ticket it came from). A ticket without ctl belongs to a
// runner from an older version: it obeys a pause and nothing else. The queue app writes one small file per action next to the
// ticket and the runner reads it at its next poll; nobody changes a file somebody else writes.
//   ticket-<id>.paused  {by: "operator", at, until}     (a session's own hold writes the same file with its session id)
//   ticket-<id>.order   {at, sortAt, front}
//   ticket-<id>.cancel  {at, by: "operator"}      (the wrapper ends with exit code 79; set under the admit lock, see setTicketCancel)
//   operator-stop.json  {at, until}                (nothing starts while it is there; a box reservation for group operator-stop covers older runners)
// A broken, empty or half-written side file counts as absent.
export const CTL_VERSION = 1;
const LAST_PLACE_GAP_MS = 60_000; // the most a caller may add to the last key to say "after the last job" (the app adds 1 s)
export const OPERATOR = 'operator';
export const OPERATOR_STOP_GROUP = 'operator-stop'; // the reservation the queue app writes to stop new jobs (its own, never lifted by unreserve)
const TICKET_SIDE_EXTS = ['paused', 'passed', 'shadow', 'order', 'cancel', 'live'];
const ticketSideFiles = (dir, id) => TICKET_SIDE_EXTS.map((x) => join(dir, `ticket-${id}.${x}`));
// The ticket and every file next to it: the one place that knows the list (normal removal, sweep and put-back all use it).
function dropTicketFiles(dir, id) {
  tryUnlink(join(dir, `ticket-${id}.json`));
  for (const f of ticketSideFiles(dir, id)) tryUnlink(f);
}

// A lease and every file next to it: the one list (release, both sweeps in readState and releaseLease use it). .cancel and .slow are
// written by the queue app, .ctl by the job's wrapper; .tree is not here on purpose (the orphan pass needs it after the lease).
const LEASE_SIDE_EXTS = ['hb', 'act', 'live', 'use', 'prog', 'tmpdir', 'tw', 'cancel', 'slow', 'ctl', 'done'];
// The orphan sweep's names: every side file, the tombstone, and the temp names the writers of .cancel, .slow and .ctl use for a moment.
const LEASE_ORPHAN_RE = new RegExp(`^lease-([0-9a-f]+)\\.(?:${[...LEASE_SIDE_EXTS, 'cleared', 'cancel.tmp', 'slow.tmp', 'ctl.tmp', 'gpu\\.[0-9]+\\.[0-9a-z]+\\.tmp'].join('|')})$`);
// Moves the lease file aside first and returns true only for the caller that removed it (see dropFile).
// .gpu (lib/gpu-side.mjs) is not in LEASE_SIDE_EXTS: like .tree it outlives the lease while it names processes that may still be frozen.
function dropLeaseFiles(dir, id, now = Date.now()) {
  const gpu = gpuSideFile(dir, id);
  return dropFile(join(dir, `lease-${id}.json`), ...LEASE_SIDE_EXTS.map((x) => join(dir, `lease-${id}.${x}`)), ...(gpuFileMustStay(gpu, now) ? [] : [gpu]));
}

// lease-<id>.ctl, written by the job's wrapper only: {v:1, at, pid, state, req, can:{cancel, slow}, why:{cancel, slow}, slow, ended, left:[{pid,name}], spared:[{pid,name}]}.
// A broken or empty file counts as absent.
const procList = (a) => (Array.isArray(a) ? a.slice(0, 20).filter((p) => p && typeof p === 'object').map((p) => ({ pid: num(p.pid), name: typeof p.name === 'string' ? p.name.slice(0, 80) : '' })) : []);
// The processor cores a slowed job may use: a number above 0, two decimals; null when absent or not a number (an older wrapper).
function slowCoresOf(v) { const n = Math.round(Number(v) * 100) / 100; return typeof v === 'number' && Number.isFinite(n) && n > 0 ? n : null; }
function ctlRunOf(d) {
  if (!d || typeof d !== 'object' || num(d.v) < 1 || typeof d.state !== 'string') return null;
  const text = (s) => (typeof s === 'string' && s ? s.slice(0, 300) : null);
  return {
    state: d.state.slice(0, 40), at: num(d.at), pid: num(d.pid), req: num(d.req),
    can: { cancel: d.can?.cancel === true, slow: d.can?.slow === true },
    why: { cancel: text(d.why?.cancel), slow: text(d.why?.slow) },
    slowCores: slowCoresOf(d.slowCores),
    slow: typeof d.slow === 'boolean' ? d.slow : typeof d.slow === 'string' ? d.slow.slice(0, 40) : null,
    ended: typeof d.ended === 'number' && Number.isFinite(d.ended) ? d.ended : null,
    refusal: text(d.refusal),
    left: procList(d.left),
    spared: procList(d.spared), // processes a cancel leaves alone because other jobs may use them
  };
}
// One process table read per TABLE_SHARE_MS on the whole machine for the cancel wait: the answer (pid and start time of every
// process) is kept in cancel-table.json next to the leases. The reader claims the slot (stamps the file with the old rows) before it
// reads, so a second wrapper that polls meanwhile uses the old rows. Two wrappers that start within the same millisecond may both read.
const TABLE_SHARE_MS = 30_000;
function sharedTable(ctx) {
  const file = join(ctx.dir, 'cancel-table.json');
  const prev = readJson(file);
  // rows that are not all {pid} objects are a damaged file: treated as no rows, so the caller keeps the lease
  const okRows = (a) => Array.isArray(a) && a.every((r) => r && typeof r === 'object' && Number.isFinite(r.pid));
  const prevRows = prev && okRows(prev.rows) ? prev.rows : null;
  const now = ctx.now();
  if (prev && now - num(prev.at) < TABLE_SHARE_MS && now >= num(prev.at)) return prevRows ?? undefined; // undefined: another wrapper is reading now
  try { writeAtomic(ctx, file, { at: now, rows: prevRows }); } catch { /* read-only ledger: read without sharing */ }
  const rows = reapCfg(ctx).table();
  if (!okRows(rows)) return prevRows;
  const slim = rows.map((r) => ({ pid: r.pid, creationTime: r.creationTime ?? null }));
  try { writeAtomic(ctx, file, { at: ctx.now(), rows: slim }); } catch { /* not shared */ }
  return slim;
}
// True while a process of the lease's recorded tree is alive: same number AND same start time (a reused number is not ours).
// What cannot be proved keeps the lease (still bounded by CANCEL_WAIT_MAX_MS): an unreadable or damaged table, a read that throws, a
// recorded process without a start time, and any cheap sweep (status, heartbeat), which never asks the process table.
function cancelTreeWaits(ctx, e, cheap = false) {
  try {
    const last = Math.max(num(e.heartbeatAt), num(e.hbSide), num(e.startedAt), num(e.createdAt), num(e.ctlRun.at));
    if (ctx.now() - last > CANCEL_WAIT_MAX_MS) return false;
    const procs = readTree(ctx.dir, e.id)?.procs;
    if (!Array.isArray(procs) || !procs.length) return false;
    // readState runs in every waiting wrapper every few seconds, so this must stay cheap: first the pids alone (no process table),
    // and only for a pid that exists the start time, from a table read that is shared by the whole machine for 30 s.
    const maybe = procs.filter((p) => ctx.isAlive(num(p.pid)));
    if (!maybe.length) return false;
    if (cheap) return true;
    const rows = sharedTable(ctx);
    if (rows === undefined) return true; // somebody else is reading the table this moment: keep the lease until the next look
    if (!Array.isArray(rows)) return true; // could not read: the job may still be running
    const byPid = new Map(rows.map((r) => [r.pid, r.creationTime]));
    return maybe.some((p) => p.creationTime == null || byPid.get(p.pid) === p.creationTime);
  } catch { return true; }
}

// Position keys, used everywhere tickets are sorted or placed. A ticket's key is sortAt (set by a move) else createdAt, which stays
// as it is so waiting time and aging keep counting from the real start. A front ticket sorts before every ticket that is not.
const sortKeyOf = (t) => (num(t.sortAt) > 0 ? num(t.sortAt) : num(t.createdAt));
const placeCmp = (a, b) => (b.front ? 1 : 0) - (a.front ? 1 : 0) || sortKeyOf(a) - sortKeyOf(b);
const ticketCmp = (a, b) => placeCmp(a, b) || num(a.createdAt) - num(b.createdAt) || num(a.pid) - num(b.pid) || (a.id < b.id ? -1 : 1);
// How many of `list` stand at or before `mine`'s place (the place a ticket put back after a freeze keeps).
const placeAmong = (list, mine) => list.filter((q) => placeCmp(q, mine) <= 0).length;
// "Aged or front", decided in one place: a head that waited past the aging limit, or that the operator put at the front. Aging off
// (ageMs 0) still honours the front.
const agedOrFront = (e, now, ageMs) => Boolean(e.front) || (ageMs > 0 && now - num(e.createdAt) >= ageMs);

// ---------------------------------------------------------------- cancel record
// How each cancel ended, for the queue page (it reads every 2 s; a normal cancel is over before its next reading). One line per cancel
// in cancels.jsonl, written BEFORE the lease or the ticket goes away, so a reader that sees the job gone always finds the line.

export const CANCEL_NAMES_MAX = 5;
const CANCEL_NAME_LEN = 80; const CANCEL_LABEL_LEN = 200; const CANCEL_READ_MAX = 64 * 1024; export const CANCEL_RECENT_MS = 60_000;
export const cancelsFile = (dir) => join(dir, 'cancels.jsonl');

/** Up to 5 DIFFERENT names (cut to 80 characters) and how many more different names there were. */
export function capNames(list) {
  const all = [...new Set((Array.isArray(list) ? list : []).map((n) => String(n ?? '').slice(0, CANCEL_NAME_LEN)).filter(Boolean))];
  return { names: all.slice(0, CANCEL_NAMES_MAX), more: Math.max(0, all.length - CANCEL_NAMES_MAX) };
}

/** Append one cancel record to cancels.jsonl in the queue folder. Never throws. */
export function appendCancelRecord(dir, rec) {
  try { appendRotatingJsonl(cancelsFile(dir), rec); } catch { /* a log failure never blocks the queue */ }
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const nameList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
/** The cancels of the last `sinceMs` (default 60 s), oldest first (file order). Reads at most the last 64 KB. Never throws. */
export function recentCancels(dir, { now = Date.now(), sinceMs = CANCEL_RECENT_MS } = {}) {
  let raw = '';
  try {
    const fd = openSync(cancelsFile(dir), 'r');
    try {
      const size = statSync(cancelsFile(dir)).size;
      const len = Math.min(size, CANCEL_READ_MAX); const start = size - len;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) { const n = readSync(fd, buf, got, len - got, start + got); if (n <= 0) break; got += n; }
      raw = buf.subarray(0, got).toString('utf8');
      if (start > 0) { const nl = raw.indexOf('\n'); raw = nl < 0 ? '' : raw.slice(nl + 1); } // the first line may be cut in half
    } finally { closeSync(fd); }
  } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object') continue;
    if (typeof r.id !== 'string' || (r.kind !== 'run' && r.kind !== 'wait') || typeof r.label !== 'string' || !isNum(r.at)) continue;
    if (r.how !== 'ended' && r.how !== 'left') continue;
    if (!(r.startedAt === null || isNum(r.startedAt)) || !(r.queuedAt === null || isNum(r.queuedAt))) continue;
    if (!nameList(r.spared) || !nameList(r.left) || !isNum(r.sparedMore) || !isNum(r.leftMore)) continue;
    if (r.at < now - sinceMs) continue;
    out.push({
      id: r.id.slice(0, CANCEL_NAME_LEN), kind: r.kind, startedAt: r.startedAt, queuedAt: r.queuedAt, label: r.label.slice(0, CANCEL_LABEL_LEN), at: r.at, how: r.how,
      spared: r.spared.slice(0, CANCEL_NAMES_MAX).map((n) => n.slice(0, CANCEL_NAME_LEN)), sparedMore: r.sparedMore,
      left: r.left.slice(0, CANCEL_NAMES_MAX).map((n) => n.slice(0, CANCEL_NAME_LEN)), leftMore: r.leftMore,
      leftCount: Number.isInteger(r.leftCount) && r.leftCount > 0 ? r.leftCount : null, // how many programs still run in all; an older writer has none
    });
  }
  return out;
}

function cancelOf(d) {
  if (!d || typeof d !== 'object') return null;
  return { by: typeof d.by === 'string' && d.by ? d.by : OPERATOR, at: num(d.at) };
}
function stopOf(ctx, d) {
  if (!d || typeof d !== 'object') return null;
  const until = Math.min(num(d.until), num(d.at) + MAX_PAUSE_MS);
  return until > ctx.now() ? { at: num(d.at), until } : null;
}
const clockText = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
export function cancelError(c) {
  const e = new Error(`ci-budget: cancelled by ${c.by}${c.at > 0 ? ` at ${new Date(c.at).toISOString()}` : ''}`);
  e.code = 'ECANCELLED'; e.by = c.by; e.at = c.at;
  return e;
}

function orderOf(d) {
  if (!d) return null;
  const sortAt = Number(d.sortAt);
  const out = { sortAt: Number.isFinite(sortAt) && sortAt > 0 ? sortAt : 0, front: d.front === true };
  return out.sortAt || out.front ? out : null;
}

// What a ticket's runner remembers of its side files at each poll, to write them back with a ticket it has to put back
// (the sweep removed it during a freeze, side files and all). Absent files only; a pause that has run out is not restored.
function restoreCtl(ctx, id, cache) {
  if (!cache) return false;
  let wrote = false;
  const put = (ext, d) => {
    if (!d) return;
    try { writeFileSync(join(ctx.dir, `ticket-${id}.${ext}`), JSON.stringify(d), { flag: 'wx' }); wrote = true; } catch { /* there already, or not writable */ }
  };
  if (pauseOf(ctx, cache.pause)) put('paused', cache.pause);
  if (orderOf(cache.order)) put('order', cache.order);
  return wrote;
}
// A ticket of a living wrapper that carries an operator control the sweep must not take (see readState).
// The pid must be the very process that queued the ticket (its start is no later than the ticket, as for a lease), not only a
// number another program has taken over since: such a ticket is swept at once. The start is cached in ticket-<id>.live; only a
// sweep (ask) calls the process table.
function ctlHolds(ctx, e, ask, sweep) {
  if (!e.ctl && !e.paused) return false;
  if (!(e.cancel || e.paused || e.sortAt > 0 || e.front)) return false;
  const hb = Math.max(num(e.heartbeatAt), num(e.createdAt));
  if (!(ctx.now() - hb < MAX_PAUSE_MS)) return false;
  return Boolean(verifiedLive(ctx, e, ask, join(ctx.dir, `ticket-${e.id}.live`), sweep));
}
// The job's own entry among the tickets the sweep left out of the live list (stale, kept for a control on it).
const ownStale = (state, id) => (state.stale ?? []).find((s) => s.type === 'ticket' && s.id === id) ?? null;
const ctlCacheOf = (e) => (e && (e.pauseRaw || e.orderRaw) ? { pause: e.pauseRaw ?? null, order: e.orderRaw ?? null } : null);

// The reservation (if any) that keeps a request with `group` from taking one of `names` now.
function reservedAgainst(reservations, names, group) {
  for (const n of names) {
    const rs = reservations.filter((r) => r.resource === n);
    if (rs.length && !rs.some((r) => group && r.forGroup === group)) return rs[0];
  }
  return null;
}
const namesOfTicket = (t) => [...(usesBox(t) ? [BOX] : []), ...Object.keys(t.resources ?? {})];
// A ticket that cannot be admitted now for a reason of policy (a hold, or someone else's reservation).
// A ticket that waits for the graphics card (its `cardWait` mark is recent and stands for a real reason) is passed over too: it blocks nobody.
const passedOver = (state, t, now) => Boolean(t.paused) || Boolean(reservedAgainst(state.reservations ?? [], namesOfTicket(t), t.group)) || cardMarked(t, now);

// lease-<id>.cleared: the tombstone of a lease the sweep or "release" removed, so the owner's heartbeat does not put
// it back. It records {pid, at} and stays while that pid is alive (up to 7 days), not for a fixed 300 s: a wrapper
// that outlives the clear keeps ticking, and the tombstone going first resurrected a cleared lease. An old-format
// tombstone (a bare timestamp, no pid) keeps the 300 s rule.
// True when the tombstone exists afterwards (written now or already there). A transient error is retried a few times.
function writeTombstone(ctx, id, pid) {
  const file = join(ctx.dir, `lease-${id}.cleared`);
  for (let attempt = 0; ; attempt += 1) {
    try { (ctx.writeFile ?? writeFileSync)(file, JSON.stringify({ pid: num(pid), at: ctx.now() }), { flag: 'wx' }); return true; } catch (err) {
      if (err?.code === 'EEXIST') return true;
      if (attempt >= 5 || !isTransientFsError(err)) return false;
      ctx.sleep(10 + attempt * 10);
    }
  }
}
function tombstoneHeld(ctx, file) {
  try {
    const d = JSON.parse(readFileSync(file, 'utf8'));
    return Boolean(d && typeof d === 'object' && num(d.pid) > 0 && ctx.isAlive(num(d.pid)) && ctx.now() - num(d.at) < TOMBSTONE_MAX_AGE_MS);
  } catch { return false; }
}
// The .passed sidecar is a bare integer (the pass count; 0.36.1 pollers read it the same way). The shadow time a head was last
// passed under (overrun guard) lives in the ticket's own .shadow sidecar, a bare epoch ms.
const shadowFileOf = (passedFile) => passedFile.replace(/\.passed$/, '.shadow');
function readInt(file) {
  try {
    const n = Math.trunc(Number(readFileSync(file, 'utf8').trim()));
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
function readPassed(file) { return { count: readInt(file), shadowAt: readInt(shadowFileOf(file)) }; }
const readCount = (file) => readPassed(file).count;

/**
 * Read the ledger. With reclaim, stale leases and tickets are removed (and
 * returned in `reclaimed`); without it they are listed with a `stale` reason and
 * left alone, and are excluded from the live lists either way.
 */
export function readState(ctx, { reclaim = true, cheap = false } = {}) {
  let names = [];
  // Only "folder missing" means an empty ledger; any other listing error must not look like one (the callers retry, then fail open).
  try { names = ledgerRead(ctx, () => (ctx.readdir ?? readdirSync)(ctx.dir)); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  const sweep = { rows: undefined, read: ctx.procTable ?? null }; // one process-table snapshot per sweep, shared by every stale lease; passed down, never kept on ctx
  const memo = entryMemoOf(ctx, names);
  const resIds = new Set();
  const leases = []; const tickets = []; const staleEntries = []; const reclaimed = []; const reservations = [];
  const leaseIds = new Set(); const ticketIds = new Set(); const endedLeases = [];
  const listed = new Set(names); // a ticket's pause and order files are read only when this listing shows them (one that appears later is seen at the next poll)
  const legacy = readLegacy(ctx);
  let stop = null;
  if (listed.has('operator-stop.json')) {
    const stopRec = readJson(join(ctx.dir, 'operator-stop.json'));
    stop = stopOf(ctx, stopRec);
    if (!stop && reclaim && stopRec && typeof stopRec === 'object') tryUnlink(join(ctx.dir, 'operator-stop.json')); // expired: the next command that meets it removes it
  }
  for (const name of names) {
    let m = /^lease-([0-9a-f]+)\.json$/.exec(name);
    if (m) {
      const file = join(ctx.dir, name);
      leaseIds.add(m[1]); // by name, before the read: a lease whose file cannot be parsed still owns its sidecars
      const d = readEntry(ctx, memo, ctx.dir, name);
      const hbFile = join(ctx.dir, `lease-${m[1]}.hb`);
      if (d === UNREADABLE) { // unreadable past its window: it counts at the legacy size while its heartbeat file is fresh, nothing is touched
        const hbAt = readHb(hbFile);
        if (hbAt > 0 && ctx.now() - hbAt <= ctx.staleMs) leases.push(unreadableLease(ctx, m[1], file, hbFile, hbAt));
        continue;
      }
      if (!d) continue;
      // Another repo's writer may leave fields out or mistype them: normalize
      // so one sparse lease cannot turn the totals into NaN or break status.
      const hc = Math.trunc(num(d.heavyCost));
      const e = {
        ...d, id: m[1], file, hbFile, hbSide: readHb(hbFile),
        pid: num(d.pid),
        kind: d.kind === 'targeted' ? 'targeted' : 'full',
        repo: typeof d.repo === 'string' ? d.repo : '',
        worktree: typeof d.worktree === 'string' ? d.worktree : '',
        label: typeof d.label === 'string' ? d.label : '',
        project: typeof d.project === 'string' ? d.project : '',
        session: typeof d.session === 'string' ? d.session : '',
        group: typeof d.group === 'string' ? d.group : '', boundPid: Math.max(0, Math.trunc(num(d.boundPid))),
        resources: normResources(d.resources), ramMb: Math.max(0, Math.trunc(num(d.ramMb))), gpuMemMb: Math.max(0, Math.trunc(num(d.gpuMemMb))),
        units: Math.max(0, Math.trunc(num(d.units))), heavy: Math.max(0, Math.trunc(num(d.heavy))),
        heavyCost: hc >= 1 ? hc : ctx.heavyCost,
      };
      if (e.kind === 'full' && d.kind === 'run') e.kind = 'run';
      e.actFile = join(ctx.dir, `lease-${m[1]}.act`);
      e.act = readAct(e.actFile);
      // A graphics-card job's side file: paused time is not running time (lib/gpu-side.mjs). Only read when the listing shows it.
      e.gpu = null; e.pausedMs = 0; e.pausedNow = false;
      if (listed.has(`lease-${m[1]}.gpu`)) {
        const g = gpuOf(ctx.dir, m[1], ctx.now());
        if (g) { e.gpu = g; e.pausedMs = g.pausedMs; e.pausedNow = g.phase === 'paused'; }
      }
      // Only a young lease needs it: the count stops mattering once the lease is warm (live capacity's warm-up is 33 s).
      e.testWorkers = e.kind === 'run' && ctx.now() - num(e.startedAt) < 120_000 ? readTw(twFile(ctx.dir, m[1])) : null;
      e.useFile = useFile(ctx.dir, m[1]);
      // The wrapper's control record: read only when this listing shows it, so a queue without one reads no extra file.
      e.ctlRun = e.boundPid === 0 && listed.has(`lease-${m[1]}.ctl`) ? ctlRunOf(readJson(join(ctx.dir, `lease-${m[1]}.ctl`))) : null;
      // Live capacity: the wrapper's measured usage of this lease (sidecar) and what the job was expected to need.
      e.expCpu = d.expCpu == null ? null : Math.max(0, num(d.expCpu));
      e.expRamMb = Math.max(0, Math.trunc(num(d.expRamMb)));
      e.expDurMs = d.expDurMs > 0 ? num(d.expDurMs) : null;
      e.ukey = typeof d.ukey === 'string' ? d.ukey : '';
      e.use = null; e.measure = null;
      e.progFile = progFile(ctx.dir, m[1]);
      e.prog = e.kind === 'run' && e.boundPid === 0 ? readProg(ctx.dir, m[1]) : null;
      e.progress = null; e.stuck = null;
      if (e.kind === 'run' && e.boundPid === 0 && liveOn(ctx)) {
        e.use = readUse(ctx.dir, m[1]);
        e.measure = measureOf(e.use, e.units + e.heavy * e.heavyCost, ctx.now(), lc(ctx), e.expCpu);
      }
      let why = staleReason(ctx, e);
      leaseIds.add(m[1]);
      const liveFile = join(ctx.dir, `lease-${m[1]}.live`);
      // Stale heartbeat, but the wrapper pid is verified to be the holder (not a reused pid): a live
      // holder is flagged and kept, like the idle and max-hold flags, up to the same ceiling.
      if (why === 'heartbeat is stale' && !(e.boundPid > 0)) {
        const live = verifiedLive(ctx, e, reclaim && !cheap, undefined, sweep);
        if (live) {
          const hb = Math.max(num(e.heartbeatAt), num(e.hbSide), num(e.startedAt), num(e.createdAt));
          e.hbStale = { heartbeatAgeMs: Math.max(0, ctx.now() - hb), staleMs: ctx.staleMs, pidStartedAt: live.startedAt };
          why = null;
        }
      }
      // A cancelled job whose wrapper has died: its processes may still run. The lease (and so its capacity) stays, counted, until
      // none of its recorded processes is alive (at most CANCEL_WAIT_MAX_MS), then the usual path clears it and the orphan pass runs.
      if (why === 'process is gone' && e.ctlRun?.state === 'cancelling' && cancelTreeWaits(ctx, e, cheap)) { leases.push(e); continue; }
      if (why) {
        staleEntries.push({ ...e, type: 'lease', stale: why });
        // A cheap sweep (status, heartbeat) never asks the process table: a stale heartbeat with a live pid is left for a full sweep.
        if (reclaim && !(cheap && why === 'heartbeat is stale')) {
          const won = dropLeaseFiles(ctx.dir, e.id, ctx.now());
          endedLeases.push(e);
          if (won) { // only the process that removed it reports and logs it
            reclaimed.push({ type: 'lease', pid: e.pid, worktree: e.worktree, why });
            noteClear(ctx, e, 'lease', ruleFor(why, 'lease'), { why, pid: e.pid });
          }
        }
      } else {
        // Live pid, fresh heartbeat: the config rules (max-hold, idle) may still clear it.
        // A live holder (its wrapper pid, or the bound pid) is not released by these rules before the 4 h live-holder ceiling,
        // whatever the probe read: the verdict comes back as a flag (max-hold -> overTime,
        // idle -> idleFlag), with the sample evidence, and the lease is kept.
        const holderAlive = ctx.isAlive(e.pid) || (e.boundPid > 0 && ctx.isAlive(e.boundPid));
        // The hold limit is the class's, or more when this job's own history says it runs longer (only looked up once the class limit is passed).
        let ev = e; let hl = null;
        const classHold = limitsFor(ctx.rules, e).maxHoldMs;
        if (classHold && e.kind === 'run' && e.ukey && liveOn(ctx) && runningMs(e, ctx.now()) > classHold) {
          try { hl = holdLimitFor(ctx.dir, e.ukey, classHold, lc(ctx), liveCeilingMs(ctx.rules)); } catch { hl = null; }
          if (hl?.derived) ev = { ...e, limits: { ...(e.limits && typeof e.limits === 'object' ? e.limits : {}), maxHoldMs: hl.limitMs } };
        }
        let v = liveVerdict(ctx.rules, ev, ctx.now(), ctx.env, { alive: holderAlive });
        if (v?.keep) { if (v.rule === 'idle') e.idleFlag = v.evidence; else e.overTime = hl?.derived && v.rule === 'max-hold' ? { ...v.evidence, limitSource: 'history', limitRuns: hl.runs } : v.evidence; }
        if (v?.alsoIdle) e.idleFlag = v.alsoIdle;
        // Progress (cpu, io, spawn, probe): stuck = quiet for the rule's window AND past the expected hold. Live holders only.
        const stuckRule = ruleOf(ctx.rules, 'stuck');
        if (e.prog && holderAlive && stuckRule?.enabled !== false) {
          e.progress = stuckOf({ prog: e.prog, act: e.act, startedAt: e.startedAt, maxHoldMs: limitsFor(ctx.rules, ev).maxHoldMs, rule: stuckRule, now: ctx.now(), pausedMs: e.pausedMs, pausedNow: e.pausedNow });
          if (e.progress?.stuck) e.stuck = e.progress;
        }
        // Held only by a stale heartbeat (no max-hold or idle verdict past the ceiling): the same ceiling.
        if (e.hbStale && !(v && !v.keep)) {
          const ceilingMs = liveCeilingMs(ctx.rules);
          const heldMs = runningMs(e, ctx.now());
          if (ceilingMs && heldMs > ceilingMs) {
            v = { rule: 'live-holder-ceiling', evidence: { heldMs, ceilingMs, flaggedBy: 'heartbeat-stale', ...e.hbStale } };
          }
        }
        // Policy release: a stuck live holder's lease is freed like the ceiling does it; the process is never touched.
        if (e.stuck && !(v && !v.keep) && stuckPolicy(ctx) === 'release') {
          v = { rule: 'stuck-holder', evidence: { ...e.stuck, policy: 'release', pid: e.pid } };
        }
        if (v && !v.keep && reclaim) {
          // The tombstone first, so the owner's heartbeat does not put the lease back.
          // No tombstone, no drop: the heartbeat would put the lease back. It stays counted and the next sweep tries again.
          if (!writeTombstone(ctx, m[1], e.pid)) { leases.push(e); continue; }
          const won = dropLeaseFiles(ctx.dir, e.id, ctx.now());
          endedLeases.push(e);
          if (won) reclaimed.push({ type: 'lease', pid: e.pid, worktree: e.worktree, why: `rule ${v.rule}` });
          if (won) noteClear(ctx, e, 'lease', v.rule, v.evidence);
          if (won) ctx.log(v.rule === 'stuck-holder'
            ? `resource-queue: RELEASED the lease of pid ${e.pid} (${e.label || e.worktree}): STUCK, no progress for ${Math.round(v.evidence.quietMs / 60_000)} min (limit ${Math.round(v.evidence.quietLimitMs / 60_000)} min), held ${Math.round(v.evidence.heldMs / 60_000)} min > expected ${Math.round(v.evidence.expectedHoldMs / 60_000)} min; option stuck_holder_policy is release. The process is NOT touched and may still be running. Logged in clears.jsonl as stuck-holder.`
            : v.rule === 'live-holder-ceiling'
            ? `resource-queue: RELEASED the lease of LIVE pid ${e.pid} (${e.label || e.worktree}) held ${Math.round(v.evidence.heldMs / 60_000)} min, past the ${Math.round(v.evidence.ceilingMs / 60_000)} min live-holder ceiling (flagged by ${v.evidence.flaggedBy}); the process is NOT touched and may still be running. Logged in clears.jsonl as live-holder-ceiling.`
            : `resource-queue: cleared the lease of pid ${e.pid} (${e.label || e.worktree}) by rule ${v.rule}; the process is not touched.`);
        } else leases.push(e);
      }
      continue;
    }
    m = /^ticket-([0-9a-f]+)\.json$/.exec(name);
    if (m) {
      const file = join(ctx.dir, name);
      ticketIds.add(m[1]); // by name, before the read (see the lease above)
      const d = readEntry(ctx, memo, ctx.dir, name);
      if (!d || d === UNREADABLE) continue; // unreadable past its window: left out, its sidecars untouched
      const e = {
        ...d, id: m[1], file, pid: num(d.pid),
        kind: d.kind === 'run' ? 'run' : 'full',
        repo: typeof d.repo === 'string' ? d.repo : '',
        worktree: typeof d.worktree === 'string' ? d.worktree : '',
        label: typeof d.label === 'string' ? d.label : '',
        project: typeof d.project === 'string' ? d.project : '',
        session: typeof d.session === 'string' ? d.session : '',
        resources: normResources(d.resources), ramMb: Math.max(0, Math.trunc(num(d.ramMb))), gpuMemMb: Math.max(0, Math.trunc(num(d.gpuMemMb))),
        boxUnits: Math.max(0, Math.trunc(num(d.boxUnits))),
        expCpu: d.expCpu == null ? null : Math.max(0, num(d.expCpu)), expRamMb: Math.max(0, Math.trunc(num(d.expRamMb))),
        desired: Math.max(1, Math.trunc(num(d.desired)) || 1),
        group: typeof d.group === 'string' ? d.group : '',
      };
      delete e.boundPid;
      ticketIds.add(m[1]);
      e.pausedFile = join(ctx.dir, `ticket-${m[1]}.paused`);
      e.pauseRaw = listed.has(`ticket-${m[1]}.paused`) ? readJson(e.pausedFile) : null;
      const pause = pauseOf(ctx, e.pauseRaw);
      e.passedFile = join(ctx.dir, `ticket-${m[1]}.passed`); { const pr = readPassed(e.passedFile); e.passed = pr.count; e.lastShadowAt = pr.shadowAt; }
      e.paused = Boolean(pause); e.pausedBy = pause ? pause.by : ''; e.pausedUntil = pause ? pause.until : null;
      // Queue controls: only a ticket that carries ctl (a runner that reads them) takes an order; any ticket obeys a pause.
      // A full run cannot be controlled in this release (its wrapper does not read the files): no ctl, whatever the ticket says.
      e.ctl = d.kind === 'run' && num(d.ctl) >= CTL_VERSION ? CTL_VERSION : 0;
      e.rules = num(d.ctl) >= CTL_VERSION ? CTL_VERSION : 0; // which rules the wrapper follows (a full run says so too, whatever e.ctl says)
      e.orderRaw = e.ctl && listed.has(`ticket-${m[1]}.order`) ? readJson(join(ctx.dir, `ticket-${m[1]}.order`)) : null;
      e.cancel = e.ctl && listed.has(`ticket-${m[1]}.cancel`) ? cancelOf(readJson(join(ctx.dir, `ticket-${m[1]}.cancel`))) : null;
      const ord = orderOf(e.orderRaw);
      e.sortAt = ord ? ord.sortAt : 0; e.front = ord ? ord.front : false;
      const why = staleReason(ctx, e);
      if (why) {
        staleEntries.push({ ...e, type: 'ticket', stale: why });
        // A frozen wrapper (live pid, stale heartbeat) keeps its ticket while the operator's cancel, pause or order is on it: the
        // sweep would take the file with the control, and the job would run on as if it had never been given. Up to the pause cap.
        const keepControlled = why === 'heartbeat is stale' && ctlHolds(ctx, e, reclaim, sweep);
        if (reclaim && !keepControlled) {
          if (dropFile(file, ...ticketSideFiles(ctx.dir, m[1]))) {
            reclaimed.push({ type: 'ticket', pid: e.pid, worktree: e.worktree, why });
            noteClear(ctx, e, 'ticket', ruleFor(why, 'ticket'), { why, pid: e.pid, ...(num(e.createdAt) > 0 ? { enqueuedAt: num(e.createdAt), waitedMs: Math.max(0, ctx.now() - num(e.createdAt)) } : {}) });
          }
        }
      } else tickets.push(e);
      continue;
    }
    m = /^reservation-([0-9a-f]+)\.json$/.exec(name);
    if (m) {
      const file = join(ctx.dir, name);
      resIds.add(m[1]);
      const d = readEntry(ctx, memo, ctx.dir, name);
      if (!d || d === UNREADABLE) continue;
      const { r, rule } = readReservation(ctx, m[1], file, d);
      if (!rule) { reservations.push(r); continue; }
      staleEntries.push({ ...r, type: 'reservation', stale: rule });
      if (reclaim) {
        if (dropFile(file, activeFile(ctx.dir, r.id))) {
          reclaimed.push({ type: 'reservation', pid: r.owner.pid, worktree: '', why: rule });
          noteReservationClear(ctx, r, rule);
        }
      }
    }
  }
  if (reclaim && reservations.length) {
    const lapseMs = idleLapseMs(ctx.rules);
    const now = ctx.now();
    for (const r of [...reservations]) {
      if (r.forGroup === OPERATOR_STOP_GROUP) continue; // the operator's stop does not lapse for want of a job of its group
      const holdsIt = (e, names) => e.group === r.forGroup && names(e).includes(r.resource);
      let last = readLastMatch(ctx.dir, r.id);
      const live = leases.some((l) => holdsIt(l, namesOfLease)) || tickets.some((t) => holdsIt(t, namesOfTicket));
      const ended = endedLeases.some((l) => holdsIt(l, namesOfLease));
      if (live || ended) {
        if (now - last >= 5000 || now < last) { writeLastMatch(ctx, r.id, now); last = now; }
        continue;
      }
      if (!lapseMs) continue;
      const since = Math.max(r.createdAt, last);
      if (now - since < lapseMs) continue;
      const wonLapse = dropFile(r.file, activeFile(ctx.dir, r.id));
      reservations.splice(reservations.indexOf(r), 1);
      if (!wonLapse) continue;
      reclaimed.push({ type: 'reservation', pid: r.owner.pid, worktree: '', why: 'reservation-idle-lapse' });
      noteReservationClear(ctx, r, 'reservation-idle-lapse', null, {
        idleMinutes: Math.round(((now - since) / 60_000) * 10) / 10, lastMatchAt: since, lapseMinutes: lapseMs / 60_000,
      });
    }
  }
  if (reclaim) {
    for (const name of names) {
      const am = /^reservation-([0-9a-f]+)\.active$/.exec(name);
      if (am && !resIds.has(am[1])) tryUnlink(join(ctx.dir, name));
    }
    for (const name of names) {
      // Crash debris: a temp file from a crash between write and rename, or a
      // file moved aside and never unlinked. Young ones may be in flight.
      if (/\.(?:tmp|stale)-[0-9a-f]+$/.test(name) || /^\.probe-[0-9a-f]+$/.test(name)) { // .probe-: folderWritable's file, left when its unlink failed
        try { if (Date.now() - statSync(join(ctx.dir, name)).mtimeMs > DEBRIS_MAX_AGE_MS) tryUnlink(join(ctx.dir, name)); } catch { /* gone */ }
        continue;
      }
      // Orphan sidecars (a worker tick landing after its lease was removed).
      const pm = /^ticket-([0-9a-f]+)\.(?:paused|passed|shadow|order|cancel)$/.exec(name);
      if (pm && !ticketIds.has(pm[1])) { // a hold left behind by a ticket that is gone
        try { if (Date.now() - statSync(join(ctx.dir, name)).mtimeMs > 60_000) tryUnlink(join(ctx.dir, name)); } catch { /* gone */ }
        continue;
      }
      const gm = /^lease-([0-9a-f]+)\.gpu(?:\.claim-\d+)?$/.exec(name); // a side file that still names frozen processes stays for the thaw pass
      if (gm) {
        if (leaseIds.has(gm[1])) continue;
        const gf = join(ctx.dir, name);
        try { if (!gpuFileMustStay(gf, Date.now()) && Date.now() - statSync(gf).mtimeMs > 300_000) tryUnlink(gf); } catch { /* gone */ }
        continue;
      }
      const m = LEASE_ORPHAN_RE.exec(name);
      if (!m || leaseIds.has(m[1])) continue;
      if (name.endsWith('.cleared') && tombstoneHeld(ctx, join(ctx.dir, name))) continue;
      try { if (Date.now() - statSync(join(ctx.dir, name)).mtimeMs > 300_000) tryUnlink(join(ctx.dir, name)); } catch { /* gone */ }
    }
  }
  leases.sort((a, b) => num(a.startedAt) - num(b.startedAt) || num(a.pid) - num(b.pid));
  tickets.sort(ticketCmp);
  reservations.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  for (const f of readForeignLeases(ctx, leaseIds)) leases.push(f);
  return { leases, tickets, stale: staleEntries, reclaimed, legacy, reservations, stop };
}

// A lease whose file stays unreadable (see readEntry): counted at the legacy size, as a copy of unknown size.
function unreadableLease(ctx, id, file, hbFile, hbAt) {
  return {
    id, file, hbFile, hbSide: hbAt, pid: 0, kind: 'run', repo: '', worktree: '', label: '', project: '', session: '', group: '', boundPid: 0,
    resources: {}, ramMb: 0, units: ctx.legacyUnits, heavy: 0, heavyCost: ctx.heavyCost, startedAt: hbAt, createdAt: hbAt, heartbeatAt: hbAt,
    unreadable: true, gpu: null, pausedMs: 0, pausedNow: false, use: null, measure: null, act: null, testWorkers: null, ctlRun: null, prog: null, progress: null, stuck: null,
  };
}

// Leases in the older ledgers (ctx.foreignDirs: the real %LOCALAPPDATA%\ci-budget and the MSIX private copies)
// that older versions still write while they run. They count toward capacity so a split ledger cannot over-grant.
// READ-ONLY: never dropped, cleared, renamed, resized or released from here (entries carry foreign: true), and never
// admitted into. Dead pids and leases past the live-holder ceiling since their last sign of life are ignored. A copy counts
// only with proof that the pid is still the process that took it: a fresh heartbeat (the main ledger's staleness rule). No
// process-table lookup: this runs inside the granting lock in every waiting process. A bound lease has no heartbeat: it counts
// within the ceiling.
function readForeignLeases(ctx, seen) {
  const out = [];
  const ceiling = liveCeilingMs(ctx.rules) || 4 * 3600_000;
  for (const dir of ctx.foreignDirs ?? []) {
    if (resolve(dir) === resolve(ctx.dir)) continue;
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const m = /^lease-([0-9a-f]+)\.json$/.exec(name);
      if (!m || seen.has(m[1])) continue;
      const d = readJson(join(dir, name), { noDrop: true });
      if (!d || typeof d !== 'object') continue;
      const pid = num(d.pid); const boundPid = Math.max(0, Math.trunc(num(d.boundPid)));
      if (!(boundPid > 0 ? ctx.isAlive(boundPid) : ctx.isAlive(pid))) continue;
      const hbRaw = readHb(join(dir, `lease-${m[1]}.hb`));
      const hb = Math.max(num(d.heartbeatAt), num(hbRaw), num(d.startedAt), num(d.createdAt));
      if (ctx.now() - hb > ceiling) continue;
      if (boundPid <= 0 && !(hbRaw !== null && ctx.now() - hb <= ctx.staleMs)) continue; // no fresh heartbeat: no proof
      seen.add(m[1]);
      const hc = Math.trunc(num(d.heavyCost));
      out.push({
        ...d, id: m[1], file: join(dir, name), foreign: true, foreignDir: dir, pid,
        kind: d.kind === 'targeted' ? 'targeted' : d.kind === 'run' ? 'run' : 'full',
        repo: typeof d.repo === 'string' ? d.repo : '', worktree: typeof d.worktree === 'string' ? d.worktree : '',
        label: typeof d.label === 'string' ? d.label : '', project: typeof d.project === 'string' ? d.project : '',
        session: typeof d.session === 'string' ? d.session : '', group: typeof d.group === 'string' ? d.group : '', boundPid,
        resources: normResources(d.resources), ramMb: Math.max(0, Math.trunc(num(d.ramMb))),
        units: Math.max(0, Math.trunc(num(d.units))), heavy: Math.max(0, Math.trunc(num(d.heavy))),
        heavyCost: hc >= 1 ? hc : ctx.heavyCost,
      });
    }
  }
  return out;
}

// Live holders of the pre-budget run mutex (scripts/ci-lock.mjs, removed in
// 0.31.18): a worktree that has not been rebased yet still takes it and never
// asks this budget. Each live slot counts as one full run at the default
// concurrency, so an old run and a new run cannot flood the box together.
// Read-only: this never touches that directory.
function readLegacy(ctx) {
  const out = [];
  let names = [];
  try { names = readdirSync(ctx.legacyDir); } catch { return out; }
  for (const name of names) {
    if (!/^slot-\d+\.lock$/.test(name)) continue;
    let d = null;
    try { d = JSON.parse(readFileSync(join(ctx.legacyDir, name), 'utf8')); } catch { continue; }
    if (!d || typeof d !== 'object') continue;
    if (!ctx.isAlive(num(d.pid)) || ctx.now() - num(d.startedAt) > LEGACY_MAX_AGE_MS) continue;
    out.push({ pid: num(d.pid), worktree: typeof d.worktree === 'string' ? d.worktree : '', startedAt: num(d.startedAt) });
  }
  return out;
}

// Units held per named resource across live leases.
export function namedHeld(state) {
  const out = {};
  for (const l of state.leases) for (const [k, n] of Object.entries(l.resources ?? {})) out[k] = (out[k] ?? 0) + n;
  return out;
}

// Does a queued ticket need the box? (An old 'full' ticket always does.)
export const usesBox = (t) => t.kind !== 'run' || t.boxUnits > 0;

export function totals(ctx, state) {
  let held = state.legacy.length * ctx.legacyUnits; let heavyHeld = 0; let fullCount = 0;
  for (const l of state.leases) {
    held += charge(ctx, l);
    heavyHeld += l.heavy;
    if (l.kind === 'full') fullCount += 1;
  }
  return { held, heavyHeld, fullCount };
}

// ---------------------------------------------------------------- admission mutex

// The lock this process holds, so a slow step inside it (the process-table call) can refresh its `at`.
let heldAdmit = null;
function touchAdmit(ctx) {
  const h = heldAdmit;
  if (!h || h.ctx !== ctx) return;
  try {
    const cur = readJson(h.file);
    if (cur && cur.token === h.token) writeFileSync(h.file, JSON.stringify({ pid: ctx.pid, at: ctx.now(), token: h.token }));
  } catch { /* best effort */ }
}

// Guarantee: no two jobs hold one named slot. admit.lock is taken over after ADMIT_STALE_MS, so a runner that was frozen inside
// its turn must find out before it creates a lease: createLease asks, right before it writes (and once after), whether the lock
// is still ours. When it is not, nothing is created (or what was written is removed), the turn ends with EADMITLOST and withAdmit
// starts it again on a fresh lock, which re-reads the ledger. Outside withAdmit there is nothing to check.
function admitStillOurs(ctx) {
  const h = heldAdmit;
  if (!h || h.ctx !== ctx) return true;
  for (let i = 0; i < 2; i += 1) { // a read that fails once (a file being replaced) is read again; a missing or foreign token is a loss
    const cur = readJson(h.file);
    if (cur) return cur.token === h.token;
  }
  return false;
}
function admitLostError() {
  const e = new Error('ci-budget: the admit lock was taken over during this turn');
  e.code = 'EADMITLOST';
  return e;
}
const ADMIT_LOST_TRIES = 3;
const CPU_HOLD_AFTER_MS = 60_000; const CPU_HOLD_ROW_EVERY_MS = 60_000;
function withAdmit(ctx, fn) {
  for (let turn = 1; ; turn += 1) {
    try { return withAdmitOnce(ctx, fn); } catch (err) {
      if (err.code !== 'EADMITLOST' || turn >= ADMIT_LOST_TRIES) throw err;
      if (ctx.lockDeadline && Date.now() > ctx.lockDeadline) { const b = new Error('ci-budget: the queue lock was busy'); b.code = 'EADMITBUSY'; throw b; }
    }
  }
}
function withAdmitOnce(ctx, fn) {
  const file = join(ctx.dir, 'admit.lock');
  const token = newId();
  for (let tries = 0; ; tries += 1) {
    if (ctx.lockDeadline && Date.now() > ctx.lockDeadline) { const b = new Error('ci-budget: the queue lock was busy'); b.code = 'EADMITBUSY'; throw b; }
    try {
      writeFileSync(file, JSON.stringify({ pid: ctx.pid, at: ctx.now(), token }), { flag: 'wx' });
      break;
    } catch (err) {
      // EPERM/EBUSY can be a file pending deletion on Windows: retry a few
      // times; a directory that really cannot be written fails open upstream.
      if (err.code !== 'EEXIST' && !(isTransientFsError(err) && tries < 10)) throw err;
      if (err.code !== 'EEXIST') { ctx.sleep(5 + tries * 5); continue; }
    }
    const h = readJson(file);
    let dead;
    if (h) dead = !ctx.isAlive(h.pid) || ctx.now() - num(h.at) > ADMIT_STALE_MS;
    else { try { dead = Date.now() - statSync(file).mtimeMs > ADMIT_STALE_MS; } catch { dead = false; } }
    if (dead) { dropFile(file); continue; }
    ctx.sleep(5 + (tries % 5) * 5);
  }
  const outer = heldAdmit;
  heldAdmit = { ctx, file, token };
  try {
    return fn();
  } finally {
    heldAdmit = outer;
    const h = readJson(file);
    if (h && h.token === token) tryUnlink(file);
  }
}

// ---------------------------------------------------------------- cleanup registry

const cleanups = new Set();
let hooksInstalled = false;

// While a cancelled job's wrapper waits for the job's processes, a signal ends it without releasing: the lease stays (the ledger's rule for
// a dead wrapper keeps it while a recorded process lives). The exit and signal hooks then must not drop it.
let leasesHeld = false;
export function holdLeases(on) { leasesHeld = on === true; }

export function releaseAll() {
  if (leasesHeld) return;
  for (const fn of [...cleanups]) {
    try { fn(); } catch { /* best effort */ }
  }
}

function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.on('exit', releaseAll);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const handler = () => {
      releaseAll();
      // If we are the only listener, node's default (exit) is gone: do it ourselves.
      if (process.listenerCount(sig) <= 1) process.exit(code);
    };
    process.on(sig, handler);
  }
}

function register(ctx, fn) {
  if (ctx.registerExit) installHooks();
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

// ---------------------------------------------------------------- leases

// Each tick rewrites the sidecar and, if the lease file has been reclaimed while
// this process was frozen (a laptop sleep), puts the lease back from the record
// the main thread last sent.
// `flags` is a shared Int32Array: [0] = release requested, [1] = a tick is in
// progress. The tick sets [1] BEFORE it looks at [0]; release() sets [0] BEFORE
// it looks at [1]. Atomics are sequentially consistent, so at least one side
// sees the other: either the tick sees the release and does nothing, or release()
// sees the tick and waits for it to finish. Either way no tick can write (or
// restore) the lease file after release() has begun to remove it.
const HB_WORKER_SRC = `
const { workerData, parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const flags = new Int32Array(workerData.flags);
let rec = workerData.rec;
let disowned = false;
parentPort.on('message', (m) => { if (m && !m.stop) rec = m; });
const tick = () => {
  Atomics.store(flags, 1, 1);
  try {
    if (Atomics.load(flags, 0) === 1 || disowned) return;
    const gone = !fs.existsSync(workerData.leaseFile);
    if (gone && fs.existsSync(workerData.clearedFile)) {
      // Released by hand or by a rule (the tombstone is there): say so once, then write nothing more.
      disowned = true;
      try { parentPort.postMessage({ cleared: true }); } catch {}
      return;
    }
    try { fs.writeFileSync(workerData.hbFile, String(Date.now())); } catch {}
    if (gone) {
      try { fs.writeFileSync(workerData.leaseFile, JSON.stringify(Object.assign({}, rec, { heartbeatAt: Date.now() })), { flag: 'wx' }); } catch {}
    }
  } finally {
    Atomics.store(flags, 1, 0);
    Atomics.notify(flags, 1);
  }
};
tick();
setInterval(tick, workerData.ms);
`;

const STOP_WAIT_MS = 5000;

// The heartbeat lives in a worker THREAD because ci-local blocks the main
// thread in spawnSync for minutes at a time; a main-thread timer would not fire.
// Returns {stop() -> Promise, stopSync(), setRecord(rec)}. stopSync() blocks
// until no tick is in progress and none can start (see HB_WORKER_SRC), so the
// caller may then remove the lease files for good; stop() also ends the thread.
function startHeartbeat(ctx, { leaseFile, hbFile, clearedFile, rec, beat, onCleared = () => {} }) {
  const none = { stop: () => Promise.resolve(), stopSync() {}, setRecord() {} };
  if (!(ctx.heartbeatMs > 0) || ctx.heartbeat === 'off') return none;
  if (ctx.heartbeat === 'worker') {
    try {
      const flags = new Int32Array(new SharedArrayBuffer(8));
      const w = new Worker(HB_WORKER_SRC, {
        eval: true, workerData: { leaseFile, hbFile, clearedFile, ms: ctx.heartbeatMs, rec, flags: flags.buffer },
      });
      w.on('message', (m) => { if (m && m.cleared) onCleared(); });
      w.on('error', (err) => ctx.log(`ci-budget: heartbeat thread failed (${err.message}); the lease may be reclaimed as stale`));
      w.unref();
      const stopSync = () => {
        Atomics.store(flags, 0, 1);
        const deadline = Date.now() + STOP_WAIT_MS;
        while (Atomics.load(flags, 1) === 1 && Date.now() < deadline) Atomics.wait(flags, 1, 1, 20);
      };
      return {
        stopSync,
        stop: () => { stopSync(); return w.terminate().catch(() => {}); },
        setRecord: (r) => { try { w.postMessage({ ...r }); } catch { /* gone */ } },
      };
    } catch { /* fall through to the timer */ }
  }
  const t = setInterval(beat, ctx.heartbeatMs);
  t.unref();
  return { stop: () => { clearInterval(t); return Promise.resolve(); }, stopSync: () => clearInterval(t), setRecord() {} };
}

function noopLease(ctx, units, kind, cap = Infinity) {
  // `cap`: the box of the lease a nested run reuses; plain workers never exceed it, heavy workers (heavyCost units each) fit in it.
  const heavyCap = Number.isFinite(cap) ? Math.max(1, Math.floor(cap / Math.max(1, ctx.heavyCost))) : Infinity;
  const lease = {
    id: 'off', kind, units: Math.min(units, cap), heavy: 0, workers: Math.min(units, cap), charge: Math.min(units, cap), waitedMs: 0, off: true,
    beat() {}, release() {},
    resize(spec) {
      const s = typeof spec === 'number' ? { units: spec } : spec;
      lease.units = Math.min(s.units ?? lease.units, cap); lease.heavy = Math.min(s.heavy ?? lease.heavy, heavyCap);
      lease.workers = lease.units + lease.heavy;
      return { units: lease.units, heavy: lease.heavy };
    },
  };
  return lease;
}

// What is held at the moment of a grant (box units, and RAM promised by the leases), for the grants row.
function heldAtGrant(ctx, state) {
  return { box: totals(ctx, state).held, ramMb: state.leases.reduce((a, l) => a + num(l.ramMb), 0) };
}

// What the grant waited out or not: the heavy runs already running (`run` and `full` leases that are not pid-bound daemons, and
// old-format locks) and the machine's free memory. A value that cannot be read is null.
function harmAtGrant(ctx, state) {
  let overlapRuns = null; let freeRamMb = null;
  try { overlapRuns = state.leases.filter((l) => (l.kind === 'run' || l.kind === 'full') && !(l.boundPid > 0)).length + state.legacy.length; } catch { /* no ledger view */ }
  try { const bytes = ctx.freemem(); if (Number.isFinite(bytes) && bytes >= 0) freeRamMb = Math.round(bytes / MB); } catch { /* no memory read */ }
  return { overlapRuns, freeRamMb };
}

/**
 * One row in grants.jsonl per grant (docs/resource-queue.md): ts, id, kind, label, project, requested
 * ({box, <lane>: units}), ramMb, waitedMs, waitedBy ({resource: ms} while it waited), limiting (the resources
 * that blocked it at any point), backfilled (+ backfillKind blocked | safe-extra | lane-room | room | shadow | extra, shadowAt, see evaluateFit; expDurMs of the
 * request; blockedBy up to 3 ids that blocked it while it waited; agedHead when its cpu need was capped), overCapacity (+ overCap: what it went over), held ({box, ramMb}
 * before this grant), overlapRuns (heavy runs already running at the grant) and freeRamMb (free memory then). Never throws.
 */
function recordGrant(ctx, lease, f) {
  try {
    appendGrant(ctx.dir, {
      ts: ctx.now(), id: lease.id, kind: lease.kind, label: f.label ?? '', project: ctx.project || ctx.repo || '',
      requested: { box: f.box ?? lease.units, ...(f.named ?? {}) }, ramMb: f.ramMb ?? 0,
      waitedMs: Math.max(0, Math.round(f.waitedMs ?? lease.waitedMs ?? 0)),
      waitedBy: f.waitedBy ?? {}, limiting: f.limiting ?? [], backfilled: Boolean(f.backfilled),
      overCapacity: Boolean(f.overCapacity),
      ...(f.backfillKind ? { backfillKind: f.backfillKind } : {}), ...(f.shadowAt > 0 ? { shadowAt: Math.round(f.shadowAt) } : {}),
      ...(f.expDurMs > 0 ? { expDurMs: Math.round(f.expDurMs) } : {}), ...(f.blockedBy?.length ? { blockedBy: f.blockedBy.slice(0, 3) } : {}),
      ...(f.agedHead ? { agedHead: true } : {}), ...(f.overCap?.length ? { overCap: f.overCap } : {}), held: f.held ?? { box: 0, ramMb: 0 },
      overlapRuns: f.overlapRuns ?? null, freeRamMb: f.freeRamMb ?? null,
    });
  } catch { /* a log failure never blocks the queue */ }
}

// ci-local's own queue (full and targeted leases): box is the only resource, so a wait is a box wait.
function grantBoxLease(ctx, s, lo, extra = {}) {
  const held = heldAtGrant(ctx, s);
  const harm = harmAtGrant(ctx, s);
  const lease = createLease(ctx, lo);
  const w = Math.max(0, lease.waitedMs ?? 0);
  recordGrant(ctx, lease, { label: lo.label, box: lo.units, waitedMs: w, waitedBy: w > 0 ? { box: w } : {}, limiting: w > 0 ? ['box'] : [], held, ...harm, ...extra });
  return lease;
}

function createLease(ctx, {
  kind, units, heavy = 0, label = '', waitedMs = 0, resources = {}, ramMb = 0, gpuMemMb = 0, limits = null, monitored = false,
  group = '', bindPid = 0, ukey = '', key2 = '', cls = '', expCpu = null, expRamMb = 0, expDurMs = null, tid = '', overBound = false,
}) {
  const id = newId();
  const file = join(ctx.dir, `lease-${id}.json`);
  const hbFile = join(ctx.dir, `lease-${id}.hb`);
  const clearedFile = join(ctx.dir, `lease-${id}.cleared`);
  const actFile = join(ctx.dir, `lease-${id}.act`);
  const t0 = ctx.now();
  const rec = {
    id, pid: bindPid > 0 ? bindPid : ctx.pid, startedAt: t0, heartbeatAt: t0, repo: ctx.repo, worktree: ctx.worktree, kind,
    units, heavy, heavyCost: ctx.heavyCost, label, ctl: CTL_VERSION,
  };
  if (overBound) rec.overBound = t0; // let go over capacity after the bounded wait: the other waiters see it (older records have no mark and count as normal)
  if (tid) rec.tid = tid; // the ticket this lease came from, so a control aimed at the ticket can find the lease
  // A pid-bound lease (a daemon): it lives as long as `bindPid`, whoever wrote it. The wrapper's own
  // pid is kept for the record; no heartbeat is written and none is needed.
  if (bindPid > 0) { rec.boundPid = bindPid; rec.wrapperPid = ctx.pid; }
  if (ctx.parentLease) rec.parent = ctx.parentLease; // nested in that lease's job: `ourCpu` counts its processes once
  if (group) rec.group = group;
  // Additive fields (docs/resource-queue.md): written only when there is something to say.
  if (ctx.project) rec.project = ctx.project;
  if (ctx.session) rec.session = ctx.session;
  if (Object.keys(resources).length) rec.resources = { ...resources };
  if (ramMb > 0) rec.ramMb = ramMb;
  if (gpuMemMb > 0) rec.gpuMemMb = gpuMemMb;
  if (limits && Object.keys(limits).length) rec.limits = { ...limits };
  if (monitored) rec.monitored = true;
  if (ukey) { rec.ukey = ukey; if (key2) rec.key2 = key2; if (cls) rec.cls = cls; }
  if (expCpu != null && expCpu >= 0) rec.expCpu = expCpu;
  if (expRamMb > 0) rec.expRamMb = Math.trunc(expRamMb);
  if (expDurMs > 0) rec.expDurMs = Math.round(expDurMs);
  if (!admitStillOurs(ctx)) throw admitLostError(); // frozen meanwhile and the lock was taken over: create nothing
  writeFileSync(file, JSON.stringify(rec), { flag: 'wx' });
  if (!admitStillOurs(ctx)) { tryUnlink(file); throw admitLostError(); }
  const tracker = makeUseTracker(lc(ctx)); // live capacity: this lease's measured usage, fed by track()
  // Rate control (ADR 0015): a warm lease far over its declared size is flagged, and on Windows demoted (cpu.rateControl)
  // until it has been back under for UNDER_TICKS ticks. No timer: it runs inside track(), the reap tick that already exists.
  const UNDER_TICKS = 2;
  const rateState = { over: false, under: 0, want: null, rate: null, refused: null, trig: null, pending: false };
  let rateSeq = 0; // the number of the newest rate request: an older answer is dropped
  const rateErrText = () => String(rateState.refused ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  // The answer to rate request `seq` arrived (r: {ok, reason} or null). It counts only while the lease is live and it is still
  // the current request; it then updates .use in place (never creating it: after release the file stays gone).
  function settleRate(seq, key, r) {
    if (released || disowned || seq !== rateSeq) return;
    rateState.pending = false;
    if (r && r.ok) { rateState.rate = key; rateState.refused = null; } else {
      rateState.refused = r?.reason || 'no answer from the helper';
      ctx.log(`ci-budget: the CPU rate request for lease ${id} was refused (${rateState.refused}); the lease runs on at its current rate.`);
    }
    try {
      const cur = JSON.parse(readFileSync(useFile(ctx.dir, id), 'utf8')); // throws when the file is gone
      delete cur.rate; delete cur.rateErr; delete cur.ratePend;
      if (rateState.rate) cur.rate = rateState.rate;
      if (rateState.refused) cur.rateErr = rateErrText();
      writeUse(ctx.dir, id, cur);
    } catch { /* no .use to update: the next track() writes the new state */ }
  }
  const rateWant = (declared) => {
    const mode = ctx.rateControl === 'off' || ctx.rateControl === 'hard' ? ctx.rateControl : 'weight';
    if (mode === 'off') return null;
    return mode === 'hard' ? { cap: hardCapRate(declared, ctx.cores) } : { weight: 1 };
  };
  const rateLabel = (w) => (w ? (w.cap != null ? `cap:${w.cap}` : `weight${w.weight}`) : null);
  function rateStep(u, declared) {
    const warm = u.n >= lc(ctx).warmN;
    // Sustained, not a burst: the lowest of the last sustainN samples must be past the limit, and the newest must be
    // above the declared size. A flagged lease is let go at the first sample at or under its declared size (ADR 0015).
    const latest = Number.isFinite(Number(u.cpu)) ? Number(u.cpu) : 0;
    const level = sustainedPeak(u.win, lc(ctx).sustainN ?? 2);
    const over = latest > declared && overDeclared(level, declared, { warm });
    if (over) {
      if (!rateState.over) rateState.trig = Math.round(level * 100) / 100;
      rateState.over = true; rateState.under = 0;
    } else if (rateState.over && warm && overDeclared(latest, declared, { warm }) && latest > declared) {
      rateState.under = 0; // already flagged: the newest sample alone keeps it
    } else if (rateState.over && warm) {
      rateState.under += 1;
      if (latest <= declared || rateState.under >= UNDER_TICKS) rateState.over = false;
    }
    if (!rateState.over) rateState.trig = null;
    const want = rateState.over ? rateWant(declared) : null;
    const key = rateLabel(want);
    if (typeof ctx.jobRate === 'function' && ctx.rateControl !== 'off' && key !== rateLabel(rateState.want)) {
      rateState.want = want; rateState.refused = null; rateState.pending = true;
      const seq = rateSeq += 1;
      let p = null;
      try { p = ctx.jobRate(want); } catch { p = null; }
      Promise.resolve(p).then((r) => settleRate(seq, key, r), () => settleRate(seq, key, null)).catch(() => {});
    }
    if (rateState.over) { u.over = true; if (rateState.trig != null) u.trig = rateState.trig; }
    if (rateState.rate) u.rate = rateState.rate;
    if (rateState.refused) u.rateErr = rateErrText();
    if (rateState.pending) u.ratePend = true;
  }
  let trackChanged = false; let lastPidKey = null; let lastJobKey = null; let lastCores = null; // change signal of track()
  const progress = makeProgressTracker(PROG_DEFAULTS, { ioOf: procIo }); // stuck-holder detector: cpu / io / spawn / output, fed by track()
  try { writeFileSync(hbFile, String(t0)); } catch { /* best effort: heartbeatAt in the lease still counts */ }
  if (monitored) { try { writeFileSync(actFile, `${t0} ${t0}`); } catch { /* best effort */ } }
  let released = false;
  let sparedAtRelease = 0; // programs the release-time reap left alone (policy on, process table read); 0 otherwise
  let unmanaged = false;
  let lastSweepAt = 0;

  // The lease was released from outside (by hand or by a rule; the tombstone holds): the wrapper says so once, stops
  // its heartbeat and tracking, and lets the child finish. The final release() still tidies the files.
  let disowned = false;
  let heartbeat = null;
  const onCleared = () => {
    if (disowned || released) return;
    disowned = true;
    ctx.log(`resource-queue: lease ${id} was released (by hand or by a rule; see clears); the command keeps running without it.`);
    try { heartbeat?.stopSync(); } catch { /* best effort */ }
  };
  const beat = () => {
    if (released || disowned) return;
    if (!existsSync(file) && existsSync(clearedFile)) { onCleared(); return; }
    try { writeFileSync(hbFile, String(ctx.now())); } catch { /* best effort */ }
    if (ctx.now() - lastSweepAt >= 15_000 || ctx.now() < lastSweepAt) { // a heartbeat sweeps too, at most every 15 s
      lastSweepAt = ctx.now();
      let st = null;
      try { st = readState(ctx, { reclaim: true, cheap: true }); } catch { /* best effort */ }
      if (st?.reclaimed.some((r) => r.type === 'lease')) reapOrphanPass(ctx, 'sweep'); // after the sweep, outside any lock
      else thawLedger(ctx);
    }
    if (!existsSync(file) && !existsSync(clearedFile)) { // reclaimed while we were frozen (a laptop sleep): put it back
      try { writeFileSync(file, JSON.stringify({ ...rec, heartbeatAt: ctx.now() }), { flag: 'wx' }); } catch { /* raced */ }
    }
  };
  try {
    heartbeat = bindPid > 0
      ? { stop: () => Promise.resolve(), stopSync() {}, setRecord() {} }
      : startHeartbeat(ctx, { leaseFile: file, hbFile, clearedFile, rec: { ...rec }, beat, onCleared });
  } catch (err) { // no half-made lease: the caller never sees this one, so it must not stay in the ledger (a retry would grant twice)
    tryUnlink(file); tryUnlink(hbFile); tryUnlink(actFile);
    throw err;
  }

  const lease = {
    id, kind, dir: ctx.dir, waitedMs, file, clearedFile, actFile,
    get cleared() { return existsSync(clearedFile); },
    get units() { return rec.units; },
    get heavy() { return rec.heavy; },
    get workers() { return rec.units + rec.heavy; },
    get charge() { return charge(ctx, rec); },
    get released() { return released; },
    /** True once this wrapper saw its lease released from outside: it no longer heartbeats or tracks. */
    get disowned() { return disowned; },
    /** Notice a release from outside now (the wrapper's timers call this; the heartbeat thread usually got there first). */
    checkCleared() { if (!disowned && !released && !existsSync(file) && existsSync(clearedFile)) onCleared(); return disowned; },
    /** Record the test workers this run was told to start, so a run granted right after counts them (see readTw). Best effort. */
    noteTestWorkers(n) {
      const w = Math.trunc(Number(n));
      if (released || !(w > 0)) return;
      try { writeFileSync(twFile(ctx.dir, id), String(w)); } catch { /* best effort: the next run counts the declared size */ }
    },
    /** The child produced `bytes` of output (a progress signal; unused while the wrapper inherits stdio). */
    noteOutput(bytes) { progress.noteOutput(bytes, ctx.now()); },
    bound: bindPid > 0, boundPid: bindPid,
    /** A bound lease outlives its wrapper's command: record that the command ended, so it stops covering box and RAM (inspectLease). */
    commandEnded() {
      if (!(bindPid > 0) || !existsSync(file)) return;
      try { writeFileSync(join(ctx.dir, `lease-${id}.done`), String(ctx.now())); } catch { /* best effort: the wrapper's pid still says when it is gone */ }
    },
    beat,
    /** Record a probe result: sampledAt = when it ran, activeAt = the last time the holder was seen working. */
    recordActivity(sampledAt, activeAt, ev = null) {
      if (released) return;
      // Line 1 "sampledAt activeAt"; line 2 (optional) the sample's replay record as JSON.
      const tail = ev && typeof ev === 'object' ? `\n${JSON.stringify(ev)}` : '';
      try { writeFileSync(actFile, `${Math.trunc(sampledAt)} ${Math.trunc(activeAt)}${tail}`); } catch { /* best effort */ }
    },
    release() {
      if (released) return;
      released = true;
      unregister();
      // Release wins: first stop the heartbeat thread from ever writing again
      // (waiting out a tick that is already under way), then remove the files.
      // Nothing can put the lease back after this. The thread itself is ended
      // in the background; it has nothing left to do.
      heartbeat.stopSync();
      let pausedMs = 0; // time the job spent paused for the graphics card: not part of its duration
      try { pausedMs = gpuOf(ctx.dir, id, ctx.now())?.pausedMs ?? 0; } catch { pausedMs = 0; }
      dropLeaseFiles(ctx.dir, id, ctx.now());
      tryUnlink(clearedFile);
      // One end row per lease, any length, box 0 included (the usage row below is skipped for short and slot-only runs).
      try { appendEnd(ctx.dir, { ts: ctx.now(), id, label, project: ctx.project || ctx.repo || '', durMs: Math.max(0, ctx.now() - t0 - pausedMs), how: 'release' }); } catch { /* best effort */ }
      if (ukey && liveOn(ctx)) { // one history row per measured run (null when the run was too short to trust)
        try {
          const row = tracker.row({ key: ukey, id, key2, cls, repo: ctx.repo, label, project: ctx.project || '', declared: rec.units + rec.heavy * ctx.heavyCost, durMs: Math.max(0, ctx.now() - t0 - pausedMs), ...(rateState.refused && !rateState.rate ? { rateErr: rateErrText() } : {}) }, ctx.now());
          if (row) appendUsage(ctx.dir, row);
        } catch { /* best effort */ }
      }
      // A group's job ending restarts the idle clock of its reservations (survives this process).
      try { touchReservations(ctx, group, Object.keys(resources).concat(units > 0 ? [BOX] : [])); } catch { /* best effort */ }
      heartbeat.stop();
      reapAtRelease();
    },
    /** Programs the release-time reap spared (kept alive past the wrapper); 0 when it did not run. */
    get sparedAtRelease() { return sparedAtRelease; },
    /** True when this lease records its process tree and reaps it (a run lease with a wrapper, policy not off). */
    get trackable() { return !released && !disowned && bindPid === 0 && kind === 'run' && reapCfg(ctx).policy !== 'off'; },
    /** Reap tick (called by the wrapper's timer, never by the heartbeat thread): one snapshot, record the tree, then the orphan pass. */
    track() {
      trackChanged = false;
      if (!lease.trackable) return null;
      try {
        const cfg = reapCfg(ctx);
        const t0 = Date.now();
        // The helper (ac-proc) and its console host are the wrapper's own plumbing, never part of the lease's tree.
        const table = withoutHelper(cfg.table(), helperPidOf(ctx), ctx.pid);
        if (!Array.isArray(table)) return null;
        // The real cost of the snapshot (the helper's last `snap`), else the time this read took.
        const snapMs = helperSnapMs(ctx);
        const costMs = snapMs ?? Date.now() - t0;
        const tree = recordTree(table, ctx.pid, { prev: readTree(ctx.dir, id), now: ctx.now(), costMs });
        // Job Object (leg B), supplied by the wrapper: the lease's cpu total, and the live members. A job whose
        // members escaped the parent walk (a detached daemon) joins the recorded tree only when cpu.jobReap is on,
        // so the reaper can stop it at lease end; otherwise the recorded tree is what it always was.
        let jc = null;
        try { jc = typeof ctx.jobCpu === 'function' ? ctx.jobCpu() : null; } catch { jc = null; }
        if (tree && ctx.jobReap === true && Array.isArray(jc?.pids)) {
          const have = new Set(tree.procs.map((p) => p.pid));
          for (const r of table) {
            if (!jc.pids.includes(r.pid) || have.has(r.pid) || r.pid === ctx.pid || r.creationTime == null) continue;
            tree.procs.push({ pid: r.pid, creationTime: r.creationTime, image: r.name, parentPid: r.ppid });
          }
        }
        // Skip the write while the pid set is unchanged: the recorded tree is what it was.
        const pidKey = tree ? tree.procs.map((p) => `${p.pid}:${p.creationTime}`).sort().join(',') : null;
        const pidsChanged = pidKey !== lastPidKey;
        if (tree && pidsChanged) { writeTree(ctx.dir, id, tree); lastPidKey = pidKey; }
        const jobKey = jc ? `${jc.total ?? ''}/${jc.active ?? ''}` : null;
        let changed = pidsChanged || jobKey !== lastJobKey;
        lastJobKey = jobKey;
        // Measured cpu already comes from the job total; measured RAM and progress must see the same processes, so the measuring
        // tree is the recorded tree plus the job's live members (a detached child the parent walk cannot reach).
        // The reap tree written above is unchanged: cpu.jobReap alone decides what the reaper may stop.
        const measureTree = jobMembersTree(tree, table, jc, ctx.pid);
        if (tree && liveOn(ctx)) {
          let note = null;
          try { note = typeof ctx.sampleNote === 'function' ? ctx.sampleNote() : null; } catch { note = null; }
          const u = tracker.add(measureTree, table, ctx.now(), rec.units + rec.heavy * ctx.heavyCost,
            { totalCpuMs: Number.isFinite(jc?.cpuMs) ? jc.cpuMs : null, note, paused: gpuOf(ctx.dir, id, ctx.now())?.phase === 'paused' });
          if (u) {
            try { rateStep(u, rec.units + rec.heavy * ctx.heavyCost); } catch { /* the rate is best effort */ }
            writeUse(ctx.dir, id, u);
            if (lastCores !== null && Math.abs(u.cpu - lastCores) >= 1) changed = true;
            lastCores = u.cpu;
            if (rateState.over) changed = true; // an over-declared lease is watched at the steady rate
          }
        }
        if (tree) {
          const pr = progress.add(measureTree, table, ctx.now());
          if (pr) writeProg(ctx.dir, id, pr);
        }
        reapOrphanPass(ctx, 'orphan', table);
        trackChanged = changed;
        return tree;
      } catch { return null; }
    },
    /** True when the last track() saw the lease change (pid set, job counts, measured cores by 1+, or over-declared). The wrapper's tick schedule reads it. */
    get changed() { return trackChanged; },
    /**
     * Change this lease's size. `spec` is a number (plain units) or
     * {units, heavy, label}. A shrink applies at once. A grow goes through
     * admission against what is free (external load counted); heavy workers
     * are also bound by the machine-wide heavy cap. A lease never drops below
     * one worker. With {wait: true} it keeps polling until every requested lane
     * (plain, heavy) has at least one worker; without, it takes what it can
     * get now. Returns {units, heavy}, what it now holds.
     */
    resize(spec, { wait = false, resample = false } = {}) {
      if (released) throw new Error('ci-budget: resize on a released lease');
      // Released from outside (by hand or by a rule): a resize must not write the lease file back, which would undo it.
      if (disowned || lease.checkCleared()) return { units: rec.units, heavy: rec.heavy };
      const s = typeof spec === 'number' ? { units: spec } : { ...spec };
      const want = {
        units: Math.max(0, Math.trunc(s.units ?? rec.units)),
        heavy: Math.max(0, Math.trunc(s.heavy ?? rec.heavy)),
      };
      if (s.label !== undefined) rec.label = String(s.label);
      if (want.units + want.heavy === 0) want.units = 1;
      if (!unmanaged) {
        try {
          return managedResize(want, wait, resample);
        } catch (err) {
          if (err.code === 'EBUDGETTIMEOUT') throw err;
          degrade(err);
        }
      }
      // Fail open: the ledger broke mid-run. Grant the ask (heavy still capped).
      rec.units = want.units; rec.heavy = Math.min(want.heavy, ctx.heavyMax);
      if (rec.units + rec.heavy === 0) rec.units = 1;
      return { units: rec.units, heavy: rec.heavy };
    },
  };

  // The ledger failed (a read-only directory, EPERM, a throwing sampler): say so
  // once, drop what we wrote, and run unmanaged from here on.
  function degrade(err) {
    if (unmanaged) return;
    unmanaged = true;
    ctx.log(`ci-budget: the ledger failed (${err.code || err.message}); this run goes on without the budget.`);
    try { heartbeat.stopSync(); } catch { /* best effort */ }
    tryUnlink(file);
    tryUnlink(hbFile);
    heartbeat.stop();
  }

  // One line when this lease first sees the machine loaded, one when it clears.
  let lastOver = false;
  function noteLoad(load) {
    if (load.over === lastOver) return;
    lastOver = load.over;
    ctx.log(load.over
      ? `ci-budget: the machine is loaded (${load.busy.toFixed(1)} of ${ctx.cores} cores busy, over ${overloadThreshold(ctx).toFixed(1)}; `
        + `${ctx.reserve} kept idle for interactive work and hooks): admitting workers slowly, `
        + 'one per lane until it eases (CI_LOCAL_RESERVE, CI_LOCAL_LOAD_PCT).'
      : 'ci-budget: the machine load is back under the threshold; admitting workers normally.');
  }

  function managedResize(want, wait, resample) {
    const begin = ctx.now();
    let lastAnnounce = -Infinity;
    for (;;) {
      let done;
      const pollBefore = { units: rec.units, heavy: rec.heavy, heartbeatAt: rec.heartbeatAt };
      try { // a ledger read that fails, or a lock lost 3 turns in a row, leaves the lease as it is (not degraded): the next poll or resize tries again (body not re-indented, to keep the diff small)
      const grows = want.units > rec.units || want.heavy > rec.heavy;
      // Re-sample the machine on every grow, and on request (resample: a lease that
      // is already full size asks again between slices of a long pass).
      const load = grows || resample ? measureLoad(ctx) : { external: 0, counted: 0, over: false, busy: NaN };
      const external = load.counted;
      if (grows || resample) noteLoad(load);
      // Loaded machine: admit new workers slowly. The lease keeps (or is cut to)
      // one worker per lane; a later request admits more once the load is down.
      const ask = load.over ? { units: Math.min(want.units, 1), heavy: Math.min(want.heavy, 1) } : want;
      const satisfied = (g) => (want.heavy === 0 || g.heavy >= 1) && (want.units === 0 || g.units >= 1);
      done = withAdmit(ctx, () => {
        const state = readState(ctx, { reclaim: true });
        const mine = state.leases.find((l) => l.id === id);
        const t = totals(ctx, state);
        const ownCharge = mine ? charge(ctx, mine) : 0;
        const ownHeavy = mine ? mine.heavy : 0;
        const keep = { units: Math.min(ask.units, rec.units), heavy: Math.min(ask.heavy, rec.heavy) };
        let free = ctx.budget - (t.held - ownCharge) - external - (keep.units + keep.heavy * ctx.heavyCost);
        const heavyRoom = ctx.heavyMax - (t.heavyHeld - ownHeavy) - keep.heavy;
        let addHeavy = 0;
        if (ask.heavy > keep.heavy) {
          addHeavy = Math.max(0, Math.min(ask.heavy - keep.heavy, heavyRoom, Math.floor(free / ctx.heavyCost)));
          // Alone on the box (nothing else is held), as in acquireFull: always
          // progress, however much outside load there is.
          if (addHeavy === 0 && heavyRoom >= 1 && t.held - ownCharge <= 0) addHeavy = 1;
          free -= addHeavy * ctx.heavyCost;
        }
        let addUnits = 0;
        if (ask.units > keep.units) addUnits = Math.max(0, Math.min(ask.units - keep.units, free));
        let got = { units: keep.units + addUnits, heavy: keep.heavy + addHeavy };
        if (wait && want.heavy > 0 && got.heavy === 0) {
          // Waiting for a heavy slot: hold NOTHING meanwhile. A waiter that kept
          // its floor unit would starve the other waiters on a small budget
          // (each leaves the other too little room) and none would be granted.
          got = { units: 0, heavy: 0 };
        } else if (got.units + got.heavy === 0) got.units = 1; // never below one worker (<= what it held)
        if (!admitStillOurs(ctx)) throw admitLostError(); // the lock was taken over while we were frozen: change and write nothing
        rec.units = got.units; rec.heavy = got.heavy; rec.heartbeatAt = ctx.now();
        if (!mine && existsSync(clearedFile)) return satisfied(got); // dropped from outside while we waited: leave it dropped
        writeAtomic(ctx, file, rec);
        heartbeat.setRecord(rec);
        try { writeFileSync(hbFile, String(ctx.now())); } catch { /* best effort */ }
        return satisfied(got);
      });
      } catch (err) {
        if (err.code !== 'EADMITLOST' && !isTransientFsError(err)) throw err;
        Object.assign(rec, pollBefore); // the write did not land: the record stays what the file says, so the ledger never charges less than the workers running
        if (!wait) return { units: rec.units, heavy: rec.heavy };
        done = false;
      }
      if (done || !wait) return { units: rec.units, heavy: rec.heavy };
      if (ctx.now() - begin >= ctx.heavyMaxWaitMs) { // no unbounded wait: go on with one heavy worker
        const before = { units: rec.units, heavy: rec.heavy, heartbeatAt: rec.heartbeatAt };
        let forced = false;
        try { // a lost lock or a transient read error here is handled as in the poll above: keep polling, timeoutMs still ends the wait
          withAdmit(ctx, () => {
            if (!admitStillOurs(ctx)) throw admitLostError(); // before rec changes: memory, heartbeat thread and file stay one
            rec.heavy = want.heavy > 0 ? 1 : rec.heavy;
            rec.units = want.units > 0 ? Math.max(rec.units, 1) : rec.units;
            if (rec.units + rec.heavy === 0) rec.units = 1;
            rec.heartbeatAt = ctx.now();
            if (!existsSync(file) && existsSync(clearedFile)) return; // dropped from outside: leave it dropped
            writeAtomic(ctx, file, rec);
            heartbeat.setRecord(rec);
          });
          forced = true;
        } catch (err) {
          if (err.code !== 'EADMITLOST' && !isTransientFsError(err)) throw err;
          Object.assign(rec, before); // the turn did not finish: the record stays what the file says
        }
        if (forced) {
          ctx.log(`ci-budget: waited ${Math.round((ctx.now() - begin) / 1000)} s for a heavy-lane slot; `
            + `running the heavy files with one heavy worker anyway (CI_LOCAL_HEAVY_MAX_WAIT_MS=${ctx.heavyMaxWaitMs}).`);
          return { units: rec.units, heavy: rec.heavy };
        }
      }
      if (ctx.now() - begin >= ctx.timeoutMs) {
        const e = new Error('ci-budget: timed out waiting for a heavy-lane slot');
        e.code = 'EBUDGETTIMEOUT';
        throw e;
      }
      if (ctx.now() - lastAnnounce >= ctx.announceMs) {
        lastAnnounce = ctx.now();
        ctx.log(`ci-budget: waiting for a heavy-lane slot (cap ${ctx.heavyMax} heavy workers machine-wide, `
          + `cost ${ctx.heavyCost} units each); checking every ${(ctx.pollMs / 1000).toFixed(1)} s.`);
      }
      ctx.sleep(ctx.pollMs);
    }
  }
  // At release (after the files are gone, so no admit lock is held): a fresh snapshot, then the recorded tree's
  // leftovers are stopped. Only a lease with a tree file does anything, so bound leases and ci-local pay nothing.
  function reapAtRelease() {
    try {
      if (bindPid > 0 || !existsSync(treeFile(ctx.dir, id))) return;
      const cfg = reapCfg(ctx);
      if (cfg.policy === 'off') return;
      const tree = readTree(ctx.dir, id);
      if (!tree) { removeTree(ctx.dir, id); return; }
      const table = withoutHelper(cfg.table(), helperPidOf(ctx), ctx.pid);
      if (!Array.isArray(table)) return; // unreadable: the tree stays for the orphan pass
      const result = reapTree({
        table, tree, selfPid: process.pid, policy: cfg.policy, never: cfg.never, kill: cfg.kill, why: 'release', lease: id, logDir: ctx.dir, now: ctx.now(),
      });
      reapLog(ctx, [{ result }]);
      if (cfg.policy === 'on' && Array.isArray(result.spared)) sparedAtRelease = result.spared.length;
      // dry-run promised to end nothing: what it only logged ("would end") must outlive the wrapper too, so it counts as spared
      else if (cfg.policy === 'dry-run' && Array.isArray(result.targets)) sparedAtRelease = result.targets.length + (Array.isArray(result.spared) ? result.spared.length : 0);
      if (cfg.policy === 'on' ? result.done : !result.targets.length) removeTree(ctx.dir, id);
      else if (cfg.policy === 'dry-run') writeTree(ctx.dir, id, { ...tree, dryLogged: true }); // logged once; the orphan pass stays quiet
      reapOrphanPass(ctx, 'orphan', table);
    } catch { /* best effort */ }
  }

  // A pid-bound lease belongs to the bound pid: this process ending must not release it.
  const unregister = bindPid > 0 ? () => {} : register(ctx, () => lease.release());
  return lease;
}

/** The wrapper's native helper pid (resource-queue passes `helperPid`), or 0 when there is none. */
function helperPidOf(ctx) {
  try { const p = typeof ctx.helperPid === 'function' ? ctx.helperPid() : ctx.helperPid; return Number.isInteger(p) && p > 0 ? p : 0; } catch { return 0; }
}

/** The wall time of the helper's last snapshot in ms, or null when the wrapper has none. */
function helperSnapMs(ctx) {
  try { const v = typeof ctx.snapCostMs === 'function' ? ctx.snapCostMs() : null; return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
}

const AC_PROC_IMAGE = /^ac-proc(-[0-9a-f]+)?(\.exe)?$/i;

/**
 * The process table without the wrapper's own native helper (ac-proc) and its console host. Dropped: the persistent
 * helper's pid (`helperPid`), any ac-proc image that is a direct child of the wrapper (`rootPid`: the one-shot snapshot
 * the reaper takes at lease end), and the direct children of those. Nothing else leaves the table, so the reaper still
 * stops real leftovers. A table that is not an array, or no helper pid and no root pid, comes back unchanged.
 */
export function withoutHelper(table, helperPid, rootPid = 0) {
  if (!Array.isArray(table) || !(helperPid > 0 || rootPid > 0)) return table;
  const own = new Set(table.filter((r) => (helperPid > 0 && r.pid === helperPid)
    || (rootPid > 0 && r.ppid === rootPid && AC_PROC_IMAGE.test(String(r.name ?? '')))).map((r) => r.pid));
  return own.size ? table.filter((r) => !own.has(r.pid) && !own.has(r.ppid)) : table;
}

/**
 * The next waiter poll delay. The head of the queue, or any change since the last poll (`sig` differs from
 * `lastSig`), polls at the base interval; a waiter further back whose picture did not change polls at twice it.
 */
export function nextPollMs(baseMs, pos, sig, lastSig) {
  return pos <= 0 || sig !== lastSig ? baseMs : baseMs * 2;
}

/**
 * The tree a lease's usage is measured over: the recorded tree plus every live process-table row whose pid is a
 * member of the lease's Job Object (jc.pids). The wrapper (rootPid) is never added (the recorded tree has it), and a
 * pid already in the tree is not doubled. With no pid list the recorded tree is returned as is. Pure: neither argument
 * is changed, so the reap tree the caller writes stays exactly what the parent walk recorded.
 */
export function jobMembersTree(tree, table, jc, rootPid) {
  if (!tree || !Array.isArray(jc?.pids) || !Array.isArray(table)) return tree;
  const have = new Set((tree.procs ?? []).map((p) => p.pid));
  const extra = [];
  for (const r of table) {
    if (!jc.pids.includes(r.pid) || have.has(r.pid) || r.pid === rootPid) continue;
    extra.push({ pid: r.pid, creationTime: r.creationTime ?? null, image: r.name, parentPid: r.ppid });
  }
  return extra.length ? { ...tree, procs: [...(tree.procs ?? []), ...extra] } : tree;
}

// ---------------------------------------------------------------- acquire

function timeoutError() {
  const e = new Error('ci-budget: timed out waiting for the budget');
  e.code = 'EBUDGETTIMEOUT';
  return e;
}

function describe(ctx, st, external) {
  const t = totals(ctx, st);
  const counted = countedExternal(ctx, external);
  return `budget ${ctx.budget}, held ${t.held}, outside load ~${external}${counted === external ? '' : ` (${counted} counted past the budget's headroom)`}, free ${Math.max(0, ctx.budget - t.held - counted)}`;
}

function acquireFull(ctx, opts) {
  const desired = Math.max(1, Math.trunc(opts.desired ?? ctx.budget));
  const begin = ctx.now();
  const id = newId();
  const ticketFile = join(ctx.dir, `ticket-${id}.json`);
  const ticket = {
    id, pid: ctx.pid, createdAt: begin, heartbeatAt: begin, repo: ctx.repo, worktree: ctx.worktree, kind: 'full', desired, ctl: CTL_VERSION, // the rules this wrapper follows: it obeys the stop (see the admit step below), passes paused tickets over and takes a place by createdAt; it cannot be moved, paused or cancelled
    ...(ctx.project ? { project: ctx.project } : {}), ...(ctx.session ? { session: ctx.session } : {}),
  };
  writeFileSync(ticketFile, JSON.stringify(ticket), { flag: 'wx' });
  const unregister = register(ctx, () => dropTicketFiles(ctx.dir, id));
  let stopExcluded = 0; let stopTickAt = begin; let stopWas = false;
  let lastAnnounce = -Infinity;
  let announced = false;
  let external = 0;
  let ctlCache = null; // the side files as the last poll saw them, written back with a ticket that has to be put back
  try {
    for (;;) {
      let state = readState(ctx, { reclaim: true });
      for (const r of state.reclaimed) {
        ctx.log(`ci-budget: reclaimed a stale ${r.type} (${r.why}); it belonged to pid ${r.pid} in ${r.worktree}`);
      }
      // The box queue: full runs and resource-queue runs that need box units. A
      // ticket for a named resource only does not order (or block) a full run.
      // A ticket ahead of us that is paused (by the operator or a session) is passed over, as a resource run passes it over.
      const inLine = (t) => t.id === id || !t.paused;
      let boxQueue = state.tickets.filter(usesBox).filter(inLine);
      let pos = boxQueue.findIndex((t) => t.id === id);
      if (pos >= 0) ctlCache = ctlCacheOf(boxQueue[pos]);
      if (pos < 0) { // our ticket was reclaimed during a freeze: put it back, keeping its place (and its pause and order)
        const restored = restoreCtl(ctx, id, ctlCache); // before the ticket, so no poller sees it unpaused
        try { writeFileSync(ticketFile, JSON.stringify({ ...ticket, heartbeatAt: ctx.now() }), { flag: 'wx' }); } catch { /* raced */ }
        if (restored) {
          state = readState(ctx, { reclaim: false });
          boxQueue = state.tickets.filter(usesBox).filter(inLine);
          pos = boxQueue.findIndex((t) => t.id === id);
        }
        if (pos < 0) pos = placeAmong(boxQueue, { ...ticket, ...(orderOf(ctlCache?.order) ?? {}) });
      } else if (ctx.now() - ticket.heartbeatAt > ctx.staleMs / 4) {
        ticket.heartbeatAt = ctx.now();
        writeAtomic(ctx, ticketFile, ticket);
      }
      let why = '';
      if (pos === 0) {
        const t = totals(ctx, state);
        if (t.fullCount >= ctx.maxFull) {
          why = `${t.fullCount} full run(s) already going (CI_LOCAL_MAX_PARALLEL=${ctx.maxFull})`;
        } else {
          const load = measureLoad(ctx);
          external = load.external;
          const counted = load.counted;
          const got = withAdmit(ctx, () => {
            const s = readState(ctx, { reclaim: true });
            if (s.stop) return null; // stopped by the operator
            const sq = s.tickets.filter(usesBox).filter(inLine);
            if (!sq.length || sq[0].id !== id) return null;
            const tt = totals(ctx, s);
            if (tt.fullCount >= ctx.maxFull) return null;
            let free = ctx.budget - tt.held - counted;
            if (tt.held === 0) free = Math.max(free, 1); // alone on the box: always progress
            if (free < 1) return null;
            // A loaded machine (reserve not idle, or over the load threshold) gets one worker.
            const units = Math.min(load.over ? 1 : desired, Math.floor(free));
            const lease = grantBoxLease(ctx, s, {
              kind: 'full', units, label: opts.label ?? '', waitedMs: ctx.now() - begin, tid: id,
            });
            dropTicketFiles(ctx.dir, id);
            return { lease, free };
          });
          if (got) {
            unregister();
            if (announced || got.lease.units < desired) {
              ctx.log(`ci-budget: starting with ${got.lease.units} of ${desired} workers${load.over ? ' (machine loaded)' : ''} `
                + `(waited ${Math.round((ctx.now() - begin) / 1000)} s; ${describe(ctx, readState(ctx, { reclaim: false }), external)})`);
            }
            return got.lease;
          }
          why = state.stop ? `stopped by you until ${clockText(state.stop.until)}` : describe(ctx, state, external);
        }
      } else {
        const head = boxQueue[0] ?? {};
        why = `queue position ${pos + 1} of ${boxQueue.length}; head is pid ${head.pid} in ${head.worktree}`;
      }
      const waitTick = ctx.now(); // time stopped by the operator does not count toward the bounded wait (no burst when the stop ends)
      if (stopWas) stopExcluded += waitTick - stopTickAt;
      stopTickAt = waitTick; stopWas = Boolean(state.stop);
      if (waitTick - begin - stopExcluded >= ctx.queueMaxWaitMs && !state.stop) { // no unbounded wait: go on with one worker, over budget (not while stopped)
        const lease = withAdmit(ctx, () => {
          if (readState(ctx, { reclaim: false }).stop) return null;
          const l = grantBoxLease(ctx, readState(ctx, { reclaim: false }), { kind: 'full', units: 1, label: opts.label ?? '', waitedMs: ctx.now() - begin, tid: id }, { overCapacity: true });
          dropTicketFiles(ctx.dir, id);
          return l;
        });
        if (lease) {
          unregister();
          ctx.log(`ci-budget: waited ${Math.round((ctx.now() - begin) / 1000)} s in the queue (${why}); `
            + `starting with 1 worker, over budget (CI_LOCAL_QUEUE_MAX_WAIT_MS=${ctx.queueMaxWaitMs}).`);
          return lease;
        }
      }
      if (ctx.now() - begin >= ctx.timeoutMs) throw timeoutError();
      if (ctx.now() - lastAnnounce >= ctx.announceMs) {
        lastAnnounce = ctx.now();
        announced = true;
        ctx.log(`ci-budget: waiting (${why}). Checking every ${(ctx.pollMs / 1000).toFixed(1)} s; this line repeats `
          + `every ${Math.round(ctx.announceMs / 1000)} s. CI_LOCAL_LOCK=0 skips the budget.`);
      }
      ctx.sleep(ctx.pollMs);
    }
  } finally {
    dropTicketFiles(ctx.dir, id);
    unregister();
  }
}

function acquireExpress(ctx, opts) {
  const begin = ctx.now();
  let lastAnnounce = -Infinity;
  let stopped = false;
  let stopExcluded = 0; let stopTickAt = begin; let stopWas = false;
  for (;;) {
    const lease = withAdmit(ctx, () => {
      const s = readState(ctx, { reclaim: true });
      stopped = Boolean(s.stop);
      if (stopped) return null; // stopped by the operator: nothing starts, the bounded wait does not outlast it
      const t = totals(ctx, s);
      if (t.held + 1 > ctx.budget + ctx.express) return null;
      return grantBoxLease(ctx, s, { kind: 'targeted', units: 1, label: opts.label ?? '', waitedMs: ctx.now() - begin });
    });
    if (lease) return lease;
    const waitTick = ctx.now(); // stopped time does not count toward the bounded wait
    if (stopWas) stopExcluded += waitTick - stopTickAt;
    stopTickAt = waitTick; stopWas = stopped;
    if (waitTick - begin - stopExcluded >= ctx.expressMaxWaitMs && !stopped) { // no unbounded wait: go on over budget
      const forced = withAdmit(ctx, () => {
        const s = readState(ctx, { reclaim: false });
        if (s.stop) return null;
        return grantBoxLease(ctx, s, { kind: 'targeted', units: 1, label: opts.label ?? '', waitedMs: ctx.now() - begin }, { overCapacity: true });
      });
      if (!forced) { ctx.sleep(ctx.pollMs); continue; }
      ctx.log(`ci-budget: waited ${Math.round((ctx.now() - begin) / 1000)} s at the express headroom; `
        + `starting with 1 worker, over budget (CI_LOCAL_EXPRESS_MAX_WAIT_MS=${ctx.expressMaxWaitMs}).`);
      return forced;
    }
    if (ctx.now() - begin >= ctx.timeoutMs) throw timeoutError();
    if (ctx.now() - lastAnnounce >= ctx.announceMs) {
      lastAnnounce = ctx.now();
      ctx.log(`ci-budget: the machine is at its budget plus express headroom (${ctx.express}); a targeted run waits, `
        + `without taking a queue ticket. CI_LOCAL_LOCK=0 skips the budget.`);
    }
    ctx.sleep(ctx.pollMs);
  }
}

/**
 * Take a lease. Blocks (synchronously: ci-local runs its suites with spawnSync)
 * until admitted; never fails.
 *
 * opts: kind 'full' (default) | 'targeted'; desired (full: plain workers wanted,
 * default the whole budget); label; repo (a label shown in status; default
 * $CI_BUDGET_REPO, else the basename of the git top-level directory above the
 * worktree, see repoLabel()); worktree; env; plus option keys and test seams:
 * dir, budget, heavyCost, heavyMax, express, maxFull, pollMs, staleMs, heartbeatMs, heavyMaxWaitMs, queueMaxWaitMs, expressMaxWaitMs,
 * reserve, loadPct, sliceFactor, cores,
 * announceMs, now(), sleep(ms), isAlive(pid), sampler() -> busy cores, log(line),
 * pid, timeoutMs, registerExit, heartbeat ('worker' | 'timer' | 'off'), off.
 *
 * Returns a lease: {id, kind, units, heavy, workers, charge, waitedMs,
 * beat(), resize(spec, {wait, resample}), release()}. With CI_LOCAL_LOCK=0 (or off: true) it
 * returns a no-op lease granting `desired` and touches no files. So does a run under a live queue lease that holds
 * box units (AC_RESOURCE_LEASE in env, found in this ledger): the workers are capped at that lease's box.
 */
export function acquire(opts = {}) {
  const ctx = makeCtx(opts);
  const kind = opts.kind === 'targeted' ? 'targeted' : 'full';
  const asked = kind === 'targeted' ? 1 : Math.max(1, Math.trunc(opts.desired ?? ctx.budget));
  if (ctx.off) return noopLease(ctx, asked, kind);
  // Already running under a queue lease (resource-queue run sets AC_RESOURCE_LEASE on its child): that lease holds the
  // box, so a second one here would charge it twice. Reuse it: no ledger entry, workers capped at its box. A lease id
  // that is not in this ledger (a stale variable, another ledger) is ignored and the run leases as before.
  // A lease with no box units (named resources only) holds no box: the run leases its own as before.
  if (ctx.parentLease) {
    const outer = inspectLease(ctx.parentLease, opts);
    if (outer && outer.box > 0) {
      ctx.log(`ci-budget: running under queue lease ${outer.id} (box ${outer.box}); using it instead of taking a second one.`);
      return noopLease(ctx, asked, kind, outer.box);
    }
  }
  try {
    mkdirSync(ctx.dir, { recursive: true });
  } catch (err) { // never fail a run over the ledger: say so and run unmanaged
    ctx.log(`ci-budget: the ledger directory ${ctx.dir} is unusable (${err.code || err.message}); running without the budget.`);
    return noopLease(ctx, asked, kind);
  }
  try {
    return kind === 'targeted' ? acquireExpress(ctx, opts) : acquireFull(ctx, opts);
  } catch (err) {
    // Fail open on any ledger or sampler error (a directory that exists but is
    // read-only, EPERM, EACCES, a throwing cpu sampler): one line, no crash.
    if (err.code === 'EBUDGETTIMEOUT') throw err;
    ctx.log(`ci-budget: the ledger failed (${err.code || err.message}); running without the budget.`);
    return noopLease(ctx, asked, kind);
  }
}

// ---------------------------------------------------------------- status

/** Non-mutating snapshot of the ledger. `sample: false` skips the 300 ms cpu sample. */
export function status(opts = {}) {
  const ctx = makeCtx({ sampleMs: STATUS_SAMPLE_MS, ...opts, log: opts.log ?? (() => {}) });
  const state = readState(ctx, { reclaim: opts.sweep !== false, cheap: true }); // a status call sweeps too (cheap: no process-table call)
  const t = totals(ctx, state);
  const now = ctx.now();
  let busyCores = null; let external = 0; let loaded = null;
  if (opts.sample !== false) {
    try {
      busyCores = Number(ctx.sampler());
      external = Math.max(0, Math.round(busyCores - totals(ctx, readState(ctx, { reclaim: false })).held));
      loaded = busyCores > overloadThreshold(ctx);
    } catch { /* sampling is best effort */ }
  }
  const age = (ms) => Math.max(0, now - num(ms));
  return {
    dir: ctx.dir, cores: ctx.cores, budget: ctx.budget, heavyCost: ctx.heavyCost, heavyMax: ctx.heavyMax,
    express: ctx.express, reserve: ctx.reserve, loadPct: ctx.loadPct, loadThreshold: Math.round(overloadThreshold(ctx) * 10) / 10,
    loaded, maxFull: Number.isFinite(ctx.maxFull) ? ctx.maxFull : null,
    held: t.held, heavyHeld: t.heavyHeld, free: Math.max(0, ctx.budget - t.held - countedExternal(ctx, external)),
    busyCores: busyCores === null ? null : Math.round(busyCores * 10) / 10, external,
    leases: state.leases.map((l) => ({
      id: l.id, kind: l.kind, pid: l.pid, repo: l.repo || '', worktree: l.worktree, units: l.units, heavy: l.heavy,
      workers: l.units + l.heavy, charge: charge(ctx, l), label: l.label || '',
      ageMs: age(l.startedAt), heartbeatAgeMs: age(Math.max(num(l.heartbeatAt), num(l.hbSide))),
    })),
    queue: state.tickets.map((q, i) => ({
      position: i + 1, pid: q.pid, repo: q.repo || '', worktree: q.worktree, desired: q.desired, waitedMs: age(q.createdAt),
    })),
    stale: state.stale.map((s) => ({ type: s.type, pid: s.pid, worktree: s.worktree, why: s.stale })),
    legacy: state.legacy.map((l) => ({ ...l, units: ctx.legacyUnits })),
  };
}

/** "Paused: <program> is using the graphics card (12 min)": the length of this pause. */
export function pausedText(g, now) {
  const ms = Number.isFinite(g?.pausedSince) ? Math.max(0, (now ?? Date.now()) - g.pausedSince) : Math.max(0, Number(g?.pausedMs) || 0);
  return `Paused: ${g?.program || 'a program'} is using the graphics card (${Math.max(1, Math.round(ms / 60_000))} min)`;
}

function dur(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

export function formatStatus(st) {
  const lines = [];
  lines.push(`CI budget: ${st.budget} units (${st.cores} cores); held ${st.held}, free ${st.free}`);
  lines.push(`  heavy lane: ${st.heavyHeld}/${st.heavyMax} heavy workers, ${st.heavyCost} units each; express headroom +${st.express}`
    + (st.maxFull ? `; at most ${st.maxFull} full runs` : ''));
  lines.push(st.busyCores === null
    ? '  outside load: not sampled'
    : `  outside load: ~${st.external} cores (busy cores not explained by held units: services, Defender, tool calls, and leased jobs above their charge)`);
  if (st.loadThreshold !== undefined) {
    lines.push(`  load guard: ${st.reserve} cores kept idle for interactive work and hooks; admission slows above ${st.loadThreshold} busy cores`
      + (st.loaded === null ? '' : st.loaded ? ' (loaded now: new workers admitted one per lane)' : ' (not loaded now)'));
  }
  lines.push(`  ledger: ${st.dir}`);
  lines.push('');
  lines.push(`Holders (${st.leases.length}):`);
  if (!st.leases.length) lines.push('  none');
  for (const l of st.leases) {
    lines.push(`  ${l.kind.padEnd(8)} pid ${String(l.pid).padEnd(7)} workers ${l.workers} (plain ${l.units}, heavy ${l.heavy}; cost ${l.charge})`
      + `  age ${dur(l.ageMs)}  heartbeat ${dur(l.heartbeatAgeMs)} ago  ${l.repo ? `${l.repo} ` : ''}${l.worktree}${l.label ? `  [${l.label}]` : ''}`);
  }
  lines.push('');
  lines.push(`Queue (${st.queue.length}):`);
  if (!st.queue.length) lines.push('  empty');
  for (const q of st.queue) {
    lines.push(`  #${q.position} pid ${String(q.pid).padEnd(7)} wants ${q.desired}  waiting ${dur(q.waitedMs)}  ${q.repo ? `${q.repo} ` : ''}${q.worktree}`);
  }
  if (st.stale.length) {
    lines.push('');
    lines.push(`Stale (dropped by the next run): ${st.stale.map((s) => `${s.type} pid ${s.pid} (${s.why})`).join('; ')}`);
  }
  if (st.legacy.length) {
    lines.push('');
    lines.push(`Old run lock still held (a worktree on 0.31.17 or earlier; each counts as ${st.legacy[0].units} units): ${st.legacy.map((l) => `pid ${l.pid} ${l.worktree}`).join('; ')}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- resource queue (kind 'run')

const MB = 1024 * 1024;
export const STATUS_SCHEMA_VERSION = 1;
export const REENTRY_ENV = 'AC_RESOURCE_LEASE';
/** The box size a leased command was granted, passed down to the command (set by the CLI wrapper). */
export const BOX_ENV = 'AC_RESOURCE_BOX';

// Resources, wanted amounts, clamped to what can ever be free: a request for more
// than the whole box (or a resource's capacity) would wait for ever.
function normalizeRequest(ctx, opts) {
  const warnings = [];
  let box = Math.max(0, Math.trunc(num(opts.box)));
  if (box > ctx.budget) { warnings.push(`resource-queue: box:${box} is more than the whole budget (${ctx.budget}); asking for ${ctx.budget}.`); box = ctx.budget; }
  const named = {};
  for (const [name, n] of Object.entries(opts.resources ?? {})) {
    if (name === BOX || !NAME_RE.test(name)) continue;
    const cap = capacityOf(ctx.rules, ctx.env, name);
    let u = Math.max(1, Math.trunc(num(n)) || 1);
    if (u > cap) { warnings.push(`resource-queue: ${name}:${u} is more than its capacity (${cap}); asking for ${cap}.`); u = cap; }
    named[name] = u;
  }
  const group = typeof opts.group === 'string' && NAME_RE.test(opts.group) ? opts.group : '';
  const bindPid = Math.max(0, Math.trunc(num(opts.bindPid)));
  return { box, named, ramMb: Math.max(0, Math.trunc(num(opts.ramMb))), gpuMemMb: Math.max(0, Math.trunc(num(opts.gpuMemMb))), group, bindPid, warnings };
}

function legacyBlock(ctx, name) {
  for (const l of ctx.rules?.legacyLocks ?? []) {
    if (l?.resource !== name || !l.dir) continue;
    try {
      // No yield file is read: a file that stops every waiter is the incident that "reserve --for" replaces.
      if (statSync(l.dir).isDirectory()) return `the old lock ${l.dir} is held`;
    } catch { /* absent */ }
  }
  return '';
}

const holdersOf = (state, name) => state.leases.filter((l) => (name === BOX ? l.units > 0 : l.resources?.[name] > 0));
const who = (l, now) => `pid ${l.pid}${l.label ? ` "${l.label}"` : ''} for ${Math.round((now - num(l.startedAt)) / 1000)} s`;

// Aging: a head that has waited this long (rules admission.headAgeMinutes, default 10; 0 or null = off) has its cpu need capped
// and nothing may go ahead of it. Tuned on a 32-core, 64 GB workstation (2026-12).
const DEFAULT_HEAD_AGE_MINUTES = 10;
function headAgeMs(ctx) {
  const v = ctx.rules?.admission?.headAgeMinutes;
  const m = v === undefined ? DEFAULT_HEAD_AGE_MINUTES : Number(v);
  return Number.isFinite(m) && m > 0 ? m * 60_000 : 0;
}
// The 0.36.2 backfill (cpu in the room test, shadow and extra passes) can be turned off with admission.shadowBackfill = false:
// the pass rule is then 0.36.1's (room test on box and RAM, then the request's own cpu test), aging unchanged.
function shadowBackfillOn(ctx) {
  const v = ctx.rules?.admission?.shadowBackfill;
  return !(v === false || v === 0 || v === 'false');
}
// An overdue estimate counts as ending at the next pass (Slurm treats overdue jobs the same way).
const OVERDUE_END_MS = 60_000;
const SHADOW_MARGIN = 1.25; // a backfilled request must be expected to end this much earlier than the head's shadow time

/**
 * EASY backfill's shadow time for the waiting head (depth 1). Pure on its inputs; no file reads (the leases are in `state`).
 * `free` = {box, cpu (null: not measured), ram} available now; `need` = the head's {box, cpu, ram}. Holders release in order of
 * their expected end (startedAt + their history duration, else their max-hold limit, else PROG_DEFAULTS.defaultHoldMs); a pid-bound
 * daemon never releases. Returns {shadowAt, extra: {box, cpu, ram} (the spare once the head has what it needs), order (lease ids
 * released up to shadowAt)} or null when the head cannot fit from the leases alone.
 */
export function headShadow(ctx, state, now, free, need, ramOf) {
  const rel = [];
  for (const l of state.leases) {
    if (l.boundPid > 0) continue;
    const box = charge(ctx, l);
    const ram = ramOf(l);
    const cpu = Math.max(0, l.use?.cpu ?? l.expCpu ?? declaredOf(ctx, l));
    if (!(box > 0) && !(ram > 0)) continue;
    const mh = limitsFor(ctx.rules, l).maxHoldMs;
    const est = l.expDurMs > 0 ? l.expDurMs : (mh > 0 ? mh : PROG_DEFAULTS.defaultHoldMs);
    let end = num(l.startedAt) + num(l.pausedMs) + est; // the estimate is running time: a pause pushes the end back
    if (!(end > now)) end = now + OVERDUE_END_MS;
    rel.push({ id: l.id, end, box, cpu, ram });
  }
  rel.sort((a, b) => a.end - b.end);
  let box = free.box; let cpu = free.cpu; let ram = free.ram;
  const fits = () => box >= need.box && (cpu === null || cpu >= need.cpu) && ram >= need.ram;
  const order = []; let at = now;
  if (!fits()) {
    let found = false;
    for (const r of rel) {
      box += r.box; if (cpu !== null) cpu += r.cpu; ram += r.ram; order.push(r.id); at = r.end;
      if (fits()) { found = true; break; }
    }
    if (found) { // holders ending at the same instant all release by then
      for (let k = order.length; k < rel.length && rel[k].end <= at; k += 1) {
        const r = rel[k]; box += r.box; if (cpu !== null) cpu += r.cpu; ram += r.ram; order.push(r.id);
      }
    }
    if (!found) return null;
  }
  return { shadowAt: at, extra: { box: box - need.box, cpu: cpu === null ? null : cpu - need.cpu, ram: ram - need.ram }, order };
}

/**
 * The spare a blocked head leaves whatever order its holders release in, with no duration used (0.36.4). A head starts the first
 * moment free + (released leases) covers its need, so its deficit D = need.box - free.box is covered by SOME set of releasable
 * leases whose box total is at least D. Whatever that set is, the spare at the head's start is at least
 * min{s - D : s >= D, s = box total of a subset}, and its RAM and cpu are at least the least RAM / cpu of such a subset. A request
 * charged within that spare cannot move the head's start, even if it never ends. `free` = {box, cpu|null, ram}, `need` = {box, cpu,
 * ram}; `cpuOf(lease)` is the cpu a release frees. Pid-bound daemons never release and are left out. Returns {box, cpu|null, ram}
 * or null (the head is not box-short, or the releasable leases cannot cover D: no bound).
 */
export function orderFreeExtra(ctx, state, now, free, need, ramOf, cpuOf) {
  const D = need.box - free.box;
  if (!(D > 1e-9)) return null;
  const items = [];
  for (const l of state.leases) {
    if (l.boundPid > 0) continue;
    const b = charge(ctx, l);
    if (!(b > 0)) continue;
    items.push({ b, ram: Math.max(0, num(ramOf(l))), cpu: Math.max(0, num(cpuOf(l))) });
  }
  // Sums below D, by exact (milli-unit) key, each with the least RAM and cpu of a subset reaching it. A subset that reaches D is
  // recorded as a result at once: any larger subset has a larger sum and at least the same RAM and cpu.
  const key = (x) => Math.round(x * 1000);
  let states = new Map([[0, { s: 0, ram: 0, cpu: 0 }]]);
  let minS = Infinity; let minRam = Infinity; let minCpu = Infinity;
  for (const it of items) {
    const next = new Map(states);
    for (const st of states.values()) {
      const s = st.s + it.b; const ram = st.ram + it.ram; const cpu = st.cpu + it.cpu;
      if (s >= D - 1e-9) {
        minS = Math.min(minS, s); minRam = Math.min(minRam, ram); minCpu = Math.min(minCpu, cpu);
      } else {
        const k = key(s); const cur = next.get(k);
        if (!cur) next.set(k, { s, ram, cpu });
        else { cur.ram = Math.min(cur.ram, ram); cur.cpu = Math.min(cur.cpu, cpu); }
      }
    }
    if (next.size > 4000) return null; // no bound rather than an unsafe one
    states = next;
  }
  if (!Number.isFinite(minS)) return null;
  return {
    box: Math.max(0, minS - D),
    ram: free.ram + minRam - need.ram,
    cpu: free.cpu === null ? null : free.cpu + minCpu - need.cpu,
  };
}

/**
 * Does request `req` fit right now, behind the tickets ahead of `id`? Pure on
 * (ctx, state). `external` is the sampled outside load (null: not sampled, the
 * box check is skipped and `needsSample` says so); only the part past the budget's
 * headroom is charged (countedExternal). Returns {ok, reasons[{resource, text}], needsSample, policy, passed (head ids gone ahead of),
 * passes [{id, kind, shadowAt}], backfillKind (the most speculative kind used: shadow > extra > room > lane-room > safe-extra > blocked), shadowAt, blockedBy, agedHead}.
 *
 * Backfill (EASY, Slurm sched/backfill with the head as the one shadow reservation): a later request may go ahead of a waiting head
 * that shares only the box when it fits now and (room) the head still fits afterwards on box, cpu and RAM; or (extra) it uses only
 * what the head will not need at its shadow time; or (shadow) its expected run time (history, x1.25) ends before the shadow time.
 * A request with no history gets room and extra only. A head waiting past the aging limit is not passed at all (its cpu need is
 * capped instead, so it can start). A head waiting for a full named slot the request does not use is judged by the lane-room formula
 * alone (below): none of the other passes apply to it. In that formula the cpu kept for the head is its capped need, aged or not: the head
 * cannot start before the slot frees, and keeping all its expected cores idle until then held small jobs for minutes.
 * A request that shares a named lane with the head stays strict FIFO.
 *
 * Safe extra (0.36.4): past a box-short head that the passes above do not let it pass (aged, or at the pass cap), a request still
 * goes ahead when its charge, RAM and cpu fit in orderFreeExtra's spare, which holds for any release order and any duration. It
 * reserves nothing and does not count as a pass on the head (the pass cap guards the speculative passes only).
 */
export function evaluateFit(ctx, state, req, id, external, load = null) {
  const reasons = [];
  const now = ctx.now();
  const t = totals(ctx, state);
  // Live capacity (docs/resource-queue.md): a request with a history costs its expected usage, not its declared size;
  // the budget is capped at the physical cores; a free-CPU test reads the machine's real busy cores. Off: none of it.
  const live = liveOn(ctx); const cfg = lc(ctx);
  const chargeReq = live && req.box > 0 ? effectiveBox(req.box, req.expCpu, cfg) : req.box;
  const boxLimit = live ? Math.min(ctx.budget, Number.isFinite(Number(ctx.cores)) ? Number(ctx.cores) : ctx.budget) : ctx.budget;
  const ramReq = live && req.expRamMb > 0 ? req.expRamMb : req.ramMb;
  const ramOf = (l) => (live && l.expRamMb > 0 ? l.expRamMb : l.ramMb);
  const held = namedHeld(state);
  const me = state.tickets.findIndex((q) => q.id === id);
  const ahead = me < 0 ? state.tickets : state.tickets.slice(0, me);
  let policy = false; // held or passed over for a reservation: a time that does not count toward the bounded wait
  const mine = me < 0 ? null : state.tickets[me];
  if (mine?.paused) {
    reasons.push({
      resource: 'hold', kind: 'paused',
      text: mine.pausedBy === OPERATOR
        ? `paused by you in the queue app (until ${new Date(mine.pausedUntil).toISOString().slice(11, 16)}Z; resume it there)`
        : `paused by "hold" (${mine.pausedBy ? `session ${mine.pausedBy.slice(0, 8)}; ` : ''}resume with "resume")`,
    });
    policy = true;
  }
  // Waiting for the graphics card: the waiter's own reading put the mark on its ticket; the status shows its text (no reading here).
  // The waiting job itself (req.selfCard) tests the card in its own loop.
  if (mine && !req.selfCard && cardShown(mine, now)) {
    reasons.push({ resource: 'gpu', kind: 'card', text: String(mine.cardWait.text || 'waiting for the graphics card') });
    policy = true;
  }
  // Someone else's reservation: passed over for that resource, place kept (the ticket stays where it is).
  const names = [...(req.box > 0 ? [BOX] : []), ...Object.keys(req.named)];
  if (state.stop) { // the operator stopped new jobs: nothing starts, the place is kept
    reasons.push({ resource: 'stop', kind: 'stopped', text: `Stopped by you until ${clockText(state.stop.until)}` });
    policy = true;
  }
  const resv = reservedAgainst(state.reservations ?? [], names, req.group);
  if (resv && !(state.stop && resv.forGroup === OPERATOR_STOP_GROUP)) {
    reasons.push({
      resource: resv.resource, kind: 'reserved',
      text: `${resv.resource} is reserved for group "${resv.forGroup}" until ${new Date(resv.endsAt).toISOString().slice(11, 16)}Z`
        + `${resv.reason ? ` (${resv.reason})` : ''}; this request ${req.group ? `is in group "${req.group}"` : 'names no group'} and keeps its place`,
    });
    policy = true;
  }
  // Backfill: a later ticket may go first only when it cannot delay a ticket ahead. Only the box is shared (an exclusive
  // or named lane stays strict FIFO), the head has not been passed over BACKFILL_MAX_PASSES times, and after the grant
  // the box (and RAM, when the head needs it) still has room for every skipped head: budget - held - request >= their need.
  const passed = []; let reservedBox = 0; let reservedRam = 0;
  const ramGate = state.leases.length > 0 || state.legacy.length > 0;
  const rampMs = ctx.rules?.ram?.rampMs ?? 60_000;
  const ramFree = !ramGate ? Infinity
    : Math.round(ctx.freemem() / MB) - ramReserveMb(ctx.rules, ctx.totalmem() / MB)
      - state.leases.filter((l) => now - num(l.startedAt) < rampMs).reduce((a, l) => a + ramOf(l), 0);
  // Free CPU (only with a sample): the cores the machine really has idle (above the load threshold's reserve), less what leases
  // that are still starting have promised but not yet used (their load is not in `busy` yet).
  const ageMs = headAgeMs(ctx);
  const backfillOn = shadowBackfillOn(ctx);
  let cpuRoom = null;
  if (live && load && Number.isFinite(load.busy) && req.box > 0 && t.held > 0 && external !== null) {
    const commit = state.leases
      .filter((l) => l.kind === 'run' && !(l.boundPid > 0) && !l.measure?.charge && now - num(l.startedAt) < cfg.warmingMs)
      .reduce((a, l) => a + Math.max(0, (l.expCpu != null ? l.expCpu : declaredOf(ctx, l)) - (l.use?.cpu ?? 0)), 0);
    cpuRoom = overloadThreshold(ctx) - load.busy - commit;
  }
  const countedExt = external !== null ? countedExternal(ctx, external) : 0;
  // The aging clamp: an aged request starts once a quarter of the box budget is idle beyond the reserve (never asks for less than 1 core).
  const capCpu = (need) => Math.min(need, Math.max(1, boxLimit / 4));
  const cpuWanted = req.expCpu != null ? req.expCpu : req.box;
  const ownAged = Boolean(mine) && agedOrFront(mine, now, ageMs);
  const cpuReq = ownAged ? capCpu(cpuWanted) : cpuWanted;
  const passes = []; const blockedBy = []; let reservedCpu = 0;
  // Needs of the heads this request passed without reserving anything (blocked and safe-extra passes): they start before any head
  // behind them, so a later head's deficit is counted on top of them (else one spare could be spent against two heads).
  let ahBox = 0; let ahRam = 0; let ahCpu = 0;
  const cpuOfRelease = (l) => (l.kind === 'run' && !l.measure?.charge && now - num(l.startedAt) < cfg.warmingMs
    ? Math.max(l.use?.cpu ?? 0, l.expCpu ?? declaredOf(ctx, l)) // a warming lease frees its promise too (the commit term of cpuRoom)
    : Math.max(0, l.use?.cpu ?? 0)); // an unmeasured lease is credited nothing: the bound must not exceed what a release frees
  const fullSlotsOf = (e) => Object.entries(e.resources ?? {}).filter(([n, u]) => n !== BOX && u > 0 && u > capacityOf(ctx.rules, ctx.env, n) - (held[n] ?? 0)).map(([n]) => n);
  const headNeed = (e) => { // what a ticket's own admission asks for (box, RAM, cpu with the aged cap)
    const decl = e.kind === 'run' ? e.boxUnits : 1;
    const raw = e.kind === 'run' && e.expCpu != null ? e.expCpu : decl;
    const aged = agedOrFront(e, now, ageMs);
    const r = live && e.expRamMb > 0 ? e.expRamMb : e.ramMb;
    return { box: e.kind === 'run' ? (live ? effectiveBox(e.boxUnits, e.expCpu, cfg) : e.boxUnits) : 1, ram: r > 0 ? r : 0, cpu: aged ? capCpu(raw) : raw };
  };
  // The request waits behind head `e`: no pass counts. An aged head holding the queue is filed under 'queue' (not under the box),
  // so the display can say "behind <n>)".
  const holdBehind = (e, shared, headAged, laneBlocked) => {
    // A head the operator moved says so: it is not there for having waited long.
    const agedNote = e.front ? (laneBlocked ? ` (moved to the front by you; waits on ${laneBlocked})` : ' (moved to the front by you; it goes first)')
      : !headAged ? (num(e.sortAt) > 0 ? ' (moved there by you)' : '')
        : laneBlocked ? ` (aged; waits on ${laneBlocked})` : ' (waited past the aging limit, nothing goes ahead)';
    reasons.push({
      order: true, // only the order keeps this request out when it is the one reason left (see shown below)
      resource: headAged ? 'queue' : shared[0], ...(headAged ? { kind: 'aged-head', behindId: e.id } : {}),
      text: `queued behind pid ${e.pid} (${shared.join(', ')})${agedNote}`,
    });
    blockedBy.push(e.id);
    passed.length = 0; passes.length = 0;
  };
  for (const e of ahead) {
    // A ticket ahead that is itself held or passed over cannot take anything now, so it blocks no one.
    if (passedOver(state, e, now)) continue;
    const shared = [];
    if (req.box > 0 && usesBox(e)) shared.push(BOX);
    for (const n of Object.keys(req.named)) if (e.resources?.[n]) shared.push(n);
    if (!shared.length) continue;
    const headDecl = e.kind === 'run' ? e.boxUnits : 1;
    const headBox = e.kind === 'run' ? (live ? effectiveBox(e.boxUnits, e.expCpu, cfg) : e.boxUnits) : 1;
    const headRam = live && e.expRamMb > 0 ? e.expRamMb : e.ramMb;
    const headAged = agedOrFront(e, now, ageMs);
    const headCpuRaw = e.kind === 'run' && e.expCpu != null ? e.expCpu : headDecl;
    const headCpu = headAged ? capCpu(headCpuRaw) : headCpuRaw; // an aged head asks for its capped cpu, as its own admission does
    const laneBlocked = backfillOn && ageMs > 0 && headAged ? fullSlotsOf(e)[0] : undefined;
    const normalPass = num(e.passed) < BACKFILL_MAX_PASSES && !headAged;
    // Lane room (0.36.19): the head waits for a full named slot (app-e2e) this request does not use. It cannot start before a holder of
    // that slot ends, and the holder gives back its own units then. The request may go ahead when, for box, RAM and cpu:
    //   free now + what the holder gives back - the request's charge - needs of the jobs ahead of the head >= the head's need.
    // The cpu part keeps only the capped need (capCpu, as for an aged head), for the head and for jobs ahead that wait for a full slot:
    // the head cannot start before the slot frees, and keeping all its expected cores idle until then held small jobs for minutes
    // (worst measured delay of a head about 1.6 min). Box and RAM keep the full need.
    // No pass cap, no aging stop, not counted as a pass on the head. It is the only test for such a head: no other pass applies.
    // Off with shadowBackfill: false or headAgeMinutes: 0.
    if (backfillOn && ageMs > 0 && shared.length === 1 && shared[0] === BOX) {
      const slots = fullSlotsOf(e);
      if (slots.length) {
        const give = { box: Infinity, ram: Infinity, cpu: Infinity };
        for (const n of slots) {
          const hs = holdersOf(state, n);
          if (!hs.length) { give.box = 0; give.ram = 0; give.cpu = 0; }
          for (const l of hs) { // a holder with no known units, or a pid-bound daemon that never releases, gives back nothing
            const known = Number.isFinite(Number(l.units)) && !(l.boundPid > 0);
            give.box = Math.min(give.box, known ? charge(ctx, l) : 0);
            // Its end returns its resident memory (a fresh reading), plus what ramFree held back for it while it ramps up. Committed memory is not resident.
            const resident = l.measure?.fresh ? Math.max(0, num(l.measure.wsMb ?? l.measure.ramMb)) : 0;
            give.ram = Math.min(give.ram, known ? resident + (now - num(l.startedAt) < rampMs ? Math.max(0, num(ramOf(l))) : 0) : 0);
            give.cpu = Math.min(give.cpu, known && l.measure?.fresh ? Math.max(0, num(l.use?.cpu)) : 0);
          }
        }
        let aBox = 0; let aRam = 0; let aCpu = 0;
        for (const p of ahead.slice(0, ahead.indexOf(e))) {
          if (passedOver(state, p, now) || !usesBox(p)) continue;
          if (fullSlotsOf(p).some((n) => slots.includes(n) && capacityOf(ctx.rules, ctx.env, n) <= 1)) continue; // waits for the same one-at-a-time slot: they run one after another (a larger slot lets them run side by side: they count)
          const nd = headNeed(p); aBox += nd.box; aRam += nd.ram; aCpu += fullSlotsOf(p).length ? capCpu(nd.cpu) : nd.cpu;
        }
        const boxOk = boxLimit - t.held - countedExt + give.box - chargeReq - aBox >= headBox;
        const ramOk2 = !(headRam > 0) || ramFree + give.ram - ramReq - aRam >= headRam;
        // With no box held cpuRoom is null; the cpu room is then the overload threshold less the busy cores.
        const slotCpuRoom = cpuRoom !== null ? cpuRoom
          : live && load && Number.isFinite(load.busy) && external !== null ? overloadThreshold(ctx) - load.busy : null;
        const cpuOk2 = slotCpuRoom === null || slotCpuRoom + give.cpu - cpuReq - aCpu >= capCpu(headCpuRaw);
        if (boxOk && ramOk2 && cpuOk2) {
          passed.push(e.id); passes.push({ id: e.id, kind: 'lane-room', shadowAt: 0 });
          reservedBox += headBox; reservedRam += headRam || 0;
          continue;
        }
        holdBehind(e, shared, headAged, laneBlocked);
        break;
      }
    }
    // F4: a box-only head that cannot start now even without this request (box short after the reservations ahead of
    // it) is not delayed by this grant. Its reservation lies in the future, so it adds nothing to the reserved totals. The pass cap
    // is the starvation guard and applies to aged heads too. Off with shadowBackfill: false.
    if (shared.length === 1 && shared[0] === BOX && backfillOn && ageMs > 0 && num(e.passed) < BACKFILL_MAX_PASSES) {
      // Only a box shortfall counts: a head short on cpu or RAM keeps the 0.36.2 shadow and extra rules (their tests and
      // their protection of such heads), which a blanket blocked pass would replace.
      const eFitsNow = boxLimit - t.held - reservedBox >= headBox;
      if (!eFitsNow) {
        passed.push(e.id); passes.push({ id: e.id, kind: 'blocked', shadowAt: 0 });
        ahBox += headBox; ahRam += headRam > 0 ? headRam : 0; ahCpu += headCpu;
        continue;
      }
    }
    if (shared.length === 1 && shared[0] === BOX && normalPass) {
      const free = boxLimit - t.held - chargeReq - reservedBox >= headBox;
      const ramOk = !(headRam > 0) || ramFree - ramReq - reservedRam >= headRam;
      const cpuOk = !backfillOn || cpuRoom === null || cpuRoom - cpuReq - reservedCpu >= headCpu;
      if (free && ramOk && cpuOk && normalPass) { // room: the head still fits after this grant
        passed.push(e.id); passes.push({ id: e.id, kind: 'room', shadowAt: 0 });
        reservedBox += headBox; reservedRam += headRam || 0; reservedCpu += headCpu;
        continue;
      }
      // The head is blocked (or this grant would block it): EASY backfill against its shadow time (extra and shadow keep their limits).
      const sh = !backfillOn || !normalPass ? null : headShadow(ctx, state, now, {
        box: boxLimit - t.held - countedExt - reservedBox, cpu: cpuRoom === null ? null : cpuRoom - reservedCpu, ram: ramFree - reservedRam,
      }, { box: headBox, cpu: headCpu, ram: headRam > 0 ? headRam : 0 }, ramOf);
      if (!sh && free && ramOk) {
        // The head cannot start from lease releases alone (the shortfall is outside load, or not ours to wait out): the shadow gives
        // no bound, so fall back to the 0.36.1 room test without the cpu term. This request still passes its own cpu test below.
        passed.push(e.id); passes.push({ id: e.id, kind: 'room', shadowAt: 0 });
        reservedBox += headBox; reservedRam += headRam || 0;
        continue;
      }
      if (sh) {
        const extraOk = chargeReq <= sh.extra.box && (sh.extra.cpu === null || cpuReq <= sh.extra.cpu) && ramReq <= sh.extra.ram;
        const shadowOk = req.expDurMs > 0 && !(e.lastShadowAt > 0 && now > e.lastShadowAt) // overrun guard: the head outlived an earlier shadow
          && now + SHADOW_MARGIN * req.expDurMs <= sh.shadowAt;
        if (extraOk || shadowOk) {
          passed.push(e.id); passes.push({ id: e.id, kind: extraOk ? 'extra' : 'shadow', shadowAt: sh.shadowAt });
          reservedBox += headBox; reservedRam += headRam || 0; reservedCpu += headCpu;
          continue;
        }
      }
    }
    if (backfillOn && shared.length === 1 && shared[0] === BOX && !normalPass) {
      // Safe extra: the head starts when its deficit is covered by some leases releasing; the spare at that moment is bounded
      // from below over every release order (orderFreeExtra), so a request inside it cannot delay the head.
      const ox = orderFreeExtra(ctx, state, now, {
        box: boxLimit - t.held - countedExt - reservedBox, cpu: cpuRoom === null ? null : cpuRoom - reservedCpu, ram: ramFree - reservedRam,
      }, { box: headBox + ahBox, cpu: headCpu + ahCpu, ram: (headRam > 0 ? headRam : 0) + ahRam }, ramOf, cpuOfRelease);
      if (ox && chargeReq <= ox.box && ramReq <= ox.ram && (ox.cpu === null || cpuReq <= ox.cpu)) {
        passed.push(e.id); passes.push({ id: e.id, kind: 'safe-extra', shadowAt: 0 });
        ahBox += headBox; ahRam += headRam > 0 ? headRam : 0; ahCpu += headCpu;
        continue; // nothing reserved: the head's start is unchanged whatever this request does
      }
    }
    holdBehind(e, shared, headAged, laneBlocked);
    break;
  }
  for (const [name, u] of Object.entries(req.named)) {
    const cap = capacityOf(ctx.rules, ctx.env, name);
    if (u > cap - (held[name] ?? 0)) {
      const h = holdersOf(state, name)[0];
      reasons.push({ resource: name, text: `${name} ${held[name] ?? 0}/${cap} held${h ? ` by ${who(h, now)}` : ''}` });
    }
    const lb = legacyBlock(ctx, name);
    if (lb) reasons.push({ resource: name, text: lb });
  }
  let needsSample = false; let agedHead = false;
  if (req.box > 0 && t.held > 0) { // alone on the box: always progress
    if (external === null) needsSample = true;
    else {
      const counted = countedExternal(ctx, external);
      if (chargeReq > boxLimit - t.held - counted) {
        const avail = Math.max(0, boxLimit - t.held - counted);
        const capped = boxLimit < ctx.budget ? `, capped at the ${boxLimit} physical cores` : '';
        reasons.push({
          resource: BOX,
          text: `box:${chargeReq}${chargeReq !== req.box ? ` (expected, declared ${req.box})` : ''} wanted, ${avail} available of ${boxLimit}${capped} (${t.held} held, outside load ~${external} cores; `
            + `${counted} count against the budget after ${Math.max(0, ctx.cores - ctx.budget)} cores of headroom)`,
        });
      } else if (live && load && Number.isFinite(load.busy)) {
        // Free CPU test (cpuRoom, cpuReq above). An aged request asks for its capped need, so it can start.
        const room = cpuRoom;
        if (ownAged && cpuWanted > room && cpuReq <= room) agedHead = true;
        const commit = overloadThreshold(ctx) - load.busy - room;
        if (cpuReq > room) {
          reasons.push({
            resource: 'cpu', cpuFree: Math.round(Math.max(0, room) * 10) / 10,
            text: `cpu ${Math.round(cpuReq * 10) / 10} wanted${req.expCpu != null ? ' (expected)' : ' (declared)'}, ${Math.round(Math.max(0, room) * 10) / 10} free `
              + `(${Math.round(load.busy * 10) / 10} cores busy of ${ctx.cores}, ${ctx.reserve} kept idle, ${Math.round(commit * 10) / 10} promised to jobs still starting)`,
          });
        }
      }
    }
  }
  if (ramReq > 0 && (state.leases.length > 0 || state.legacy.length > 0)) {
    const total = ctx.totalmem() / MB;
    const reserve = ramReserveMb(ctx.rules, total);
    const committed = state.leases.filter((l) => now - num(l.startedAt) < rampMs).reduce((a, l) => a + ramOf(l), 0);
    const free = Math.round(ctx.freemem() / MB) - reserve - committed;
    if (free < ramReq) reasons.push({ resource: 'ram', text: `RAM ${ramReq} MB needed${ramReq !== req.ramMb ? ' (expected)' : ''}, ${Math.max(0, free)} MB free after a ${reserve} MB reserve and ${committed} MB still ramping up` });
  }
  if (reasons.length && !blockedBy.length && reasons.some((r) => r.resource === BOX || r.resource === 'cpu' || r.resource === 'ram')) {
    // No ticket ahead: the box holders (largest charge first) are what it waits on.
    blockedBy.push(...state.leases.filter((l) => charge(ctx, l) > 0).sort((a, b) => charge(ctx, b) - charge(ctx, a)).slice(0, 3).map((l) => l.id));
  }
  const rank = { blocked: 0, 'safe-extra': 0.5, 'lane-room': 0.6, room: 1, extra: 2, shadow: 3 };
  const top = passes.reduce((a, p) => (!a || rank[p.kind] > rank[a.kind] ? p : a), null);
  const shadows = passes.filter((p) => p.shadowAt > 0).map((p) => p.shadowAt);
  // What to tell the operator: the limits this request fails by itself (cpu, box, memory, a named slot, a hold), with their numbers.
  // "Behind <job>" only when nothing but the order keeps it out. Display only: admission above reads `reasons`, never `shown`.
  // Cores are named only from the load the caller already holds (null: nothing is said about them).
  const shown = reasons.some((r) => !r.order) ? reasons.filter((r) => !r.order) : reasons;
  return {
    ok: reasons.length === 0, reasons, shown, needsSample, policy, passed, passes, blockedBy: blockedBy.slice(0, 3), agedHead,
    backfillKind: top ? top.kind : null, shadowAt: shadows.length ? Math.min(...shadows) : 0,
  };
}

function wantsText(req) {
  return [...(req.box ? [`box:${req.box}`] : []), ...Object.entries(req.named).map(([n, u]) => `${n}:${u}`), ...(req.ramMb ? [`ram:${req.ramMb}M`] : [])].join(' ');
}

function noopRunLease(req) {
  return {
    id: 'off', kind: 'run', off: true, units: req.box, resources: { ...req.named }, waitedMs: 0, cleared: false,
    release() {}, recordActivity() {}, beat() {},
  };
}

// A gap between two polls counts in full as waiting up to the larger of this many poll intervals and SLEEP_GAP_MIN_MS (a busy PC
// can delay a poll by many seconds; that is still waiting). Only what is beyond that is the PC asleep (or the process frozen),
// and it is left out of the bounded wait like the time a reservation holds a job.
const SLEEP_GAP_POLLS = 4;
const SLEEP_GAP_MIN_MS = 60_000;
// An unexpected (not transient) error in a poll: keep the place and poll on for this long without one good poll. Then the waiters
// run unqueued one at a time, FAIL_OPEN_GAP_MS apart, through a marker file made exclusively in the ledger folder.
const UNEXPECTED_WAIT_MS = 300_000;
const FAIL_OPEN_GAP_MS = 60_000;
const FAIL_OPEN_TURN_FILE = 'failopen.turn';
// Can a file be created in the ledger folder? (the probe is removed again)
function folderWritable(ctx) {
  const p = join(ctx.dir, `.probe-${newId()}`);
  try { (ctx.writeFile ?? writeFileSync)(p, ''); } catch { return false; }
  tryUnlink(p);
  return true;
}
// One waiter's turn to run unqueued: 'go' (the marker is made, so the next may go FAIL_OPEN_GAP_MS later), 'wait' (a marker
// younger than that exists), or 'unwritable' (the folder refuses the marker). A marker older than the gap is stale and replaced.
export function claimFailOpenTurn(ctx) {
  const file = join(ctx.dir, FAIL_OPEN_TURN_FILE);
  const stamp = (f) => { try { return num(JSON.parse(readFileSync(f, 'utf8')).at); } catch { try { return statSync(f).mtimeMs; } catch { return 0; } } };
  for (let i = 0; i < 3; i += 1) {
    try { (ctx.writeFile ?? writeFileSync)(file, JSON.stringify({ pid: ctx.pid, at: ctx.now() }), { flag: 'wx' }); return 'go'; } catch (err) {
      if (err?.code !== 'EEXIST') return 'unwritable';
      const at = stamp(file);
      const age = ctx.now() - at;
      if (age >= FAIL_OPEN_GAP_MS || age < -FAIL_OPEN_GAP_MS) { // stale (or from a clock set back): replaced; of several, one rename wins
        // Another waiter may have replaced it since the read: what is moved aside must still be the stale one. If it is a fresh
        // marker, it goes back and this waiter waits (else two waiters both go within the same second).
        const aside = `${file}.stale-${newId()}`;
        try { renameSync(file, aside); } catch { continue; } // lost the race, or already gone
        if (stamp(aside) !== at) { try { linkSync(aside, file); } catch { /* a third marker is there already */ } tryUnlink(aside); return 'wait'; }
        tryUnlink(aside);
        continue;
      }
      return 'wait';
    }
  }
  return 'wait';
}

/**
 * Wait, in FIFO order, until every resource in the request is free at once, then
 * take them all in one lease (kind 'run'). Never holds part of a request while
 * waiting. Bounded: after maxWaitMs (default CI_LOCAL_QUEUE_MAX_WAIT_MS, 30 min)
 * it takes the lease over budget and says so. Fails open: a broken ledger returns
 * a no-op lease. Async only so a signal can be handled while queued.
 *
 * A request that names `gpu` also looks at the graphics card before it starts (scripts/lib/gpu-wait.mjs, docs/resource-queue.md):
 * gpuMemMb (0 = not known) is what it needs on the card; seams gpuRead (the reader), gpuOwn (the queue's own processes), gpuCfg, gpuReadLimitMs.
 *
 * opts: box (units), resources {name: units}, ramMb, gpuMemMb, label, limits {maxHoldMs,
 * idleMs, minHoldMs}, monitored, maxWaitMs, plus the makeCtx option keys and seams
 * (dir, budget, now, sleep, delay, isAlive, sampler, freemem, totalmem, rules, ...).
 */
export async function acquireResources(opts = {}) {
  const ctx = makeCtx(opts);
  const req = normalizeRequest(ctx, opts);
  for (const w of req.warnings) ctx.log(w);
  if (ctx.off) return noopRunLease(req);
  // Every fail-open is recorded: one best-effort row in bypass.jsonl (stderr only if that append fails too) and a log line
  // that says how long the ledger was retried.
  const failOpen = (site, err, retriedMs) => {
    const code = err.code || err.message;
    const row = {
      at: ctx.now(), site, code, retried_ms: Math.round(retriedMs), label: String(opts.label ?? ''),
      resources: { ...(req.box > 0 ? { [BOX]: req.box } : {}), ...req.named },
      ...(ctx.project ? { project: ctx.project } : {}), ...(ctx.repo ? { repo: ctx.repo } : {}), ...(ctx.worktree ? { worktree: ctx.worktree } : {}),
    };
    try { appendFileSync(join(ctx.dir, 'bypass.jsonl'), `${JSON.stringify(row)}\n`); } catch (e) {
      console.error(`resource-queue: could not record the bypass in ${join(ctx.dir, 'bypass.jsonl')} (${e.code || e.message}): ${JSON.stringify(row)}`);
    }
    ctx.log(`resource-queue: ${site === 'mkdir' ? `the ledger directory ${ctx.dir} is unusable` : `the ledger failed at ${site}`} (${code}) after retrying ${(retriedMs / 1000).toFixed(1)} s; running without the queue.`);
    return noopRunLease(req);
  };
  try {
    retryLedgerStep(ctx, () => mkdirSync(ctx.dir, { recursive: true }));
  } catch (err) {
    return failOpen('mkdir', err, err.retriedMs ?? 0);
  }
  const label = String(opts.label ?? '');
  const begin = ctx.now();
  const maxWait = opts.maxWaitMs ?? ctx.queueMaxWaitMs;
  const id = newId();
  const ticketFile = join(ctx.dir, `ticket-${id}.json`);
  const dropTicket = () => dropTicketFiles(ctx.dir, id);
  // Live capacity: what this kind of job used last times (usage.jsonl), when the ledger knows it; else declared.
  const cls = String(opts.cls ?? '');
  const keys = usageKeys(cls, ctx.repo, label);
  let exp = null;
  if (req.box > 0 && liveOn(ctx)) { try { exp = expectedFor(ctx.dir, keys, lc(ctx)); } catch { exp = null; } }
  if (exp) { req.expCpu = exp.cpu; req.expRamMb = exp.ramMb; req.expDurMs = exp.durMs ?? null; }
  const ticket = {
    id, pid: ctx.pid, createdAt: begin, heartbeatAt: begin, repo: ctx.repo, worktree: ctx.worktree, kind: 'run', ctl: CTL_VERSION,
    desired: Math.max(1, req.box), boxUnits: req.box, resources: { ...req.named }, ramMb: req.ramMb, label,
    ...(req.gpuMemMb > 0 ? { gpuMemMb: req.gpuMemMb } : {}),
    ...(ctx.project ? { project: ctx.project } : {}), ...(ctx.session ? { session: ctx.session } : {}),
    ...(req.group ? { group: req.group } : {}),
    ...(exp ? { expCpu: exp.cpu, expRamMb: exp.ramMb } : {}),
    ...(exp?.durMs > 0 ? { expDurMs: exp.durMs } : {}),
  };
  // The graphics-card test: only for a request that names the gpu slot, and only where a card can be read (Windows with the helper,
  // or a reader the caller passes). Read and judged outside the admit lock, the last test before a start.
  req.selfCard = true; // evaluateFit leaves the card to this loop
  const gpuOn = (req.named.gpu ?? 0) >= 1 && (typeof opts.gpuRead === 'function' || (opts.gpuPlatform ?? process.platform) === 'win32');
  const gate = gpuOn ? makeCardGate({
    dir: ctx.dir, read: typeof opts.gpuRead === 'function' ? opts.gpuRead : () => gpuOnce(), cfg: opts.gpuCfg, memMb: req.gpuMemMb, log: ctx.log,
    own: typeof opts.gpuOwn === 'function' ? opts.gpuOwn : Array.isArray(opts.gpuOwn) ? opts.gpuOwn : (state) => ownProcessesOf(ctx, state),
    ...(opts.gpuReadLimitMs > 0 ? { limitMs: opts.gpuReadLimitMs } : {}),
  }) : null;
  let cardWrittenAt = -Infinity; let cardWrittenText = ''; let cardWrittenReal = false;
  const cardRefreshMs = markRefreshMs(ctx.pollMs);
  // One card test for this poll: the reason text while the job must wait for the card, else null. It keeps the ticket's mark
  // (cardWait: {at, text, real}) current from the last verdict: written when the text or its kind changes and at most every
  // cardRefreshMs otherwise (well inside the mark's lifetime, also with the slowest poll), and takes it off when the card is free.
  const cardStep = async (state, now) => {
    let v = { wait: false };
    try { v = await gate.test(state, now); } catch { v = { wait: false }; }
    try {
      if (v.wait) {
        ticket.cardWait = { at: now, text: v.text, real: v.real === true };
        if (v.text !== cardWrittenText || v.real !== cardWrittenReal || now - cardWrittenAt >= cardRefreshMs) {
          writeAtomic(ctx, ticketFile, ticket); cardWrittenAt = now; cardWrittenText = v.text; cardWrittenReal = v.real === true;
        }
      } else cardClear();
    } catch { /* the mark is best effort: the next poll writes it again */ }
    return v.wait ? { resource: 'gpu', kind: 'card', text: v.text } : null;
  };
  // Not this job's turn at the card (another queue job holds the gpu slot, or an older gpu job looks first): no reading, no mark.
  const cardClear = () => {
    gate?.clear?.();
    if (!ticket.cardWait) return;
    delete ticket.cardWait; cardWrittenText = ''; cardWrittenAt = -Infinity; cardWrittenReal = false;
    try { writeAtomic(ctx, ticketFile, ticket); } catch { /* the next poll tries again */ }
  };
  // The slot is held by another job (never a reading, never a mark), or a ticket ahead goes first. Past the longest wait the job is
  // about to start over capacity, so a ticket ahead no longer sends it away: it tests the card and keeps its mark steady.
  const slotHeld = (rs) => rs.some((r) => r.resource === 'gpu' && !r.kind);
  const notMyTurn = (rs, past) => slotHeld(rs) || (!past && rs.some((r) => r.order));
  let pastBound = false; // the last poll's wait was at the longest wait or beyond
  // Which resource blocked this request, and for how long: each poll interval is split over the resources
  // that blocked it at the start of the interval; the last interval is closed at the grant.
  const waitedBy = {}; const limited = new Set(); let prevBlockers = []; let lastAccrue = begin;
  const accrue = (to) => {
    const dt = to - lastAccrue; lastAccrue = to;
    if (dt > 0) for (const r of prevBlockers) waitedBy[r] = (waitedBy[r] ?? 0) + dt / prevBlockers.length;
  };
  let lastBlockedBy = []; // the latest blockers named by an evaluation (ticket ids ahead, else the biggest box holders)
  // Idempotent grant: once createLease has returned, this request owns that lease and never takes another. A transient
  // error after that point (before the ticket is dropped, or while the admit lock is released) is swallowed by the poll
  // guard and the next poll would otherwise grant again, leaving the first lease as an orphan that holds capacity until
  // the stale rules reclaim it. Returning the lease we already hold is cheaper and safer than a second grant or a
  // lookup in the ledger: the lease object (heartbeat, tracker) exists only here, and nothing is written twice.
  let granted = null;
  const grant = (units, s, extra = {}, mark = {}) => {
    const alive = req.bindPid > 0 && ctx.isAlive(req.bindPid);
    if (req.bindPid > 0 && !alive) ctx.log(`resource-queue: the bound pid ${req.bindPid} is not running any more; the lease belongs to this process instead.`);
    const held = heldAtGrant(ctx, s);
    const harm = harmAtGrant(ctx, s);
    const lease = createLease(ctx, {
      kind: 'run', units, label, waitedMs: ctx.now() - begin, resources: req.named, ramMb: req.ramMb, gpuMemMb: req.gpuMemMb, tid: id,
      limits: opts.limits ?? null, monitored: Boolean(opts.monitored), group: req.group, bindPid: alive ? req.bindPid : 0, ...mark,
      ...(req.box > 0 && liveOn(ctx) ? { ukey: keys.exact, key2: keys.coarse, cls, expCpu: exp ? exp.cpu : null, expRamMb: exp ? exp.ramMb : 0, expDurMs: exp?.durMs ?? null } : {}),
    });
    granted = lease;
    accrue(ctx.now());
    recordGrant(ctx, lease, {
      label, box: units, named: req.named, ramMb: req.ramMb, waitedMs: ctx.now() - begin,
      waitedBy: Object.fromEntries(Object.entries(waitedBy).map(([k, v]) => [k, Math.round(v)])), limiting: [...limited], held, ...harm, expDurMs: req.expDurMs ?? 0, blockedBy: lastBlockedBy, ...extra,
    });
    return lease;
  };
  try {
    // A failed attempt may have created the file before it failed (write or close): drop it so the retry's 'wx' does not hit EEXIST.
    retryLedgerStep(ctx, () => {
      try { writeFileSync(ticketFile, JSON.stringify(ticket), { flag: 'wx' }); } catch (e) { tryUnlink(ticketFile); throw e; }
    });
  } catch (err) {
    dropTicket();
    return failOpen('ticket-create', err, err.retriedMs ?? 0);
  }
  const unregister = register(ctx, dropTicket);
  // A session's "hold --until" also covers the jobs it queues later: one read of one file, here, when the job queues (no read per poll).
  if (ctx.session && HOLD_SESSION_RE.test(ctx.session)) {
    try {
      const h = liveHold(ctx, holdFileOf(ctx.dir, ctx.session));
      if (h) putTicketSide(ctx, id, 'paused', { by: ctx.session, at: ctx.now(), until: h.until });
    } catch { /* best effort: the job queues unpaused */ }
  }
  let lastAnnounce = -Infinity; let lastPos = -1; let announced = false;
  // cloud_test_hint_min: one line per wait, once the queue has held this job that long (0 = off).
  const hintMs = Math.max(0, Number(opt('cloud_test_hint_min', 10)) || 0) * 60_000; let hinted = false;
  let excluded = 0; let lastTick = begin; let lastPolicy = false; // time held or passed over does not count toward the bounded wait
  let ctlCache = null; // the side files as the last poll saw them, written back with a ticket that has to be put back
  let cpuHoldSince = null; let lastCpuHoldRow = -Infinity; // the cpu-hold record: first in line and held by cores only
  let ledgerFailSince = null; // first poll in the current run of transient ledger errors
  let lastSig = null; let pollDelay = ctx.pollMs; // waiter back-off: the base at the head or after a change, twice it otherwise
  let lastPollStart = begin; // the gap between two polls: time the PC slept does not count as waiting
  let boundMarked = false; let boundText = ''; // the ticket says it is past the bound; why the bounded wait still holds it back (logged when it changes)
  let badSince = null; let badLogged = false; // first poll of the current run of unexpected errors; said once
  // An unexpected error in a poll. True: keep the place and poll on. False: this waiter runs unqueued now (err.retriedMs is set).
  const holdOnUnexpected = (err) => {
    const t = ctx.now();
    badSince ??= t;
    err.retriedMs = t - badSince;
    if (!folderWritable(ctx)) return false; // the folder itself cannot be written: as before, straight away
    if (!badLogged) {
      badLogged = true;
      ctx.log(`resource-queue: the queue could not be read (${err.code || err.message}); keeping this job's place and trying again. `
        + `If that lasts ${Math.round(UNEXPECTED_WAIT_MS / 60_000)} minutes, waiting jobs start without the queue one at a time, ${Math.round(FAIL_OPEN_GAP_MS / 1000)} s apart.`);
    }
    if (t - badSince < UNEXPECTED_WAIT_MS) return true;
    return claimFailOpenTurn(ctx) === 'wait';
  };
  try {
    for (;;) {
      const pollStartAt = ctx.now(); // counted from the start of every poll try, failed ones too
      const gap = pollStartAt - lastPollStart; lastPollStart = pollStartAt;
      const gapMax = Math.max(SLEEP_GAP_POLLS * ctx.pollMs, SLEEP_GAP_MIN_MS);
      if (!lastPolicy && gap > gapMax) excluded += gap - gapMax; // asleep, not waiting
      try { // per-poll guard (body not re-indented, to keep the diff small): a transient ledger error skips this poll and keeps the ticket
      // The sweep: every join and every poll evaluates the rules over every holder and ticket.
      let state = readState(ctx, { reclaim: true });
      for (const r of state.reclaimed) {
        if (!String(r.why).startsWith('rule ')) ctx.log(`resource-queue: cleared a stale ${r.type} (${r.why}); it belonged to pid ${r.pid} in ${r.worktree}`);
      }
      let pos = state.tickets.findIndex((q) => q.id === id);
      if (pos >= 0) ctlCache = ctlCacheOf(state.tickets[pos]);
      if (pos >= 0 && state.tickets[pos].cancel) throw cancelError(state.tickets[pos].cancel); // cancelled while it waited: nothing was granted
      if (pos < 0) { // reclaimed during a freeze: put it back, keeping its place (and its pause and order)
        const kept = ownStale(state, id); // a ticket the sweep kept for a control on it (frozen past the limit, wrapper alive)
        if (kept?.cancel) throw cancelError(kept.cancel);
        if (kept) ctlCache = ctlCacheOf(kept) ?? ctlCache;
        const restored = restoreCtl(ctx, id, ctlCache); // before the ticket, so no poller sees it unpaused
        if (kept) { try { writeAtomic(ctx, ticketFile, { ...ticket, heartbeatAt: ctx.now() }); } catch { /* raced */ } state = readState(ctx, { reclaim: false }); pos = state.tickets.findIndex((q) => q.id === id); }
        else
        try { writeFileSync(ticketFile, JSON.stringify({ ...ticket, heartbeatAt: ctx.now() }), { flag: 'wx' }); } catch { /* raced */ }
        if (restored) { state = readState(ctx, { reclaim: false }); pos = state.tickets.findIndex((q) => q.id === id); }
        if (pos < 0) pos = placeAmong(state.tickets, { ...ticket, ...(orderOf(ctlCache?.order) ?? {}) });
      } else if (ctx.now() - ticket.heartbeatAt > ctx.staleMs / 4) {
        ticket.heartbeatAt = ctx.now();
        writeAtomic(ctx, ticketFile, ticket);
      }
      const cachedLoad = req.box > 0 ? recentLoad(ctx) : null; // a request that cannot pass on the last sample skips the sample and the lock
      let sampleSeen = cachedLoad;
      const fit = cachedLoad ? evaluateFit(ctx, state, req, id, cachedLoad.external, cachedLoad) : evaluateFit(ctx, state, req, id, null);
      let reasons = fit.reasons; let policy = fit.policy; let blk = fit.blockedBy; let shownNow = fit.shown;
      // The card is the last test before a start: tested when nothing else keeps the job out, or while it already waits for the card.
      let cardDone = false;
      const addCard = (cr) => { reasons = [...reasons, cr]; shownNow = [...shownNow.filter((r) => !r.order), cr]; policy = true; };
      if (gate) {
        if (policy || notMyTurn(reasons, pastBound)) cardClear(); // the slot is its reason: no reading and no mark, its place stays
        else if (ticket.cardWait) {
          cardDone = true;
          const cr = await cardStep(state, ctx.now());
          if (cr) addCard(cr);
        }
      }
      if (!reasons.length) {
        const load = req.box > 0 ? measureLoad(ctx) : null;
        sampleSeen = load;
        const external = load ? load.external : 0;
        if (gate && !cardDone) { // the card is the last test: only when the rest (with the measured load) lets the job start
          const pre = evaluateFit(ctx, state, req, id, external, load);
          if (pre.reasons.length) { reasons = pre.reasons; shownNow = pre.shown; policy = pre.policy; blk = pre.blockedBy; if (pre.policy || notMyTurn(reasons, pastBound)) cardClear(); }
          else {
            cardDone = true;
            const cr = await cardStep(state, ctx.now());
            if (cr) addCard(cr);
          }
        }
      }
      if (!reasons.length) {
        const load = sampleSeen;
        const external = load ? load.external : 0;
        const got = withAdmit(ctx, () => {
          const s = readState(ctx, { reclaim: true });
          // The cancel is decided here, under the same lock the setter takes: either it is on the ticket now and nothing is granted,
          // or the grant below completes (lease, then ticket gone) before the setter looks, and the setter refuses.
          const mineNow = s.tickets.find((q) => q.id === id) ?? ownStale(s, id);
          if (mineNow?.cancel) return { cancelled: mineNow.cancel };
          const f = evaluateFit(ctx, s, req, id, external, load);
          if (!f.ok) return { reasons: f.reasons, shown: f.shown, policy: f.policy, blockedBy: f.blockedBy };
          const lease = grant(req.box, s, {
            backfilled: (f.passed ?? []).length > 0, backfillKind: f.backfillKind, shadowAt: f.shadowAt, agedHead: f.agedHead,
            ...(lastBlockedBy.length ? {} : { blockedBy: f.passed ?? [] }), // never blocked: the heads it went ahead of
          });
          dropTicket();
          for (const ps of f.passes ?? []) { // starvation bound: count this pass on every head we went ahead of
            if (ps.kind === 'safe-extra' || ps.kind === 'lane-room') continue; // provably does not move the head's start: it spends no cap
            const pf = join(ctx.dir, `ticket-${ps.id}.passed`);
            try {
              const cur = readPassed(pf);
              writeFileSync(pf, String(cur.count + 1)); // a bare integer, as 0.36.1 reads it
              // The overrun guard keeps the EARLIEST shadow time a head was passed under while it still waits.
              if (ps.kind !== 'room' && ps.shadowAt > 0) {
                const at = cur.shadowAt > 0 ? Math.min(cur.shadowAt, Math.round(ps.shadowAt)) : Math.round(ps.shadowAt);
                writeFileSync(shadowFileOf(pf), String(at));
              }
            } catch { /* best effort */ }
          }
          return { lease };
        });
        if (got.lease) {
          unregister();
          if (announced) ctx.log(`resource-queue: granted ${wantsText(req)} after ${Math.round((ctx.now() - begin) / 1000)} s.`);
          return got.lease;
        }
        if (got.cancelled) throw cancelError(got.cancelled);
        reasons = got.reasons; shownNow = got.shown; policy = got.policy; blk = got.blockedBy;
      }
      if (reasons.length) lastBlockedBy = blk ?? [];
      // Cpu-hold record: the first job in line, held by cores alone for over a minute: one row a minute from the sample this poll
      // already made (no new sampling).
      if (pos === 0 && reasons.length && reasons.every((r) => r.resource === 'cpu') && sampleSeen && Number.isFinite(sampleSeen.busy)) {
        const t = ctx.now();
        cpuHoldSince ??= t;
        if (t - cpuHoldSince > CPU_HOLD_AFTER_MS && t - lastCpuHoldRow >= CPU_HOLD_ROW_EVERY_MS) {
          lastCpuHoldRow = t;
          appendRotatingJsonl(join(ctx.dir, 'cpu-holds.jsonl'), {
            at: t, busy: Math.round(sampleSeen.busy * 10) / 10, outside: Math.round(num(sampleSeen.external) * 10) / 10,
            free: reasons[0].cpuFree ?? null, units: req.box, waitedMs: t - begin,
          });
        }
      } else cpuHoldSince = null;
      const tickAt = ctx.now();
      accrue(tickAt);
      prevBlockers = [...new Set(reasons.map((r) => r.resource).filter(Boolean))];
      for (const r of prevBlockers) limited.add(r);
      if (lastPolicy) excluded += tickAt - lastTick;
      lastTick = tickAt; lastPolicy = policy;
      const waited = tickAt - begin - excluded;
      pastBound = waited >= maxWait;
      // Held or passed over by a reservation: the wait is the policy's, not the queue's, so it neither
      // goes over budget nor times out here; a hold and a reservation both end by their own clock (4 h at most).
      let boundWait = '';
      if (gate && !policy && !cardDone && waited >= maxWait && !slotHeld(reasons)) { // about to start over capacity: the card decides first
        cardDone = true;
        const cr = await cardStep(state, ctx.now());
        if (cr) { addCard(cr); lastPolicy = true; }
      }
      if (!policy && waited >= maxWait) { // no unbounded wait: go on over budget, but never over an exclusive lane, and one job at a time
        if (!boundMarked) { // the others see on the ticket that this one is past the bound (the oldest of those goes first)
          ticket.boundAt = ctx.now();
          try { writeAtomic(ctx, ticketFile, ticket); boundMarked = true; } catch { /* the next poll tries again */ }
        }
        const nameOf = (x) => (x?.label ? `"${x.label}"` : 'another job');
        const over = withAdmit(ctx, () => {
          const s = readState(ctx, { reclaim: true });
          const mc = (s.tickets.find((q) => q.id === id) ?? ownStale(s, id))?.cancel;
          if (mc) return { cancelled: mc };
          if (s.stop) return { stopped: true }; // the bounded wait never starts a job while the operator has stopped new ones
          const held = namedHeld(s);
          const blocked = []; const overCap = [];
          for (const [name, u] of Object.entries(req.named)) {
            const cap = capacityOf(ctx.rules, ctx.env, name);
            if (u > cap - (held[name] ?? 0)) {
              if (cap <= 1) {
                const h = holdersOf(s, name)[0];
                blocked.push(`${name} (held by ${h ? who(h, ctx.now()) : 'another holder'})`);
              } else overCap.push(`${name} ${held[name] ?? 0}+${u}/${cap}`);
            }
          }
          if (blocked.length) return { blocked };
          // One at a time: the oldest waiter past the bound only (a paused or held one does not count), and only when no job that
          // was let go over capacity is still running, or the last such start is a full bound ago.
          // A waiter that could not start anyway (its exclusive lane is taken right now, or it is held or passed over) does not
          // go first: one overdue job waiting for a busy lane must not keep the younger overdue jobs waiting without end.
          const laneTaken = (q) => Object.entries(q.resources ?? {}).some(([name, u]) => {
            const cap = capacityOf(ctx.rules, ctx.env, name);
            return cap <= 1 && u > cap - (held[name] ?? 0);
          });
          const ahead = s.tickets.filter((q) => q.id !== id && num(q.boundAt) > 0 && !q.cancel && !passedOver(s, q, ctx.now()) && !laneTaken(q)
            && (num(q.createdAt) < begin || (num(q.createdAt) === begin && q.id < id))).sort((x, y) => num(x.createdAt) - num(y.createdAt));
          if (ahead.length) return { ahead: ahead[0] };
          const running = s.leases.filter((l) => num(l.overBound) > 0).sort((x, y) => num(y.overBound) - num(x.overBound));
          if (running.length && ctx.now() - num(running[0].overBound) < maxWait) return { running: running[0] };
          const l = grant(req.box, s, { overCapacity: true, overCap }, { overBound: true }); dropTicket();
          return { lease: l, overCap };
        });
        if (over.cancelled) throw cancelError(over.cancelled);
        if (over.lease) {
          unregister();
          ctx.log(`resource-queue: waited ${Math.round(waited / 1000)} s (${shownNow.map((r) => r.text).join('; ')}); `
            + `OVER-CAPACITY grant: running over budget${over.overCap.length ? ` and over the capacity of ${over.overCap.join(', ')}` : ''} `
            + `(CI_LOCAL_QUEUE_MAX_WAIT_MS=${ctx.queueMaxWaitMs}).`);
          return over.lease;
        }
        const bound = `${Math.round(maxWait / 1000)} s`;
        if (over.stopped) boundWait = '';
        else if (over.ahead) boundWait = `waiting past the ${bound} bound, but ${nameOf(over.ahead)} has waited longer and starts first; only one job at a time starts over capacity; `;
        else if (over.running) boundWait = `waiting past the ${bound} bound, but ${nameOf(over.running)} was started over capacity and is still running; the next one starts when it ends, or ${bound} after that start; `;
        else boundWait = `waiting past the ${bound} bound for exclusive ${over.blocked.join(', ')}; an exclusive lane is never granted over capacity; `;
      }
      if (!policy && waited >= ctx.timeoutMs) throw timeoutError();
      if (!boundWait) boundText = '';
      if (pos !== lastPos || ctx.now() - lastAnnounce >= ctx.announceMs || (boundWait && boundWait !== boundText)) {
        boundText = boundWait;
        lastPos = pos; lastAnnounce = ctx.now(); announced = true;
        // Alerts ride on this tick: one machine-wide check a minute, at most one bounded cpu sample, no process spawned.
        maybeAlerts(ctx, state, {
          withCpu: true,
          getLoad: () => {
            const l = cachedLoad ?? recentLoad(ctx) ?? measureLoad(ctx);
            return l && Number.isFinite(l.busy) ? { busy: l.busy, ageMs: Math.max(0, ctx.now() - (lastLoads.get(ctx)?.at ?? ctx.now())) } : null;
          },
        });
        ctx.log(`resource-queue: waiting, position ${pos + 1} of ${state.tickets.length || 1} (needs ${wantsText(req)}): ${boundWait}${shownNow.map((r) => r.text).join('; ')}`);
      }
      if (hintMs > 0 && !hinted && waited >= hintMs) {
        hinted = true; // decided once: no registry means no git call, now or on a later poll
        const hint = cloudQueueHint(ctx.worktree, waited);
        if (hint) ctx.log(hint);
      }
      ledgerFailSince = null; badSince = null; badLogged = false; // a good poll: all of the error handling starts over
      // The picture this poll saw: position, who holds and who waits, and which resources block. Volatile figures stay out.
      const sig = [pos, state.leases.map((l) => l.id).sort().join(','), state.tickets.map((q) => q.id).join(','),
        reasons.map((r) => `${r.resource ?? ''}:${r.kind ?? ''}`).join(',')].join('|');
      pollDelay = nextPollMs(ctx.pollMs, pos, sig, lastSig); lastSig = sig;
      } catch (err) {
        if (granted) { // the lease exists: hand it over, whatever came after it; never fall through to a second grant
          dropTicket(); unregister();
          if (announced) ctx.log(`resource-queue: granted ${wantsText(req)} after ${Math.round((ctx.now() - begin) / 1000)} s.`);
          return granted;
        }
        if (err.code !== 'EADMITLOST') { // a lost admit lock: nothing was created, the next poll takes a fresh turn
          if (err.code === 'EBUDGETTIMEOUT' || err.code === 'ECANCELLED') throw err;
          if (!isTransientFsError(err)) { // unexpected: keep polling while it lasts (see holdOnUnexpected), then one waiter at a time
            if (!holdOnUnexpected(err)) throw err;
          } else {
            ledgerFailSince ??= ctx.now();
            if (ctx.now() - ledgerFailSince >= ctx.ledgerRetryMs) { err.retriedMs = ctx.now() - ledgerFailSince; throw err; }
          }
        }
      }
      await ctx.delay(pollDelay);
    }
  } catch (err) {
    if (err.code === 'ECANCELLED') { // the record first: the finally below drops the ticket
      appendCancelRecord(ctx.dir, {
        id, kind: 'wait', startedAt: null, queuedAt: begin, label, at: ctx.now(), how: 'ended', spared: [], sparedMore: 0, left: [], leftMore: 0,
      });
    }
    if (err.code === 'EBUDGETTIMEOUT' || err.code === 'ECANCELLED') throw err; // a cancel never takes the way that runs the command
    return failOpen('poll', err, err.retriedMs ?? 0);
  } finally {
    dropTicket();
    unregister();
  }
}

/**
 * A live lease by id (the re-entrancy token): what it covers, or null. Reads only. Named resources also count the live
 * leases up its `parent` chain (a job never waits for a name one of its own outer leases holds; the larger count wins,
 * depth-capped like `ourCpu` so a cycle ends). Box units and RAM are the lease's own.
 */
export function inspectLease(id, opts = {}) {
  try {
    if (!/^[0-9a-f]{12}$/.test(String(id))) return null;
    const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
    const byId = new Map(readState(ctx, { reclaim: false }).leases.map((x) => [x.id, x]));
    const l = byId.get(id);
    if (!l) return null;
    const resources = { ...l.resources };
    for (let up = l.parent, n = 0; up && n < 4; n += 1) {
      const outer = byId.get(up);
      if (!outer) break;
      for (const [k, u] of Object.entries(outer.resources)) resources[k] = Math.max(resources[k] ?? 0, u);
      up = outer.parent;
    }
    // A bound lease lasts as long as its daemon. Its box and RAM cover another request only while the wrapper's own
    // command runs (no .done note, wrapper alive); after that it covers its named resources only.
    const commandEnded = l.boundPid > 0 && (existsSync(join(l.foreignDir || ctx.dir, `lease-${id}.done`)) || !(num(l.wrapperPid) > 0 && ctx.isAlive(num(l.wrapperPid))));
    return { id: l.id, pid: l.pid, box: commandEnded ? 0 : l.units, resources, ramMb: commandEnded ? 0 : l.ramMb, commandEnded };
  } catch { return null; }
}

// ---------------------------------------------------------------- resource status (schema v1)

// The CLI that releases a lease by hand (resource-queue.mjs release <lease-id>), named in every flag text.
const RELEASE_SCRIPT = fileURLToPath(new URL('./resource-queue.mjs', import.meta.url));

/** The lease's temp folder, from the wrapper's sidecar; null when it has none. */
function readTmpNote(dir, id) {
  try { return readFileSync(tmpNoteFile(dir, id), 'utf8').trim() || null; } catch { return null; }
}

/**
 * What was done about a lease that is over its declared size: "demoted (weight 1)", "capped at 3.1 cores", "demotion pending"
 * (the request is out, no answer yet), "not demoted: <reason>" (the answer was a refusal), or "flagged only" (rate control off,
 * or no job meter on this platform: no request was made). "" when it is not over.
 */
function rateActionText(ctx, m) {
  if (!m || m.over !== true) return '';
  const r = typeof m.rate === 'string' ? m.rate : '';
  if (/^weight\d$/.test(r)) return `demoted (weight ${r.slice(6)})`;
  const cap = /^cap:(\d+)$/.exec(r);
  if (cap) return `capped at ${Math.round((Number(cap[1]) / 10000) * Number(ctx.cores) * 10) / 10} cores`;
  if (typeof m.rateErr === 'string' && m.rateErr) return `not demoted: ${m.rateErr}`;
  if (m.ratePend === true) return 'demotion pending';
  return 'flagged only';
}

function holderOut(ctx, l, units, stale, now) {
  const hb = Math.max(num(l.heartbeatAt), num(l.hbSide), num(l.startedAt));
  return {
    id: l.id, tid: l.tid || '', kind: l.kind, pid: l.pid, alive: ctx.isAlive(l.pid), label: l.label || '',
    project: l.project || l.repo || '', repo: l.repo || '', worktree: l.worktree || '', session: l.session || '',
    units, ramMb: l.ramMb || 0, startedAt: num(l.startedAt) || null, heartbeatAt: hb || null,
    // Live capacity: declared size, what it is charged now, and what its tree measured (null: not tracked or no sample yet).
    declared: declaredOf(ctx, l), charged: charge(ctx, l),
    // Cores the lease's job uses above its declared size (0 below it, and while the measure is warming up or stale).
    overage: Math.round(overageOf(ctx, l) * 100) / 100,
    // Rate control (ADR 0015): flagged as over its declared size, and the action taken ("" when none).
    overDeclared: l.measure?.over === true, rateAction: rateActionText(ctx, l.measure),
    measured: l.measure ? { cpu: l.measure.cpu, ramMb: l.measure.ramMb, ...(l.measure.wsMb != null ? { wsMb: l.measure.wsMb } : {}), n: l.measure.n, ageMs: l.measure.ageMs, warm: l.measure.warm, fresh: l.measure.fresh, ...(l.measure.src ? { src: l.measure.src } : {}) } : null,
    expected: l.expCpu != null ? { cpu: l.expCpu, ramMb: l.expRamMb || 0 } : null,
    testWorkers: l.testWorkers ?? null,
    ageMs: Math.max(0, now - num(l.startedAt)), heartbeatAgeMs: Math.max(0, now - hb),
    lastActivityAt: l.act ? l.act.activeAt : null, idleMs: l.act ? (l.pausedNow ? 0 : Math.max(0, now - l.act.activeAt)) : null,
    stale: stale || null, group: l.group || '', bound: l.boundPid > 0, boundPid: l.boundPid > 0 ? l.boundPid : null,
    overTime: l.overTime ? { heldMs: l.overTime.heldMs, maxHoldMs: l.overTime.maxHoldMs, activity: l.overTime.activity, ...(l.overTime.limitSource ? { limitSource: l.overTime.limitSource, limitRuns: l.overTime.limitRuns } : {}), ...(l.overTime.sample ? { sampleAgeMs: l.overTime.sampleAgeMs, sample: l.overTime.sample } : {}) } : null,
    idleFlag: l.idleFlag ? { idleMs: l.idleFlag.idleMs, idleLimitMs: l.idleFlag.idleLimitMs, sampleAgeMs: l.idleFlag.sampleAgeMs ?? null, sample: l.idleFlag.sample ?? null } : null,
    hbStale: l.hbStale ? { heartbeatAgeMs: l.hbStale.heartbeatAgeMs, staleMs: l.hbStale.staleMs } : null,
    // Progress (cpu, io, spawn, probe): quietMs is the time since the last sign of work; stuck is set only when every signal is silent
    // for the rule's window AND the hold is past the expected one (never cpu alone). policy flag keeps the lease, release frees it.
    progress: l.progress ? { quietMs: l.progress.quietMs, quietLimitMs: l.progress.quietLimitMs, by: l.progress.by, signals: l.progress.signals, fresh: true, stuck: !!l.progress.stuck } : null,
    stuck: l.stuck ? { quietMs: l.stuck.quietMs, quietLimitMs: l.stuck.quietLimitMs, heldMs: l.stuck.heldMs, expectedHoldMs: l.stuck.expectedHoldMs, signals: l.stuck.signals, by: l.stuck.by, policy: stuckPolicy(ctx) } : null,
    ceilingMs: liveCeilingMs(ctx.rules) || null,
    tmp: readTmpNote(ctx.dir, l.id),
    // The graphics-card pause (lib/gpu-side.mjs): {phase, program, pausedMs, pausedSince, memMb}, null when the job has no side file.
    gpu: l.gpu ?? null,
    // What the job's wrapper says it can do (absent: no .ctl, a version that cannot be stopped or slowed down here).
    ...(l.ctlRun ? { control: { state: l.ctlRun.state, can: l.ctlRun.can, why: l.ctlRun.why, slow: l.ctlRun.slow, slowCores: l.ctlRun.slowCores, left: l.ctlRun.left, spared: l.ctlRun.spared, refusal: l.ctlRun.refusal ?? null } } : {}),
    foreign: !!l.foreign, releaseCommand: l.foreign ? null : `node "${RELEASE_SCRIPT}" release ${l.id}`,
  };
}

/**
 * The status object (schema in docs/resource-queue.md). Reads the ledger and the
 * clear log only: no cpu sample (unless opts.sample), no spawned process (unless
 * opts.strays). Cheap enough for a hook. Never throws: on failure it returns
 * { schemaVersion, ok: false, error, resources: [], queue: [], ... }.
 */
export function resourceStatus(opts = {}) {
  const generatedAt = Date.now();
  const base = { schema: 'resource-queue-status', schemaVersion: STATUS_SCHEMA_VERSION, ok: true, generatedAt };
  try {
    const ctx = makeCtx({ sampleMs: STATUS_SAMPLE_MS, ...opts, log: () => {}, registerExit: false });
    const state = readState(ctx, { reclaim: opts.sweep !== false, cheap: true }); // sweeps expired, dead and over-ceiling entries; no process-table call, no admit lock
    // The orphan pass takes a process snapshot (slow), so only a caller that asks (the status CLI) pays for it; hooks never do.
    if (opts.reap === true && opts.sweep !== false) reapOrphanPass(ctx, 'sweep'); // the pass ends with the thaw pass
    else if (opts.sweep !== false) thawLedger(ctx); // a plain status thaws too: the only wrapper may be the one that died. No admit lock here; no side file with entries means no process call
    const now = ctx.now();
    const t = totals(ctx, state);
    const held = namedHeld(state);
    const totalMb = Math.round(ctx.totalmem() / MB);
    let busyCores = null; let external = null; let loaded = null;
    const our = ourCpu(ctx, state);
    if (opts.sample === true) {
      try {
        busyCores = Number(ctx.sampler());
        if (Number.isFinite(busyCores)) {
          external = Math.max(0, Math.round(busyCores - t.held));
          loaded = busyCores > overloadThreshold(ctx);
        } else busyCores = null;
      } catch { busyCores = null; external = null; /* best effort */ }
    }
    const staleLeases = state.stale.filter((s) => s.type === 'lease');
    const names = new Set([...Object.keys(ctx.rules?.resources ?? {}).filter((n) => n !== BOX && ctx.rules.resources[n]?.capacity), ...Object.keys(held)]);
    for (const q of state.tickets) for (const n of Object.keys(q.resources ?? {})) names.add(n);
    for (const l of staleLeases) for (const n of Object.keys(l.resources ?? {})) names.add(n);
    const boxHolders = [
      ...state.leases.filter((l) => l.units > 0).map((l) => holderOut(ctx, l, l.units + l.heavy * l.heavyCost, null, now)),
      ...state.legacy.map((l) => ({
        id: `legacy-${l.pid}`, kind: 'legacy', pid: l.pid, alive: true, label: 'old run lock', project: '', repo: '', worktree: l.worktree,
        session: '', units: ctx.legacyUnits, ramMb: 0, startedAt: l.startedAt || null, heartbeatAt: null,
        ageMs: Math.max(0, now - num(l.startedAt)), heartbeatAgeMs: null, lastActivityAt: null, idleMs: null, stale: null, gpu: null,
      })),
      ...staleLeases.filter((l) => l.units > 0).map((l) => holderOut(ctx, l, l.units, l.stale, now)),
    ];
    const resources = [{
      name: BOX, capacity: ctx.budget, held: t.held, free: Math.max(0, ctx.budget - t.held), holders: boxHolders,
    }];
    for (const name of [...names].sort()) {
      const cap = capacityOf(ctx.rules, ctx.env, name);
      resources.push({
        name, capacity: cap, held: held[name] ?? 0, free: Math.max(0, cap - (held[name] ?? 0)),
        holders: [
          ...state.leases.filter((l) => l.resources?.[name] > 0).map((l) => holderOut(ctx, l, l.resources[name], null, now)),
          ...staleLeases.filter((l) => l.resources?.[name] > 0).map((l) => holderOut(ctx, l, l.resources[name], l.stale, now)),
        ],
      });
    }
    const queue = state.tickets.map((q, i) => {
      const req = {
        box: q.kind === 'run' ? q.boxUnits : 1, named: q.resources ?? {}, ramMb: q.ramMb || 0, group: q.group || '',
        expCpu: q.expCpu ?? null, expRamMb: q.expRamMb || 0,
      };
      const fit = evaluateFit(ctx, state, req, q.id, external, busyCores === null ? null : { busy: busyCores, external });
      const hb = Math.max(num(q.heartbeatAt), num(q.createdAt));
      return {
        position: i + 1, id: q.id, kind: q.kind, pid: q.pid, alive: ctx.isAlive(q.pid), label: q.label || '',
        project: q.project || q.repo || '', repo: q.repo || '', worktree: q.worktree || '', session: q.session || '',
        wants: { ...(req.box ? { [BOX]: q.kind === 'run' ? q.boxUnits : q.desired } : {}), ...req.named },
        ramMb: req.ramMb, createdAt: num(q.createdAt) || null, heartbeatAt: hb || null,
        waitedMs: Math.max(0, now - num(q.createdAt)), blockedBy: [...new Set(fit.shown.map((r) => r.resource))],
        blockedReason: fit.shown.map((r) => r.text).join('; '),
        ...(fit.shown.some((r) => r.resource === 'cpu') ? { cpuFree: fit.shown.find((r) => r.resource === 'cpu').cpuFree } : {}),
        ...(fit.shown.some((r) => r.behindId) ? { behind: state.tickets.findIndex((x) => x.id === fit.shown.find((r) => r.behindId).behindId) + 1 || null } : {}),
        group: q.group || '', paused: Boolean(q.paused), pausedBy: q.pausedBy || '', pausedUntil: q.pausedUntil ?? null,
        ctl: q.ctl ? CTL_VERSION : 0, sortAt: q.sortAt > 0 ? q.sortAt : null, front: Boolean(q.front),
        passedOver: fit.policy,
      };
    });
    // Open alerts: evaluated here at most once a minute machine-wide (a frozen or dead poller cannot report itself); never samples
    // cpu (a fresh shared sample, or the status sample when asked for, gives the outside figure), never spawns.
    // alerts:false (or sweep:false) only reads what is open, writes nothing.
    let alerts;
    if (opts.alerts !== false && opts.sweep !== false) {
      const load = busyCores !== null ? { busy: busyCores, ageMs: 0 } : freshCpuSample(ctx, now);
      const whyById = Object.fromEntries(queue.filter((q) => q.blockedReason).map((q) => [q.id, q.blockedReason]));
      alerts = maybeAlerts(ctx, state, { withCpu: load !== null, getLoad: () => load, whyById });
    }
    alerts = (alerts ?? openAlerts(readAlertsState(ctx.dir, now), now)).map((a) => ({ ...a, ageMs: Math.max(0, now - a.since) }));
    const reservations = state.reservations.map((r) => ({
      id: r.id, resource: r.resource, forGroup: r.forGroup, owner: { pid: r.owner.pid, session: r.owner.session },
      ownerAlive: r.owner.pid > 0 ? ctx.isAlive(r.owner.pid) : null, createdAt: r.createdAt, expiresAt: r.endsAt,
      remainingMs: Math.max(0, r.endsAt - now), reason: r.reason,
    }));
    const legacyLocks = (ctx.rules?.legacyLocks ?? []).filter((l) => l?.resource && l.dir).map((l) => {
      let present = false;
      try { present = statSync(l.dir).isDirectory(); } catch { /* absent */ }
      return { resource: l.resource, dir: l.dir, present };
    });
    // Active holds ("hold --until"): one line each. An expired file is removed by a status that sweeps.
    const holds = [];
    try {
      for (const name of readdirSync(ctx.dir)) {
        const hm = /^hold-([A-Za-z0-9_-]{1,80})\.json$/.exec(name);
        if (!hm) continue;
        const h = opts.sweep === false ? (() => { const d = readHoldPeek(ctx, join(ctx.dir, name)); return d; })() : liveHold(ctx, join(ctx.dir, name));
        if (h) holds.push({ session: hm[1], at: h.at, until: h.until, remainingMs: Math.max(0, h.until - now) });
      }
    } catch { /* no ledger folder */ }
    let strays = null;
    if (opts.strays === true) {
      const heldNames = new Set([...Object.keys(held), ...(t.held > 0 ? [BOX] : [])]);
      strays = scanStrays(ctx.rules, heldNames);
    }
    return {
      ...base, dir: ctx.dir,
      machine: {
        cores: ctx.cores, totalRamMb: totalMb, freeRamMb: Math.round(ctx.freemem() / MB), ramReserveMb: ramReserveMb(ctx.rules, totalMb),
        busyCores: busyCores === null ? null : Math.round(busyCores * 10) / 10,
        // externalCores: busy minus what admission charges (what it counts, before the headroom). It includes our own
        // overage. outsideCores: busy minus what our jobs use, the load that is really not ours (null: not sampled).
        externalCores: external, loaded,
        oursCores: Math.round(our.ours * 10) / 10, chargedCores: Math.round(our.charged * 10) / 10, overageCores: Math.round(our.overage * 10) / 10,
        outsideCores: busyCores === null ? null : Math.round(Math.max(0, busyCores - our.ours) * 10) / 10,
        liveCapacity: liveOn(ctx),
      },
      resources, queue, alerts, reservations, holds, recentClears: recentClears(ctx.dir, { now }), cancels: recentCancels(ctx.dir, { now }), legacyLocks, strays,
      foreign: foreignSummary(state), stop: state.stop ? {
        at: state.stop.at, until: state.stop.until,
        // waiting jobs the stop may not hold: no marker (a wrapper from an older version; a current full run and a current run obey it) and either a full run or a request for named slots only (the box reservation covers the rest)
        notCovered: state.tickets.filter((q) => !q.rules && (q.kind !== 'run' || !usesBox(q))).length,
      } : null,
    };
  } catch (err) {
    return {
      ...base, ok: false, error: String(err && err.message || err), dir: null, machine: null,
      resources: [], queue: [], alerts: [], reservations: [], holds: [], recentClears: [], cancels: [], legacyLocks: [], strays: null,
      foreign: { count: 0, dirs: [] }, stop: null,
    };
  }
}

// Live leases that sit in an older or other ledger (the old %LOCALAPPDATA%\ci-budget, MSIX private copies): {count, dirs}.
function foreignSummary(state) {
  const byDir = {};
  for (const l of state.leases) if (l.foreign) byDir[l.foreignDir] = (byDir[l.foreignDir] ?? 0) + 1;
  return { count: Object.values(byDir).reduce((a, b) => a + b, 0), dirs: Object.entries(byDir).map(([dir, count]) => ({ dir, count })) };
}

/**
 * The grants summary (read-only): grant rows of the last `hours` (default 24) from grants.jsonl, summarised
 * (count, median and p90 wait, share of wait time per limiting resource). Never throws.
 */
export function grantsSummary(opts = {}) {
  try {
    const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
    const hours = Number.isFinite(Number(opts.hours)) && Number(opts.hours) > 0 ? Number(opts.hours) : 24;
    const rows = readGrants(ctx.dir, { sinceMs: hours * 3600_000, now: ctx.now() });
    return { ok: true, dir: ctx.dir, hours, ...summarizeGrants(rows) };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
}

export function formatGrantsSummary(g) {
  if (!g.ok) return `resource queue: grants unavailable (${g.error})`;
  if (!g.count) return `Grants in the last ${g.hours} h: none (ledger ${g.dir})`;
  const lines = [`Grants in the last ${g.hours} h (ledger ${g.dir}): ${g.count}, ${g.waited} waited; wait median ${dur(g.medianWaitMs)}, p90 ${dur(g.p90WaitMs)}, max ${dur(g.maxWaitMs)}, total ${dur(g.totalWaitMs)}`];
  lines.push(`  backfilled ${g.backfilled}, over capacity ${g.overCapacity}`);
  if (!g.limiting.length) lines.push('  no grant waited on a resource');
  for (const r of g.limiting) lines.push(`  limiting ${r.resource.padEnd(12)} ${String(Math.round(r.share * 100)).padStart(3)}% of wait time (${dur(r.waitMs)}, ${r.grants} grant${r.grants === 1 ? '' : 's'})`);
  return lines.join('\n');
}

/** The text form of resourceStatus() (what `status` prints without --json). */
export function formatResourceStatus(st) {
  if (!st.ok) return `resource queue: status unavailable, the ledger cannot be read (${st.error}). Jobs still run: a ledger that stays unreadable sends them on without the queue.`;
  const lines = [];
  const m = st.machine;
  lines.push(`Resource queue (ledger ${st.dir})`);
  if (st.foreign?.count > 0) {
    lines.push(`  WARNING: split ledger: ${st.foreign.count} live lease${st.foreign.count === 1 ? '' : 's'} in another ledger (${st.foreign.dirs.map((d) => `${d.dir}: ${d.count}`).join('; ')}); counted toward capacity, read only. Older versions still write there.`);
  }
  lines.push(`  machine: ${m.cores} cores, RAM ${m.freeRamMb} MB free of ${m.totalRamMb} (reserve ${m.ramReserveMb} MB)`
    + (m.busyCores === null ? '' : m.oursCores > 0
      // Our jobs run: split the busy cores so a lease's overage is not read as outside load. Admission still counts busy minus charged.
      ? `, cpu busy ${m.busyCores} cores: ours ${m.oursCores} (charged ${m.chargedCores}${m.overageCores > 0 ? `, overage ${m.overageCores}` : ''}), outside ~${m.outsideCores}`
        + `${m.externalCores !== null && m.externalCores !== Math.round(m.outsideCores) ? `; admission counts ~${m.externalCores} (busy minus charged)` : ''}${m.loaded ? ', LOADED' : ''}`
      : `, cpu busy ${m.busyCores} cores, outside load ~${m.externalCores}${m.loaded ? ', LOADED' : ''}`));
  for (const r of st.resources) {
    lines.push('');
    lines.push(`${r.name}: ${r.held}/${r.capacity} held, ${r.free} free`);
    if (!r.holders.length) lines.push('  free');
    for (const h of r.holders) {
      const flags = [h.gpu?.phase === 'paused' ? pausedText(h.gpu, st.generatedAt) : '', h.bound ? 'BOUND to this pid' : '', h.group ? `group ${h.group}` : '', h.stale ? `STALE (${h.stale})` : '', h.kind !== 'legacy' && !h.alive ? 'PID DEAD' : '',
        h.stuck ? `STUCK (no progress ${dur(h.stuck.quietMs)} on ${(h.stuck.signals || []).filter((x) => x !== 'spawn').join(', ')}: held ${dur(h.stuck.heldMs)} > expected ${dur(h.stuck.expectedHoldMs)}; policy ${h.stuck.policy}: ${h.stuck.policy === 'release' ? 'released at the next sweep' : 'kept'})` : '',
        h.overTime && !h.stuck ? `OVER TIME (${dur(h.overTime.heldMs)} > ${dur(h.overTime.maxHoldMs)} limit${h.overTime.limitSource ? ` from ${h.overTime.limitRuns} runs` : ''}, ${h.overTime.activity}: kept, not released)` : '',
        h.idleFlag && !h.stuck ? (h.progress && h.progress.quietMs < h.idleFlag.idleLimitMs
          ? `quiet cpu but io active (last progress ${dur(h.progress.quietMs)} ago on ${h.progress.by || 'a signal'}; holder alive: kept)`
          : `IDLE? (quiet ${dur(h.idleFlag.idleMs)} > ${dur(h.idleFlag.idleLimitMs)}, holder alive: kept, not released)`) : '',
        h.hbStale ? `HEARTBEAT STALE (no beat for ${dur(h.hbStale.heartbeatAgeMs)} > ${dur(h.hbStale.staleMs)}, pid verified alive: kept, not released)` : '',
        h.stuck || h.overTime || h.idleFlag || h.hbStale
          ? `[flagged live holder: ${h.stuck?.policy === 'release' ? 'released at the next sweep (stuck), or when it exits' : `released by the sweep at ${h.ceilingMs ? `${dur(h.ceilingMs)} held` : 'no ceiling (never)'}, or when it exits`}; release by hand: ${h.releaseCommand}]` : ''].filter(Boolean).join(' ');
      const liveTxt = h.measured || (h.charged != null && h.charged !== h.declared)
        ? `  declared ${h.declared} / charged ${h.charged}${h.measured ? ` / measured ${h.measured.cpu} cpu ${h.measured.ramMb} MB${ramDiffers(h.measured.ramMb, h.measured.wsMb) ? ` committed (working set ${h.measured.wsMb} MB)` : ''}${h.measured.warm && h.measured.fresh ? '' : ' (warming up or stale: charged as declared)'}${h.measured.src ? ` [${h.measured.src}]` : ''}${h.overage > 0 ? ` OVER +${h.overage}${h.rateAction ? `, ${h.rateAction}` : ''}` : ''}` : ' (expected from history)'}` : '';
      lines.push(`  ${h.kind.padEnd(8)} pid ${String(h.pid).padEnd(7)} ${h.units}u${liveTxt}  age ${dur(h.ageMs)}  heartbeat ${h.heartbeatAgeMs === null ? 'n/a' : `${dur(h.heartbeatAgeMs)} ago`}`
        + `${h.idleMs !== null ? `  idle ${dur(h.idleMs)}` : ''}  ${h.project || ''} ${h.worktree}${h.label ? `  [${h.label}]` : ''}${h.session ? `  session ${h.session.slice(0, 8)}` : ''}${h.tmp ? `  tmp ${h.tmp}` : ''}${flags ? `  ${flags}` : ''}`);
    }
  }
  if (!st.alerts?.length) {
    lines.push('');
    lines.push('Alerts: none open');
  } else {
    lines.push('');
    lines.push(`Alerts (${st.alerts.length} open):`);
    for (const a of st.alerts) lines.push(`  ${a.kind} ${minText(a.ageMs ?? 0)} (since ${new Date(a.since).toISOString().slice(11, 16)} UTC): ${a.summary}`);
  }
  if (st.reservations?.length) {
    lines.push('');
    lines.push(`Reservations (${st.reservations.length}):`);
    for (const r of st.reservations) {
      lines.push(`  ${r.resource} for group "${r.forGroup}", ${dur(r.remainingMs)} left${r.reason ? `  (${r.reason})` : ''}`
        + `  owner pid ${r.owner.pid || 'n/a'}${r.owner.session ? ` session ${r.owner.session.slice(0, 8)}` : ''}`);
    }
  }
  for (const h of st.holds ?? []) {
    lines.push(`Hold: session ${h.session.slice(0, 8)} holds the jobs it queues until ${new Date(h.until).toISOString().slice(11, 16)} UTC (resume lifts it)`);
  }
  lines.push('');
  lines.push(`Queue (${st.queue.length}):`);
  if (!st.queue.length) lines.push('  empty');
  for (const q of st.queue) {
    lines.push(`  #${q.position} pid ${String(q.pid).padEnd(7)} wants ${Object.entries(q.wants).map(([n, u]) => `${n}:${u}`).join(' ')}  waiting ${dur(q.waitedMs)}`
      + `  ${q.project || ''} ${q.worktree}${q.label ? `  [${q.label}]` : ''}${q.group ? `  group ${q.group}` : ''}${q.paused ? (q.pausedBy === OPERATOR ? '  PAUSED (paused by you)' : '  PAUSED') : ''}${q.front ? '  at the front (moved by you)' : q.sortAt ? '  (moved by you)' : ''}`
      + `${q.blockedBy.length ? `  blocked on ${q.blockedBy.map((r) => (r === 'queue' ? `behind ${q.behind ?? '?'})` : r === 'cpu' && q.cpuFree != null ? `cpu (${q.cpuFree} free)` : r)).join(', ')}` : ''}${q.alive ? '' : '  PID DEAD'}`);
    if (q.blockedReason) lines.push(`       why: ${q.blockedReason}`);
  }
  if (st.recentClears.length) {
    lines.push('');
    lines.push(`Recent clears (${st.recentClears.length}):`);
    for (const c of st.recentClears.slice(0, 10)) lines.push(`  ${new Date(c.at).toISOString()} ${c.rule} ${c.type} pid ${c.pid} ${c.label ? `[${c.label}] ` : ''}${c.worktree || ''}`);
  }
  if (st.strays && st.strays.length) {
    lines.push('');
    lines.push(`Leftover processes holding no lease (reported, never touched; ${st.strays.length}):`);
    for (const s of st.strays) lines.push(`  pid ${s.pid} ${s.name}${s.orphan ? ' (orphan)' : ''} - ${s.why}`);
  }
  for (const l of st.legacyLocks) if (l.present) lines.push(`\nOld lock held: ${l.resource} at ${l.dir}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- reservations and hold

/**
 * Step aside for a named group on one resource. opts: resource, forGroup, until (epoch ms,
 * required), reason, ownerPid (default CLAUDE_PID, else 0 = no owner check), ownerSession
 * (default CLAUDE_CODE_SESSION_ID), plus the makeCtx option keys. The end is clamped to 4 h from now.
 * Returns {ok, reservation, clamped} or {ok: false, error}. Replaces an earlier reservation of the
 * same group on the same resource. Never blocks anyone but the waiters outside `forGroup`, for this
 * resource only, until the end, the owner's pid is gone, or anyone runs unreserve.
 */
export function reserveResource(opts = {}) {
  const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
  const resource = String(opts.resource ?? '');
  const forGroup = String(opts.forGroup ?? '');
  if (!(resource === BOX || NAME_RE.test(resource))) return { ok: false, error: `bad resource "${resource}"` };
  if (!NAME_RE.test(forGroup)) return { ok: false, error: `bad group "${forGroup}" (names are letters, digits, . _ -)` };
  const until = Number(opts.until);
  if (!Number.isFinite(until)) return { ok: false, error: 'an expiry is required (--until)' };
  const now = ctx.now();
  if (until <= now) return { ok: false, error: 'the expiry is already in the past' };
  const endsAt = Math.min(until, now + MAX_RESERVATION_MS);
  const ownerPid = Math.max(0, Math.trunc(num(opts.ownerPid ?? ctx.env.CLAUDE_PID)));
  const rec = {
    id: newId(), resource, forGroup, owner: { pid: ownerPid, session: String(opts.ownerSession ?? ctx.session ?? '') },
    createdAt: now, expiresAt: endsAt, reason: String(opts.reason ?? '').slice(0, 200),
  };
  try {
    mkdirSync(ctx.dir, { recursive: true });
    for (const old of readState(ctx, { reclaim: false }).reservations) {
      if (old.resource === resource && old.forGroup === forGroup) dropFile(old.file, activeFile(ctx.dir, old.id));
    }
    writeAtomic(ctx, join(ctx.dir, `reservation-${rec.id}.json`), rec);
  } catch (err) {
    return { ok: false, error: `the ledger is not writable (${err.code || err.message})` };
  }
  return { ok: true, reservation: { ...rec, endsAt }, clamped: until > endsAt };
}

/**
 * Release one lease by hand: the way out for a flagged live holder (OVER TIME, IDLE?, HEARTBEAT
 * STALE) that is hung, before the ceiling releases it. `id` is the lease id, or a unique prefix of
 * at least 4 characters. Writes the tombstone (so the owner's heartbeat does not put it back), drops
 * the files and logs a clear by "manual". Never signals or kills the process.
 * Returns { ok: true, released: {id, pid, label, project, wasAlive} } or { ok: false, error }.
 */
export function releaseLease(opts = {}) {
  const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
  const id = String(opts.id ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{4,12}$/.test(id)) return { ok: false, error: `bad lease id "${opts.id ?? ''}" (the hex id from status, at least 4 characters)` };
  let st;
  try { st = readState(ctx, { reclaim: false }); } catch (e) { return { ok: false, error: `ledger unreadable (${e.message})` }; }
  const hits = [...st.leases.filter((l) => !l.foreign), ...st.stale.filter((s) => s.type === 'lease')].filter((l) => l.id.startsWith(id));
  const uniq = [...new Map(hits.map((l) => [l.id, l])).values()];
  if (!uniq.length) return { ok: false, error: `no lease with id ${id} (see status)` };
  if (uniq.length > 1) return { ok: false, error: `id ${id} matches ${uniq.length} leases (${uniq.map((l) => l.id).join(', ')}); give more characters` };
  const e = uniq[0];
  const wasAlive = ctx.isAlive(e.pid) || (e.boundPid > 0 && ctx.isAlive(e.boundPid));
  writeTombstone(ctx, e.id, e.pid);
  const won = dropLeaseFiles(ctx.dir, e.id, ctx.now());
  if (won) noteClear(ctx, e, 'lease', 'manual', {
    by: 'manual', session: ctx.session || null, byPid: num(ctx.env.CLAUDE_PID) || null, wasAlive,
    heldMs: Math.max(0, ctx.now() - num(e.startedAt)), pid: e.pid,
  });
  return { ok: true, released: { id: e.id, pid: e.pid, label: e.label, project: e.project || e.repo, wasAlive } };
}

/** Remove reservations on `resource` (all of them, or only `forGroup`'s). Anyone may; each is logged. */
export function unreserveResource(opts = {}) {
  const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
  const removed = []; const kept = [];
  try {
    for (const r of readState(ctx, { reclaim: false }).reservations) {
      if (r.resource !== opts.resource || (opts.forGroup && r.forGroup !== opts.forGroup)) continue;
      if (r.forGroup === OPERATOR_STOP_GROUP) { kept.push({ id: r.id, resource: r.resource, forGroup: r.forGroup }); continue; } // the operator's: only the queue app lifts it
      dropFile(r.file, activeFile(ctx.dir, r.id));
      noteReservationClear(ctx, r, 'unreserved', { session: ctx.session, pid: num(ctx.env.CLAUDE_PID) });
      removed.push({ id: r.id, resource: r.resource, forGroup: r.forGroup });
    }
  } catch { /* nothing to remove */ }
  return { ok: true, removed, kept };
}

/**
 * Pause the caller's own queued entries (matched by session): each keeps its place but is
 * passed over until resume or the end of the hold (default and cap 4 h). Nobody else's entries change.
 */
export function holdMine(opts = {}) {
  const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
  if (!ctx.session) return { ok: false, error: 'no session id (CLAUDE_CODE_SESSION_ID is not set), so there is nothing to match "mine" against' };
  const now = ctx.now();
  const until = Math.min(Number.isFinite(Number(opts.until)) && Number(opts.until) > now ? Number(opts.until) : now + MAX_PAUSE_MS, now + MAX_PAUSE_MS);
  const ids = []; const skipped = [];
  // Only an end time the caller gave covers later jobs; without one a hold is what it always was.
  const untilGiven = Number.isFinite(Number(opts.until)) && Number(opts.until) > now;
  let covers = false;
  try {
    if (untilGiven && HOLD_SESSION_RE.test(ctx.session)) { writeAtomic(ctx, holdFileOf(ctx.dir, ctx.session), { by: ctx.session, at: now, until }); covers = true; }
    for (const t of readState(ctx, { reclaim: false }).tickets) {
      if (t.session !== ctx.session) continue;
      if (t.paused && t.pausedBy === OPERATOR) { skipped.push(t.id); continue; } // paused by the operator: a session's hold leaves it as it is
      writeAtomic(ctx, t.pausedFile, { by: ctx.session, at: now, until });
      ids.push(t.id);
    }
  } catch (err) {
    return { ok: false, error: `the ledger is not writable (${err.code || err.message})` };
  }
  return { ok: true, ids, until, skipped, covers };
}

/** Undo holdMine for the caller's session. */
export function resumeMine(opts = {}) {
  const ctx = makeCtx({ ...opts, log: () => {}, registerExit: false });
  if (!ctx.session) return { ok: false, error: 'no session id (CLAUDE_CODE_SESSION_ID is not set)' };
  const ids = []; const skipped = [];
  let lifted = false;
  try {
    if (HOLD_SESSION_RE.test(ctx.session)) { const hf = holdFileOf(ctx.dir, ctx.session); lifted = existsSync(hf); tryUnlink(hf); }
    for (const t of readState(ctx, { reclaim: false }).tickets) {
      if (t.session !== ctx.session || !t.paused) continue;
      if (t.pausedBy === OPERATOR) { skipped.push(t.id); continue; } // the operator paused it: only the queue app resumes it
      tryUnlink(t.pausedFile);
      ids.push(t.id);
    }
  } catch { /* nothing to resume */ }
  return { ok: true, ids, skipped, lifted };
}

// ---------------------------------------------------------------- queue controls (written by the queue app)

const PLAIN_ID_RE = /^[0-9a-f]{12}$/;
// A ledger argument is the folder, or an object of makeCtx options (a ctx's own opts, with seams). Never throws.
function ctlCtx(ledger) {
  const o = typeof ledger === 'string' ? { dir: ledger } : { ...(ledger ?? {}) };
  const ctx = makeCtx({ ...o, log: () => {}, registerExit: false });
  ctx.lockWaitMs = Number(o.lockWaitMs) > 0 ? Number(o.lockWaitMs) : SETTER_LOCK_WAIT_MS;
  ctx.afterCtlWrite = typeof o.afterCtlWrite === 'function' ? o.afterCtlWrite : null; // test seam: a freeze between the write and the check
  return ctx;
}
// A setter is called by the app's server, which must not freeze: it waits for the admit lock this long (real time), then says busy.
const SETTER_LOCK_WAIT_MS = 3000;
function setterAdmit(ctx, fn) {
  ctx.lockDeadline = Date.now() + ctx.lockWaitMs;
  try { return withAdmit(ctx, fn); } finally { ctx.lockDeadline = 0; }
}
// A full run's wrapper (acquireFull) obeys the stop and passes paused tickets over, but never reads .paused, .order or .cancel for itself.
const FULL_RUN_TEXT = "A full test run can't be paused or cancelled here.";
const FULL_MOVE_TEXT = "A full test run can't be moved here.";
const BUSY = { ok: false, error: 'The queue is busy. Try again.', code: 'busy' };
// Checks shared by the setters: a plain id, and a ticket that exists (a side file for a missing ticket would be an orphan).
function ctlTicket(ctx, id) {
  if (typeof id !== 'string' || !PLAIN_ID_RE.test(id)) return { error: `bad ticket id "${String(id).slice(0, 40)}" (the 12-character hex id from status)`, code: 'bad-id' };
  const d = readJson(join(ctx.dir, `ticket-${id}.json`));
  if (!d) return { error: `no ticket ${id} (it started, ended or was cancelled)`, code: 'no-ticket' };
  return { ticket: d };
}
// Every ticket file as it is on disk (live or stale): for a check that must not miss a job that is merely frozen.
function ticketsOnDisk(ctx) {
  const out = [];
  let names = [];
  try { names = readdirSync(ctx.dir); } catch { return out; }
  for (const n of names) {
    const m = /^ticket-([0-9a-f]+)\.json$/.exec(n);
    const d = m ? readJson(join(ctx.dir, n)) : null;
    if (d) {
      const ord = d.kind === 'run' && num(d.ctl) >= CTL_VERSION ? orderOf(readJson(join(ctx.dir, `ticket-${m[1]}.order`))) : null;
      out.push({ id: m[1], createdAt: d.createdAt, sortKey: ord && ord.sortAt > 0 && !ord.front ? ord.sortAt : num(d.createdAt), ctl: d.ctl });
    } // ctl as written: a current full run carries it too
  }
  return out;
}
// Write the side file, then check the ticket is still there: a ticket that went in between must not leave its file behind.
function putTicketSide(ctx, id, ext, obj) {
  const file = join(ctx.dir, `ticket-${id}.${ext}`);
  writeAtomic(ctx, file, obj);
  if (!existsSync(join(ctx.dir, `ticket-${id}.json`))) { tryUnlink(file); return false; }
  return true;
}

/**
 * Pause a waiting job for the operator: ticket-<id>.paused {by: "operator", at, until}. Any ticket obeys it, also one from an
 * older version (no ctl). until (epoch ms, default and cap 4 h from now) is clamped like a session's hold. Replaces a session's
 * own hold on the ticket. Returns {ok: true, until} or {ok: false, error, code}; never throws.
 */
export function setTicketPause(ledger, id, opts = {}) {
  try {
    const ctx = ctlCtx(ledger);
    const c = ctlTicket(ctx, id);
    if (c.error) return { ok: false, error: c.error, code: c.code };
    if (c.ticket.kind === 'full') return { ok: false, error: FULL_RUN_TEXT, code: 'full-run' };
    const now = ctx.now();
    const want = Number(opts.until);
    const until = Math.min(Number.isFinite(want) && want > now ? want : now + MAX_PAUSE_MS, now + MAX_PAUSE_MS);
    if (!putTicketSide(ctx, id, 'paused', { by: OPERATOR, at: now, until })) return { ok: false, error: `no ticket ${id} (it started or ended)`, code: 'no-ticket' };
    return { ok: true, until };
  } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
}

/** Lift any pause on the ticket (the operator's or a session's). Returns {ok: true, cleared, by} ('' when there was none). */
export function clearTicketPause(ledger, id) {
  try {
    const ctx = ctlCtx(ledger);
    if (typeof id !== 'string' || !PLAIN_ID_RE.test(id)) return { ok: false, error: `bad ticket id "${String(id).slice(0, 40)}"`, code: 'bad-id' };
    const file = join(ctx.dir, `ticket-${id}.paused`);
    const cur = readJson(file);
    tryUnlink(file);
    return { ok: true, cleared: Boolean(cur), by: cur && typeof cur.by === 'string' ? cur.by : '' };
  } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
}

/**
 * Move a waiting job: ticket-<id>.order {at, sortAt, front}. opts.sortAt (a number: the new place in the order, between the
 * neighbours' keys; null removes it) and opts.front (true: before every ticket that is not at the front, counts as aged at once);
 * a key left out keeps its current value. Neither set removes the file. Refuses a ticket without ctl (its runner cannot read the
 * file): {ok: false, code: 'no-ctl'}. The app is the only writer of this file. Returns {ok: true, sortAt, front}; never throws.
 */
export function setTicketOrder(ledger, id, opts = {}) {
  try {
    const ctx = ctlCtx(ledger);
    const c = ctlTicket(ctx, id);
    if (c.error) return { ok: false, error: c.error, code: c.code };
    if (c.ticket.kind === 'full') return { ok: false, error: FULL_MOVE_TEXT, code: 'full-run' };
    if (num(c.ticket.ctl) < CTL_VERSION || c.ticket.kind !== 'run') return { ok: false, error: `ticket ${id} belongs to a runner from an older version and cannot be moved`, code: 'no-ctl' };
    const cur = orderOf(readJson(join(ctx.dir, `ticket-${id}.order`))) ?? { sortAt: 0, front: false };
    let sortAt = cur.sortAt; let front = cur.front;
    if (opts.sortAt !== undefined) {
      if (opts.sortAt === null) sortAt = 0;
      else if (Number.isFinite(Number(opts.sortAt)) && Number(opts.sortAt) > 0) sortAt = Number(opts.sortAt);
      else return { ok: false, error: 'sortAt must be a positive number or null', code: 'bad-order' };
    }
    if (opts.front !== undefined) front = opts.front === true;
    // A place in the future would sort the job behind every job that queues after it, and the checks below could not see those.
    // "Last of the line" is asked as the last key plus a gap, which can land after now: the place is then now itself, which is still
    // behind every key there is (no key is in the future), and a job that queues later sorts after it. Anything further out is refused.
    const nowMs = ctx.now();
    if (sortAt > nowMs) {
      const top = ticketsOnDisk(ctx).filter((t) => t.id !== id).reduce((m, t) => Math.max(m, num(t.sortKey)), 0);
      if (top > 0 && top < nowMs && sortAt - top <= LAST_PLACE_GAP_MS) sortAt = nowMs;
      else return { ok: false, error: 'sortAt is in the future', code: 'bad-order' };
    }
    // Two jobs must never wait for each other. A runner from before the controls sorts by createdAt alone, a new one by the place.
    // A job placed behind such a job that queued later than it would wait for that job (new view) while that job waits for it (old
    // view). A job at the front waits for nobody, so only a place counts.
    if (sortAt > 0 && !front) {
      const mine = num(c.ticket.createdAt);
      for (const t of ticketsOnDisk(ctx)) {
        if (t.id === id || num(t.ctl) >= CTL_VERSION) continue;
        if (num(t.createdAt) > mine && num(t.createdAt) < sortAt) {
          return { ok: false, error: `it cannot go behind job ${t.id}, which an older version queued`, code: 'old-neighbour', neighbour: t.id };
        }
      }
    }
    const file = join(ctx.dir, `ticket-${id}.order`);
    if (!sortAt && !front) { tryUnlink(file); return { ok: true, sortAt: null, front: false }; }
    if (!putTicketSide(ctx, id, 'order', { at: ctx.now(), sortAt: sortAt || null, front })) return { ok: false, error: `no ticket ${id} (it started or ended)`, code: 'no-ticket' };
    return { ok: true, sortAt: sortAt || null, front };
  } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
}

/**
 * Cancel a waiting job: ticket-<id>.cancel {at, by: "operator"}. The job's own wrapper reads it at its next poll and, once more,
 * under the admit lock right before the grant, and ends with exit code 79 without running the command. The setter takes the same
 * admit lock, so it and the grant never overlap: either the file is on the ticket before the grant (nothing starts, nothing is
 * left behind) or the lease is already there (or the ticket gone) and it refuses with code 'started' and writes nothing.
 * Refusals: bad-id, no-ticket, no-ctl (older runner or a full run: it cannot read the file), started, busy (the lock could not be
 * taken), io. Returns {ok: true} or {ok: false, error, code}; never throws.
 */
export function setTicketCancel(ledger, id) {
  try {
    const ctx = ctlCtx(ledger);
    if (typeof id !== 'string' || !PLAIN_ID_RE.test(id)) return { ok: false, error: `bad ticket id "${String(id).slice(0, 40)}" (the 12-character hex id from status)`, code: 'bad-id' };
    let out;
    try {
      out = setterAdmit(ctx, () => {
        const c = ctlTicket(ctx, id);
        if (c.error) {
          const started = readState(ctx, { reclaim: false }).leases.some((l) => l.tid === id);
          return started ? { ok: false, error: `job ${id} started already; it cannot be cancelled now`, code: 'started' } : { ok: false, error: c.error, code: c.code };
        }
        if (c.ticket.kind === 'full') return { ok: false, error: FULL_RUN_TEXT, code: 'full-run' };
        if (num(c.ticket.ctl) < CTL_VERSION || c.ticket.kind !== 'run') return { ok: false, error: `ticket ${id} belongs to a runner from an older version and cannot be cancelled`, code: 'no-ctl' };
        if (readState(ctx, { reclaim: false }).leases.some((l) => l.tid === id)) return { ok: false, error: `job ${id} started already; it cannot be cancelled now`, code: 'started' };
        const file = join(ctx.dir, `ticket-${id}.cancel`);
        writeAtomic(ctx, file, { at: ctx.now(), by: OPERATOR });
        if (ctx.afterCtlWrite) { const f = ctx.afterCtlWrite; ctx.afterCtlWrite = null; f(); }
        // This setter may have frozen after the check: the lock may be another's now and the job started. Only a cancel written
        // under a lock still ours, on a ticket still there, is an ok; otherwise take it back.
        if (!admitStillOurs(ctx)) { tryUnlink(file); throw admitLostError(); }
        if (!existsSync(join(ctx.dir, `ticket-${id}.json`))) { tryUnlink(file); return { ok: false, error: `job ${id} started already; it cannot be cancelled now`, code: 'started' }; }
        return { ok: true };
      });
    } catch (err) {
      if (err.code === 'EADMITLOST' || err.code === 'EADMITBUSY') return BUSY;
      return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' };
    }
    return out;
  } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
}

// ---- running jobs: cancel and slow down. The app writes lease-<id>.cancel and lease-<id>.slow ({at, by: "operator"}); the job's
// own wrapper (the only writer of lease-<id>.ctl) reads them, answers in .ctl and does the work. No admit lock: no grant is involved.
const NO_CTL_TEXT = "This job was started by a version that can't be stopped or slowed down here.";
const leaseEnded = (id) => ({ ok: false, error: `job ${id} has ended already`, code: 'ended' });
function leaseSetter(ledger, id, startedAt, what, action) {
  try {
    const ctx = ctlCtx(ledger);
    if (typeof id !== 'string' || !PLAIN_ID_RE.test(id)) return { ok: false, error: `bad lease id "${String(id).slice(0, 40)}" (the 12-character hex id from status)`, code: 'bad-id' };
    if (startedAt == null) return { ok: false, error: 'the request does not say which run of the job it is for (startedAt)', code: 'bad-start' };
    const leaseFile = join(ctx.dir, `lease-${id}.json`);
    const file = join(ctx.dir, `lease-${id}.${what === 'cancel' ? 'cancel' : 'slow'}`);
    const lease = readJson(leaseFile);
    if (!lease || typeof lease !== 'object') { tryUnlink(file); return leaseEnded(id); }
    // The page names the run it showed by its start time: another run with the same id cannot be mistaken for it.
    if (startedAt != null && num(lease.startedAt) !== num(startedAt)) return leaseEnded(id);
    if (action === 'clear') {
      tryUnlink(file);
      return existsSync(leaseFile) ? { ok: true } : leaseEnded(id);
    }
    const ctl = ctlRunOf(readJson(join(ctx.dir, `lease-${id}.ctl`)));
    if (!ctl) return { ok: false, error: NO_CTL_TEXT, code: 'no-ctl' };
    if (!ctl.can[what]) return { ok: false, error: ctl.why[what] || `The job's wrapper says it cannot be ${what === 'cancel' ? 'stopped' : 'slowed down'}.`, code: 'not-possible' };
    if (what === 'cancel' && (ctl.state === 'cancelling' || (existsSync(file) && ctl.state !== 'refused'))) return { ok: true, already: true }; // a second request would only be a new `at` to answer; after a refusal it is a new request
    try { writeAtomic(ctx, file, { at: ctx.now(), by: OPERATOR }); } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
    if (ctx.afterCtlWrite) { const f = ctx.afterCtlWrite; ctx.afterCtlWrite = null; f(); } // test seam: the job ends between the write and the look
    // The job may have ended between the look and the write: a file for a lease that is gone would be an orphan.
    if (!existsSync(leaseFile)) { tryUnlink(file); return leaseEnded(id); }
    return { ok: true };
  } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
}

/** Cancel a running job: lease-<id>.cancel. Codes: bad-id, bad-start, ended, no-ctl, not-possible, io. {ok: true} (also {already: true}) or {ok: false, error, code}; never throws. */
export function setLeaseCancel(ledger, id, { startedAt } = {}) { return leaseSetter(ledger, id, startedAt, 'cancel', 'set'); }
/** Slow a running job down: lease-<id>.slow. Same codes and answers as setLeaseCancel. */
export function setLeaseSlow(ledger, id, { startedAt } = {}) { return leaseSetter(ledger, id, startedAt, 'slow', 'set'); }
/** Back to normal speed: removes lease-<id>.slow. Codes: bad-id, bad-start, ended, io; it needs neither a .ctl nor a wrapper that can slow. */
export function clearLeaseSlow(ledger, id, { startedAt } = {}) { return leaseSetter(ledger, id, startedAt, 'slow', 'clear'); }

/**
 * Stop new jobs: operator-stop.json {at, until} (until: epoch ms, default and cap 4 h) plus, for runners from older versions that do
 * not read it, a reservation for the whole box (forGroup "operator-stop") which they obey. Running jobs go on; waiting jobs show
 * "Stopped by you until ...". Returns {ok: true, until} or {ok: false, error, code: 'io'}; never throws.
 */
export function setOperatorStop(ledger, opts = {}) {
  try {
    const ctx = ctlCtx(ledger);
    const now = ctx.now();
    const want = Number(opts.until);
    const until = Math.min(Number.isFinite(want) && want > now ? want : now + MAX_PAUSE_MS, now + MAX_PAUSE_MS);
    mkdirSync(ctx.dir, { recursive: true });
    const base = typeof ledger === 'string' ? { dir: ledger } : { ...(ledger ?? {}) };
    writeAtomic(ctx, join(ctx.dir, 'operator-stop.json'), { at: now, until });
    const r = reserveResource({ ...base, resource: BOX, forGroup: OPERATOR_STOP_GROUP, until, reason: 'stopped by the operator', ownerPid: 0 });
    if (!r.ok) { tryUnlink(join(ctx.dir, 'operator-stop.json')); return { ok: false, error: r.error, code: 'io' }; }
    // Older runners lapse a reservation after 20 idle minutes; marking it matched until the stop ends keeps it for the whole stop.
    writeLastMatch(ctx, r.reservation.id, Math.min(until, r.reservation.endsAt));
    return { ok: true, until };
  } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
}

/** Allow new jobs again: removes operator-stop.json and the box reservation beside it. Returns {ok: true, cleared}; never throws. */
export function clearOperatorStop(ledger) {
  try {
    const ctx = ctlCtx(ledger);
    const file = join(ctx.dir, 'operator-stop.json');
    let had = existsSync(file);
    // The reservation goes first, so older runners are never held by a stop file that is already gone, then the stop file.
    for (const r of readState(ctx, { reclaim: false }).reservations) {
      if (r.forGroup === OPERATOR_STOP_GROUP) { dropFile(r.file, activeFile(ctx.dir, r.id)); had = true; }
    }
    tryUnlink(file);
    return { ok: true, cleared: had };
  } catch (err) { return { ok: false, error: `the ledger is not writable (${err.code || err.message})`, code: 'io' }; }
}

/** Apply the sweep rules to the ledger now (what every acquire does). Returns the cleared entries. */
export function sweepLedger(opts = {}) {
  const ctx = makeCtx({ ...opts, registerExit: false });
  const reclaimed = readState(ctx, { reclaim: true }).reclaimed;
  reapOrphanPass(ctx, 'sweep');
  return reclaimed;
}

// ---------------------------------------------------------------- CLI

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'status' || rest.some((a) => !['--json', '--no-sample'].includes(a))) {
    console.error('usage: node plugins/agent-companion/scripts/ci-budget.mjs status [--json] [--no-sample]');
    return 2;
  }
  const st = status({ sample: !rest.includes('--no-sample') });
  console.log(rest.includes('--json') ? JSON.stringify(st, null, 2) : formatStatus(st));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
