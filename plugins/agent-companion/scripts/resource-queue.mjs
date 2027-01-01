#!/usr/bin/env node
// resource-queue.mjs: the cross-project resource queue CLI.
//
//   node <plugin>/scripts/resource-queue.mjs run --resource box:8 [--resource app-e2e[:N]]
//        [--class <id>] [--ram 4G] [--label <text>] [--max-wait <seconds>] [--shell bash] -- <cmd...>
//        (--shell bash: one argument, a bash command line run byte for byte by bash;
//         --shell powershell: the PowerShell command line is read from the AC_RQ_COMMAND environment variable,
//         no `--` needed, and run by pwsh or powershell.exe: the PowerShell tool's resource gate uses it)
//   node <plugin>/scripts/resource-queue.mjs status [--json] [--resource <name>] [--sample] [--strays]
//   node <plugin>/scripts/resource-queue.mjs sweep
//   node <plugin>/scripts/resource-queue.mjs release <lease-id>
//   node <plugin>/scripts/resource-queue.mjs install-launcher
//
// `run` waits in FIFO order until every resource it asks for is free at once,
// takes them all in one lease, runs the command below normal priority, keeps the
// lease alive while it runs and releases it when the command exits (or on a
// signal; a crash is reclaimed by the stale rules). Its exit code is the
// command's. The queue itself never makes a command fail: waits are bounded and a
// broken ledger runs the command unqueued.
//
// The ledger and rules live in scripts/ci-budget.mjs; this file is the process
// side. Spec: docs/resource-queue.md. `resourceStatus` is re-exported for hooks.

import { spawn } from 'node:child_process';
import {
  existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, statSync, unlinkSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { constants as osConstants, cpus } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  acquireResources, inspectLease, resourceStatus, formatResourceStatus, grantsSummary, formatGrantsSummary, sweepLedger, lowerOwnPriority, releaseAll, holdLeases, REENTRY_ENV, BOX_ENV, reapSettings, makeTickSchedule, reapPlan, defaultReapTable,
  appendCancelRecord, capNames, budgetDir,
  reserveResource, unreserveResource, holdMine, resumeMine, releaseLease, setTicketPause, clearTicketPause, setTicketOrder, setTicketCancel, setOperatorStop, clearOperatorStop,
} from './ci-budget.mjs';
import {
  BOX, NAME_RE, loadRules, shippedRules, classOf, ruleOf, limitsFor, parseRam, slowCapOf, sampleTree, claudeHome, processTable, listeningPorts, msysLinks,
} from './lib/resource-rules.mjs';
import { startHelper, sharedSnapshot, makeJobMeter, nativeFallbackReason, endProcessesOnce } from './lib/win-proc.mjs';
import { askGpu } from './lib/gpu-ask.mjs';
import { startGpuWire } from './lib/gpu-wire.mjs';
import { createRunControl, cancelMessage, ctlFile, CONTROL_SIDE_EXTS, CANCEL_WAIT_MAX_MS, isNameableSpared } from './lib/run-control.mjs';
import { collectJobsReport, formatJobs, JOB_ROWS_DEFAULT } from './lib/lease-jobs.mjs';
import { readTree } from './lib/reaper.mjs';
import { opt } from '../hooks/lib/context.mjs';
import {
  leaseTmpSettings, prepareLeaseTmp, applyLeaseTmpEnv, leaseProcsAlive, removeLeaseTmp, sweepStaleLeaseTmp, tmpNoteFile,
} from './lib/lease-tmp.mjs';

import { holdDenyMessage } from '../hooks/lib/release-watch-state.mjs';
import {
  pushDecision, classifyCommand, withTestConcurrency, withTestConcurrencyArgv, withVitestWorkers, withVitestWorkersArgv, nodeTestFileCount, NODE_TEST_MANY,
} from '../hooks/lib/resource-gate.mjs';
import { pushLightCommand } from './lib/push-approval-cmd.mjs';
import { APPROVED_CLASS, lightPushDir } from '../hooks/lib/push-approval.mjs';
import { testWorkers, testWorkersRule, testWorkersInputs, inheritedWorkers, TEST_WORKERS_ENV } from './lib/test-workers.mjs';

// Commands that may start test workers: a test runner by name, a test script (test, e2e, ci or ci:<name>; `npm ci` is an
// install and does not match), or a test class (the push gate's hook runs lint, vitest and e2e).
const TEST_RUN_WORDS = /\b(?:vitest|playwright|jest)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|e2e)\b|\b(?:npm|pnpm|bun)\s+run\s+ci(?![\w-])|\byarn\s+(?:run\s+)?ci(?![\w-])/i;
function runsTests(cls, cmd) {
  return ['vitest-full', 'vitest-dir', 'e2e', 'e2e-spec', 'push-gate', 'push-light', 'test-suite'].includes(String(cls ?? '')) || TEST_RUN_WORDS.test((cmd ?? []).join(' '));
}

export { resourceStatus, formatResourceStatus, acquireResources, reserveResource, unreserveResource, holdMine, resumeMine, releaseLease, setTicketPause, clearTicketPause, setTicketOrder, setTicketCancel, setOperatorStop, clearOperatorStop };

const SELF = fileURLToPath(import.meta.url);
const USAGE = [
  'usage: resource-queue.mjs run [--resource box:N (default box:1)] [--resource <name>[:N]] [--class <id>] [--ram 4G] [--gpu-mem 9G] [--no-gpu] [--label <text>] [--max-wait <s> (0: no wait, start at once, over capacity if blocked; a job waiting for a one-at-a-time slot such as app-e2e, or for the graphics card, still waits)] [--group <name>] [--bind-pid <pid>] [--shell bash|powershell] [--check-push] -- <cmd...>',
  '       resource-queue.mjs run --resource <name> --bind-pid <pid>          (hold for a running daemon, no command)',
  '       resource-queue.mjs reserve <resource> --for <group> --until <30m|2h|14:30|ISO> [--reason <text>]    (at most 4 h)',
  '       resource-queue.mjs unreserve <resource> [--for <group>]',
  '       resource-queue.mjs hold [--until <time>]    pause my own queued entries (keep their place); with --until also the jobs this session queues until then (not jobs without a session id)',
  '       resource-queue.mjs resume                   lift my holds (not pauses set in the queue app), and the --until cover for later jobs',
  '       resource-queue.mjs status [--json] [--resource <name>] [--sample] [--strays]',
  '       resource-queue.mjs jobs [<lease-id>] [--json] [--no-sample] [--all]    what each live lease is running: its processes with cpu and memory (read only)',
  '       resource-queue.mjs grants [--hours N] [--json]    summary of the grants log: median and p90 wait, share of wait time per limiting resource',
  '       resource-queue.mjs release <lease-id>       release one lease by hand (a hung live holder); the process is not touched',
  '       resource-queue.mjs sweep',
  '       resource-queue.mjs reap --dry-run [--json]    show which leftover processes of finished leases would be stopped (stops nothing, writes nothing)',
  '       resource-queue.mjs push-light <repo folder> <file> [<file>...] | --list | --remove <repo folder>    approve a repository\'s pre-push hook as light (no end-to-end slot) while those files stay as read',
  '       resource-queue.mjs app [--no-open] [--open]    open the live queue page in its own window (read only; it closes itself after the window does; --no-open prints the address instead, which is also the default when an agent session started it; --open forces the window)',
  '       resource-queue.mjs install-launcher',
].join('\n');

// ---------------------------------------------------------------- request

/** "box:8" -> {name: 'box', units: 8}; "app-e2e" -> {name, units: 1}. Throws a usage error. */
export function parseResourceArg(text) {
  const m = /^([^:]+)(?::(\d+))?$/.exec(String(text));
  if (!m || (m[1] !== BOX && !NAME_RE.test(m[1]))) throw new Error(`bad --resource "${text}" (want name or name:N; names are letters, digits, . _ -)`);
  const units = m[2] === undefined ? 1 : Number(m[2]);
  if (!Number.isInteger(units) || units < 1) throw new Error(`bad --resource "${text}": N must be at least 1`);
  return { name: m[1], units };
}

/**
 * "--until" text to epoch ms, or null. Accepts 90s / 30m / 2h / 1h30m (from now), HH:MM (the next
 * such local time), an ISO date-time, or epoch ms. The 4 h cap is applied by reserveResource.
 */
