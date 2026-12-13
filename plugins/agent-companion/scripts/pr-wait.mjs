#!/usr/bin/env node
// pr-wait.mjs — wait for a PR's checks (or a GitHub Actions run) to finish
// INSIDE this script, and return one compact final state.
//
// Why: agents poll CI with `gh pr checks`, `gh run watch`, `gh pr view` and
// sleep loops; every poll is a tool call whose result is re-read from the
// prompt cache for the rest of the session. A wait that happens in a process
// costs no tokens. One call, one answer.
//
// Usage:
//   node pr-wait.mjs <pr-number|branch|url> [--repo owner/repo] [--timeout 20m]
//   node pr-wait.mjs --run <run-id|branch>   [--repo owner/repo] [--timeout 20m]
//   node pr-wait.mjs <commit-sha>            [--repo owner/repo] [--timeout 20m]
//   node pr-wait.mjs --sha <commit>          [--repo owner/repo] [--timeout 20m]
//
// A commit sha (7-40 hex with a letter in it, or --sha), and a branch that has
// NO open PR (main after a direct push), wait for EVERY workflow run of that
// commit (for a branch: its current head commit, re-read each poll) and exit 0
// only when all succeeded; a failed run exits 1, and so does a workflow whose runs were ALL cancelled (reported CANCELLED, not FAIL; a cancelled
// duplicate beside a passing or running run of the same workflow is ignored). Runs of a fresh
// push register a few seconds late, so zero runs is waited on for the no-checks
// grace (90 s), then reported as NO-RUNS (exit 0, "nothing failed").
//
// --timeout takes 90 / 90s / 20m / 1h (a bare number is seconds). Default 20m.
//
// Exit codes: 0 checks passed, or the PR merged; 1 a check failed, or the PR
// closed unmerged, or the run did not succeed; 2 timeout; 3 usage or gh error;
// 4 rate-limited: the GitHub API budget ran out and resets after the deadline
// (final line "RATE-LIMITED core 0/5000, resets 22:12 UTC").
// A PR that reports NO checks at all also exits 0, but its line says so
// ("NO-CHECKS ... no CI observed") and carries the head commit: 0 there means
// "nothing failed", not "CI passed".
//
// Output: one start line, then NOTHING until the end (safe under
// run_in_background), then one final line and at most 9 detail lines (failed
// check names with their log URLs; on timeout, the checks still pending).
//
//   PR 31 OPEN FAIL @abcdefa | checks 3 passed, 1 failed, 4 total | 4m12s
//   FAIL build https://github.com/o/r/actions/runs/1/job/2
//
// Never prompts. gh is polled with backoff (5s growing to 30s). A transient gh
// failure is retried; a not-found / not-logged-in failure is not.
//
// Rate limit: before each poll cycle after the first (at most once per 60 s),
// `gh api rate_limit` is read (GitHub does not count it). Below a floor of 300
// remaining (PR_WAIT_RATE_FLOOR) the wait sleeps until the reset, or exits 4 if
// the reset is after the deadline. A 403/429 rate-limit error from gh takes the
// same path instead of counting as a failure. A failed probe never stops the wait.
//
// One wait per target: the first pr-wait on a repo + mode + PR/run/branch/sha
// owns it (state/pr-wait/<key>.json, created exclusively). A second one attaches:
// it reads the owner's <key>.result.json every 2 s, makes no gh call, prints the
// same final line and exits with the same code. A dead or expired owner is
// taken over.
//
// Bound to the commit, not the branch. Right after a push GitHub can still
// report the PREVIOUS commit's checks for a few seconds, so:
//   - PR mode reads the PR's current head commit (headRefOid) and counts only
//     the check runs and commit statuses of THAT commit; a head commit whose
//     checks have not registered yet is waited on, never answered from an
//     older commit. The head is re-read on every poll, so a later push is
//     followed.
//   - A PASS is declared only once the set of checks (names and verdicts of the
//     head commit) is complete and has stayed the SAME across two polls
//     PR_WAIT_SETTLE_MS (20 s) apart: a check that registers late (a second
//     workflow, a deploy check, a status context) is not missed because the
//     first one finished before it appeared. A failure is reported at once.
//   - `--run <branch>` takes the newest run whose head SHA equals the branch's
//     current remote tip, and keeps waiting (within the timeout) while there is
//     none yet, instead of returning the run before the push. Once a run is
//     chosen it is followed to its end. A run id is used as given.
//
// Test seams (not for normal use): PR_WAIT_GH_SCRIPT runs a node script in
// place of gh; PR_WAIT_POLL_MS / PR_WAIT_POLL_MAX_MS set the backoff;
// PR_WAIT_NO_CHECKS_GRACE_MS sets the no-checks grace; PR_WAIT_SETTLE_MS the
// pass settle window. PR_WAIT_RATE_SCRIPT runs in place of gh for the rate-limit
// probe (with PR_WAIT_GH_SCRIPT set and no rate script, the probe is off);
// PR_WAIT_RATE_PROBE_MS, PR_WAIT_RATE_SLACK_MS, PR_WAIT_RATE_FALLBACK_MS and
// PR_WAIT_ATTACH_POLL_MS shorten the rate and attach waits.
//
// Telemetry: a `start` row and an `end` row per run to telemetry/pr-wait.jsonl
// (docs/TELEMETRY.md). One PR poll is THREE gh calls (pr view, check-runs,
// status), and `polls` counts gh calls. The end row also carries `attached`
// (this wait read another's result) and `rate_waits` (rate-limit sleeps).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { appendLog } from '../hooks/lib/context.mjs';
import { collapseCancelled } from './lib/ci-status.mjs';
import { shareKey, claim, liveOwnerStart, readResult, release } from './lib/pr-wait-share.mjs';

