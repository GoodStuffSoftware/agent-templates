#!/usr/bin/env node
// scripts/ci-local.mjs — the ONE place that knows what "the suite" is. Both
// GitHub Actions workflows (.github/workflows/leak-check.yml and
// agent-companion-tests.yml) call this file for their actual work, and a
// contributor can run the exact same file locally, by hand. Local and CI
// cannot drift because there is only one command, not two copies of one.
// Since 0.31.30 the pre-push hook (`.githooks/pre-push`) runs only the
// pushed-commit leak and private-names scan from this file; the suites run on
// GitHub CI (Linux, pre-release; Windows runs locally before a release, see
// CONTRIBUTING.md "Release gate"). `--pre-push-hook --with-suites` (or env
// CI_LOCAL_PRE_PUSH_SUITES=1) restores the old behaviour of running them there.
//
// Background: overnight, a shallow-clone checkout, a missing `claude` CLI on
// the runner, and a sha-like token in a test comment produced 60+ red CI
// emails whose causes were each invisible locally until CI ran. This script
// exists so the same failures show up before a push, not after.
//
// Suites (mirror the two workflow files' steps 1:1):
//   scripts-tests           node --test scripts/tests/*.test.mjs
//   leak-check               node scripts/leak-check.mjs
//   agent-companion-tests    node --test plugins/agent-companion/tests/*.test.mjs
//
// Usage:
//   node scripts/ci-local.mjs                       run all three suites, in place
//   node scripts/ci-local.mjs --suite leak-check     run just one suite
//   node scripts/ci-local.mjs --ci-parity            all three, each from a fresh
//                                                     shallow clone that mirrors CI
//   node scripts/ci-local.mjs --ci-parity --suite agent-companion-tests --ref <sha>
//                                                     one suite, one historical ref
//   node scripts/ci-local.mjs --pre-push-hook [<remote> [<url>]]
//                                                     read pushed refs from stdin
//                                                     (git pre-push protocol; the
//                                                     hook's own two arguments
//                                                     name the destination) and
//                                                     scan them (suites: add
//                                                     --with-suites)
//
// Exit code: 0 if every suite that ran passed; 1 otherwise; 2 on a bad
// invocation (unknown flag/suite).
//
// Test-suite outcomes (the two node --test suites). Every count is node's
// own: pass / fail / todo / skipped. A `todo` test is held work — it never
// counts as, or is printed as, a failure (scripts/ci-reporters/human.mjs).
//   PASS    every test file passed.
//   FAIL    a test file failed, and failed again when re-run on its own.
//   FLAKY   a test file failed in the full run and PASSED when re-run once on
//           its own ("flaky on isolated re-run"). Printed loudly with the
//           file's name. Does NOT block a plain run (or the pre-push gate
//           under --with-suites) for an ordinary branch; under --ci-parity
//           (and so, with --with-suites, for pushes to main and release/**)
//           it counts as a failure.
//
// Concurrency: node --test runs at most N test files at once, N =
// $CI_LOCAL_TEST_CONCURRENCY when it is a positive integer, otherwise half
// the machine's available parallelism, clamped to 1..8, and never more than the
// box a resource-queue lease declared ($AC_RESOURCE_BOX). node's own default
// (every core but one) oversubscribes a many-core machine enough to make
// timing-sensitive tests fail under load.
//
// Shard: $CI_LOCAL_SHARD=<i>/<n> runs every n-th test file (1-based i) of each
// suite, the heavy files spread the same way. The CI workflow runs n shards per
// OS as a matrix (see agent-companion-tests.yml). CI also sets CI_LOCAL_LOCK=0,
// CI_LOCAL_SLICE=0 and its own concurrency: the budget, the load guard and the
// slices exist to share one desktop, and a runner is that job's alone.
//
// Per-test timeout: every node --test run gets --test-timeout=<ms>, default
// 120000, overridden by $CI_LOCAL_TEST_TIMEOUT_MS when it is a positive
// integer (0 and anything else are refused with a warning: a bound of 0 or
// Infinity is exactly what let a pre-push hook hang ~19 minutes on 2026-10-04
// on a file whose tests had all finished). A test that exceeds it FAILS BY
// NAME ("test timed out after <ms>ms" under the test's own title), the file is
// re-run once like any other failure, and the hook returns. The slowest test
// in the agent-companion suite took about 21 s in a full run and neither suite
// has a describe/suite block (node applies the timeout to a suite as a whole),
// so the default leaves ~6x headroom. A new describe() block must stay inside
// the bound as a whole, or the run needs CI_LOCAL_TEST_TIMEOUT_MS raised.
//
// --test-force-exit is passed with it, and the two belong together: node's
// timeout bounds a test, but a file whose tests all PASS and which then leaves
// a live handle behind (a setInterval, a listening server, a child process
// holding stdio) is never timed out by it — the file's process just never
// exits and the runner waits on it forever. --test-force-exit makes the
// runner exit once every known test has finished however the event loop looks.
// A whole-run spawnSync timeout was rejected as the guard for that case: it
// kills only `node --test` and orphans the per-file processes it spawned.
//
// Shared CI budget (plugins/agent-companion/scripts/ci-budget.mjs; protocol in
// plugins/agent-companion/docs/resource-queue.md): the TOTAL number of test workers across every ci-local run on the
// machine, plus the load from outside our runs beyond the cores the budget leaves free, stays under one budget (default half
// the logical cores). A run takes a 'full' lease just before its first suite (the
// pre-push scan runs without one): it asks for the concurrency above, gets what
// is free (at least 1), and passes the grant to node as --test-concurrency. A
// busy box means fewer workers or a fair wait, never a failure. The lease is
// resized between phases and released on exit, error and signals. Knobs:
//   CI_LOCAL_BUDGET=<n>         total units (default half the logical cores)
//   CI_LOCAL_MAX_PARALLEL=<n>   cap concurrent full runs (default: the budget decides)
//   CI_LOCAL_HEAVY_MAX / CI_LOCAL_HEAVY_COST   the heavy lane, below
//   CI_LOCAL_LOCK=0             bypass the budget entirely
//   CI_LOCAL_RESERVE / CI_LOCAL_LOAD_PCT / CI_LOCAL_SLICE   headroom, below
//
// Headroom for hooks and interactive work. This process lowers its own priority to
// below normal at the entry point (children inherit it), so a test run yields the
// cpu to a hook. The budget keeps CI_LOCAL_RESERVE cores idle (default an eighth of
// the machine, at least 1) and admits new workers slowly (one per lane) while the
// machine is over that or over CI_LOCAL_LOAD_PCT percent busy. To follow the load
// through a long pass, the regular files run in slices of CI_LOCAL_SLICE files per
// worker (default 6; 0 = one run), and each slice re-samples the machine.
//
// Heavy lane: the test files in HEAVY_TEST_FILES (below) spawn git or sh many
// times, so process-spawn cost, not CPU, is what limits them. Each testDir
// suite runs them in a second pass of their own, under heavy leases: at most
// CI_LOCAL_HEAVY_MAX such workers machine-wide, each charged CI_LOCAL_HEAVY_COST
// units. The pass waits for a slot rather than failing, holding nothing while it
// waits; after CI_LOCAL_HEAVY_MAX_WAIT_MS (default 10 minutes) it runs with one
// heavy worker anyway and says so.
//
// A run whose suites are all single scripts (`--suite leak-check` alone) is a
// 'targeted' run: one worker, an express lease that never queues. There is no
// per-file mode; --suite picks whole suites.
//
// Pre-push only: before any suite, every commit being pushed — on EVERY ref,
// wip/** and backup/** included — and every pushed ref name is scanned by
// scripts/push-scan.mjs (leak-check's classes plus the local private-names
// denylist, over each commit's added lines, message and touched paths). A
// hit blocks the push and never prints the matched text; a ref name this
// file prints goes through push-scan's redactor first.