export function parseUntil(text, now = Date.now()) {
  const t = String(text ?? '').trim();
  let m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(t);
  if (m && t) return now + (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000;
  m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (m) {
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (/^\d{12,}$/.test(t)) return Number(t);
  const p = Date.parse(t);
  return Number.isFinite(p) && /\d{4}-\d{2}-\d{2}/.test(t) ? p : null;
}

const cwdHash =(cwd) => createHash('sha1').update(resolve(cwd)).digest('hex').slice(0, 8);

/**
 * Turn flags into a request: a class supplies defaults, explicit --resource and
 * --ram take precedence over them. Returns { box, resources, ramMb, limits, class, monitored, probe }.
 */
export function buildRequest({ resources = [], ram = null, cls = null }, rules, { cwd = process.cwd() } = {}) {
  let box = 0; const named = {}; let ramMb = 0; let limits = {}; let probe = {};
  let klass = null;
  if (cls) {
    klass = classOf(rules, cls);
    if (!klass) throw new Error(`unknown --class "${cls}" (known: ${(rules.classes ?? []).map((c) => c.id).join(', ') || 'none'})`);
    box = Math.max(0, Math.trunc(klass.box ?? 0));
    for (const [n, u] of Object.entries(klass.resources ?? {})) named[n.split('{cwd}').join(cwdHash(cwd))] = Math.max(1, Math.trunc(u) || 1);
    ramMb = Math.max(0, Math.trunc(klass.ramMb ?? 0));
    limits = Object.fromEntries(['maxHoldMs', 'idleMs', 'minHoldMs'].filter((k) => Number.isFinite(klass[k])).map((k) => [k, klass[k]]));
    probe = { ports: klass.ports ?? [], busyChildren: klass.busyChildren ?? [] };
  }
  const seenBox = resources.find((r) => r.name === BOX);
  if (seenBox) box = seenBox.units;
  for (const r of resources) if (r.name !== BOX) named[r.name] = r.units;
  if (ram !== null) ramMb = ram;
  if (!box && !Object.keys(named).length) box = 1; // nothing given: one unit of the box, the one invocation workers keep guessing
  const idle = ruleOf(rules, 'idle');
  const lim = limitsFor(rules, { kind: 'run', units: box, resources: named, limits });
  const monitored = Boolean(idle && idle.enabled !== false && (idle.appliesTo ?? ['run']).includes('run') && lim.idleMs);
  const reapTree = klass ? klass.reapTree !== false : true; // per class: reapTree: false opts out of tree tracking
  return { box, resources: named, ramMb, limits, class: cls, monitored, probe, reapTree };
}

/** Subtract what an ancestor lease already holds (re-entrancy). Returns the remainder or null when all is covered. */
export function subtractHeld(req, held) {
  const rest = { ...req, resources: { ...req.resources } };
  if (held.box >= rest.box) rest.box = 0;
  for (const [n, u] of Object.entries(held.resources ?? {})) if (rest.resources[n] !== undefined && u >= rest.resources[n]) delete rest.resources[n];
  if (held.ramMb >= rest.ramMb) rest.ramMb = 0;
  // A bound lease whose command has ended reserves no RAM for anyone else, so uncovered RAM alone still queues.
  return rest.box === 0 && !Object.keys(rest.resources).length && !(held.commandEnded && rest.ramMb > 0) ? null : rest;
}

// ---------------------------------------------------------------- command execution

const SHELL_META = /[\s|&;<>()$`"'\\*?{}[\]~#!]/;

function isFile(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}

function findOnPath(name, env) {
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  const dirs = String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const hasExt = extname(name) !== '';
  for (const d of dirs) {
    for (const x of hasExt ? [''] : exts) {
      const f = join(d, name + x);
      if (existsSync(f)) return f;
    }
  }
  return null;
}

/** A shell for a single command string: sh on POSIX; Git's bash or sh on Windows; else cmd.exe. */
function shellFor(env) {
  if (process.platform !== 'win32') return { file: '/bin/sh', args: ['-c'] };
  const git = env.CLAUDE_CODE_GIT_BASH_PATH;
  if (git && existsSync(git)) return { file: git, args: ['-c'] };
  const sh = findOnPath('sh', env) || findOnPath('bash', env);
  if (sh) return { file: sh, args: ['-c'] };
  return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c'], verbatim: true };
}

/**
 * The bash for `run --shell bash`, or null. Never the System32 / WindowsApps bash (WSL).
 * On Windows, Git's bin\bash.exe is a launcher that puts /mingw64/bin and /usr/bin in
 * front of PATH; its usr\bin\bash.exe sibling keeps PATH as the caller had it, so it
 * is preferred (the command must see the PATH order its own shell had).
 */
export function bashFor(env = process.env, exists = existsSync) {
  if (process.platform !== 'win32') {
    const onPath = findOnPath('bash', env);
    if (onPath) return onPath;
    return exists('/bin/bash') ? '/bin/bash' : null;
  }
  const wsl = (p) => /\\(?:system32|sysnative|windowsapps)\\/i.test(String(p).replace(/\//g, '\\'));
  const cands = [];
  if (env.CLAUDE_CODE_GIT_BASH_PATH) cands.push(env.CLAUDE_CODE_GIT_BASH_PATH);
  const git = findOnPath('git', env);
  if (git) {
    let d = dirname(git);
    for (let up = 0; up < 3 && d !== dirname(d); up += 1) {
      cands.push(join(d, 'bin', 'bash.exe'));
      d = dirname(d);
    }
  }
  const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  cands.push(join(pf, 'Git', 'bin', 'bash.exe'));
  for (const c of cands) {
    if (!c || wsl(c) || !exists(c)) continue;
    const plain = join(dirname(c), '..', 'usr', 'bin', 'bash.exe');
    if (/[\\/]bin[\\/]bash\.exe$/i.test(c) && !/[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(c) && exists(plain)) return resolve(plain);
    return c;
  }
  return null;
}

/**
 * The PowerShell for `run --shell powershell`, or null: pwsh when on PATH (a superset of what the
 * PowerShell tool's commands use, with `&&`), else Windows PowerShell.
 */
export function powershellFor(env = process.env) {
  const pwsh = findOnPath('pwsh', env);
  if (pwsh) return pwsh;
  if (process.platform !== 'win32') return null;
  return findOnPath('powershell', env) || join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Runs the command line from the environment variable and keeps a native program's exit code (-Command alone
// reports only success or failure of the last statement).
export const POWERSHELL_WRAPPER = '$global:LASTEXITCODE = 0; Invoke-Expression $env:AC_RQ_COMMAND; if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 } else { exit 0 }';

/** The env variable `run --shell bash|powershell` passes the command line in. */
export const SHELL_COMMAND_ENV = 'AC_RQ_COMMAND';

const cmdQuote = (a) => (a === '' || /[\s"&|<>^()%!]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);

/**
 * How to start `argv`. One argument holding shell syntax (a pipe, `&&`, quotes) is
 * a command line for a shell; several arguments are an exact argv (no shell, so
 * quoting survives). On Windows a bare name is resolved through PATH/PATHEXT, and
 * a .cmd or .bat (npm, npx) goes through cmd.exe, which node cannot start directly.
 */
export function planCommand(argv, env = process.env) {
  // A lone argument that names a file (a program path with a space or, on Windows,
  // backslashes) is a program, not a command line: a shell would eat its backslashes.
  if (argv.length === 1 && SHELL_META.test(argv[0]) && !isFile(argv[0])) {
    const sh = shellFor(env);
    return { file: sh.file, args: [...sh.args, argv[0]], verbatim: Boolean(sh.verbatim), mode: 'shell' };
  }
  let [file, ...args] = argv;
  if (process.platform === 'win32') {
    const found = isAbsolute(file) || /[\\/]/.test(file) ? (existsSync(file) ? file : findOnPath(file, env)) : findOnPath(file, env);
    if (found) file = found;
    if (/\.(cmd|bat)$/i.test(file)) {
      return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${[file, ...args].map(cmdQuote).join(' ')}"`], verbatim: true, mode: 'cmd' };
    }
  }
  return { file, args, verbatim: false, mode: 'argv' };
}

const signalNumber = (sig) => osConstants.signals[sig] ?? 0;

// ---------------------------------------------------------------- run

function defaultLabel(cmd, shell = '') {
  // A suite named file by file reads as the whole run, not as its first file.
  const words = shell ? String(cmd[0] ?? '').trim().split(/\s+/) : cmd;
  const files = nodeTestFileCount(words);
  if (files >= NODE_TEST_MANY) return `node --test (${files} files)`;
  const toks = cmd.filter((t) => !t.startsWith('-')).slice(0, 2).map((t) => basename(t).slice(0, 40));
  return toks.join(' ') || 'command';
}

/**
 * Run a command under the queue. Returns its exit code. `io` carries test seams:
 * { env, err(line), acquire, spawn, probe, pollMs }.
 */
/**
 * True only when a push, started now from the directory and environment this process has, is light: the command is a form the gate
 * understands, and pushDecision (the same function the gate uses) answers push-light. Any doubt or error is false.
 */
export function pushStillLight(text, { env = process.env, cwd = process.cwd(), rules = {}, exists = existsSync, read = (f) => readFileSync(f, 'utf8'), decide = pushDecision } = {}) {
  try {
    const dir = lightPushDir(text, cwd, 'bash', env);
    if (!dir) return false;
    return decide({ cwd, env, exists, read }, rules, dir, { read })?.class === APPROVED_CLASS;
  } catch { return false; }
}

export const CANCEL_EXIT = 79;
function cancelExit(e, err) {
  err(`resource-queue: this job was cancelled by ${e.by}${e.at > 0 ? ` at ${new Date(e.at).toISOString()}` : ''} while it waited. The command was not run and nothing is held. Do not queue it again without asking.`);
  return CANCEL_EXIT;
}
// The job was cancelled while it ran (or right before its command started): the text of lib/run-control.mjs.
function cancelRunExit(at, err) {
  err(cancelMessage(at));
  return CANCEL_EXIT;
}

/**
 * The wait for a cancelled job's last process (the child is gone). A signal during it ends the wrapper at once, without
 * releasing anything: the ledger's rule for a dead wrapper then keeps the lease until the job's processes are gone or its limit
 * passes. Nothing cancelled: settled() resolves at once and no handler stays.
 */
export async function waitForControl(control, { proc = process, exit = (c) => process.exit(c), hold = holdLeases } = {}) {
  if (!control) return;
  control.childGone();
  const hs = [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]].map(([s, c]) => [s, () => exit(c)]);
  for (const [s, h] of hs) proc.on(s, h);
  hold(true); // the exit and signal hooks of the ledger must not release while we wait: the lease stays for the ledger's rule
  try { await control.settled(); } catch { /* settled never rejects */ } finally { hold(false); for (const [s, h] of hs) proc.off(s, h); }
}
/** One line for what a cancelled job still has after the wait hit its limit, or null when nothing is left. */
export function giveUpNote(left) {
  if (!Array.isArray(left) || !left.length) return null;
  const names = left.slice(0, 5).map((l) => `${l.name || 'process'} (pid ${l.pid})`).join(', ');
  return `resource-queue: the cancelled job still had ${left.length} process${left.length === 1 ? '' : 'es'} after ${CANCEL_WAIT_MAX_MS / 60_000} minutes that could not be ended: ${names}${left.length > 5 ? ', ...' : ''}. The lease is released; check them by hand.`;
}