const MAX_DETAIL_LINES = 9; // plus the final line = the 10 lines the contract allows
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const TRANSIENT_RETRIES = 3;

const POLL_START_MS = envNum('PR_WAIT_POLL_MS', 5000);
const POLL_MAX_MS = envNum('PR_WAIT_POLL_MAX_MS', 30000);
// A PR with no checks at all is indistinguishable, at first, from one whose
// checks have not registered yet. Wait this long before calling it "no checks".
const NO_CHECKS_GRACE_MS = envNum('PR_WAIT_NO_CHECKS_GRACE_MS', 90000);
// All checks complete and none failed is not yet a PASS: the check set must stay
// unchanged for this long (two polls this far apart), so a late-registering
// check is seen before the verdict.
const SETTLE_MS = envNum('PR_WAIT_SETTLE_MS', 20000);
// Rate limit: floor of remaining core calls, probe interval, pause after the reset, pause when gh is limited and no reset is known.
const RATE_FLOOR = envNum('PR_WAIT_RATE_FLOOR', 300);
const RATE_PROBE_MS = envNum('PR_WAIT_RATE_PROBE_MS', 60000);
const RATE_SLACK_MS = envNum('PR_WAIT_RATE_SLACK_MS', 1000);
const RATE_FALLBACK_MS = envNum('PR_WAIT_RATE_FALLBACK_MS', 60000);
const ATTACH_POLL_MS = envNum('PR_WAIT_ATTACH_POLL_MS', 2000);

function envNum(name, dflt) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 && process.env[name] !== '' && process.env[name] !== undefined ? n : dflt;
}

const startedAt = Date.now();
let polls = 0; // gh calls (a PR poll is three of them)
let cycles = 0; // poll rounds
let settleWaits = 0;
let rateWaits = 0;
let attached = false;
let deadlineAt = Infinity; // this wait's deadline, for the rate-limit waits
let share = null; // { key, state } while this process owns a shared wait
let mode = 'pr';
let finished = false;
// What the end row reports besides the outcome; set as the run learns it.
const info = { head: '', repo: '', target: '', errClass: '' };
const hash8 = (v) => (v ? createHash('sha256').update(String(v)).digest('hex').slice(0, 8) : '');
const sid = () => process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID;

// ---------------------------------------------------------------- output / exit

// Synchronous write: process.exit() right after an async pipe write can drop
// the tail of the output on Windows, and the final line is the whole point.
function out(text) {
  try { writeSync(1, text); } catch { process.stdout.write(text); }
}

function finish(code, outcome, lines) {
  if (finished) return;
  finished = true;
  if (lines && lines.length) process.stdout.write(`${lines.join('\n')}\n`);
  try {
    const row = {
      at: new Date().toISOString(),
      event: 'end',
      mode,
      polls,
      cycles,
      settle_waits: settleWaits,
      rate_waits: rateWaits,
      attached,
      duration_ms: Date.now() - startedAt,
      outcome,
      exit_code: code,
    };
    if (info.head) row.head_sha = info.head;
    if (info.target) row.target_hash = hash8(info.target);
    if (info.repo) row.repo_hash = hash8(info.repo);
    // On exit 3: permanent (will not heal) or transient (retries ran out).
    if (info.errClass) row.error_class = info.errClass;
    const id = sid();
    if (id) row.session_id = id;
    appendLog('pr-wait.jsonl', row);
  } catch { /* telemetry is never allowed to change the answer */ }
  // Publish only a final answer (0 passed, 1 failed) for attached waiters. A timeout, rate limit, gh error or
  // interruption is this owner's own (its deadline, its budget): publish nothing, so an attacher takes over under its own deadline.
  if (share) release(share.key, share.state, code === 0 || code === 1 ? { code, outcome, lines: lines || [] } : null);
  process.exit(code);
}