import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, statSync, realpathSync, linkSync, copyFileSync,
} from 'node:fs';
import { join, dirname, resolve, relative, delimiter, win32, posix } from 'node:path';
import { tmpdir, availableParallelism, homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquire, resolveBudgetConfig, lowerOwnPriority, BOX_ENV } from '../plugins/agent-companion/scripts/ci-budget.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Suite registry
// ---------------------------------------------------------------------------

function testFiles(cwd, relDir) {
  const dir = join(cwd, relDir);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => join(relDir, f));
}

// A suite with `testDir` is a node --test suite: ci-local runs it through
// runTestSuite() (reporters, concurrency cap, isolated re-run of failed
// files). One with `command` is run as a plain node script.
export const SUITES = {
  'scripts-tests': {
    // Runs from leak-check.yml's first step.
    workflowFile: '.github/workflows/leak-check.yml',
    testDir: 'scripts/tests',
  },
  'leak-check': {
    // Runs from leak-check.yml's second step.
    workflowFile: '.github/workflows/leak-check.yml',
    command: () => ['scripts/leak-check.mjs'],
  },
  'agent-companion-tests': {
    // Runs from agent-companion-tests.yml's only step. This is the suite
    // that needed fetch-depth: 0 (see readCheckoutDepth() below) because a
    // bench task-pack fixture pins a historical commit and reads it with
    // `git show <sha>:<path>`, which a depth-1 clone can't resolve.
    workflowFile: '.github/workflows/agent-companion-tests.yml',
    testDir: 'plugins/agent-companion/tests',
  },
};

export const SUITE_NAMES = Object.keys(SUITES);
export const DEFAULT_ORDER = ['scripts-tests', 'leak-check', 'agent-companion-tests'];

// ---------------------------------------------------------------------------
// Argument parsing (exported and unit-tested — see tests/ci-local-args.test.mjs)
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const opts = {
    suites: null, ciParity: false, prePushHook: false, withSuites: false, ref: 'HEAD', help: false,
    pushRemote: null, pushUrl: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--pre-push-hook') {
      opts.prePushHook = true;
      // git runs the hook as `pre-push <remote name> <remote URL>`, and
      // .githooks/pre-push passes both on: up to two plain arguments.
      const rest = [];
      while (rest.length < 2 && i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) rest.push(argv[i += 1]);
      [opts.pushRemote = null, opts.pushUrl = null] = rest;
      continue;
    }
    if (a === '--suite') {
      const name = argv[i += 1];
      if (!name) throw new Error('--suite requires a value');
      if (!SUITE_NAMES.includes(name)) {
        throw new Error(`unknown suite "${name}" (known: ${SUITE_NAMES.join(', ')})`);
      }
      opts.suites = opts.suites || [];
      opts.suites.push(name);
    } else if (a === '--ci-parity') {
      opts.ciParity = true;
    } else if (a === '--with-suites') {
      opts.withSuites = true;
    } else if (a === '--ref') {
      const ref = argv[i += 1];
      if (!ref) throw new Error('--ref requires a value');
      opts.ref = ref;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`unknown argument "${a}" (see --help)`);
    }
  }
  if (!opts.suites) opts.suites = [...DEFAULT_ORDER];
  return opts;
}

// ---------------------------------------------------------------------------
// Test concurrency (exported and unit-tested)
// ---------------------------------------------------------------------------

export const CONCURRENCY_ENV = 'CI_LOCAL_TEST_CONCURRENCY';
export const MAX_DEFAULT_CONCURRENCY = 8;

export function defaultTestConcurrency(cpuCount) {
  const n = Math.floor(Number(cpuCount) / 2);
  return Math.min(MAX_DEFAULT_CONCURRENCY, Math.max(1, Number.isFinite(n) ? n : 1));
}

// { value, source: 'env' | 'lease' | 'default', warning? }. Order: the env value, then the box a queue lease
// declared for this process ($AC_RESOURCE_BOX, when it is smaller than the default), then the default. A value
// that is not a positive integer is ignored with a warning, never half-applied.
export function resolveTestConcurrency(env = process.env, cpuCount = availableParallelism()) {
  const fallback = defaultTestConcurrency(cpuCount);
  const raw = env[CONCURRENCY_ENV];
  const bad = (name, v) => `ci-local: ignoring ${name}=${JSON.stringify(String(v))} (not a positive integer); using ${fallback}.`;
  if (raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n >= 1) return { value: n, source: 'env' };
    return { value: fallback, source: 'default', warning: bad(CONCURRENCY_ENV, raw) };
  }
  const boxRaw = env[BOX_ENV];
  if (boxRaw === undefined || String(boxRaw).trim() === '') return { value: fallback, source: 'default' };
  const box = Number(String(boxRaw).trim());
  if (!Number.isInteger(box) || box < 1) return { value: fallback, source: 'default', warning: bad(BOX_ENV, boxRaw) };
  return box < fallback ? { value: box, source: 'lease' } : { value: fallback, source: 'default' };
}

// ---------------------------------------------------------------------------
// Sharding (exported and unit-tested)
// ---------------------------------------------------------------------------

export const SHARD_ENV = 'CI_LOCAL_SHARD';

// { index, total } from "<index>/<total>" (1-based), null when unset, and
// { warning } for a malformed value (ignored, never half-applied: the whole
// suite runs). GitHub's matrix passes `${{ matrix.shard }}/N`.
export function resolveShard(env = process.env) {
  const raw = String(env[SHARD_ENV] ?? '').trim();
  if (!raw) return null;
  const m = /^(\d+)\/(\d+)$/.exec(raw);
  const index = m ? Number(m[1]) : 0;
  const total = m ? Number(m[2]) : 0;
  if (!m || index < 1 || total < 1 || index > total) {
    return { warning: `ci-local: ignoring ${SHARD_ENV}=${JSON.stringify(raw)} (want <index>/<total>, 1 <= index <= total); running every file.` };
  }
  return { index, total };
}

// Every total-th file, starting at index-1, of a sorted list: neighbouring
// files (often the same area, so alike in cost) land in different shards.
export function shardFiles(files, shard) {
  if (!shard || !shard.total) return files;
  return files.filter((_, i) => i % shard.total === shard.index - 1);
}

// ---------------------------------------------------------------------------
// Per-test timeout (exported and unit-tested)
// ---------------------------------------------------------------------------

export const TIMEOUT_ENV = 'CI_LOCAL_TEST_TIMEOUT_MS';
export const DEFAULT_TEST_TIMEOUT_MS = 120000;

// { value, source: 'env' | 'default', warning? }. Same shape and rules as
// resolveTestConcurrency: an env value that is not a positive integer (0 and
// Infinity included — an unbounded test is the failure this exists to stop)
// is ignored with a warning, never half-applied.
export function resolveTestTimeoutMs(env = process.env) {
  const raw = env[TIMEOUT_ENV];
  if (raw === undefined || String(raw).trim() === '') return { value: DEFAULT_TEST_TIMEOUT_MS, source: 'default' };
  const text = String(raw).trim();
  const n = Number(text);
  // Plain decimal digits only: Number() would also take '0x10' and '1e3'.
  if (/^[0-9]+$/.test(text) && Number.isSafeInteger(n) && n >= 1) return { value: n, source: 'env' };
  return {
    value: DEFAULT_TEST_TIMEOUT_MS,
    source: 'default',
    warning: `ci-local: ignoring ${TIMEOUT_ENV}=${JSON.stringify(String(raw))} (not a positive integer number of ms); using ${DEFAULT_TEST_TIMEOUT_MS}.`,
  };
}