/**
 * The job's CPU rate has two askers: the ledger's rate step (a job far over its size gets weight 1, or a cap) and the operator's
 * "slow down", a hard cap of `slowCap` (the helper's unit: percent x 100 of the whole machine). A weight only shares out time
 * when the machine is full, so it can't be the slow-down. One gate keeps the two apart. While slow is on, the tighter of slow's
 * cap and a cap the rate step wants holds; a weight from the rate step only waits. Slow off gives the job back what the rate step
 * wants now, or the neutral state. `getJob()` is the wrapper's job meter (makeJobMeter) or null. All functions resolve a value
 * ({ok, reason}) and never throw. `release()` is for the wrapper's end while the job's processes live on: both values go back to
 * normal. A wrapper that dies can't do it: the limit then stays on the job until its last process ends (with one core the job
 * still finishes, which is why this is a limit and not a pause).
 */
export function makeRateGate(getJob, { slowCap = 100 } = {}) {
  const st = { slow: false, wanted: null };
  const keyOf = (w) => (w ? (w.cap != null ? `cap:${w.cap}` : `weight:${w.weight}`) : 'none');
  const noJob = { ok: false, changed: false, reason: 'no job meter' };
  const set = async (want) => { const j = getJob(); if (!j?.on) return noJob; try { return (await j.setRate(want)) ?? noJob; } catch { return { ok: false, changed: false, reason: 'the rate request failed' }; } };
  const held = () => ({ cap: st.wanted?.cap != null ? Math.min(slowCap, st.wanted.cap) : slowCap }); // what holds while slow is on
  return {
    get slow() { return st.slow; },
    get wanted() { return st.wanted; },
    /** The ledger's `jobRate` seam. */
    async jobRate(want) {
      st.wanted = want ?? null;
      if (st.slow) return set(held()); // a weight waits; a cap tighter than slow's takes over
      return set(want);
    },
    /** Slow down (true) or back to normal speed (false). A refused change leaves the gate as it was; the control tries again. */
    async setSlow(on) {
      if (!getJob()?.on) return noJob;
      if (on) {
        st.slow = true;
        const r = await set(held());
        if (!r.ok) { st.slow = false; if (st.wanted != null) await set(st.wanted); }
        return r;
      }
      for (let i = 0; i < 3; i += 1) {
        const w = st.wanted;
        const r = await set(w);
        if (!r.ok) return r; // still slow: the control asks again at its next check
        if (keyOf(st.wanted) === keyOf(w)) { st.slow = false; return r; }
      }
      return { ok: false, changed: false, reason: 'the wanted rate kept changing' };
    },
    /** The wrapper ends: slow off and the rate step's wish forgotten, so the job's neutral state comes back. */
    async release() {
      st.slow = false; st.wanted = null;
      return set(null);
    },
  };
}