function usageError(msg) {
  process.stderr.write(`pr-wait: ${msg}\n`);
  finish(3, 'usage');
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m}m` : `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

function parseDuration(text) {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h)?$/i.exec(String(text).trim());
  if (!m) return null;
  const unit = (m[2] || 's').toLowerCase();
  const ms = Number(m[1]) * (unit === 'h' ? 3600000 : unit === 'm' ? 60000 : 1000);
  return ms > 0 ? ms : null;
}

// ---------------------------------------------------------------- arguments

const HELP = `usage: pr-wait <pr-number|branch|url|sha> [--repo owner/repo | -R owner/repo] [--timeout 20m]
       pr-wait --run <run-id|branch> [--repo owner/repo] [--timeout 20m]
       pr-wait --sha <commit> [--repo owner/repo] [--timeout 20m]
  a sha, or a branch with no open PR, waits for all workflow runs of the commit
exit: 0 passed or merged | 1 failed or closed unmerged | 2 timeout | 3 usage or gh error
      4 rate-limited (GitHub API budget out, resets after the deadline)
  a second pr-wait on the same target attaches to the first: same final line and exit code, no gh calls`;

function parseArgs(argv) {
  const out = { target: '', repo: '', timeoutMs: DEFAULT_TIMEOUT_MS, run: false, sha: false, help: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === '--help' || flag === '-h') out.help = true;
    else if (flag === '--run') {
      out.run = true;
      // `--run <id>` takes the next bare word as its target; `--run` alone is
      // also fine when the target is given positionally.
      if (inline !== undefined) positional.push(inline);
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) positional.push(argv[++i]);
    } else if (flag === '--sha') {
      out.sha = true;
      if (inline !== undefined) positional.push(inline);
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) positional.push(argv[++i]);
    } else if (flag === '--repo' || a === '-R' || a.startsWith('-R=')) { // -R is gh's own short form of --repo (0.36.18)
      const v = a.startsWith('-R=') ? a.slice(3) : value();
      if (!v || v.startsWith('-')) return { error: `${flag === '--repo' ? '--repo' : '-R'} needs owner/repo` };
      out.repo = v;
    } else if (flag === '--timeout') {
      const v = value();
      const ms = parseDuration(v);
      if (ms === null) return { error: `--timeout "${v ?? ''}" is not a duration (try 90s, 20m, 1h)` };
      out.timeoutMs = ms;
    } else if (a.startsWith('-')) return { error: `unknown option ${a}` };
    else positional.push(a);
  }
  if (positional.length > 1) return { error: `expected one target, got ${positional.length}` };
  out.target = positional[0] || '';
  return out;
}

// ---------------------------------------------------------------- gh

// Failures that will not heal by waiting. Anything else is retried.
// A rate-limit answer (HTTP 403 or 429): wait for the reset, never fail on it.
const RATE_LIMITED = /rate limit|too many requests|abuse detection|http 429/i;
const PERMANENT = /could not resolve|no pull requests? found|not found|no workflow runs? found|no commit found|not a git repository|gh auth login|not logged in|authentication|bad credentials|http 40[134]|invalid|unknown (?:flag|command)|accepts at most|required flag/i;

function ghCall(args, lines = false, scriptPath = '', timeout = 60000) {
  const script = scriptPath || process.env.PR_WAIT_GH_SCRIPT;
  const cmd = script ? process.execPath : 'gh';
  const full = script ? [script, ...args] : args;
  const r = spawnSync(cmd, full, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
  });
  if (r.error) {
    const missing = r.error.code === 'ENOENT';
    return { ok: false, permanent: missing, msg: missing ? 'gh is not installed or not on PATH' : String(r.error.message || r.error) };
  }
  if (r.status !== 0) {
    const msg = String(r.stderr || r.stdout || `gh exited ${r.status}`).trim().split('\n')[0].slice(0, 200);
    const rateLimited = RATE_LIMITED.test(msg);
    return { ok: false, rateLimited, permanent: !rateLimited && PERMANENT.test(msg), msg };
  }
  try {
    // `lines`: newline-delimited JSON, what `gh api --paginate --jq '.x[]'` prints.
    const data = lines ? String(r.stdout).split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l)) : JSON.parse(r.stdout);
    return { ok: true, data };
  } catch {
    return { ok: false, permanent: false, msg: 'gh returned output that is not JSON' };
  }
}