function printHelp() {
  console.log(`ci-local.mjs — shared entry point for this repo's CI suites

  --suite <name>       run one suite (repeatable). One of: ${SUITE_NAMES.join(', ')}
                        default: run all three, in order.
  --ci-parity           run from a fresh shallow clone that mirrors GitHub
                        Actions: claude hidden from PATH, checkout depth read
                        from the relevant workflow file, LF line endings.
  --ref <ref>           with --ci-parity, the ref/sha to test (default: HEAD).
  --pre-push-hook [<remote> [<url>]]
                        read pushed refs from stdin (git pre-push protocol),
                        scan every pushed ref name and every pushed commit on
                        every ref for leaks and private names, and stop: the
                        test suites run on GitHub CI, not in the hook. <remote>
                        and <url> are the hook's own arguments (the
                        destination); only commits that destination already
                        has are skipped. Used by .githooks/pre-push.
  --with-suites         with --pre-push-hook, run the suites the refs require
                        after the scan (the pre-0.31.30 behaviour). Same as
                        env CI_LOCAL_PRE_PUSH_SUITES=1.

  env ${CONCURRENCY_ENV}=<n>
                        run at most n test files at once (default: half the
                        available CPUs, clamped to 1..${MAX_DEFAULT_CONCURRENCY}).
  env CI_LOCAL_BUDGET=<n>
                        total test workers for ALL ci-local runs on this machine
                        (default: half the logical cores). A busy machine means
                        fewer workers or a wait, never a failure; see
                        "node plugins/agent-companion/scripts/ci-budget.mjs status". CI_LOCAL_LOCK=0
                        skips the budget. Git/sh-heavy test files run in a
                        pass of their own (CI_LOCAL_HEAVY_MAX, CI_LOCAL_HEAVY_COST).
  env ${SHARD_ENV}=<i>/<n>
                        run only shard i of n of each suite's test files (every
                        n-th file; heavy files spread too). CI runs a matrix of
                        shards so each job is short.
  env ${TIMEOUT_ENV}=<ms>
                        fail any single test that runs longer than this, by
                        name (default: ${DEFAULT_TEST_TIMEOUT_MS}). Never 0 or unbounded.
                        The runner also force-exits once every test has
                        finished, so a leaked handle cannot hold the run open.

  A test file that fails is re-run once on its own. If it then passes it is
  reported as FLAKY ("flaky on isolated re-run"): not blocking by default,
  a failure under --ci-parity. todo tests are never counted as failures.
`);
}

// ---------------------------------------------------------------------------
// Ref classification for the pre-push hook (exported and unit-tested)
// ---------------------------------------------------------------------------

// wip/** and backup/** skip the SUITES on push (see CONTRIBUTING.md); main
// and release/** get the full --ci-parity treatment; everything else gets
// the normal (in-place) suite. Every ref, skipped or not, still gets the
// pushed-commit leak scan (see runPrePushHook).
export function classifyRef(refName) {
  const branch = String(refName || '').replace(/^refs\/heads\//, '');
  if (branch.startsWith('wip/') || branch.startsWith('backup/')) return 'skip';
  if (branch === 'main' || branch.startsWith('release/')) return 'parity';
  return 'normal';
}

// git's pre-push hook protocol: one line per pushed ref, whitespace-separated
// "<local ref> <local sha1> <remote ref> <remote sha1>". A push that deletes
// a ref sends local-sha1 as 40 zeros and local-ref as "(delete)"; those lines
// classify like any other ref name and simply run nothing useful against a
// deleted ref's sha, so callers should treat an all-zero local sha as a
// delete and skip it.
//
// Given a Buffer (the hook's raw stdin), each line also carries its two ref
// names as the exact bytes git sent (`localRefBytes`, `remoteRefBytes`): a
// ref name may be any bytes git allows, not only valid UTF-8, and the ref
// name scan reads them byte-exact. The string fields are their UTF-8 reading.
export function parsePrePushStdin(text) {
  if (Buffer.isBuffer(text)) return parsePrePushBytes(text);
  return String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [localRef, localSha, remoteRef, remoteSha] = line.split(/\s+/);
      return {
        localRef, localSha, remoteRef, remoteSha,
      };
    });
}