export async function runUnderQueue({
  request: requestIn, label, cmd, maxWaitSeconds = null, group = '', bindPid = 0, shell = '', checkPush = false, pushGateRequest = null, gpuKey = requestIn?.gpuKey ?? null, gpuMemMb = requestIn?.gpuMemMb ?? 0,
}, io = {}) {
  let request = requestIn; // gpuKey: the job's key in the ledger of card use, kept for whoever notes the measured memory when the job ends
  const env = io.env ?? process.env;
  const err = io.err ?? ((l) => process.stderr.write(`${l}\n`));
  const spawnFn = io.spawn ?? spawn;
  // Post-release hold: no new admissions (a lease already granted keeps running and releases normally).
  const held = holdDenyMessage('a new queue admission');
  if (held) { err(held); return 75; }
  // --shell bash: the one argument is a bash command line, run byte for byte. No bash
  // means the command does not run: another shell would change what it does.
  let bash = null;
  if (shell === 'bash') {
    bash = (io.bashFor ?? bashFor)(env);
    if (!bash) {
      err('resource-queue: --shell bash: no bash found (Git for Windows bash, or bash on PATH); the command was not run, since another shell would change what it does. Run it without the queue: prefix RESOURCE_QUEUE=0.');
      return 127;
    }
  }
  let pwsh = null;
  if (shell === 'powershell') {
    pwsh = (io.powershellFor ?? powershellFor)(env);
    if (!pwsh) {
      err('resource-queue: --shell powershell: no PowerShell found (pwsh or powershell.exe); the command was not run. Run it without the queue: prefix $env:RESOURCE_QUEUE = 0.');
      return 127;
    }
  }
  lowerOwnPriority();
  const off = String(env.RESOURCE_QUEUE ?? '').trim() === '0' || String(env.CI_LOCAL_LOCK ?? '').trim() === '0';
  let req = request; let lease = null; let nestedIn = false;

  // `--check-push`: the command is a push the gate guessed to be light. This process is the one that knows its real directory and
  // environment, so it decides: with pushDecision, before queueing and again once the lease is granted, right before the push starts.
  // Not light, or any doubt, means the push-gate request instead (a light lease never carries a push nobody just checked).
  const lightCheck = checkPush && !off && request?.class === APPROVED_CLASS && pushGateRequest && cmd.length === 1;
  const stillLight = () => pushStillLight(cmd[0], { env, cwd: io.cwd ?? process.cwd(), rules: io.rules ?? (() => { try { return loadRules(env); } catch { return {}; } })(), exists: io.exists, read: io.read, decide: io.pushDecision });
  if (lightCheck && !stillLight()) { request = pushGateRequest; req = request; err('resource-queue: the push is not light now (the approval no longer holds for the directory and environment it runs in); queueing it as push-gate.'); }

  // Native sampler (win-proc.mjs): one `ac-proc serve` child per wrapper, started once the lease is granted and
  // before the leased command runs. `sampler.shared` is filled in below; until then (and whenever the helper is
  // dead or its snapshot is stale) the reaper's table seam falls back to a one-shot native snap, then PowerShell.
  const sampler = { shared: null, helper: null, job: null };
  const rulesNow = io.rules ?? (() => { try { return loadRules(env); } catch { return {}; } })();
  const slow = slowCapOf(rulesNow, io.cores ?? cpus().length);
  const rateGate = makeRateGate(() => sampler.job, { slowCap: slow.cap });
  const onWindows = (io.platform ?? process.platform) === 'win32';
  const nativeOn = onWindows && rulesNow?.cpu?.nativeSampler !== false;
  // Job Object tree (leg B): cpu.jobTree false, or no native helper, keeps the parent walk (plus remembered
  // ancestry and msys links) of 0.36.3. jobWhy() names the reason, for the lease's sample record and for status.
  const jobWanted = nativeOn && rulesNow?.cpu?.jobTree !== false;
  const jobWhy = () => {
    if (rulesNow?.cpu?.jobTree === false) return 'cpu.jobTree is false';
    if (!nativeOn) return 'needs the native helper (cpu.nativeSampler is false)';
    if (!sampler.helper) return `no native helper${nativeFallbackReason() ? `: ${nativeFallbackReason()}` : ''}`;
    return sampler.job?.reason ?? (sampler.job ? 'the last job read failed' : 'not started');
  };
  const sampleNote = () => {
    const tree = sampler.job?.on ? 'job tree' : `tree walk (job off: ${jobWhy()})`;
    const why = nativeFallbackReason();
    const smp = !nativeOn ? 'PowerShell sampler (cpu.nativeSampler is false)' : why ? `PowerShell fallback (${why})` : 'native sampler';
    return `${tree}; ${smp}`;
  };
  const ledger0 = nativeOn && !io.ledger?.reapSeams?.table
    ? { ...(io.ledger ?? {}), reapSeams: { ...(io.ledger?.reapSeams ?? {}), table: () => sampler.shared?.reaperTable() ?? defaultReapTable() } }
    : (io.ledger ?? {});
  const ledger = onWindows
    ? { jobCpu: () => sampler.job?.read() ?? null, helperPid: () => sampler.helper?.pid ?? 0, snapCostMs: () => sampler.shared?.lastSnapMs ?? null, sampleNote, jobReap: rulesNow?.cpu?.jobReap === true, rateControl: ['off', 'weight', 'hard'].includes(rulesNow?.cpu?.rateControl) ? rulesNow.cpu.rateControl : 'weight', jobRate: (want) => rateGate.jobRate(want), ...ledger0 }
    : ledger0;
  const abort = { done: false, code: 0 };
  const onEarly = (code) => () => { releaseAll(); process.exit(code); };
  const early = [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]].map(([s, c]) => [s, onEarly(c)]);
  // Re-entrancy: an ancestor `run` already holds (part of) this request. Then the queue: one lease for what is left.
  const token = env[REENTRY_ENV];
  let cancelled = null; // the queue app cancelled this job while it waited
  const settle = async () => {
    req = request; nestedIn = false;
    if (!off && token) {
      const held = (io.inspectLease ?? inspectLease)(token, { env, ...(io.ledger ?? {}) });
      if (held) {
        nestedIn = !held.commandEnded; // left behind by a bound lease's ended command: what it takes now is an ordinary lease
        req = subtractHeld(request, held);
        if (!req) err(`resource-queue: ${wantsLine(request)} is already held by this process tree (lease ${token}); running without queueing.`);
        else if (req.box !== request.box || req.ramMb !== request.ramMb || Object.keys(req.resources).length !== Object.keys(request.resources ?? {}).length) {
          err(`resource-queue: part of the request is already held (lease ${token}); queueing only for ${wantsLine(req) || `RAM ${req.ramMb} MB`}.`);
        }
      }
    }
    if (!off && req) {
      for (const [s, h] of early) process.on(s, h);
      try {
        lease = await (io.acquire ?? acquireResources)({
        env, cls: request.class ?? '', box: req.box, resources: req.resources, ramMb: req.ramMb, ...(req.resources?.gpu ? { gpuMemMb: Math.max(0, Math.trunc(Number(gpuMemMb ?? request.gpuMemMb) || 0)) } : {}), label, limits: req.limits, monitored: req.monitored,
        maxWaitMs: maxWaitSeconds === null ? undefined : maxWaitSeconds * 1000, log: err, group, bindPid, ...(io.rules ? { rules: io.rules } : {}), ...ledger,
        });
      } catch (e) {
        for (const [s, h] of early) process.off(s, h);
        if (e?.code !== 'ECANCELLED') throw e;
        cancelled = e; // never the way that runs the command without the queue
        return;
      }
      for (const [s, h] of early) process.off(s, h);
    }
  };
  await settle();
  if (cancelled) return cancelExit(cancelled, err);
  // The grant may come long after the first check (the approval can change while the push waits): ask again right before the push starts.
  // Fresh rules: an approval withdrawn or replaced while the push waited counts. Unreadable rules mean push-gate.
  const stillLightFresh = () => {
    let fresh; try { fresh = (io.loadRules ?? loadRules)(env); } catch { return false; }
    return pushStillLight(cmd[0], { env, cwd: io.cwd ?? process.cwd(), rules: fresh, exists: io.exists, read: io.read, decide: io.pushDecision });
  };
  if (lightCheck && request === requestIn && !stillLightFresh()) {
    err('resource-queue: the push is not light any more (the approval changed while it waited); releasing the light lease and queueing it as push-gate.');
    lease?.release(); lease = null;
    request = pushGateRequest;
    await settle();
    if (cancelled) return cancelExit(cancelled, err);
  }
  if (bindPid > 0 && lease?.bound) {
    // The lease now belongs to the bound pid (a daemon): no heartbeat, no release by this process.
    err(`resource-queue: ${wantsLine(request)} is held by lease ${lease.id} for as long as pid ${bindPid} runs.`);
    if (!cmd.length) { lease.commandEnded?.(); return 0; }
  } else if (!cmd.length) {
    err(`resource-queue: nothing is held: ${off ? 'the queue is off' : `pid ${bindPid} is not running`}.`);
    lease?.release();
    return off ? 0 : 1;
  }
  // The job learns its declared box (test runners and ci-local cap their own concurrency on it). The lease's own
  // units are the box after the queue clamped it to the budget; a partly re-entered request keeps the asked size.
  // A request with no box units (named resources only) leaves the variable alone: an inherited value stays.
  const leased = Boolean(lease && !lease.off);
  const boxUnits = leased && request.box > 0 ? ((req?.box === request.box && lease.units > 0) ? lease.units : request.box) : 0;
  // Test workers (cpu.testWorkers): sized once, here at the grant, from the cores that are free now; a nested run keeps the
  // outer run's value. Never VITEST_MAX_WORKERS: vitest lets it win over `fileParallelism: false`.
  // Only a run that may start test workers is sized (vitest, Playwright, jest, a test script, an e2e class): an eslint or a
  // cargo run reads nothing from the ledger and gets no variable.
  let workers = 0;
  const tw = testWorkersRule(rulesNow);
  if (tw.enabled && !off && runsTests(request.class, cmd)) {
    workers = nestedIn ? inheritedWorkers(env[TEST_WORKERS_ENV]) : 0;
    if (!workers && leased && boxUnits > 0) {
      try {
        const inputs = io.testWorkersInput
          ? io.testWorkersInput({ ownId: lease.id })
          : testWorkersInputs(resourceStatus({ env, sample: false, strays: false, sweep: false, alerts: false, ...(io.ledger ?? {}) }), { ownId: lease.id, now: io.now?.() ?? Date.now(), staleS: Number(rulesNow?.cpu?.busyStaleS) > 0 ? Number(rulesNow.cpu.busyStaleS) : 30 });
        if (inputs && inputs.cores > 0) {
          workers = testWorkers({ ...inputs, box: boxUnits, reserve: tw.reserve, floor: tw.floor });
          // The count goes on the lease at once, so a run granted a moment later counts these workers, not the declared box.
          try { lease.noteTestWorkers?.(workers); } catch { /* best effort */ }
        }
      } catch { workers = 0; /* best effort: no value, no flag */ }
    }
  }
  const inherited = { ...env };
  // Carrying a token but not nested: the box and worker counts of an ended outer command are not this job's.
  if (!off && token && !nestedIn) { delete inherited[BOX_ENV]; delete inherited[TEST_WORKERS_ENV]; }
  let childEnv = { ...inherited, ...(leased ? { [REENTRY_ENV]: lease.id } : {}), ...(boxUnits > 0 ? { [BOX_ENV]: String(boxUnits) } : {}), ...(workers > 0 ? { [TEST_WORKERS_ENV]: String(workers) } : {}) };
  // Per-lease temp folder (docs/resource-queue.md): a lease of its own gets <base>/ac-lease-<id> as TEMP, TMP and TMPDIR;
  // a nested run keeps the outer lease's folder (the environment already carries it) and never removes it.
  const lt = io.leaseTmp ?? leaseTmpSettings(opt);
  let tmpDir = null;
  if (leased && !lease.bound && !nestedIn && lt.reason) err(`resource-queue: ${lt.reason}`);
  if (leased && !lease.bound && !nestedIn && lt.on) {
    tmpDir = prepareLeaseTmp({ base: lt.base, id: lease.id, log: err });
    if (tmpDir) {
      childEnv = applyLeaseTmpEnv(childEnv, tmpDir);
      if (lease.dir) { try { writeFileSync(tmpNoteFile(lease.dir, lease.id), tmpDir); } catch { /* status just shows none */ } }
    }
  }
  // What the lease's processes were, read BEFORE release (release removes a reaped tree file); then, after release and reap,
  // the folder goes only if none of them is left.
  const tmpCapture = (jobPids) => (tmpDir ? { tree: lease.dir ? readTree(lease.dir, lease.id) : null, jobPids } : null);
  const tmpFinish = (cap) => {
    try {
      if (tmpDir && cap) {
        const pending = (cap.jobPids ?? []).some((p) => p !== process.pid) || (cap.tree?.procs ?? []).some((p) => p.pid !== process.pid && p.pid !== cap.tree.root?.pid);
        const table = pending ? reapSettings(ledger).table() : [];
        if (leaseProcsAlive({ table, jobPids: cap.jobPids, tree: cap.tree, selfPids: [process.pid] })) err(`resource-queue: lease ${lease.id}: a process of the lease is still running; its temp folder ${tmpDir} was left in place (the stale sweep removes it later).`);
        else if (!removeLeaseTmp(tmpDir, io.rm)) err(`resource-queue: lease ${lease.id}: could not remove its temp folder ${tmpDir} (a locked file?); left in place (the stale sweep retries).`);
        if (lease.dir) { try { unlinkSync(tmpNoteFile(lease.dir, lease.id)); } catch { /* gone */ } }
      }
      // The stale sweep rides this release: rate-limited machine-wide (once an hour, stamp file in the ledger dir), prefix-only.
      if (leased && lt.on && lease.dir) sweepStaleLeaseTmp({ base: lt.base, ledgerDir: lease.dir, staleMs: lt.staleMs, skip: [lease.id], now: io.now?.() ?? Date.now() });
    } catch { /* best effort: temp cleanup never changes the exit code */ }
  };
  // A `node --test` run uses the box its lease declared, not every core but one.
  // A vitest run gets --maxWorkers unless the command or the project's own vitest config sets its own limit (vitest-config.mjs).
  let runCmd = cmd;
  if ((boxUnits > 0 || workers > 0) && cmd.length) {
    const vctx = { cwd: io.cwd ?? process.cwd(), env, ...(io.vitestCtx ?? {}) };
    if (shell) runCmd = [withVitestWorkers(withTestConcurrency(cmd[0], shell, boxUnits), shell, workers, vctx)];
    else if (cmd.length === 1 && /\s/.test(cmd[0]) && !isFile(cmd[0])) { const sh = shellFor(env).verbatim ? 'cmd' : 'bash'; runCmd = [withVitestWorkers(withTestConcurrency(cmd[0], sh, boxUnits), sh, workers, vctx)]; }
    else runCmd = withVitestWorkersArgv(withTestConcurrencyArgv(cmd, boxUnits), workers, vctx);
  }
  let plan;
  if (bash) {
    childEnv[SHELL_COMMAND_ENV] = runCmd[0];
    plan = { file: bash, args: ['-c', `eval "$${SHELL_COMMAND_ENV}"`], verbatim: false, mode: 'bash' };
  } else if (pwsh) {
    childEnv[SHELL_COMMAND_ENV] = runCmd[0];
    plan = { file: pwsh, args: ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_WRAPPER], verbatim: false, mode: 'powershell' };
  } else plan = planCommand(runCmd, env);
  const wantsProbe = Boolean(lease && !lease.off && request.monitored);
  const wantsReap = Boolean(lease && !lease.off && !lease.bound && request.reapTree !== false && lease.trackable);
  if (nativeOn && (wantsProbe || wantsReap)) {
    try { sampler.helper = (io.startHelper ?? startHelper)({ env }) ?? null; } catch { sampler.helper = null; }
    if (sampler.helper) sampler.shared = sharedSnapshot(sampler.helper, { ttlMs: io.snapTtlMs ?? 5000, ports: Boolean(request.probe?.ports?.length) });
    // Join the lease job BEFORE the command starts: the job then holds the wrapper, and every process the command
    // ever starts (detached, orphaned, msys exec chains) inherits it. The helper was started above, so it stays outside.
    if (sampler.helper && jobWanted && lease.id) {
      sampler.job = makeJobMeter(sampler.helper, { name: `Local\\ac-lease-${lease.id}`, ...(io.jobMeterOpts ?? {}) });
      // The early signal handlers stay armed across this await (up to the helper's request timeout): a Ctrl-C then still releases the lease.
      for (const [s, h] of early) process.on(s, h);
      try { await sampler.job.start(); } catch { /* a failed start names its reason; the parent walk stands */ }
      for (const [s, h] of early) process.off(s, h);
    }
  }
  // Run control (lib/run-control.mjs): the request files next to the lease (cancel, slow down) are watched from here on. A run without a
  // job object (no helper, not Windows, job tree off) still writes `.ctl`, with can false, and changes nothing else about the run.
  // Every way out below ends the control, and a cancelled job's lease is not released while a process of the job is alive: each exit
  // path awaits settled() (through controlDone) before the lease is released. settled() resolves at once when nothing was cancelled.
  // The process table the control reads: the persistent compiled helper's (one `snap` request, about as fast as the wrapper's own ticks),
  // else the one-shot compiled helper; PowerShell only when the compiled helper is missing (defaultReapTable's order).
  const controlSnapshot = async () => {
    let rows = null;
    if (sampler.helper && !sampler.helper.dead) { try { rows = await sampler.helper.snap(); } catch { rows = null; } }
    return Array.isArray(rows) ? rows : defaultReapTable();
  };
  let control = null;
  let gpuWire = null; // the pause controller of a graphics-card job (lib/gpu-wire.mjs), made once the command is running
  let leaseStartedAt = 0; let leaseLabel = label;
  const sideFiles = () => (leased && lease.dir && lease.id ? CONTROL_SIDE_EXTS.flatMap((x) => [join(lease.dir, `lease-${lease.id}${x}`), join(lease.dir, `lease-${lease.id}${x}.tmp`)]) : []);
  if (leased && !lease.bound && lease.dir && lease.id) {
    try {
      const jobOn = Boolean(sampler.job?.on && sampler.helper);
      try {
        const rec = JSON.parse(readFileSync(lease.file, 'utf8'));
        leaseStartedAt = Number(rec.startedAt) || 0;
        if (typeof rec.label === 'string') leaseLabel = rec.label;
      } catch { leaseStartedAt = 0; }
      control = createRunControl({
        dir: lease.dir, id: lease.id, startedAt: leaseStartedAt,
        helper: jobOn ? sampler.helper : null, job: jobOn ? { name: `Local\\ac-lease-${lease.id}` } : null,
        snapshot: io.controlSnapshot ?? controlSnapshot, endProcesses: io.endProcesses ?? endProcessesOnce,
        setSlow: jobOn ? rateGate.setSlow : null, slowCores: slow.cores, never: reapSettings(ledger).never, platform: io.platform ?? process.platform,
        ...(io.now ? { now: io.now } : {}), ...(io.controlTimers ?? {}), log: io.controlLog ?? (() => {}),
      });
      control.start();
    } catch { control = null; }
  }
  const controlDone = async () => { // the child is gone, or never ran: a cancelled job's last process must be gone before anything is released
    await waitForControl(control, { exit: io.controlExit ?? ((c) => process.exit(c)) });
    if (control?.gaveUp) { const note = giveUpNote(control.left); if (note) err(note); }
  };
  // At an orderly end (Windows), only when the release-time reap spared something: take kill-on-close off the job Node made for the
  // wrapper's children, so the spared programs (and what they run) outlive this wrapper; without it a spared program dies when the
  // job closes (live proof, Windows). With nothing spared or the process table unread, the job keeps kill-on-close, so a leftover the
  // reap missed still ends with the wrapper. With the reaper off no program is a member of the job to begin with (live proof: nothing
  // is ended, whether or not this runs), so a program started detached or by a shell outlives the wrapper either way. `force` skips
  // the test (the throw path, where no release has run). Runs after lease.release() (that is when the spared are known), before the
  // helper closes.
  // Never throws, waits at most 2 s, changes no exit code. Tests `sampler.job`, not `.on`: after failed reads `on` is false but
  // the processes are still members. Stand-in helpers may lack keepMembers.
  const keepSurvivors = async (force = false) => {
    if (!sampler.job) return;
    // A cancel ends the programs itself (its record holds the ones it spared); the release reap then has no tree left to count.
    const cancelSpared = Array.isArray(sparedFresh) && sparedFresh.length > 0;
    if (!force && !(Number(lease?.sparedAtRelease) > 0) && !cancelSpared) return;
    let timer = null;
    try {
      await Promise.race([
        Promise.resolve(sampler.helper?.keepMembers?.()),
        new Promise((resolve) => { timer = setTimeout(resolve, 2000); timer.unref?.(); }),
      ]);
    } catch { /* as before: the members end with the wrapper */ } finally { clearTimeout(timer); }
  };
  const controlEnd = () => { // the very end: the files the control and its requests left (the ledger removes them too; either is enough)
    try { control?.stop(); } catch { /* best effort */ }
    try { gpuWire?.cleanup(); } catch { /* best effort */ }
    for (const f of sideFiles()) { try { unlinkSync(f); } catch { /* gone */ } }
  };
  // How a cancelled job ended, written to the queue folder BEFORE the lease goes (the page reads the lease gone, then looks for this).
  // Only for a cancel that stands (a refused one is not cancelled). Once per run; a failure here never stops the release.
  let cancelWritten = false;
  // One fresh reading of the process table just before the record: the spared programs that still run (null = keep the last pass). Never throws.
  let sparedFresh = null;
  const readSpared = async () => {
    if (!control?.cancelled || cancelWritten) return;
    try { sparedFresh = await control.sparedStillRunning(); } catch { sparedFresh = null; }
  };
  const writeCancelRecord = () => {
    if (cancelWritten || !control?.cancelled || !leased || !lease?.dir || !lease?.id) return;
    cancelWritten = true;
    try {
      let sparedAll = [];
      if (Array.isArray(sparedFresh)) sparedAll = sparedFresh.map((s) => s?.name).filter((n) => typeof n === 'string' && n);
      else try {
        const ctl = JSON.parse(readFileSync(ctlFile(lease.dir, lease.id), 'utf8'));
        if (Array.isArray(ctl?.spared)) sparedAll = ctl.spared.map((s) => (typeof s === 'string' ? s : s?.name)).filter((n) => typeof n === 'string' && n);
      } catch { sparedAll = []; }
      const sp = capNames(sparedAll.filter(isNameableSpared));
      const lf = capNames(control.left.map((l) => l?.name || 'process'));
      appendCancelRecord(lease.dir, {
        id: lease.id, kind: 'run', startedAt: leaseStartedAt, queuedAt: null, label: String(leaseLabel ?? ''), at: Date.now(),
        how: lf.names.length ? 'left' : 'ended', spared: sp.names, sparedMore: sp.more, left: lf.names, leftMore: lf.more, leftCount: control.left.length,
      });
    } catch { /* best effort */ }
  };
  if (control?.checkBeforeSpawn()) { // a cancel was waiting: the command never starts, nothing ran, nothing is left to wait for
    await controlDone();
    sampler.helper?.close();
    const capCancel = tmpCapture(null);
    await readSpared();
    writeCancelRecord();
    lease?.release();
    tmpFinish(capCancel);
    const at = control.cancelAt;
    controlEnd();
    return cancelRunExit(at, err);
  }
  let child;
  try {
    child = spawnFn(plan.file, plan.args, {
      stdio: 'inherit', windowsHide: true, env: childEnv, windowsVerbatimArguments: plan.verbatim,
    });
  } catch (e) {
    await controlDone(); // nothing started, so nothing to wait for
    sampler.helper?.close();
    const capEarly = tmpCapture(null);
    lease?.release();
    tmpFinish(capEarly);
    controlEnd();
    err(`resource-queue: cannot start "${cmd[0]}": ${e.message}`);
    return e.code === 'EACCES' ? 126 : 127;
  }
  let childEnded = false; // a throw while the command still runs must not let it outlive its lease
  let signalled = false; // a signal was passed on to the command: it is ended, not started again
  try {
    gpuWire = startGpuWire({ io, platform: io.platform ?? process.platform, lease, nestedIn, declared: Boolean(request?.resources?.gpu), key: gpuKey, needMb: gpuMemMb, sampler, getControl: () => control, err });
    // The probe tick, shared by both drivers below. With the native sampler its table is the wrapper's shared
    // snapshot (one per tick), else sampleTree's own default (PowerShell). Windows parent links from msys stay
    // on `ps -a -l` (msysLinks) while the job tree (leg B) is not in use.
    const shared = sampler.shared;
    let probePrev = null; let probeActiveAt = Date.now();
    const probeOnce = () => {
      if (lease.checkCleared()) return; // released from outside: the lease logs it once; no more probing or recording
      const idleRule = ruleOf(rulesNow, 'idle') ?? {};
      const own = shared ? { table: () => shared.table() ?? processTable(), msys: msysLinks, listen: () => shared.ports() ?? listeningPorts() } : {};
      const jr = sampler.job?.read() ?? null;
      if (jr) own.job = jr; // exact membership: sampleTree then reads no msys links (no `ps` spawn)
      const s = (io.probe ?? sampleTree)(child.pid, { prev: probePrev, minCpuPct: idleRule.minCpuPct ?? 5, ...own, ...request.probe });
      if (!s) return; // unreadable: leave the sidecar alone, the lease reads "unknown", never "idle"
      if (s.ev && typeof s.ev === 'object' && !jr && sampler.job) s.ev.job = `off (${jobWhy()})`; // the fallback reason, as the replay record shows it
      probePrev = s;
      if (s.active || gpuWire?.paused()) probeActiveAt = s.at; // a paused job is waiting for the card, not idle
      lease.recordActivity(s.at, probeActiveAt, s.ev);
    };
    const sampleMs = io.probeMs ?? (ruleOf(rulesNow, 'idle') ?? {}).sampleMs ?? 30_000;
    // When both the probe and the tree tracking run on the native sampler, the probe rides on the tracking tick
    // (see below), so one snapshot serves both. Otherwise it keeps its own timer.
    const probeOnTrack = Boolean(shared && wantsProbe && wantsReap);
    let probeTimer = null; let stopped = false;
    if (wantsProbe && !probeOnTrack) {
      probeTimer = setInterval(async () => {
        if (stopped || lease.released || lease.checkCleared() || control?.quiet) return; // no snapshot for a lease nobody reads
        if (shared) await Promise.all([shared.refresh(), sampler.job?.refresh()]);
        if (stopped || lease.released || control?.quiet) return; // the command ended (or was cancelled) while the snapshot ran
        probeOnce();
      }, sampleMs);
      probeTimer.unref?.();
    }

    // Tree tracking (reaper.mjs): a timer of this wrapper, not the heartbeat thread. Each tick takes ONE process
    // snapshot (slow on Windows), outside any ledger lock, records the lease's tree, then runs the orphan pass.
    let reapTimer = null;
    if (wantsReap) {
      const rc = reapSettings(ledger);
      let lastProbe = -Infinity;
      const schedule = makeTickSchedule(rc);
      const tick = async () => {
        if (stopped || lease.released || lease.checkCleared() || control?.quiet) return; // released from outside, or cancelled: stop tracking, the child finishes unleased
        if (shared) await Promise.all([shared.refresh(), sampler.job?.refresh()]); // ONE snapshot (and one job read) for this tick: track() and the probe below both read it
        if (stopped || lease.released || control?.quiet) return;
        try { lease.track(); } catch { /* best effort */ }
        if (probeOnTrack && Date.now() - lastProbe >= sampleMs / 2) { lastProbe = Date.now(); try { probeOnce(); } catch { /* best effort */ } }
        reapTimer = setTimeout(tick, schedule.next(lease.changed));
        reapTimer.unref?.();
      };
      reapTimer = setTimeout(tick, schedule.first());
      reapTimer.unref?.();
    }

    const fwd = (sig) => () => {
      signalled = true;
      try { child.kill(sig); } catch { /* gone */ }
      if (!abort.timer) {
        abort.timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
        abort.timer.unref?.();
      }
    };
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => [s, fwd(s)]);
    for (const [s, h] of handlers) process.on(s, h);

    const code = await new Promise((done) => {
      child.on('error', (e) => {
        err(`resource-queue: cannot start "${cmd[0]}": ${e.code === 'ENOENT' ? 'command not found' : e.message}`);
        done(e.code === 'EACCES' ? 126 : 127);
      });
      child.on('exit', (c, sig) => done(c ?? (sig ? 128 + signalNumber(sig) : 1)));
    });
    childEnded = true;
    lease?.commandEnded?.();
    clearInterval(probeTimer);
    stopped = true;
    clearTimeout(reapTimer);
    await gpuWire?.finish({ ending: Boolean(control?.cancelled) || signalled }); // before the lease is released and the helper closes
    // A cancel waits here until a fresh reading shows no process of the job left: the job meter and the helper stay up for it,
    // and the lease is released only after it. The forwarders to the dead child go first: a signal now ends the wrapper (waitForControl).
    if (control?.cancelled) for (const [s, h] of handlers) process.off(s, h); // an untouched job keeps them as before
    await controlDone();
    await gpuWire?.thaw(); // a program the clean-up spared is not left frozen
    // jobReap: one last job read and one last tick record before the helper closes, so a daemon started since the last
    // tick is a reap target too. Best effort; without it the record is as of the last tick.
    if (sampler.job && rulesNow?.cpu?.jobReap === true && lease && !lease.off && !lease.released) {
      try { await Promise.all([sampler.shared?.refresh(), sampler.job.refresh()]); lease.track(); } catch { /* best effort */ }
    }
    let jobPids = null;
    if (tmpDir && sampler.job) { try { await sampler.job.refresh(); jobPids = sampler.job.read()?.pids ?? null; } catch { jobPids = null; } }
    await readSpared(); // the last reading that still works: the helper closes next
    sampler.shared = null; // release's reap reads a fresh snapshot, not the last tick's
    if (sampler.job?.on) { try { await rateGate.release(); } catch { /* best effort */ } } // the job's processes may live on: neither limit stays
    clearTimeout(abort.timer);
    for (const [s, h] of handlers) process.off(s, h);
    const cap = tmpCapture(jobPids);
    const wasCancelled = Boolean(control?.cancelled); const cancelAt = control?.cancelAt ?? null;
    writeCancelRecord();
    if (!lease?.bound) lease?.release(); // the reap at release stops the leftovers and counts what it spared
    await keepSurvivors(); // orderly end: the spared programs (only those: see above) must outlive this wrapper
    sampler.job = null; // the job handle lives in the helper: closing it ends it, and the lease job (no limits of its own) just stops being watched
    sampler.helper?.close();
    tmpFinish(cap);
    controlEnd();
    return wasCancelled ? cancelRunExit(cancelAt, err) : code;
  } catch (e) { // a throw: the same rule as every other way out; the lease stays until a cancelled job's processes are gone
    await gpuWire?.finish({ ending: Boolean(control?.cancelled) || signalled });
    await controlDone();
    await gpuWire?.thaw();
    await readSpared();
    writeCancelRecord(); // a throw after a cancel: the ledger's exit hook releases the lease later, so the record goes first
    if (sampler.job?.on) { try { await rateGate.release(); } catch { /* best effort */ } } // the Slow down limit does not outlive the wrapper
    if (childEnded) await keepSurvivors(true); // still running: it ends with this wrapper, as before
    controlEnd();
    throw e;
  }
}