// One gh call with transient-failure retries (counted as polls: they are gh calls).
async function ghJson(args, backoff, lines = false) {
  let last;
  for (let attempt = 0; attempt < TRANSIENT_RETRIES;) {
    polls += 1;
    const r = ghCall(args, lines);
    if (r.ok) return r.data;
    last = r;
    if (r.rateLimited) { await rateWait(probeRate()); continue; } // not a failure and not a retry: wait for the reset
    if (r.permanent) break;
    attempt += 1;
    await sleep(Math.min(backoff.current(), 5000));
  }
  process.stderr.write(`pr-wait: gh failed: ${last.msg}\n`);
  info.errClass = last.permanent ? 'permanent' : 'transient';
  finish(3, 'gh-error');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- rate limit

// The probe is `gh api rate_limit` (free). Under PR_WAIT_GH_SCRIPT it runs only
// when PR_WAIT_RATE_SCRIPT is set too, so a stubbed gh sees no extra call.
const rate = { at: 0, last: null };
function probeOn() { return !process.env.PR_WAIT_GH_SCRIPT || Boolean(process.env.PR_WAIT_RATE_SCRIPT); }

// At most one gh call per RATE_PROBE_MS. Returns { remaining, limit, reset, fresh } or null; every failure fails open.
function probeRate() {
  try {
    if (!probeOn()) return null;
    if (Date.now() - rate.at < RATE_PROBE_MS) return rate.last ? { ...rate.last, fresh: false } : null;
    rate.at = Date.now();
    const r = ghCall(['api', 'rate_limit', '--jq', '.resources | {core, graphql}'], false, process.env.PR_WAIT_RATE_SCRIPT || '', 15000);
    const d = r.ok ? r.data : null;
    // Core and GraphQL are separate budgets (gh pr view spends GraphQL): the lower one rules. A flat bucket is accepted too.
    const buckets = d && (d.core || d.graphql) ? [['core', d.core], ['graphql', d.graphql]] : [['core', d]];
    let low = null;
    for (const [name, b] of buckets) {
      if (!b || !Number.isFinite(Number(b.remaining)) || !Number.isFinite(Number(b.reset))) continue;
      if (!low || Number(b.remaining) < low.remaining) low = { name, remaining: Number(b.remaining), limit: Number(b.limit) || 5000, reset: Number(b.reset) };
    }
    rate.last = low;
    return rate.last ? { ...rate.last, fresh: true } : null;
  } catch { return null; }
}

function rateLine(r) {
  return `RATE-LIMITED ${r?.name || 'core'} ${r ? `${r.remaining}/${r.limit}, resets ${new Date(r.reset * 1000).toISOString().slice(11, 16)} UTC` : 'unknown, gh reported a rate limit and no reset time is known'}`;
}

// Sleep until the reset (never past the deadline); exit 4 when the reset is after the deadline.
// A limit hit while budget is left (a secondary or per-endpoint limit) says nothing about the reset: wait the fallback.
async function rateWait(r) {
  const now = Date.now();
  const left = deadlineAt - now;
  const budgetLeft = Boolean(r) && r.remaining >= RATE_FLOOR;
  const resetMs = r && !budgetLeft ? r.reset * 1000 : 0;
  if (left <= 0 || (resetMs && resetMs > deadlineAt)) finish(4, 'rate-limited', [rateLine(r)]);
  rateWaits += 1;
  const wait = resetMs > now ? resetMs - now + RATE_SLACK_MS : RATE_FALLBACK_MS;
  await sleep(Math.min(wait, left));
}

// Top of every poll cycle after the first.
async function rateGate() {
  const r = probeRate();
  if (r && r.fresh && r.remaining < RATE_FLOOR) await rateWait(r);
}

function makeBackoff() {
  let next = POLL_START_MS;
  return {
    current: () => next,
    step() { const cur = next; next = Math.min(POLL_MAX_MS, Math.max(next + 1, Math.round(next * 1.5))); return cur; },
  };
}

// ---------------------------------------------------------------- classification

// Normalise a statusCheckRollup entry (CheckRun or StatusContext) to
// { name, url, verdict: 'pass' | 'fail' | 'pending' }.
export function classifyCheck(c) {
  const up = (v) => String(v ?? '').toUpperCase();
  if (c && (c.__typename === 'StatusContext' || (c.context !== undefined && c.status === undefined))) {
    const st = up(c.state);
    return {
      name: String(c.context || 'status'),
      url: c.targetUrl || c.target_url || '',
      verdict: st === 'SUCCESS' ? 'pass' : st === 'FAILURE' || st === 'ERROR' ? 'fail' : 'pending',
    };
  }
  const status = up(c?.status);
  const conclusion = up(c?.conclusion);
  let verdict = 'pending';
  if (status === 'COMPLETED') {
    verdict = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion) ? 'pass' : 'fail';
  }
  return { name: String(c?.name || c?.workflowName || 'check'), url: c?.detailsUrl || c?.details_url || c?.html_url || c?.url || '', verdict, ...(status === 'COMPLETED' && conclusion === 'CANCELLED' ? { cancelled: true } : {}) };
}