// Split `buf` on bytes for which `isSep(byte)` holds, dropping empty pieces.
function splitBytes(buf, isSep) {
  const out = [];
  let start = 0;
  for (let i = 0; i <= buf.length; i += 1) {
    if (i === buf.length || isSep(buf[i])) {
      if (i > start) out.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  return out;
}

function parsePrePushBytes(buf) {
  // A ref name cannot hold ASCII whitespace or a control character, so
  // splitting on those bytes is exact.
  const isSpace = (b) => b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0b || b === 0x0c;
  return splitBytes(buf, (b) => b === 0x0a)
    .map((line) => splitBytes(line, isSpace))
    .filter((fields) => fields.length > 0)
    .map(([localRefBytes, localSha, remoteRefBytes, remoteSha]) => ({
      localRef: localRefBytes?.toString('utf8'),
      localSha: localSha?.toString('latin1'),
      remoteRef: remoteRefBytes?.toString('utf8'),
      remoteSha: remoteSha?.toString('latin1'),
      localRefBytes,
      remoteRefBytes,
    }));
}

export function isDeletedRef(localSha) {
  return /^0+$/.test(String(localSha || ''));
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

// Running as a git hook (pre-push, etc.) means git already set GIT_DIR,
// GIT_WORK_TREE, GIT_CONFIG_PARAMETERS and friends in OUR process env, so
// that every plain `git` command the hook itself runs targets the repo the
// push came from — correct for git's own purposes, but fatal for us: every
// child process we spawn (a suite's own `git` calls, a suite's own clones,
// our own clone-and-tag machinery) inherits that same env, so a `git`
// command run with a DIFFERENT cwd (a fresh temp clone) still gets pointed
// at the ORIGINAL repo's gitdir regardless of cwd or `-C`, producing
// "fatal: this operation must be run in a work tree" and cross-repo
// remote/tag collisions inside what should be an independent checkout.
// Strip every GIT_*-prefixed var before spawning anything, so cwd-based git
// discovery works the way a suite run directly (not from a hook) expects.
export function stripGitEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (!/^GIT_/i.test(k)) out[k] = v;
  }
  return out;
}

function baseChildEnv() {
  return stripGitEnv(process.env);
}

function runNode(args, cwd, env) {
  const res = spawnSync(process.execPath, args, {
    cwd, env: env || baseChildEnv(), stdio: 'inherit', windowsHide: true,
  });
  if (res.error) {
    console.error(`ci-local: failed to run node ${args.join(' ')}: ${res.error.message}`);
    return { status: 1 };
  }
  return { status: res.status === null ? 1 : res.status };
}

function realSpawnGit(args, opts) {
  return spawnSync('git', args, opts);
}

// Test-only seam: every git invocation this module makes goes through
// spawnGitImpl, so scripts/tests/*.test.mjs can record/observe them (e.g. to
// prove parity mode never runs `git tag` or `git update-ref` against the
// source repo) without monkeypatching node:child_process itself — its
// exports are non-configurable, so mock.method() on spawnSync fails outright
// (`TypeError: Cannot redefine property: spawnSync`); confirmed empirically.
let spawnGitImpl = realSpawnGit;

export function setGitSpawnerForTests(fn) {
  spawnGitImpl = fn || realSpawnGit;
}

function git(cwd, args) {
  const res = spawnGitImpl(args, {
    cwd, env: baseChildEnv(), encoding: 'utf8', windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.error?.message || '').trim()}`);
  }
  return res.stdout;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows can hold a brief lock on a just-used file (git.exe / node.exe
// handles closing asynchronously); retry the removal a few times rather than
// failing the whole run over cleanup.
function rmDirWithRetries(dir, attempts = 6) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i === attempts - 1) {
        console.error(`ci-local: warning — could not remove temp dir ${dir}: ${err.message}`);
        return;
      }
      sleepSync(150 * (i + 1));
    }
  }
}

// Strip any PATH entry that would resolve one of `names` — used to hide
// `claude` the way the GitHub Actions runner lacks it. A dropped entry that
// also holds one of `keep` (node: an npm-global `claude` shim sits beside
// node in the same dir on Windows nvm and some Linux setups) is not lost
// whole: it is replaced, in place, by `keepDir` holding only links to those
// executables, so a `node` spawned by a test, a hook or a bash script still
// resolves, as it does on the runner. Without `keepDir` the entry is dropped,
// and so is an entry whose link and copy both fail (warned, not fatal: the
// parity run carries on as it did before keepDir existed).
export function hideFromPath(env, names, keep = [], keepDir = null, ops = {}) {
  const link = ops.link || linkSync;
  const copy = ops.copy || copyFileSync;
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const dirs = String(env[pathKey] || '').split(delimiter).filter(Boolean);
  const kept = [];
  for (const dir of dirs) {
    if (!names.some((name) => existsSync(join(dir, name)))) { kept.push(dir); continue; }
    if (!keepDir) continue;
    let linked = false;
    for (const k of keep) {
      const src = join(dir, k);
      if (!existsSync(src)) continue;
      const dst = join(keepDir, k);
      if (!existsSync(dst)) {
        try {
          try { link(realpathSync(src), dst); } catch { copy(src, dst); }
        } catch (err) {
          console.error(`ci-local: warning — could not expose ${src} to the parity run (${err.message}); dropping ${dir} from PATH`);
          continue;
        }
      }
      linked = true;
    }
    if (linked && !kept.includes(keepDir)) kept.push(keepDir);
  }
  return { ...env, [pathKey]: kept.join(delimiter) };
}

const CLAUDE_BIN_NAMES = ['claude', 'claude.exe', 'claude.cmd', 'claude.ps1'];
const KEEP_BIN_NAMES = ['node', 'node.exe'];

// Read the checkout depth a workflow file asks for, at the given path. A
// missing `fetch-depth:` line means actions/checkout's own default, which is
// 1 (shallow). This is a small regex, not a YAML parser — each workflow file
// here has exactly one Checkout step, so this is deliberately simple rather
// than pulling in a YAML dependency for one integer.
export function readCheckoutDepth(workflowPath) {
  if (!existsSync(workflowPath)) return 1;
  const text = readFileSync(workflowPath, 'utf8');
  const m = text.match(/fetch-depth:\s*(\d+)/);
  return m ? Number(m[1]) : 1;
}

// --ci-parity used to mark the commit under test with a temporary tag
// (`ci-local-parity-<pid>-<ts>`) in REPO_ROOT so a same-disk `git clone
// --branch <tag>` could reach it, then deleted the tag in a `finally`. A
// kill (Ctrl-C, taskkill) never reaches `finally`, so the tag was left
// behind — a ref written into the REAL repo's shared refs, which every
// worktree and session here shares. This repo is public and multi-worktree;
// parity mode must never write a ref into REPO_ROOT, killed or not.
//
// Fetching the exact commit by SHA with `uploadpack.allowAnySHA1InWant`
// reaches the same object without a ref existing for it at all — no tag,
// no branch, nothing to leak if the process dies mid-fetch. See
// fetchShaIntoTempRepo() below.

// Fetches exactly `sha` out of `repoRoot`'s local object store into a fresh
// repo at `dest` (created by the caller, e.g. via mkdtempSync), at the given
// depth — without creating or touching any ref in `repoRoot`.
//
// `git init` + `git fetch <path> <sha>` (rather than `git clone --branch`)
// is what makes this ref-free: a bare SHA is not something a normal fetch
// will serve unless the server side allows it, so
// `--upload-pack "git -c uploadpack.allowAnySHA1InWant=true upload-pack"`
// spawns upload-pack against REPO_ROOT with that one option turned on for
// this fetch only — REPO_ROOT's own on-disk config is never written to.
// Verified on both Git for Windows and Git Bash: fetching a SHA that is
// several commits behind every existing ref's tip succeeds, and
// `for-each-ref` on the source repo is unchanged afterward.
//
// -c core.autocrlf=input on the fresh repo keeps LF bytes as LF on checkout,
// matching a Linux CI runner regardless of this machine's global git
// config — same reason the old `clone` used `-c core.autocrlf=input`.
//
// depth === 0 means "no --depth flag", i.e. full history reachable from
// that one SHA — this mirrors what fetch-depth: 0 is actually FOR here (an
// object being reachable via `git show <sha>:<path>`), not a literal
// all-branches-and-tags mirror of actions/checkout's fetch-depth: 0, which
// would be far slower against a 90-branch local repo for no benefit to the
// thing being tested. Documented limitation, not an oversight.
export function fetchShaIntoTempRepo(dest, repoRoot, sha, depth) {
  // cwd is irrelevant to `git init <path>` (it takes the target as an
  // explicit argument) — repoRoot is passed only because git() requires a
  // cwd; nothing here is read from or written to it.
  git(repoRoot, ['init', '-q', dest]);
  git(dest, ['config', 'core.autocrlf', 'input']);

  const fetchArgs = ['fetch', '-q'];
  if (depth > 0) fetchArgs.push('--depth', String(depth));
  fetchArgs.push('--upload-pack', 'git -c uploadpack.allowAnySHA1InWant=true upload-pack', repoRoot, sha);
  git(dest, fetchArgs);
  git(dest, ['checkout', '-q', 'FETCH_HEAD']);

  // A plain `git fetch <path> <sha>` (no named remote) leaves `dest` with no
  // `origin` at all, unlike the old `clone`, which always created one.
  // leak-check.mjs's own-repo-name exemption (ownRepoNames()) reads `git
  // remote get-url origin` to recognize this repo's own public owner/repo
  // name (e.g. in README.md's install instructions) as NOT a leak; add an
  // `origin` pointing at REPO_ROOT's real origin (if it has one) so this
  // suite sees exactly what CI sees.
  try {
    const realOrigin = git(repoRoot, ['remote', 'get-url', 'origin']).trim();
    if (realOrigin) git(dest, ['remote', 'add', 'origin', realOrigin]);
  } catch {
    // REPO_ROOT has no `origin` remote configured — nothing to propagate.
  }
}

// One-time, local-only cleanup of tags a PRE-FIX version of this script left
// behind in REPO_ROOT (see the note above fetchShaIntoTempRepo). Runs on
// every invocation — cheap and a no-op once the leftovers are gone — and
// never touches the remote: `git tag -d` only ever removes a local ref.
export function cleanupLegacyParityTags(repoRoot) {
  let output;
  try {
    output = git(repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/tags/ci-local-parity-*']);
  } catch (err) {
    console.error(`ci-local: warning — could not check for legacy parity tags: ${err.message}`);
    return;
  }
  const refs = output.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const ref of refs) {
    const tagName = ref.replace(/^refs\/tags\//, '');
    try {
      git(repoRoot, ['tag', '-d', tagName]);
      console.log(`ci-local: removed leftover legacy parity tag ${tagName} (local only, never touched the remote).`);
    } catch (err) {
      console.error(`ci-local: warning — could not remove legacy parity tag ${tagName}: ${err.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Interrupt handling and stale temp-dir cleanup
// ---------------------------------------------------------------------------

// Temp dirs currently "live" (created, not yet cleaned up) across every
// parity run this process has started. A signal handler can only clean up
// what it knows about, so every mkdtempSync'd dir used for parity is added
// here on creation and removed once rmDirWithRetries has run on it.
const activeTempDirs = new Set();

function trackTempDir(dir) {
  activeTempDirs.add(dir);
  return dir;
}

function untrackTempDir(dir) {
  rmDirWithRetries(dir);
  activeTempDirs.delete(dir);
}

let signalHandlersRegistered = false;

// Best-effort: on POSIX (and an interactive Ctrl-C on Windows) this runs
// before exit and removes whatever temp dirs this process created. A
// programmatic hard kill (taskkill /F, or Windows' unconditional
// termination of a signalled child process) bypasses any JS handler
// entirely — that gap is exactly why sweepStaleTempDirs() below exists as a
// second, independent line of defense that does not depend on this handler
// having run.
export function registerSignalHandlers() {
  if (signalHandlersRegistered) return;
  signalHandlersRegistered = true;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      console.error(`\nci-local: caught ${signal} — removing ${activeTempDirs.size} temp dir(s) before exit.`);
      for (const dir of [...activeTempDirs]) untrackTempDir(dir);
      process.exit(1);
    });
  }
}

const STALE_TEMP_DIR_RE = /^ci-local-(?:peek|parity|results)-(\d+)-/;
const DEFAULT_STALE_SWEEP_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour, per spec.

function staleSweepMaxAgeMs() {
  // Testability knob only: an integration test needs to prove a leftover
  // dir gets swept without actually waiting an hour. Not documented in
  // --help; normal use always gets the 1-hour default.
  const override = Number(process.env.CI_LOCAL_STALE_SWEEP_MAX_AGE_MS);
  return Number.isFinite(override) && override >= 0 ? override : DEFAULT_STALE_SWEEP_MAX_AGE_MS;
}

// Pure selection logic: given the basenames found under a temp root, decide
// which look like OUR leftover dirs (name matches the ci-local-<kind>-<pid>-
// pattern), are older than maxAgeMs, and whose owning pid is no longer
// alive. Every input is injected (no fs/process access in here) so this is
// unit-testable without touching a real filesystem or spawning anything.
export function selectStaleTempDirs(names, {
  now, maxAgeMs, getMtimeMs, isPidAlive,
}) {
  const stale = [];
  for (const name of names) {
    const m = STALE_TEMP_DIR_RE.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    const mtimeMs = getMtimeMs(name);
    if (mtimeMs == null) continue;
    if (now - mtimeMs < maxAgeMs) continue;
    if (isPidAlive(pid)) continue;
    stale.push(name);
  }
  return stale;
}

function isPidAliveReal(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    // Signal 0 sends nothing; it only checks whether the pid could be
    // signalled, i.e. whether it currently exists.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but we can't signal it — still alive. ESRCH (or
    // anything else) means it's gone.
    return err.code === 'EPERM';
  }
}

// Startup sweep: removes our own leftover temp dirs from a PRIOR run that
// never reached its `finally` (killed mid-run) or its signal handler
// (hard-killed). Runs on every invocation; a clean prior run leaves nothing
// to find, so this is a no-op in the common case.
export function sweepStaleTempDirs(root = tmpdir(), overrides = {}) {
  const {
    maxAgeMs = staleSweepMaxAgeMs(), now = Date.now(), isPidAlive = isPidAliveReal,
  } = overrides;
  let names;
  try {
    names = readdirSync(root);
  } catch (err) {
    console.error(`ci-local: warning — could not read ${root} for the stale temp-dir sweep: ${err.message}`);
    return [];
  }
  const stale = selectStaleTempDirs(names, {
    now,
    maxAgeMs,
    getMtimeMs: (name) => {
      try {
        return statSync(join(root, name)).mtimeMs;
      } catch {
        return null;
      }
    },
    isPidAlive,
  });
  for (const name of stale) {
    const full = join(root, name);
    rmDirWithRetries(full);
    console.log(`ci-local: startup sweep removed stale temp dir ${full} (owning process no longer running).`);
  }
  return stale;
}

// ---------------------------------------------------------------------------
// Suite execution
// ---------------------------------------------------------------------------

const HUMAN_REPORTER = pathToFileURL(join(__dirname, 'ci-reporters', 'human.mjs')).href;
const RESULTS_REPORTER = pathToFileURL(join(__dirname, 'ci-reporters', 'results.mjs')).href;

// Read the results reporter's JSON lines: node's run-wide counts (the
// summary with no file) and the absolute paths of the files that had a real
// (non-todo) failure.
export function readResults(text) {
  let counts = null;
  const failedFiles = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'summary' && !ev.file && ev.counts) counts = ev.counts;
    else if (ev.type === 'fail' && ev.file) failedFiles.add(ev.file);
  }
  return { counts, failedFiles: [...failedFiles] };
}

// One `node --test` run over `files` (paths relative to cwd, or absolute),
// with both ci-local reporters, the concurrency cap, the per-test timeout and
// --test-force-exit (see the header). Returns { status, counts, failedFiles }.
function nodeTestOnce(files, cwd, env, concurrency, timeoutMs, spawnNode) {
  const dir = trackTempDir(mkdtempSync(join(tmpdir(), `ci-local-results-${process.pid}-`)));
  try {
    const resultsFile = join(dir, 'results.jsonl');
    const args = [
      '--test',
      `--test-concurrency=${concurrency}`,
      `--test-timeout=${timeoutMs}`,
      '--test-force-exit',
      `--test-reporter=${HUMAN_REPORTER}`, '--test-reporter-destination=stdout',
      `--test-reporter=${RESULTS_REPORTER}`, `--test-reporter-destination=${resultsFile}`,
      ...files,
    ];
    const { status } = spawnNode(args, cwd, env);
    let text = '';
    try { text = readFileSync(resultsFile, 'utf8'); } catch { /* reporter never ran: no results */ }
    const { counts, failedFiles } = readResults(text);
    return { status, counts, failedFiles: failedFiles.map((f) => resolve(cwd, f)) };
  } finally {
    untrackTempDir(dir);
  }
}

// Run a node --test suite. A file that fails is re-run ONCE on its own; if
// every such file then passes, the outcome is 'flaky' ("flaky on isolated
// re-run"), which blocks only when `ciParity` is set. Returns
// { status, outcome: 'pass'|'fail'|'flaky', counts, flakyFiles, failedFiles }.
// `log`/`spawnNode` are seams for tests; the defaults print to the console
// and spawn the real node with inherited stdio.
export function runTestSuite({
  files, cwd, env = baseChildEnv(), ciParity = false,
  concurrency = resolveTestConcurrency().value,
  timeoutMs = resolveTestTimeoutMs().value,
  log = (m) => console.log(m), spawnNode = runNode,
}) {
  const first = nodeTestOnce(files, cwd, env, concurrency, timeoutMs, spawnNode);
  const base = { counts: first.counts, flakyFiles: [], failedFiles: [] };
  if (first.status === 0) return { ...base, status: 0, outcome: 'pass' };
  if (first.failedFiles.length === 0) {
    // Non-zero exit with no attributable file (a crash before any test ran,
    // a reporter failure): nothing to re-run, so it is a plain failure.
    return { ...base, status: 1, outcome: 'fail' };
  }
  const flakyFiles = [];
  const failedFiles = [];
  for (const file of first.failedFiles) {
    const rel = relative(cwd, file) || file;
    log(`\nci-local: ${rel} failed in the full run — re-running it ONCE on its own.`);
    const again = nodeTestOnce([file], cwd, env, 1, timeoutMs, spawnNode);
    if (again.status === 0) flakyFiles.push(rel);
    else failedFiles.push(rel);
  }
  if (failedFiles.length) return { ...base, status: 1, outcome: 'fail', flakyFiles, failedFiles };
  return { ...base, status: ciParity ? 1 : 0, outcome: 'flaky', flakyFiles, failedFiles };
}

// ---------------------------------------------------------------------------
// Heavy lane and the shared budget (plugins/agent-companion/scripts/ci-budget.mjs)
// ---------------------------------------------------------------------------

// The ONE list of git/sh-spawn-heavy test files: each runs in the heavy pass of
// its suite, under heavy leases (see the header). A pattern matches a test
// file's name without `.test.mjs`; `*` matches any run of characters. Add a
// file when its tests spawn git or sh dozens of times. Measured 2026-10-13 by
// counting spawn and exec call sites, helper calls included: a file at 15 or more
// git/sh sites is on the list.
export const HEAVY_TEST_FILES = [
  'memory-vault*', // memory-vault, -byte-exact (73 sites), -git-env (49), -refusal-advice (34), -safe-directory (16), ...
  'git-brief*', // git-brief (50)
  'ci-local-parity', // 21
  'push-scan', // 77
  'publication-sweep', // 62
  'pre-push-hook-tree', // 18
];

function globToRegExp(glob) {
  return new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

export function isHeavyTestFile(file, patterns = HEAVY_TEST_FILES) {
  const base = String(file).split(/[\\/]/).pop().replace(/\.test\.mjs$/, '');
  return patterns.some((p) => globToRegExp(p).test(base));
}

// { normal, heavy }, both in the input order.
export function splitHeavy(files, patterns = HEAVY_TEST_FILES) {
  const normal = [];
  const heavy = [];
  for (const f of files) (isHeavyTestFile(f, patterns) ? heavy : normal).push(f);
  return { normal, heavy };
}

// A run of only single scripts (`--suite leak-check`) is a targeted run: one
// worker, an express lease that never queues. Anything with a node --test suite
// is a full run. ci-local has no per-file mode.
export function leaseKindFor(suiteNames) {
  const names = suiteNames?.length ? suiteNames : DEFAULT_ORDER;
  return names.every((n) => !SUITES[n]?.testDir) ? 'targeted' : 'full';
}

// One run's budget lease, resized between phases. `acquireLease` and `cfg` are
// seams for tests. plain(desired) and heavy(want) return the --test-concurrency
// to pass to node; release() gives the lease back (idempotent).
export function createBudgetSession({
  kind = 'full', acquireLease = acquire, cfg = resolveBudgetConfig(),
  log = (m) => console.log(m), label = 'ci-local', worktree = REPO_ROOT,
} = {}) {
  let lease = null;
  let lastLogged = 0;
  const open = (desired) => {
    lease = acquireLease(kind === 'targeted'
      ? { kind: 'targeted', label, worktree }
      : { kind: 'full', desired, label, worktree });
  };
  return {
    kind,
    get lease() { return lease; },
    heavyMax: cfg.heavyMax,
    // Test files per worker in one slice of a long pass (0: the whole pass at once).
    sliceFactor: kind === 'targeted' ? 0 : (cfg.sliceFactor ?? 0),
    // Workers for the next stretch of work. Every call after the first re-samples the
    // machine (a loaded machine admits one worker), so a long pass, run in slices,
    // sees the load as it is now and not as it was at admission.
    plain(desired) {
      const fresh = !lease;
      if (fresh) open(desired);
      else if (kind !== 'targeted') lease.resize({ units: desired, heavy: 0 }, { resample: true });
      const got = Math.max(1, lease.units);
      if (!fresh && kind !== 'targeted' && got < desired && got !== lastLogged) {
        lastLogged = got;
        log(`ci-local: the CI budget is busy: running with ${got} of ${desired} test workers.`);
      }
      return got;
    },
    heavy(want) {
      if (!lease) open(1);
      if (kind === 'targeted') return 1;
      lease.resize({ units: 0, heavy: want }, { wait: true });
      return Math.max(1, lease.heavy);
    },
    // Back to one plain worker, so a lease does not sit on a big grant between phases.
    settle() {
      if (lease && kind !== 'targeted') lease.resize({ units: 1, heavy: 0 });
    },
    release() {
      if (lease) lease.release();
      lease = null;
    },
  };
}

let budgetSession = null;
let budgetKind = 'full';

export function setBudgetKind(kind) {
  budgetKind = kind === 'targeted' ? 'targeted' : 'full';
  if (budgetSession && budgetSession.kind !== budgetKind) { budgetSession.release(); budgetSession = null; }
}

function getBudgetSession() {
  budgetSession ??= createBudgetSession({ kind: budgetKind });
  return budgetSession;
}

export function releaseBudget() {
  if (budgetSession) budgetSession.release();
  budgetSession = null;
}

// Fold the passes of one suite into one result (counts added, files joined,
// the worst outcome wins).
export function mergeSuiteResults(parts) {
  if (parts.length === 1) return parts[0];
  const counts = parts.some((p) => p.counts)
    ? parts.reduce((acc, p) => {
      for (const [k, v] of Object.entries(p.counts || {})) acc[k] = (acc[k] ?? 0) + (Number(v) || 0);
      return acc;
    }, {})
    : null;
  const outcome = parts.some((p) => p.outcome === 'fail') ? 'fail' : parts.some((p) => p.outcome === 'flaky') ? 'flaky' : 'pass';
  return {
    status: parts.some((p) => p.status !== 0) ? 1 : 0,
    outcome,
    counts,
    flakyFiles: parts.flatMap((p) => p.flakyFiles || []),
    failedFiles: parts.flatMap((p) => p.failedFiles || []),
  };
}

// A node --test suite under the budget: the regular files first, with the
// workers the lease granted, then the heavy files in a pass of their own.
export function runBudgetedTests({
  files, cwd, env, ciParity, budget, concurrency = resolveTestConcurrency().value,
  run = runTestSuite, log = (m) => console.log(m),
}) {
  const all = splitHeavy(files, budget.heavyMax > 0 && budget.kind !== 'targeted' ? HEAVY_TEST_FILES : []);
  // CI_LOCAL_SHARD=<i>/<n>: this run takes every n-th file of each lane (the
  // heavy files are spread over the shards too), so a matrix of n jobs covers
  // every file once.
  const shard = resolveShard(env);
  if (shard?.warning) log(shard.warning);
  const normal = shard?.total ? shardFiles(all.normal, shard) : all.normal;
  const heavy = shard?.total ? shardFiles(all.heavy, shard) : all.heavy;
  if (shard?.total) {
    log(`ci-local: shard ${shard.index}/${shard.total}: ${normal.length + heavy.length} of ${files.length} test file(s).`);
    if (!normal.length && !heavy.length) {
      return { status: 0, outcome: 'pass', counts: null, flakyFiles: [], failedFiles: [] };
    }
  }
  const parts = [];
  // The regular files run in slices of `sliceFactor` files per worker, and each slice
  // asks the budget again for its workers, which re-samples the machine: a long pass
  // follows the load instead of holding the grant it won at admission. A pass of
  // up to one slice, or sliceFactor 0, is a single run.
  const factor = Math.max(0, Math.trunc(budget.sliceFactor || 0));
  let rest = normal;
  while (rest.length) {
    const n = budget.plain(concurrency);
    const size = factor > 0 ? Math.max(1, n * factor) : rest.length;
    const slice = rest.length > size ? rest.slice(0, size) : rest;
    rest = rest.slice(slice.length);
    parts.push(run({ files: slice, cwd, env, ciParity, concurrency: n }));
  }
  if (heavy.length) {
    const want = Math.max(1, Math.min(budget.heavyMax, heavy.length, concurrency));
    const n = budget.heavy(want);
    log(`\nci-local: heavy lane: ${heavy.length} git/sh-heavy test file(s), ${n} at a time.`);
    parts.push(run({ files: heavy, cwd, env, ciParity, concurrency: n }));
    budget.settle();
  }
  return parts.length ? mergeSuiteResults(parts) : run({ files: [], cwd, env, ciParity, concurrency: 1 });
}

function runSuiteIn(name, cwd, env, ciParity) {
  const suite = SUITES[name];
  const budget = getBudgetSession();
  if (suite.testDir) {
    return runBudgetedTests({
      files: testFiles(cwd, suite.testDir), cwd, env, ciParity, budget,
    });
  }
  budget.plain(1); // one script, one worker
  const res = runNode(suite.command(cwd), cwd, env);
  return { ...res, outcome: res.status === 0 ? 'pass' : 'fail' };
}

function runSuiteLocal(name) {
  return runSuiteIn(name, REPO_ROOT, baseChildEnv(), false);
}

function runSuiteParity(name, ref) {
  const suite = SUITES[name];
  const dirsToClean = [];
  const sha = git(REPO_ROOT, ['rev-parse', ref]).trim();
  try {
    // Step 1: a depth-1 peek clone, purely to read the workflow file AS IT
    // EXISTED AT THIS COMMIT. That is what tells parity mode the real
    // checkout depth to use, instead of guessing or hardcoding one.
    const peekDir = trackTempDir(mkdtempSync(join(tmpdir(), `ci-local-peek-${process.pid}-`)));
    dirsToClean.push(peekDir);
    fetchShaIntoTempRepo(peekDir, REPO_ROOT, sha, 1);
    const depth = readCheckoutDepth(join(peekDir, suite.workflowFile));

    let workDir = peekDir;
    if (depth !== 1) {
      workDir = trackTempDir(mkdtempSync(join(tmpdir(), `ci-local-parity-${process.pid}-`)));
      dirsToClean.push(workDir);
      fetchShaIntoTempRepo(workDir, REPO_ROOT, sha, depth);
    }

    const binDir = trackTempDir(mkdtempSync(join(tmpdir(), `ci-local-parity-${process.pid}-bin-`)));
    dirsToClean.push(binDir);
    const env = hideFromPath(baseChildEnv(), CLAUDE_BIN_NAMES, KEEP_BIN_NAMES, binDir);
    return runSuiteIn(name, workDir, env, true);
  } finally {
    for (const d of dirsToClean) untrackTempDir(d);
  }
}

function runSuite(name, ciParity, ref) {
  // Take the lease before the first suite (before a parity clone too), so many
  // worktrees' hooks share the budget instead of piling up.
  const budget = getBudgetSession();
  if (!budget.lease) budget.plain(SUITES[name].testDir ? resolveTestConcurrency().value : 1);
  return ciParity ? runSuiteParity(name, ref) : runSuiteLocal(name);
}

// "pass N · fail N · todo N · skipped N" (+ "cancelled N" when non-zero),
// straight from node's own counts. A todo is its own word, never a failure.
export function formatCounts(counts) {
  if (!counts) return '';
  const parts = [
    `pass ${counts.passed ?? 0}`,
    `fail ${counts.failed ?? 0}`,
    `todo ${counts.todo ?? 0}`,
    `skipped ${counts.skipped ?? 0}`,
  ];
  if (counts.cancelled) parts.push(`cancelled ${counts.cancelled}`);
  return parts.join(' · ');
}

// One summary line per suite. Exported so the exact wording is tested.
export function formatSummaryLine(r, ciParity = false) {
  const tag = { pass: 'PASS', fail: 'FAIL', flaky: 'FLAKY' }[r.outcome] || (r.status === 0 ? 'PASS' : 'FAIL');
  let line = `  ${tag.padEnd(5)}  ${r.name}`;
  const counts = formatCounts(r.counts);
  if (counts) line += `  (${counts})`;
  if (r.failedFiles?.length) line += ` — failed again on isolated re-run: ${r.failedFiles.join(', ')}`;
  if (r.flakyFiles?.length) {
    line += ` — flaky on isolated re-run: ${r.flakyFiles.join(', ')}`;
    if (r.outcome === 'flaky') line += ciParity ? ' (--ci-parity: counts as a failure)' : ' (not blocking; --ci-parity would block)';
  }
  return line;
}

// The loud notice for a flaky outcome, or null.
export function flakyBanner(results, ciParity = false) {
  const flaky = results.flatMap((r) => r.flakyFiles || []);
  if (flaky.length === 0) return null;
  return [
    '',
    '!!! ci-local: FLAKY — failed in the full run, passed when re-run on its own:',
    ...flaky.map((f) => `!!!   ${f}`),
    ciParity
      ? '!!! --ci-parity treats this as a failure.'
      : '!!! Not blocking this run; --ci-parity (and a push to main or release/**) blocks on it. Fix or report the flake.',
  ].join('\n');
}

function printSummary(results, ciParity = false) {
  console.log('\nci-local summary:');
  for (const r of results) console.log(formatSummaryLine(r, ciParity));
  const banner = flakyBanner(results, ciParity);
  if (banner) console.log(banner);
}

// ---------------------------------------------------------------------------
// pre-push hook mode
// ---------------------------------------------------------------------------

// `s` with this machine's home directory (native, forward-slash and MSYS
// /c/... spellings) shown as "~" — never print an expanded home path. The
// same function as push-scan.mjs's scrubHome(), kept here because this file
// must load on its own (push-scan is imported lazily, and only here).
export function scrubHomeDir(s, home = homedir()) {
  let out = String(s);
  if (!home) return out;
  const variants = new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')]);
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(home);
  if (drive) variants.add(`/${drive[1]}/${drive[2].replace(/\\/g, '/')}`);
  for (const v of [...variants].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '~');
  }
  return out;
}

// The default pushed-commit scan: scripts/push-scan.mjs over every pushed
// ref, against this repository, for the destination `target` ({ remote,
// url }: the hook's two arguments). Imported lazily so a plain suite run (and
// a copy of this file on its own, as ci-local-parity.test.mjs builds) never
// loads it.
async function defaultPushScan(refs, target = {}) {
  const { runPushScan } = await import(pathToFileURL(join(__dirname, 'push-scan.mjs')).href);
  return runPushScan({
    repo: REPO_ROOT, pushes: refs, env: process.env, remote: target.remote || null, remoteUrl: target.url || null,
  });
}

// A ref name printed when the scan gave no redactor for it: never the name.
const WITHHELD_REF = '[ref name withheld]';

function defaultRunSuites(cls, localSha) {
  const ciParity = cls === 'parity';
  const results = DEFAULT_ORDER.map((name) => ({ name, ...runSuite(name, ciParity, localSha) }));
  printSummary(results, ciParity);
  return results;
}

// The pre-push gate, with its two effects injectable for tests:
//   1. `scan(refs, { remote, url })` — the pushed-commit and ref-name leak
//      scan, over EVERY ref (wip/** and backup/** included), for the
//      destination the hook was given. A non-zero status blocks the push;
//      the suites are not run. Its result's `showRef(ref)` is how a ref name
//      is printed here; without one, no ref name is printed at all.
//   2. `runSuites(cls, localSha)` — the suites each non-skipped ref needs,
//      once per (class, sha).
// Returns the hook's exit status.
export async function prePushGate(refs, {
  scan = defaultPushScan, runSuites = defaultRunSuites,
  log = (m) => console.log(m), err = (m) => console.error(m),
  remote = null, url = null, suites = true,
} = {}) {
  const live = refs.filter((r) => !isDeletedRef(r.localSha));
  if (live.length === 0) {
    log('ci-local pre-push: no refs to check.');
    return 0;
  }

  log(`ci-local pre-push: scanning the commits on ${live.length} pushed ref(s) (every ref, wip/** and backup/** included) for leaks and private names.`);
  let scanRes;
  try {
    scanRes = await scan(live, { remote, url });
  } catch (e) {
    // push-scan redacts its own errors; a failure to even load it (a module
    // error names a file path) gets the home directory shown as "~" here.
    err(`ci-local pre-push: BLOCKED — the pushed-commit scan could not run: ${scrubHomeDir(e && e.message ? e.message : String(e))}`);
    return 1;
  }
  if (!scanRes || scanRes.status !== 0) {
    err('\nci-local pre-push: BLOCKED — the pushed-commit scan found something (above). Nothing was pushed.');
    err('Never use --no-verify to get past it; see CONTRIBUTING.md.');
    return 1;
  }

  const showRef = typeof scanRes.showRef === 'function'
    ? (r) => scanRes.showRef(r.remoteRefBytes ?? r.remoteRef)
    : () => WITHHELD_REF;
  if (!suites) {
    // Scan-only (the hook's default since 0.31.30): the suites run on GitHub
    // CI (Linux; Windows runs locally), so a push costs seconds and takes no lease.
    log('\nci-local pre-push: scan passed. The test suites run on GitHub CI, not here (node scripts/ci-local.mjs runs them by hand).');
    return 0;
  }
  let overallStatus = 0;
  let flaky = false;
  const ran = new Set();
  for (const r of live) {
    const { remoteRef, localSha } = r;
    const cls = classifyRef(remoteRef);
    if (cls === 'skip') {
      log(`ci-local pre-push: suites skipped for ${showRef(r)} (wip/** or backup/**, per CONTRIBUTING.md); its commits were scanned above.`);
      continue;
    }
    const key = `${cls}:${localSha}`;
    if (ran.has(key)) continue;
    ran.add(key);
    log(`\nci-local pre-push: ${showRef(r)} -> ${cls === 'parity' ? 'full suite, --ci-parity' : 'full suite'} against ${localSha}.`);
    const results = await runSuites(cls, localSha);
    if (results.some((r) => r.status !== 0)) overallStatus = 1;
    if (results.some((r) => r.outcome === 'flaky')) flaky = true;
  }

  if (overallStatus !== 0) {
    err('\nci-local pre-push: BLOCKED — fix the failing suite(s) above before pushing.');
    err('Never use --no-verify; see CONTRIBUTING.md.');
  } else if (flaky) {
    log('\nci-local pre-push: required checks passed, WITH A FLAKY TEST FILE (see the !!! notice above). Pushing; fix or report the flake.');
  } else {
    log('\nci-local pre-push: all required checks passed.');
  }
  return overallStatus;
}

// The pre-push gate must test the tree being PUSHED. git runs the hook in
// that work tree's root, so `git rev-parse --show-toplevel` from our cwd
// names it; REPO_ROOT is wherever THIS copy of ci-local.mjs lives. They
// differ when core.hooksPath is an absolute path into another checkout and
// that checkout's hook (or an older one that roots itself on $0) ran this
// copy: the suites would then run against the other checkout's files, never
// the pushed branch's. Returns null when they match, else the reason to block.
// Pure: `toplevel` is what git said (null if it failed); `real` resolves a
// path to its canonical spelling (case, 8.3 short names, symlinks). `platform`
// and `pathMod` are injectable so the Windows rules (case-insensitive, either
// separator) are testable on every OS; they default to the real ones.
export function hookTreeMismatch(repoRoot, toplevel, {
  real = (p) => realpathSync.native(p), platform = process.platform,
  pathMod = platform === 'win32' ? win32 : posix,
} = {}) {
  if (!toplevel) {
    return 'could not find the work tree being pushed (git rev-parse --show-toplevel failed)';
  }
  const canon = (p) => {
    const abs = pathMod.resolve(p);
    let out;
    try { out = real(abs); } catch { out = abs; }
    return platform === 'win32' ? pathMod.resolve(out).toLowerCase() : out;
  };
  if (canon(repoRoot) === canon(toplevel)) return null;
  return `this ci-local.mjs belongs to ${scrubHomeDir(pathMod.resolve(repoRoot))}, but the tree being pushed is ${scrubHomeDir(pathMod.resolve(toplevel))}`;
}

// Same question the hook asks (see .githooks/pre-push): the cwd's work tree,
// unless the caller named one explicitly with GIT_WORK_TREE (git --work-tree),
// in which case GIT_DIR and GIT_WORK_TREE are kept so git answers with that tree.
function pushedTreeToplevel(procEnv = process.env, { honourWorkTree = true } = {}) {
  const env = baseChildEnv();
  if (honourWorkTree && procEnv.GIT_WORK_TREE) {
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE']) if (procEnv[k]) env[k] = procEnv[k];
  }
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: process.cwd(), env, encoding: 'utf8', windowsHide: true,
  });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

// An exported GIT_WORK_TREE is indistinguishable from an explicit --work-tree
// (git exports the same variable), so the gate follows it. When that names a
// different tree than the cwd's own, say so: a stale export would otherwise
// gate another checkout without a word. Returns the warning line, or null when
// there is nothing to say. Reuses hookTreeMismatch, so the comparison is
// realpath- and (on win32) case-aware.
export function workTreeOverrideWarning(honoured, own, opts) {
  if (!honoured || !own || hookTreeMismatch(honoured, own, opts) === null) return null;
  const pathMod = opts?.pathMod ?? (process.platform === 'win32' ? win32 : posix);
  const show = (p) => scrubHomeDir(pathMod.resolve(p));
  return `ci-local pre-push: WARNING — GIT_WORK_TREE names ${show(honoured)}, but this directory's own work tree is ${show(own)}; the gate is testing the GIT_WORK_TREE tree (${show(honoured)}).`;
}

async function runPrePushHook(remote, url, withSuites = false) {
  const pushedTree = pushedTreeToplevel();
  if (process.env.GIT_WORK_TREE) {
    const warning = workTreeOverrideWarning(pushedTree, pushedTreeToplevel(process.env, { honourWorkTree: false }));
    if (warning) console.error(warning);
  }
  const mismatch = hookTreeMismatch(REPO_ROOT, pushedTree);
  if (mismatch) {
    console.error(`ci-local pre-push: BLOCKED — ${mismatch}. The gate only tests the tree being pushed.`);
    console.error('Make core.hooksPath relative (node scripts/setup-hooks.mjs) or update the checkout it points into; see CONTRIBUTING.md.');
    return 1;
  }
  const runSuitesToo = withSuites || process.env.CI_LOCAL_PRE_PUSH_SUITES === '1';
  console.log(runSuitesToo
    ? `ci-local pre-push: tree ${scrubHomeDir(REPO_ROOT)}: normal refs run its suites here; main and release/** test the pushed sha in a temp clone; wip/** and backup/** are scan-only.`
    : `ci-local pre-push: tree ${scrubHomeDir(REPO_ROOT)}: scan only (leaks and private names, every ref); the suites run on GitHub CI.`);
  let stdin;
  try {
    stdin = readFileSync(0); // raw bytes: ref names are read byte-exact
  } catch (err) {
    console.error(`ci-local pre-push: could not read stdin: ${scrubHomeDir(err.message)}`);
    return 1;
  }
  return prePushGate(parsePrePushStdin(stdin), { remote, url, suites: runSuitesToo });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ci-local: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    printHelp();
    process.exitCode = 0;
    return;
  }
  // Below-normal priority for this process and, by inheritance, every suite, lane
  // and git/sh child below it (the pre-push gate runs through here too), so hooks
  // and interactive work win the cpu. Hooks are a separate path and keep theirs.
  lowerOwnPriority();
  registerSignalHandlers();
  sweepStaleTempDirs();
  cleanupLegacyParityTags(REPO_ROOT);
  const conc = resolveTestConcurrency();
  if (conc.warning) console.error(conc.warning);
  const tmo = resolveTestTimeoutMs();
  if (tmo.warning) console.error(tmo.warning);
  try {
    if (opts.prePushHook) {
      process.exitCode = await runPrePushHook(opts.pushRemote, opts.pushUrl, opts.withSuites);
      return;
    }
    setBudgetKind(leaseKindFor(opts.suites));
    const results = opts.suites.map((name) => ({
      name,
      ...(() => {
        console.log(`\n=== ci-local: ${name}${opts.ciParity ? ' (--ci-parity)' : ''} ===`);
        return runSuite(name, opts.ciParity, opts.ref);
      })(),
    }));
    printSummary(results, opts.ciParity);
    process.exitCode = results.some((r) => r.status !== 0) ? 1 : 0;
  } finally {
    releaseBudget(); // also released on exit and on signals by ci-budget itself
  }
}

const isMain = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] || '').href;
  } catch {
    return false;
  }
})();
if (isMain) await main();