/** Text form of reapPlan(): one line per process that would be stopped, then the spared ones. */
export function formatReapPlan(plan) {
  if (!plan.tableOk) return 'reap: the process table could not be read; nothing to show.';
  const lines = [`reap policy: ${plan.policy}${plan.policy === 'off' ? ' (nothing is stopped while it is off; this is only the plan)' : ''}`];
  if (!plan.entries.length) { lines.push('nothing to reap: no finished lease has recorded processes left.'); return lines.join('\n'); }
  for (const e of plan.entries) {
    if (e.skipped) { lines.push(`lease ${e.id}: its wrapper (pid ${e.rootPid}) is still running; not an orphan, left alone`); continue; }
    const { targets, spared, stale } = e.plan;
    if (!targets.length) lines.push(`lease ${e.id}: nothing left to stop (${stale.length} recorded process${stale.length === 1 ? '' : 'es'} already gone)`);
    for (const t of targets) {
      lines.push(`would stop pid ${t.pid} ${t.image}${t.memMb != null ? ` (${t.memMb} MB)` : ''}: lease ${e.id}, ${t.how} of the wrapper pid ${e.rootPid}, wrapper not running, creation time matches`);
    }
    for (const s of spared) lines.push(`  spared pid ${s.pid} ${s.image}: ${s.why}`);
  }
  return lines.join('\n');
}