// Cancelled runs are first collapsed (see collapseCancelled): a duplicate the workflow's concurrency group cancelled is not a failure when
// a run of the same workflow passed or is still going. A workflow whose every run was cancelled is counted as `cancelled`, not failed,
// unless something really failed: then it is named among the failures as before.
function tally(list, collapse = true) {
  const items = collapse ? collapseCancelled(list) : list;
  const t = { pass: 0, fail: 0, pending: 0, cancelled: 0, total: items.length, failed: [], waiting: [], cancelledItems: [], items };
  for (const it of items) {
    t[it.verdict] += 1;
    if (it.verdict === 'fail') t.failed.push(it);
    if (it.verdict === 'pending') t.waiting.push(it);
    if (it.verdict === 'cancelled') t.cancelledItems.push(it);
  }
  if (t.fail > 0 && t.cancelled > 0) { t.fail += t.cancelled; t.failed.push(...t.cancelledItems); t.cancelled = 0; t.cancelledItems = []; }
  return t;
}

function detailLines(prefix, items, total) {
  const shown = items.slice(0, MAX_DETAIL_LINES);
  const lines = shown.map((it) => `${prefix} ${it.name}${it.url ? ` ${it.url}` : ''}`);
  if (items.length > shown.length) lines[lines.length - 1] = `${prefix} ... and ${items.length - shown.length + 1} more`;
  return lines;
}

const sha7 = (sha) => (sha ? ` @${String(sha).slice(0, 7)}` : '');

function countsText(t, noun = 'checks') {
  return `${noun} ${t.pass} passed, ${t.fail} failed, ${t.total} total${t.cancelled ? `, ${t.cancelled} cancelled` : ''}${t.pending ? `, ${t.pending} pending` : ''}`;
}

// ---------------------------------------------------------------- PR mode

const PR_FIELDS = 'number,state,mergedAt,mergeStateStatus,url,headRefOid,headRefName';

// owner/repo for the API calls: --repo, else the one in the PR's own URL, else
// gh's placeholders (the repository gh finds from the current directory).
function repoOf(opts, prUrl) {
  if (opts.repo) return opts.repo;
  const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\//.exec(String(prUrl || ''));
  return m ? m[1] : '{owner}/{repo}';
}

// The checks of ONE commit: its check runs (latest attempt of each name) and
// its legacy commit statuses. Never the PR's rollup, which can still describe
// the previous head for a few seconds after a push.
async function checksOfCommit(repo, sha, backoff) {
  const runs = await ghJson(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--paginate', '--jq', '.check_runs[]'], backoff, true);
  const statuses = await ghJson(['api', `repos/${repo}/commits/${sha}/status?per_page=100`, '--paginate', '--jq', '.statuses[]'], backoff, true);
  return [...runs, ...statuses].map(classifyCheck);
}

// A merged PR: ask the code index to drop that branch's views (code_store on). Detached, silent, never changes the answer.
async function kickLanded(branch) {
  try {
    if (!branch) return;
    const m = await import('../hooks/lib/code-index-hook.mjs');
    m.kickLanded(branch);
  } catch { /* the kick is never allowed to change the answer */ }
}

async function waitPr(opts) {
  const base = ['pr', 'view', opts.target, ...(opts.repo ? ['--repo', opts.repo] : []), '--json', PR_FIELDS];
  const backoff = makeBackoff();
  const deadline = startedAt + opts.timeoutMs;
  let noChecksSince = 0;
  let settle = { sig: '', at: 0 };
  let last = null;

  for (;;) {
    cycles += 1;
    if (cycles > 1) await rateGate();
    let pr;
    if (cycles === 1 && !/^\d+$/.test(opts.target) && !/^https?:\/\//.test(opts.target)) {
      // A branch may have no PR (main after a direct push): then its head commit's runs are the thing to wait on.
      polls += 1;
      const probe = ghCall(base);
      if (!probe.ok && /no pull requests? found/i.test(probe.msg)) {
        cycles = 0;
        mode = 'commit';
        return waitCommit(opts, 'branch', backoff);
      }
      pr = probe.ok ? probe.data : await ghJson(base, backoff);
    } else pr = await ghJson(base, backoff);
    const num = pr.number ?? opts.target;
    const sha = String(pr.headRefOid || '');
    if (!sha) {
      process.stderr.write('pr-wait: gh returned no head commit (headRefOid) for the PR\n');
      info.errClass = 'permanent';
      finish(3, 'gh-error');
    }
    info.head = sha;
    const repo = repoOf(opts, pr.url);
    info.repo = repo;
    const items = await checksOfCommit(repo, sha, backoff);
    const t = tally(items);
    const state = String(pr.state || '').toUpperCase();
    const elapsed = () => fmtElapsed(Date.now() - startedAt);
    const at = sha7(sha);
    last = { num, t, state, at };

    if (state === 'MERGED' || pr.mergedAt) {
      await kickLanded(pr.headRefName);
      finish(0, 'merged', [`PR ${num} MERGED${at} | ${countsText(t)} | ${elapsed()}`, ...detailLines('FAIL', t.failed)]);
    }
    if (state === 'CLOSED') {
      finish(1, 'closed', [`PR ${num} CLOSED unmerged${at} | ${countsText(t)} | ${elapsed()}`, ...detailLines('FAIL', t.failed)]);
    }

    let wait = null; // set when this poll wants a specific sleep (the settle window)
    if (t.total === 0) {
      settle = { sig: '', at: 0 };
      if (!noChecksSince) noChecksSince = Date.now();
      if (Date.now() - noChecksSince >= NO_CHECKS_GRACE_MS) {
        finish(0, 'no-checks', [`PR ${num} ${state || 'OPEN'} NO-CHECKS${at} | no checks reported after ${fmtElapsed(NO_CHECKS_GRACE_MS)}, no CI observed (exit 0 = nothing failed) | ${elapsed()}`]);
      }
    } else {
      noChecksSince = 0;
      if (t.pending > 0) {
        settle = { sig: '', at: 0 };
      } else if (t.fail > 0) {
        finish(1, 'failed', [`PR ${num} ${state} FAIL${at} | ${countsText(t)} | ${elapsed()}`, ...detailLines('FAIL', t.failed)]);
      } else if (t.cancelled > 0) {
        finish(1, 'cancelled', [`PR ${num} ${state} CANCELLED${at} | ${countsText(t)} | ${elapsed()}`, ...detailLines('CANCELLED', t.cancelledItems)]);
      } else {
        // Complete and green. Declare PASS only once this exact set (head
        // commit, check names, verdicts) has held for SETTLE_MS; a different
        // set restarts the clock.
        const sig = `${sha}|${t.items.map((c) => `${c.name}:${c.verdict}`).sort().join(',')}`;
        if (settle.sig !== sig) settle = { sig, at: Date.now(), seen: 1 };
        else settle.seen += 1;
        const held = Date.now() - settle.at;
        if (settle.seen >= 2 && held >= SETTLE_MS) {
          const merge = pr.mergeStateStatus && pr.mergeStateStatus !== 'UNKNOWN' ? ` | merge ${pr.mergeStateStatus}` : '';
          finish(0, 'passed', [`PR ${num} ${state} PASS${at} | ${countsText(t)}${merge} | ${elapsed()}`]);
        }
        wait = Math.max(1, SETTLE_MS - held);
        settleWaits += 1;
      }
    }

    if (wait === null) wait = backoff.step();
    if (Date.now() + wait > deadline) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await sleep(left); // one last look at the deadline, then give up
    } else {
      await sleep(wait);
    }
  }

  const { num, t, state, at } = last;
  finish(2, 'timeout', [
    `PR ${num} ${state || 'OPEN'} TIMEOUT${at} after ${fmtElapsed(opts.timeoutMs)} | ${countsText(t)} | ${fmtElapsed(Date.now() - startedAt)}`,
    ...detailLines('FAIL', t.failed),
    ...detailLines('PENDING', t.waiting),
  ].slice(0, MAX_DETAIL_LINES + 1));
}

// ---------------------------------------------------------------- commit mode