// hold and resume leave an entry the operator paused in the queue app as it is, and say so.
const operatorNote = (skipped, verb) => (skipped?.length ? `; ${skipped.length} paused by the operator in the queue app ${skipped.length === 1 ? 'was' : 'were'} not ${verb} (only the app changes that)` : '');

function wantsLine(r) {
  return [...(r.box ? [`box:${r.box}`] : []), ...Object.entries(r.resources).map(([n, u]) => `${n}:${u}`)].join(' ');
}

// ---------------------------------------------------------------- launcher (the stable path)

export const LAUNCHER_SOURCE = `#!/usr/bin/env node
// Stable entry point for the agent-companion resource queue. Generated by
// \`resource-queue.mjs install-launcher\`; do not edit (it is rewritten when the
// plugin updates). It finds the newest installed agent-companion and runs its
// resource-queue CLI, so this path survives plugin updates. A copy that is half
// written (an update is running) is skipped for the next older one. If no copy
// loads, \`run\` still runs the command (unqueued), so a missing or broken plugin
// never breaks the caller.
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const home = process.env.CLAUDE_CONFIG_DIR || join(process.env.AGENT_COMPANION_HOME_OVERRIDE || homedir(), '.claude');
const ls = (d) => { try { return readdirSync(d); } catch { return []; } };
const ver = (v) => v.split('.').map((n) => parseInt(n, 10) || 0);
const cmp = (a, b) => { const x = ver(a); const y = ver(b); for (let i = 0; i < 4; i += 1) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; };
function find() {
  const found = [];
  for (const mk of ls(join(home, 'plugins', 'cache'))) {
    for (const v of ls(join(home, 'plugins', 'cache', mk, 'agent-companion'))) {
      const f = join(home, 'plugins', 'cache', mk, 'agent-companion', v, 'scripts', 'resource-queue.mjs');
      if (existsSync(f)) found.push({ v, f });
    }
  }
  found.sort((a, b) => cmp(b.v, a.v));
  const files = found.map((c) => ({ f: c.f, v: c.v }));
  for (const mk of ls(join(home, 'plugins', 'marketplaces'))) {
    const f = join(home, 'plugins', 'marketplaces', mk, 'plugins', 'agent-companion', 'scripts', 'resource-queue.mjs');
    if (existsSync(f)) files.push({ f, v: 'the marketplace copy' });
  }
  return files;
}
const argv = process.argv.slice(2);
// Newest first. A copy that cannot be loaded (an update is writing it) is skipped for the next one.
const files = find();
let cli = null;
const skipped = [];
let usedVer = '';
for (const c of files) {
  try {
    const m = await import(pathToFileURL(c.f).href);
    if (typeof m.cli === 'function') { cli = m.cli; usedVer = c.v; break; }
    skipped.push(c.v);
  } catch { skipped.push(c.v); /* half written: try the next copy */ }
}
if (cli && skipped.length) console.error('resource-queue: agent-companion ' + skipped[0] + ' could not be loaded; using ' + usedVer + ' instead.');
if (cli) {
  process.exitCode = await cli(argv);
} else {
  const why = files.length ? 'no complete copy of agent-companion could be loaded (an update may be running)' : 'agent-companion is not installed';
  const i = argv.indexOf('--');
  if (argv[0] === 'run' && i > 0 && argv[i + 1]) {
    console.error('resource-queue: ' + why + '; running the command without the queue.');
    const c = spawn(argv[i + 1], argv.slice(i + 2), { stdio: 'inherit', windowsHide: true, shell: argv.length === i + 2 });
    c.on('exit', (code) => { process.exitCode = code ?? 1; });
    c.on('error', () => { process.exitCode = 127; });
  } else {
    console.error('resource-queue: ' + why + '.');
    process.exitCode = 1;
  }
}
`;