const SHA_LIKE = /^(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/i;
const COMMIT_RUN_FIELDS = 'databaseId,status,conclusion,workflowName,url';

// Every workflow run of one commit. kind 'sha': the commit is fixed (resolved
// once). kind 'branch': the branch's current head is re-read each poll.
async function waitCommit(opts, kind, backoff = makeBackoff()) {
  const deadline = startedAt + opts.timeoutMs;
  const scope = opts.repo ? ['--repo', opts.repo] : [];
  const repo = opts.repo || '{owner}/{repo}';
  const ref = opts.target.split('/').map(encodeURIComponent).join('/');
  let fixed = '';
  let noneSince = 0;
  let settle = { sig: '', at: 0 };
  let last = null;
  info.repo = opts.repo;

  for (;;) {
    cycles += 1;
    if (cycles > 1) await rateGate();
    let sha = fixed;
    if (!sha) {
      if (kind === 'sha') {
        const c = await ghJson(['api', `repos/${repo}/commits/${ref}`], backoff);
        sha = fixed = String(c?.sha || '');
      } else {
        const b = await ghJson(['api', `repos/${repo}/branches/${ref}`], backoff);
        sha = String(b?.commit?.sha || '');
      }
      if (!sha) {
        process.stderr.write('pr-wait: gh returned no commit for the target\n');
        info.errClass = 'permanent';
        finish(3, 'gh-error');
      }
    }
    info.head = sha;
    const list = await ghJson(['run', 'list', '--commit', sha, '--limit', '50', '--json', COMMIT_RUN_FIELDS, ...scope], backoff);
    const items = (Array.isArray(list) ? list : []).map(classifyCheck);
    const t = tally(items);
    const at = sha7(sha);
    const elapsed = () => fmtElapsed(Date.now() - startedAt);
    last = { t, at };

    let wait = null;
    if (t.total === 0) {
      settle = { sig: '', at: 0 };
      if (!noneSince) noneSince = Date.now();
      if (Date.now() - noneSince >= NO_CHECKS_GRACE_MS) {
        finish(0, 'no-checks', [`COMMIT${at} NO-RUNS | no workflow run registered after ${fmtElapsed(NO_CHECKS_GRACE_MS)}, no CI observed (exit 0 = nothing failed) | ${elapsed()}`]);
      }
    } else {
      noneSince = 0;
      if (t.pending > 0) {
        settle = { sig: '', at: 0 };
      } else if (t.fail > 0) {
        finish(1, 'failed', [`COMMIT${at} FAIL | ${countsText(t, 'runs')} | ${elapsed()}`, ...detailLines('FAIL', t.failed)]);
      } else if (t.cancelled > 0) {
        finish(1, 'cancelled', [`COMMIT${at} CANCELLED | ${countsText(t, 'runs')} | ${elapsed()}`, ...detailLines('CANCELLED', t.cancelledItems)]);
      } else {
        // All finished and green: PASS only once the same set of runs has held
        // for SETTLE_MS, so a second workflow that registers late is not missed.
        const sig = `${sha}|${t.items.map((c) => `${c.name}:${c.verdict}`).sort().join(',')}`;
        if (settle.sig !== sig) settle = { sig, at: Date.now(), seen: 1 };
        else settle.seen += 1;
        const held = Date.now() - settle.at;
        if (settle.seen >= 2 && held >= SETTLE_MS) {
          finish(0, 'passed', [`COMMIT${at} PASS | ${countsText(t, 'runs')} | ${elapsed()}`]);
        }
        wait = Math.max(1, SETTLE_MS - held);
        settleWaits += 1;
      }
    }

    if (wait === null) wait = backoff.step();
    if (Date.now() + wait > deadline) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await sleep(left);
    } else {
      await sleep(wait);
    }
  }

  const { t, at } = last;
  finish(2, 'timeout', [
    `COMMIT${at} TIMEOUT after ${fmtElapsed(opts.timeoutMs)} | ${countsText(t, 'runs')} | ${fmtElapsed(Date.now() - startedAt)}`,
    ...detailLines('FAIL', t.failed),
    ...detailLines('PENDING', t.waiting),
  ].slice(0, MAX_DETAIL_LINES + 1));
}

// ---------------------------------------------------------------- run mode

const RUN_FIELDS = 'databaseId,status,conclusion,jobs,url,workflowName';

async function waitRun(opts) {
  const backoff = makeBackoff();
  const deadline = startedAt + opts.timeoutMs;
  const scope = opts.repo ? ['--repo', opts.repo] : [];
  let runId = /^\d+$/.test(opts.target) ? opts.target : '';
  let tipSha = '';
  let last = null;
  info.repo = opts.repo;

  for (;;) {
    cycles += 1;
    if (cycles > 1) await rateGate();
    if (!runId) {
      // The branch's CURRENT remote tip, then the newest run of that exact commit.
      const repo = opts.repo || '{owner}/{repo}';
      const ref = opts.target.split('/').map(encodeURIComponent).join('/');
      const branch = await ghJson(['api', `repos/${repo}/branches/${ref}`], backoff);
      tipSha = String(branch?.commit?.sha || '');
      if (tipSha) {
        info.head = tipSha;
        const list = await ghJson(['run', 'list', '--branch', opts.target, '--limit', '30', '--json', 'databaseId,status,headSha,createdAt', ...scope], backoff);
        const mine = (Array.isArray(list) ? list : []).filter((r) => r?.databaseId && r.headSha === tipSha);
        mine.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || Number(b.databaseId) - Number(a.databaseId));
        if (mine[0]) runId = String(mine[0].databaseId);
      }
    }
    if (runId) {
      const run = await ghJson(['run', 'view', runId, ...scope, '--json', RUN_FIELDS], backoff);
      const jobs = (Array.isArray(run.jobs) ? run.jobs : []).map(classifyCheck);
      const t = tally(jobs, false);
      const status = String(run.status || '').toLowerCase();
      const conclusion = String(run.conclusion || '').toLowerCase();
      const label = `RUN ${runId}${run.workflowName ? ` (${run.workflowName})` : ''}`;
      const elapsed = () => fmtElapsed(Date.now() - startedAt);
      last = { label, t };
      if (status === 'completed') {
        const ok = ['success', 'neutral', 'skipped'].includes(conclusion);
        const head = `${label} ${ok ? 'PASS' : `FAIL (${conclusion || 'unknown'})`} | jobs ${t.pass} passed, ${t.fail} failed, ${t.total} total | ${elapsed()}`;
        // A run that failed with no failed job (cancelled, startup failure) names itself.
        const detail = detailLines('FAIL', t.failed);
        if (!ok && detail.length === 0 && run.url) detail.push(`FAIL ${run.workflowName || 'run'} ${run.url}`);
        finish(ok ? 0 : 1, ok ? 'passed' : 'failed', [head, ...detail]);
      }
    }

    const wait = backoff.step();
    if (Date.now() + wait > deadline) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await sleep(left); // one last look at the deadline, then give up
    } else {
      await sleep(wait);
    }
  }

  const tail = last
    ? [`${last.label} TIMEOUT after ${fmtElapsed(opts.timeoutMs)} | jobs ${last.t.pass} passed, ${last.t.fail} failed, ${last.t.total} total | ${fmtElapsed(Date.now() - startedAt)}`,
      ...detailLines('FAIL', last.t.failed), ...detailLines('PENDING', last.t.waiting)]
    : [`RUN ${opts.target} TIMEOUT after ${fmtElapsed(opts.timeoutMs)} | no run found for the branch's current tip${tipSha ? ` ${tipSha.slice(0, 7)}` : ''} | ${fmtElapsed(Date.now() - startedAt)}`];
  finish(2, 'timeout', tail.slice(0, MAX_DETAIL_LINES + 1));
}

// ---------------------------------------------------------------- main

// Poll the owner's result file until it appears (returned), the owner is gone
// without one (null: take over), or this wait's own deadline passes.
async function attachWait(key, start, opts) {
  for (;;) {
    const r = readResult(key, start);
    if (r) return r;
    const live = liveOwnerStart(key);
    if (live === null) return readResult(key, start); // finished between the two reads, or dead
    start = live;
    if (Date.now() >= deadlineAt) {
      finish(2, 'timeout', [`${mode.toUpperCase()} ${opts.target} TIMEOUT after ${fmtElapsed(opts.timeoutMs)} | still waiting on the shared wait | ${fmtElapsed(Date.now() - startedAt)}`]);
    }
    await sleep(Math.min(ATTACH_POLL_MS, Math.max(1, deadlineAt - Date.now())));
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) usageError(`${opts.error}\n${HELP}`);
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    finish(0, 'help');
  }
  const commitKind = !opts.run && (opts.sha || SHA_LIKE.test(opts.target));
  mode = opts.run ? 'run' : commitKind ? 'commit' : 'pr';
  if (!opts.target) usageError(`a PR number, branch, commit sha or run id is required\n${HELP}`);
  if (opts.run && opts.sha) usageError(`--run and --sha cannot be combined\n${HELP}`);

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => finish(130, 'interrupted'));
  }

  info.target = opts.target;
  info.repo = opts.repo;
  try {
    const row = { at: new Date().toISOString(), event: 'start', mode, target_hash: hash8(opts.target), timeout_ms: opts.timeoutMs };
    if (opts.repo) row.repo_hash = hash8(opts.repo);
    if (sid()) row.session_id = sid();
    appendLog('pr-wait.jsonl', row);
  } catch { /* telemetry is never allowed to change the answer */ }
  deadlineAt = startedAt + opts.timeoutMs;
  const key = shareKey({ repo: opts.repo, mode, target: opts.target, cwd: process.cwd() });
  let claimed = claim(key, deadlineAt);
  out(`pr-wait: waiting on ${opts.run ? 'run' : commitKind ? 'commit' : 'PR'} ${opts.target}${opts.repo ? ` (${opts.repo})` : ''}, timeout ${fmtElapsed(opts.timeoutMs)}${claimed.role === 'attach' ? ' (attached to a wait already running)' : ''}\n`);
  // Attached: read the owner's result, no gh call. A dead owner is taken over.
  while (claimed.role === 'attach') {
    attached = true;
    const r = await attachWait(key, claimed.start, opts);
    if (r) finish(r.code, r.outcome, r.lines);
    claimed = claim(key, deadlineAt);
    attached = claimed.role === 'attach';
  }
  if (!claimed.untracked) share = { key, state: claimed };
  if (opts.run) await waitRun(opts);
  else if (commitKind) await waitCommit(opts, 'sha');
  else await waitPr(opts);
}

// Run only when executed directly, so a test can import classifyCheck.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    process.stderr.write(`pr-wait: ${String(e?.message || e)}\n`);
    finish(3, 'gh-error');
  });
}