export function launcherPath(env = process.env) {
  return join(claudeHome(env), 'agent-companion', 'bin', 'resource-queue.mjs');
}

/** Write the stable launcher if it is missing or different. Idempotent; returns 'written' | 'current' | 'failed'. */
export function installLauncher(env = process.env) {
  const dest = launcherPath(env);
  try {
    try { if (readFileSync(dest, 'utf8') === LAUNCHER_SOURCE) return 'current'; } catch { /* absent */ }
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, LAUNCHER_SOURCE);
    renameSync(tmp, dest);
    return 'written';
  } catch { return 'failed'; }
}

// ---------------------------------------------------------------- CLI

function flagValue(args, i, name) {
  const v = args[i + 1];
  if (v === undefined) throw new Error(`${name} needs a value`);
  return v;
}

const wordQuote = (t) => (/^[\w@%+=:,./-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`);

/**
 * The class the gate's classifier gives a command that came with no --resource, --class or --bind-pid, or null.
 * A hand-wrapped `node --test <whole suite>` then gets the suite's box, RAM and hold limit instead of one unit.
 * Fails open: any error, an unknown class or no heavy class keeps the one-unit default.
 */
export function classFromCommand(command, shell, rules, { classify = classifyCommand, err = () => {}, cwd = process.cwd(), dropGpu = false } = {}) {
  try {
    const text = shell || command.length === 1 ? String(command[0]) : command.map((t) => wordQuote(String(t).replace(/\\/g, '/'))).join(' ');
    const found = classify(text, { cwd, shell: shell || 'bash' });
    const id = found?.heavy?.[0]?.class;
    const klass = id ? classOf(rules, id) : null;
    if (!klass || (dropGpu && id === 'gpu')) return null; // --no-gpu: a guessed gpu class is dropped
    err(`resource-queue: no --resource given; sized as class ${id} (box ${Math.max(0, Math.trunc(klass.box ?? 0))})`);
    return id;
  } catch { return null; }
}

/** Parse and run argv (without node and script). Returns the exit code. */
export async function cli(argv, io = {}) {
  const env = io.env ?? process.env;
  const out = io.out ?? ((l) => process.stdout.write(`${l}\n`));
  const err = io.err ?? ((l) => process.stderr.write(`${l}\n`));
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'run') {
      const sep = rest.indexOf('--');
      if (sep >= 0 && sep === rest.length - 1) throw new Error('run needs a command after "--"');
      const flags = sep < 0 ? rest : rest.slice(0, sep); let command = sep < 0 ? [] : rest.slice(sep + 1);
      const resources = []; let ram = null; let cls = null; let label = ''; let maxWait = null; let group = ''; let bindPid = 0; let shell = ''; let checkPush = false; let gpuMem = null; let noGpu = false;
      for (let i = 0; i < flags.length; i += 1) {
        const f = flags[i];
        if (f === '--check-push') checkPush = true;
        else if (f === '--shell') {
          shell = flagValue(flags, i, f);
          if (shell !== 'bash' && shell !== 'powershell') throw new Error(`bad --shell "${shell}" (bash or powershell)`);
          i += 1;
        } else if (f === '--group') {
          group = flagValue(flags, i, f);
          if (!NAME_RE.test(group)) throw new Error(`bad --group "${group}" (names are letters, digits, . _ -)`);
          i += 1;
        } else if (f === '--bind-pid') {
          bindPid = Number(flagValue(flags, i, f));
          if (!Number.isInteger(bindPid) || bindPid < 1) throw new Error(`bad --bind-pid "${flags[i + 1]}" (a process id)`);
          i += 1;
        } else if (f === '--resource') { resources.push(parseResourceArg(flagValue(flags, i, f))); i += 1; }
        else if (f === '--ram') {
          ram = parseRam(flagValue(flags, i, f));
          if (ram === null) throw new Error(`bad --ram "${flags[i + 1]}" (want 512M, 4G or megabytes)`);
          i += 1;
        } else if (f === '--gpu-mem') {
          gpuMem = parseRam(flagValue(flags, i, f));
          if (gpuMem === null) throw new Error(`bad --gpu-mem "${flags[i + 1]}" (want 512M, 9G or megabytes)`);
          i += 1;
        } else if (f === '--no-gpu') noGpu = true;
        else if (f === '--class') { cls = flagValue(flags, i, f); i += 1; }
        else if (f === '--label') { label = flagValue(flags, i, f); i += 1; }
        else if (f === '--max-wait') {
          maxWait = Number(flagValue(flags, i, f));
          if (!Number.isFinite(maxWait) || maxWait < 0) throw new Error('bad --max-wait (seconds)');
          i += 1;
        } else throw new Error(`unknown option "${f}"`);
      }
      // --shell powershell: the command line travels in the environment (a Windows PowerShell 5.1 argument loses its double quotes).
      if (shell === 'powershell' && !command.length && String(env[SHELL_COMMAND_ENV] ?? '').trim()) command = [env[SHELL_COMMAND_ENV]];
      if (!command.length && !bindPid) throw new Error('run needs a command after "--" (or --bind-pid <pid> to hold for a running process)');
      if (shell && command.length !== 1) throw new Error(`--shell ${shell} takes exactly one command line (after "--" or, for powershell, in ${SHELL_COMMAND_ENV})`);
      let rules = io.rules;
      if (!rules) {
        try { rules = (io.loadRules ?? loadRules)(env); } catch (e) {
          // The queue never fails a command for its own rules: run with the shipped ones and say so (a wrong option above still exits 2).
          err(`resource-queue: your rules file could not be used; running with the built-in rules (${e.message}).`);
          rules = shippedRules();
        }
      }
      if (!resources.length && !cls && !bindPid && command.length) {
        cls = classFromCommand(command, shell, rules, { classify: io.classify, err, dropGpu: noGpu });
      }
      // The graphics card: --gpu-mem, the command itself and the job's past runs decide whether `gpu` is asked for too (lib/gpu-ask.mjs).
      // Any fault in this check costs one line and the job runs as it would have.
      let gpuKey = null; let gpuMemMb = 0;
      const declaredGpu = resources.some((r) => r.name === 'gpu') || gpuMem !== null || Boolean(cls && classOf(rules, cls)?.resources?.gpu);
      if (command.length && !bindPid) {
        try {
          const a = (io.askGpu ?? askGpu)({ command, shell, cwd: io.cwd ?? process.cwd(), env, dir: io.ledger?.dir ?? budgetDir(env), noGpu, declared: declaredGpu, saveDrives: true });
          gpuKey = a.key ?? null;
          gpuMemMb = gpuMem ?? a.needMb ?? 0;
          if (a.ask && !declaredGpu) {
            if (!resources.length && !cls) resources.push({ name: BOX, units: 1 }); // the default box unit stays when gpu is the only name given
            resources.push({ name: 'gpu', units: 1 });
            err(`resource-queue: ${a.why}${noGpu || a.source !== 'command' ? '' : ' (--no-gpu turns the guess off)'}.`);
          }
        } catch (e) {
          err(`resource-queue: could not check whether the command uses the graphics card (${e?.message ?? e}); running it as asked.`);
          if (gpuMem !== null) gpuMemMb = gpuMem;
        }
      }
      if (gpuMem !== null && !resources.some((r) => r.name === 'gpu') && !(cls && classOf(rules, cls)?.resources?.gpu)) {
        if (!resources.length && !cls) resources.push({ name: BOX, units: 1 });
        resources.push({ name: 'gpu', units: 1 });
        gpuMemMb = gpuMem;
      }
      const request = { ...buildRequest({ resources, ram, cls }, rules), gpuKey, gpuMemMb };
      let pushGateRequest = null;
      if (checkPush) {
        if (shell !== 'bash' || command.length !== 1) throw new Error('--check-push takes one bash command line (--shell bash), the push');
        try { pushGateRequest = buildRequest({ resources: [], ram: null, cls: 'push-gate' }, rules); } catch { pushGateRequest = null; }
        if (request.class === APPROVED_CLASS && !pushGateRequest) throw new Error('--check-push needs a push-gate class in the rules to fall back to');
      }
      return await runUnderQueue({
        request, label: label || (command.length ? defaultLabel(command, shell) : `pid ${bindPid}`), cmd: command, maxWaitSeconds: maxWait, group, bindPid, shell, checkPush, pushGateRequest,
      }, { ...io, env, err, rules });
    }
    if (cmd === 'reserve') {
      const [resource, ...fl] = rest;
      if (!resource || resource.startsWith('--')) throw new Error('reserve needs a resource name first');
      let forGroup = ''; let until = null; let reason = ''; let ownerPid;
      for (let i = 0; i < fl.length; i += 1) {
        if (fl[i] === '--for') { forGroup = flagValue(fl, i, '--for'); i += 1; }
        else if (fl[i] === '--until') { until = flagValue(fl, i, '--until'); i += 1; }
        else if (fl[i] === '--reason') { reason = flagValue(fl, i, '--reason'); i += 1; }
        else if (fl[i] === '--owner-pid') { ownerPid = Number(flagValue(fl, i, '--owner-pid')); i += 1; }
        else throw new Error(`unknown option "${fl[i]}"`);
      }
      if (!forGroup) throw new Error('reserve needs --for <group>: a reservation names who it is for');
      if (until === null) throw new Error('reserve needs --until <time> (for example 90m, 2h, 14:30, or an ISO time; at most 4 h)');
      const at = parseUntil(until, (io.ledger?.now ?? Date.now)());
      if (at === null) throw new Error(`bad --until "${until}" (want 30m, 2h, 14:30, an ISO time or epoch ms)`);
      const r = reserveResource({ env, resource, forGroup, until: at, reason, ownerPid, ...(io.ledger ?? {}) });
      if (!r.ok) throw new Error(r.error);
      out(`reserved ${resource} for group "${forGroup}" until ${new Date(r.reservation.endsAt).toISOString()}${r.clamped ? ' (capped at 4 h)' : ''}; `
        + `other waiters keep their place and are passed over for ${resource} only. Lift it with: unreserve ${resource}`);
      return 0;
    }
    if (cmd === 'unreserve') {
      const [resource, ...fl] = rest;
      if (!resource || resource.startsWith('--')) throw new Error('unreserve needs a resource name first');
      let forGroup = '';
      for (let i = 0; i < fl.length; i += 1) {
        if (fl[i] === '--for') { forGroup = flagValue(fl, i, '--for'); i += 1; } else throw new Error(`unknown option "${fl[i]}"`);
      }
      const r = unreserveResource({ env, resource, forGroup, ...(io.ledger ?? {}) });
      const left = r.kept?.length ? `; left ${r.kept.length} the operator set in the queue app (only the app lifts it)` : '';
      out((r.removed.length ? `lifted ${r.removed.length} reservation${r.removed.length === 1 ? '' : 's'} on ${resource}` : `no reservation on ${resource}${r.kept?.length ? ' that you can lift' : ''}`) + left);
      return 0;
    }
    if (cmd === 'hold' || cmd === 'resume') {
      let until = null;
      for (let i = 0; i < rest.length; i += 1) {
        if (cmd === 'hold' && rest[i] === '--until') { until = flagValue(rest, i, '--until'); i += 1; } else throw new Error(`unknown option "${rest[i]}"`);
      }
      const at = until === null ? undefined : parseUntil(until, (io.ledger?.now ?? Date.now)());
      if (at === null) throw new Error(`bad --until "${until}"`);
      const r = cmd === 'hold' ? holdMine({ env, until: at, ...(io.ledger ?? {}) }) : resumeMine({ env, ...(io.ledger ?? {}) });
      if (!r.ok) throw new Error(r.error);
      out(cmd === 'hold'
        ? `held ${r.ids.length} of your queued entr${r.ids.length === 1 ? 'y' : 'ies'}${r.covers ? ' and every job this session queues' : ''} until ${new Date(r.until).toISOString()}; they keep their place and are passed over${r.covers ? ' (jobs started without a session id are not covered)' : ''}. Undo with: resume${operatorNote(r.skipped, 'held')}`
        : `resumed ${r.ids.length} of your queued entr${r.ids.length === 1 ? 'y' : 'ies'}${r.lifted ? '; jobs this session queues later are no longer held' : ''}${operatorNote(r.skipped, 'resumed')}`);
      return 0;
    }
    if (cmd === 'status') {
      let json = false; let only = null; let sample = false; let strays = false;
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--json') json = true;
        else if (rest[i] === '--sample') sample = true;
        else if (rest[i] === '--strays') strays = true;
        else if (rest[i] === '--resource') { only = flagValue(rest, i, '--resource'); i += 1; }
        else throw new Error(`unknown option "${rest[i]}"`);
      }
      let st = resourceStatus({ env, sample, strays: false, reap: true, ...(io.ledger ?? {}) });
      // The text form takes one CPU sample when something is queued, so it can say why the head is blocked
      // (slots wanted vs available, outside load). `--json` stays unsampled unless asked, as before. The
      // stray scan (a process-table read) runs once, in the last call only.
      const wantSample = sample || (!json && st.ok && st.queue.length > 0);
      if (strays || wantSample !== sample) st = resourceStatus({ env, sample: wantSample, strays, ...(io.ledger ?? {}) });
      if (only) {
        st.resources = st.resources.filter((r) => r.name === only);
        st.queue = st.queue.filter((q) => only in q.wants);
        st.reservations = (st.reservations ?? []).filter((r) => r.resource === only);
        st.recentClears = st.recentClears.filter((c) => c.resources && only in c.resources);
      }
      out(json ? JSON.stringify(st, null, 2) : formatResourceStatus(st));
      return st.ok ? 0 : 1; // an unreadable ledger is a failure a script can see; the text or JSON above says why
    }
    if (cmd === 'jobs') {
      let json = false; let noSample = false; let all = false; let id = null;
      for (const a of rest) {
        if (a === '--json') json = true;
        else if (a === '--no-sample') noSample = true;
        else if (a === '--all') all = true;
        else if (a.startsWith('--')) throw new Error(`unknown option "${a}"`);
        else if (id === null) id = a;
        else throw new Error('jobs takes at most one lease id');
      }
      const st = resourceStatus({ env, sample: false, strays: false, sweep: false, alerts: false, ...(io.ledger ?? {}) });
      if (!st.ok) throw new Error(`cannot read the ledger: ${st.error}`);
      const seen = new Map();
      for (const r of st.resources) {
        for (const h of r.holders) {
          if (h.kind === 'legacy' || seen.has(h.id)) continue;
          seen.set(h.id, h);
        }
      }
      const live = (h) => h.alive !== false && !h.stale;
      let picked = [...seen.values()].filter(live);
      if (id !== null) {
        const hit = seen.get(id);
        if (!hit) {
          const ids = picked.map((h) => h.id);
          err(`resource-queue: no lease "${id}"${ids.length ? `; live leases: ${ids.join(', ')}` : '; no live leases'}`);
          return 2;
        }
        picked = [hit];
      }
      const leases = picked.map((h) => ({
        id: h.id, pid: h.pid, label: h.label, project: h.project, declared: h.declared, charged: h.charged,
        measuredCpu: h.measured?.cpu ?? null, overage: h.overage ?? undefined, bound: Boolean(h.bound), foreign: Boolean(h.foreign),
      }));
      const jo = io.jobs ?? {};
      const platform = jo.platform ?? process.platform;
      const helper = platform === 'win32' ? (jo.startHelper ?? startHelper)({ env }) : null;
      let report;
      try {
        report = await collectJobsReport({
          leases, snap: helper ? () => helper.snap() : null, jobPids: helper ? (name) => helper.jobPids(name) : null,
          fallbackTable: jo.processTable ?? (() => processTable()), readTreeOf: (lid) => readTree(st.dir, lid),
          noSample, platform, dir: st.dir, ...(jo.sleep ? { sleep: jo.sleep } : {}), ...(jo.now ? { now: jo.now } : {}), ...(jo.sampleMs ? { sampleMs: jo.sampleMs } : {}),
        });
      } finally { helper?.close(); }
      if (!report.ok) throw new Error(report.error);
      out(json ? JSON.stringify(report, null, 2) : formatJobs(report, { rows: all ? null : JOB_ROWS_DEFAULT }));
      return 0;
    }
    if (cmd === 'grants') {
      let json = false; let hours = 24;
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === '--json') json = true;
        else if (rest[i] === '--hours') { hours = Number(flagValue(rest, i, '--hours')); i += 1; if (!(hours > 0)) throw new Error('bad --hours (want a positive number)'); }
        else throw new Error(`unknown option "${rest[i]}"`);
      }
      const g = grantsSummary({ env, hours, ...(io.ledger ?? {}) });
      out(json ? JSON.stringify(g, null, 2) : formatGrantsSummary(g));
      return 0;
    }
    if (cmd === 'release') {
      if (rest.length !== 1 || rest[0].startsWith('--')) throw new Error('release needs exactly one lease id (the id shown by status)');
      const r = releaseLease({ env, id: rest[0], ...(io.ledger ?? {}) });
      if (!r.ok) throw new Error(r.error);
      const l = r.released;
      out(`released lease ${l.id} (pid ${l.pid}${l.label ? `, ${l.label}` : ''}${l.project ? ` @${l.project}` : ''}); logged in clears.jsonl as a clear by "manual". `
        + `${l.wasAlive ? 'Its process was alive and is NOT touched: stop it yourself if it is hung. ' : ''}Its wrapper will not put the lease back.`);
      return 0;
    }
    if (cmd === 'sweep') {
      const cleared = sweepLedger({ env, log: err, ...(io.ledger ?? {}) });
      out(cleared.length ? cleared.map((c) => `cleared ${c.type} pid ${c.pid} (${c.why})`).join('\n') : 'nothing to clear');
      return 0;
    }
    if (cmd === 'reap') {
      let dry = false; let json = false;
      for (const a of rest) {
        if (a === '--dry-run') dry = true;
        else if (a === '--json') json = true;
        else throw new Error(`unknown option "${a}"`);
      }
      if (!dry) throw new Error('reap needs --dry-run: it only shows what would be stopped. To stop leftovers now, run: sweep');
      const plan = reapPlan({ env, ...(io.ledger ?? {}) });
      out(json ? JSON.stringify(plan, null, 2) : formatReapPlan(plan));
      return 0;
    }
    if (cmd === 'push-light') return pushLightCommand(rest, { env, out, err, cwd: io.cwd ?? process.cwd() });
    if (cmd === 'app') return (await import('./queue-app.mjs')).run(rest, { env, out, err });
    if (cmd === 'install-launcher') {
      const r = installLauncher(env);
      out(`${launcherPath(env)}: ${r}`);
      return r === 'failed' ? 1 : 0;
    }
    err(USAGE);
    return 2;
  } catch (e) {
    err(`resource-queue: ${e.message}`);
    err(cmd === 'run' ? USAGE.split(/\r?\n/)[0] : USAGE); // a run mistake: the one correct invocation, one line
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await cli(process.argv.slice(2));
}
