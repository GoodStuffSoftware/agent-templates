#!/usr/bin/env node
// api-review.mjs — run a code review through the Messages API on the Console API key, so it
// is billed to the plan's API credits instead of the subscription. (Claude Code is not covered
// by the credits, so this never runs `claude -p`; see scripts/lib/api-run.mjs.)
//
//   node api-review.mjs run --brief-file <f> --diff-ref <base>..<head> --model <alias>
//                           [--effort <e>] --cwd <worktree> [--writer <model/effort>] [--risk low|mid|high]
//                           [--review-file <f>] [--session-id <id> --tool-use-id <id> [--branch <b>]: the spawn guard passes these so the verdict row joins the reviewer-quality readers] [--max-usd N] [--max-turns N] [--max-tokens N]
//
// Prints the reviewer's output (its `VERDICT:` line first) on stdout, then one path-label
// line, books the cost under `review` in the credit ledger, and exits:
//   0  ran; the output is the review, which starts with its VERDICT line (a run that ends without
//      one, or was cut off, is exit 4, not a pass)
//   2  bad usage
//   3  "API review unavailable: <reason>" (credit balance, 401/402/403, usage policy, missing
//      workspace id): the writer spawns the plan reviewer subagent at once. Two in a row make
//      `api-credits.mjs decide review` answer plan for the rest of the cycle.
//   4  "API review failed: <reason>" (anything else, including a hung run (no message or tool result for 10 minutes), the
//      spend backstop (api_review_hard_usd, $2.00; 0 = none) and a brief file that holds only a path): same fallback. The message
//      ends with `(review id: rv-...)` when the run was booked: after a fallback to the plan reviewer, the writer runs
//      `api-credits.mjs record-fallback <review id> --reason <r>` so the weekly report can count the double-spent review.
// 0.36.1: the turn cap scales with the diff (options api_review_turns_*); a diff over api_review_decline_lines/_files exits 4 at once with reason too_large; a run that hits the cap prints any findings as PARTIAL, then exits 4 (max_turns). Exit-4 rows carry reason, detail, repo, cwd, diffLines, diffFiles, turnCap, turnsUsed.
// Limits are soft: a review that runs past 8 minutes is logged to long-runs.jsonl and continues; one that passes api_review_soft_usd ($1.00) gets a
// note (stderr, the review-path label and the ledger entry) and continues. Each paid turn is booked in the ledger as it
// completes. Run it in the background (run_in_background) and wait for its notification: a foreground Bash call is cut at
// 10 minutes and a review can outlast that.
// The key is read from the configured source (api_credits_key_source: env:<NAME> or
// bws:<secret-name>), reaches only the request headers and is never printed.

import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { isMain } from './lib/is-main.mjs';
import { execFileSyncHidden } from './lib/proc.mjs';
import { opt, appendLog } from '../hooks/lib/context.mjs';
import { REVIEW_INSTRUCTION as INSTRUCTION } from '../hooks/lib/self-review.mjs';
import { tierFor } from '../hooks/lib/project-tier.mjs';
import { briefHash, retryBriefHash } from '../hooks/lib/sg-review-route.mjs';
import { reviewBriefHash } from '../hooks/lib/sg-review-rounds.mjs';
import { apiVerdictFields, recordPostPassDefect } from '../hooks/lib/review-verdict.mjs';
import { runApi, REVIEW_SYSTEM, reviewLimits, EXIT_OK, EXIT_USAGE, EXIT_UNAVAILABLE, EXIT_FAILED } from './lib/api-run.mjs';
import { runApiSdk, DEFAULT_SDK_VERSION } from './lib/api-sdk-run.mjs';
import { loadConfig, resolveTargets, decide, failoverCode, TargetError, PRIMARY } from './lib/api-credits.mjs';

const DIFF_CAP = 150000;
const BRIEF_CAP = 60000;
// The fetch engine inlines the project's rules into the system prompt (the sdk engine loads them itself, through the
// SDK's project settings). Cap: 20,000 characters in all, about 8K tokens (prose runs about 2.4 characters per token). A
// CLAUDE.md is meant to stay under about 200 lines, roughly 8-10K characters, so a normal one fits whole; the cap bounds what
// one review pays for them: about two cents on Sonnet on a cold cache (first turn), a fraction of a cent per later turn, against a
// $1.00 soft limit. A file that does not fit is cut, with a note saying how much was left out. The fetch engine runs no hooks: its
// guard coverage is the tool allow-list in lib/api-tools.mjs (read_file, grep, glob, confined to the repository) and nothing else.
export const RULES_CAP = 20000;
const norm = (p) => p.split('\\').join('/').toLowerCase();
export function readProjectRules(cwd, cap = RULES_CAP) {
  const roots = [cwd];
  try {
    const top = execFileSyncHidden('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();
    if (top && norm(top) !== norm(cwd)) roots.push(top);
  } catch { /* not a git checkout: cwd only */ }
  const seen = new Set();
  const parts = [];
  let left = cap;
  for (const root of roots) {
    for (const rel of ['CLAUDE.md', join('.claude', 'CLAUDE.md')]) {
      const p = join(root, rel);
      if (seen.has(norm(p)) || !existsSync(p)) continue;
      seen.add(norm(p));
      let t;
      try { t = readFileSync(p, 'utf8').trim(); } catch { continue; }
      if (!t) continue;
      const name = norm(rel);
      if (left <= 0) { parts.push(`[${name} left out: the ${cap}-character cap on project rules was reached]`); continue; }
      const cut = t.length > left;
      const note = cut ? `[cut: ${t.length - left} more characters not shown, the ${cap}-character cap on project rules]\n` : '';
      parts.push(`<project-rules file="${name}">\n${cut ? t.slice(0, left) : t}\n${note}</project-rules>`);
      left -= Math.min(left, t.length);
    }
  }
  return parts.join('\n');
}
export function fetchSystem(base, rules) {
  if (!rules) return base;
  return `${base}\n\nThe repository's own rules follow (its CLAUDE.md files). Follow its conventions and prohibitions. Rules that address a lead or a writer (delegate, spawn agents, load skills, run a knowledge check, ask the user) do not apply to you: you are the reviewer and do no knowledge check.\n\n${rules}`;
}

// Two engines: 'fetch' (Messages API, read-only tools confined to the repository, cheapest) and 'sdk'
// (the Agent SDK: loads the project's rules and hooks; Read, Grep, Glob and web lookups, no shell: a review is a read). DEFAULT_RUNNER is what a review uses
// when the api_review_runner option and --runner are unset; see the README for the measurement behind it.
export const DEFAULT_RUNNER = 'sdk';
// An explicit choice (--runner, then the option) always wins; with none, the default engine. The brief
// plays no part: both engines are read-only, so a brief that mentions running tests (the protocol's own
// review instruction does) is no reason to prefer one engine over the other.
export function chooseRunner({ flag = '', option = '', fallback = DEFAULT_RUNNER } = {}) {
  for (const v of [flag, option]) { const t = String(v || '').trim().toLowerCase(); if (t === 'sdk' || t === 'fetch') return t; }
  return fallback === 'fetch' ? 'fetch' : 'sdk';
}

// The reviewer's tools cannot read outside the repository, so a brief file that only names a path
// (the lead's brief kept in a file elsewhere) would reach the model as a dead pointer. Detected here,
// so the writer falls back to the subagent reviewer, which can read the path.
export function briefIsOnlyAPath(brief) {
  const body = String(brief).split(/\r?\n/).filter((l) => !/^\s*(?:TYPE|WRITER|ROLE|REVIEW):/i.test(l)).join('\n').trim();
  if (!body) return true;
  return body.length < 400 && /(?:[A-Za-z]:[\/]|(?:^|[\s"'(])\/|~\/)\S+\.[A-Za-z0-9]{1,5}\b/.test(body);
}

// The reviewer has no shell, so the diff is computed here and sent in the prompt.
export function gitDiff(cwd, range) {
  const git = (args) => execFileSyncHidden('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const stat = git(['diff', '--stat', range]);
  let diff = git(['diff', range]);
  let note = '';
  if (diff.length > DIFF_CAP) { diff = diff.slice(0, DIFF_CAP); note = `\n[diff cut at ${DIFF_CAP} characters: read the remaining changed files with read_file]`; }
  // Size of the change: added plus removed lines and changed files (a binary file counts as a file with no lines).
  let lines = 0;
  let files = 0;
  try {
    for (const l of git(['diff', '--numstat', range]).split(/\r?\n/)) {
      const m = /^(\d+|-)\t(\d+|-)\t/.exec(l);
      if (!m) continue;
      files += 1;
      lines += (Number(m[1]) || 0) + (Number(m[2]) || 0);
    }
  } catch { /* the size is only used to scale the turn cap: unknown counts as zero */ }
  return { stat, diff, note, lines, files };
}

// 0.36.1: the turn cap scales with the diff. Floor, step and ceiling are options (defaults measured on the 0.36.0 diffs: see plugin.json).
export const TURN_DEFAULTS = { floor: 30, per100Lines: 3, perFile: 1, ceiling: 90, declineLines: 6000, declineFiles: 60 };
const num = (v, d) => { const n = Number(v); return v !== '' && v !== null && v !== undefined && Number.isFinite(n) && n >= 0 ? n : d; };
export function turnLimits(get = (k, d) => d) {
  return {
    floor: Math.max(1, num(get('api_review_turns_floor', TURN_DEFAULTS.floor), TURN_DEFAULTS.floor)),
    per100Lines: num(get('api_review_turns_per_100_lines', TURN_DEFAULTS.per100Lines), TURN_DEFAULTS.per100Lines),
    perFile: num(get('api_review_turns_per_file', TURN_DEFAULTS.perFile), TURN_DEFAULTS.perFile),
    ceiling: num(get('api_review_turns_ceiling', TURN_DEFAULTS.ceiling), TURN_DEFAULTS.ceiling),
    declineLines: num(get('api_review_decline_lines', TURN_DEFAULTS.declineLines), TURN_DEFAULTS.declineLines),
    declineFiles: num(get('api_review_decline_files', TURN_DEFAULTS.declineFiles), TURN_DEFAULTS.declineFiles),
  };
}
// floor + per100Lines per 100 changed lines + perFile per file, rounded up, never below the floor and never above the ceiling (a ceiling below the floor is the floor).
export function turnCap({ lines = 0, files = 0 }, lim = TURN_DEFAULTS) {
  const raw = lim.floor + (lim.per100Lines * lines) / 100 + lim.perFile * files;
  return Math.max(lim.floor, Math.min(Math.max(lim.ceiling, lim.floor), Math.ceil(raw)));
}
// Why a diff is declined before any API call, or null. A threshold of 0 turns that test off.
export function tooLarge({ lines = 0, files = 0 }, lim = TURN_DEFAULTS) {
  if (lim.declineLines > 0 && lines > lim.declineLines) return `${lines} changed lines is over the ${lim.declineLines} limit (option api_review_decline_lines)`;
  if (lim.declineFiles > 0 && files > lim.declineFiles) return `${files} changed files is over the ${lim.declineFiles} limit (option api_review_decline_files)`;
  return null;
}
// The code an exit-4 telemetry row carries in `reason`; the full text stays in `detail`.
export function reasonCode(text, hint = '') {
  if (hint) return hint;
  const t = String(text || '');
  if (/maximum number of turns/i.test(t)) return 'max_turns';
  if (/range head|one ref, not a range|temporary worktree/i.test(t)) return 'range_head';
  if (/brief file/i.test(t)) return 'brief_file';
  if (/cannot read the diff/i.test(t)) return 'diff_unreadable';
  if (/the model refused to review|stop_reason refusal/i.test(t)) return 'refusal';
  if (/no VERDICT line|cut off/i.test(t)) return 'no_verdict';
  if (/no new message or tool result|no response for/i.test(t)) return 'hung';
  if (/^timed out: no reply within/i.test(t)) return 'timeout'; // 0.36.18: our own request timeout (the engine says which attempt)
  if (/spend backstop|spend limit|spend cap/i.test(t)) return 'spend_cap';
  if (/workspace|credit|HTTP 40[123]|usage policy/i.test(t)) return 'unavailable';
  return 'other';
}
// owner/name of the origin remote, or null when unknown.
export function repoOf(cwd) {
  try {
    const u = execFileSyncHidden('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch { return null; }
}

// The reviewer reads the files in --cwd, but the diff is of the range: a working tree that is not at the range head would show it
// other file versions than the diff describes (0.31.63). Returns null when they match, else the reason to refuse.
export function headMismatch(cwd, range) {
  const git = (args) => execFileSyncHidden('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    const head = String(range).split(/\.{2,3}/).pop() || 'HEAD';
    const want = git(['rev-parse', '--verify', `${head}^{commit}`]);
    const have = git(['rev-parse', 'HEAD']);
    return want === have ? null : `the working directory is at ${have.slice(0, 9)}, not the range head ${want.slice(0, 9)} (its Read, Grep and Glob would show other file versions than the diff)`;
  } catch { return 'cannot resolve the range head in the working directory'; }
}

// The commit the range ends at, resolved in cwd; null when it cannot be resolved at all.
export function rangeHead(cwd, range) {
  try {
    const head = String(range).split(/\.{2,3}/).pop() || 'HEAD';
    return execFileSyncHidden('git', ['rev-parse', '--verify', `${head}^{commit}`], { cwd, encoding: 'utf8' }).trim() || null;
  } catch { return null; }
}

// The range with both ends resolved to commits in cwd: a relative ref (HEAD~1, a branch) names another commit in a worktree at the range head.
export function resolveRange(cwd, range) {
  const m = /^(.*?)(\.{2,3})(.*)$/.exec(String(range));
  const one = (r) => execFileSyncHidden('git', ['rev-parse', '--verify', `${r || 'HEAD'}^{commit}`], { cwd, encoding: 'utf8' }).trim();
  try { return m ? `${one(m[1])}${m[2]}${one(m[3])}` : one(range); } catch { return null; }
}

// A lead in its own worktree reviews a branch it has not checked out: the review runs from a temporary detached worktree at the
// range head (0.31.67). Returns { dir, remove } or throws when git cannot make it.
// The first line of git's error text for a refusal reason: credentials in URLs removed, control characters dropped, 160 characters at most.
export function gitErrorLine(e) {
  const raw = String((e && (e.stderr || e.message)) || '').split(/\r?\n/).find((l) => l.trim()) || '';
  return raw.replace(/(:\/\/)[^\s/@]+@/g, '$1[redacted]@').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 160);
}

export function tempWorktreeAt(cwd, sha) {
  const parent = mkdtempSync(join(tmpdir(), 'ac-review-'));
  const dir = join(parent, 'wt');
  // `worktree remove --force` on a tree this code created itself; rmSync retries (on Windows a shell child may still hold the cwd); prune last.
  const remove = () => {
    try { execFileSyncHidden('git', ['worktree', 'remove', '--force', dir], { cwd, encoding: 'utf8', stdio: 'pipe' }); } catch { /* fall through to the file removal */ }
    try { rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    try { execFileSyncHidden('git', ['worktree', 'prune'], { cwd, encoding: 'utf8', stdio: 'pipe' }); } catch { /* best effort */ }
  };
  try {
    execFileSyncHidden('git', ['worktree', 'add', '--detach', dir, sha], { cwd, encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    remove(); // a half-registered worktree and the mkdtemp parent
    throw new Error(gitErrorLine(e) || 'git worktree add failed');
  }
  return { dir, remove };
}

// The change risk the writer states (the table of project tiers): low, mid or high.
export const RISKS = ['low', 'mid', 'high'];
// Said once, after the instruction, which lets a reviewer start the project's own run command: this reviewer cannot.
// A temporary checkout has no node_modules and no untracked or ignored files, and linking the original's node_modules in would let a
// reviewer's command run code from outside the range and make cleanup follow a link: so the check that needs them is skipped, and said so.
export const TEMP_TREE_REASON = 'temporary checkout at the range head: no node_modules or ignored files, so a check that needs installed dependencies or the project\'s own run command was skipped';
const TEMP_TREE_NOTE = `This is a temporary checkout of the range head (${TEMP_TREE_REASON.replace(/^temporary checkout at the range head: /, '')}). List such a check under the checks you would have run; do not report its failing here as a finding.`;
const NO_SHELL ='You have no shell, so you cannot start the app or any command, whatever the instruction above allows: if the change needs a check in the running app, list the checks you would have run.';

export function buildPrompt({ brief, diffRef, writer, risk = '', stat = '', diff = '', note = '', shell = false, tempTree = false }) {
  return [
    'TYPE: code-review',
    `WRITER: ${writer || 'unknown'}`,
    'ROLE: reviewer',
    ...(risk ? [`RISK: ${risk}`] : []),
    '',
    (brief.length > BRIEF_CAP ? `${brief.slice(0, BRIEF_CAP)}\n[brief cut at ${BRIEF_CAP} characters]` : brief).replace(/\s+$/, ''),
    '',
    '---',
    shell
      ? `Diff range under review: ${diffRef}. Your working directory is the repository at the head of that range. Your Read, Grep and Glob tools (and WebSearch and WebFetch) read it; you have no shell and run nothing, not even targeted tests (name the ones you would have run): a review is a read of the code.`
      : `Diff range under review: ${diffRef}. Your read_file, grep and glob tools see the repository at the head of that range; you have no shell and run nothing, not even targeted tests (name the ones you would have run): a review is a read of the code.`,
    INSTRUCTION,
    NO_SHELL,
    ...(tempTree ? [TEMP_TREE_NOTE] : []),
    'Add nothing that narrows the review.',
    '',
    'git diff --stat:',
    stat.replace(/\s+$/, ''),
    '',
    'git diff:',
    `${diff.replace(/\s+$/, '')}${note}`,
    '',
  ].join('\n');
}

// The exact fallback the lead uses when a diff is declined before any API call.
export function declineText({ big, diffRef, briefFile }) {
  return `API review failed: too_large: ${big}; declined before any API call, nothing was spent\nFallback: spawn the plan reviewer as a subagent (Agent tool, the reviewer type the review table names for this risk) with the same brief (${briefFile}) and the diff range ${diffRef}. No record-fallback is needed: nothing was booked.`;
}
// Findings the reviewer wrote before the turn cap ended it, marked PARTIAL; '' when it wrote none worth printing.
export function partialText(text, { cap, used } = {}) {
  const t = String(text || '').trim();
  if (t.length < 80) return '';
  return `PARTIAL (the reviewer hit the turn cap, ${used ?? '?'} of ${cap} turns, before its VERDICT: these findings are unverified, not a review; run the subagent reviewer for the verdict)\n${t}`;
}

function parse(argv) {
  const o = { cmd: argv[0] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) return { error: `unexpected argument ${a}` };
    o[a.slice(2)] = argv[++i];
  }
  return o;
}

// The result line names the target that ran; after a failover it gives the reason and says failover is configured (sanctioned), so a lead does not read the stderr line as a fault.
export function targetNote(name, failedOver) {
  return failedOver ? `target ${name} after ${failedOver.from} ${failedOver.why}; failover is configured` : `target ${name}`;
}

export async function main(argv, { out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`), env = process.env, fetchImpl, endpoint, sleep, now, cfg, clock, sdk, loadSdk } = {}) {
  const o = parse(argv);
  const usage = 'usage: api-review.mjs run --brief-file <f> --diff-ref <base>..<head> --model <alias> [--effort <e>] --cwd <worktree> [--writer <model/effort>] [--risk low|mid|high] [--review-file <f>] [--session-id <id>] [--tool-use-id <id>] [--branch <b>] [--runner sdk|fetch] [--target <name>] [--max-usd N] [--max-turns N] [--max-tokens N]';
  if (o.error || o.cmd !== 'run' || !o['brief-file'] || !o['diff-ref'] || !o.model || !o.cwd) { out(o.error || usage); return EXIT_USAGE; }
  if (o.risk !== undefined && !RISKS.includes(o.risk)) { out('risk must be low, mid or high'); return EXIT_USAGE; }
  // The numeric options are validated: a NaN would silently remove its own cap.
  if (o.runner !== undefined && !['sdk', 'fetch'].includes(o.runner)) { out('runner must be sdk or fetch'); return EXIT_USAGE; }
  for (const k of ['max-turns', 'max-tokens']) {
    if (o[k] !== undefined && !(Number.isFinite(Number(o[k])) && Number(o[k]) > 0)) { out(`${k} must be a positive number`); return EXIT_USAGE; }
  }
  // --max-usd: 0 turns the hard stop off (as the option does); anything else that is not a number >= 0 is a usage error.
  if (o['max-usd'] !== undefined && !(o['max-usd'] !== '' && Number.isFinite(Number(o['max-usd'])) && Number(o['max-usd']) >= 0)) { out('max-usd must be a number, 0 or more (0 turns the hard stop off)'); return EXIT_USAGE; }
  // 0.31.72: --target names an API target (api_targets); the review fails over only to the targets after it in the review list. An unknown name is a usage error.
  const cfgEff = cfg || loadConfig();
  let chain;
  try { chain = resolveTargets('review', cfgEff, 'target' in o ? o.target : null); } catch (e) { if (e instanceof TargetError) { out(e.message); return EXIT_USAGE; } throw e; }
  if ('target' in o && !String(o.target || '').trim()) { out('--target needs a target name'); return EXIT_USAGE; }
  const baseReviewId = `rv-${randomUUID().slice(0, 8)}`; // the ledger entry's id, for api-credits.mjs record-fallback
  let reviewId = baseReviewId; // a failover attempt gets its own id (<base>-2, ...) so record-fallback marks the attempt that produced the result
  // 0.31.63: one telemetry row per API review (route 'api'), the count behind the share `api-credits.mjs status` prints; the guard's route and the manual path both end here.
  // A failed run is written with ok:false and the share leaves it out (the subagent retry counts as the review that happened). A run
  // that ends with a verdict carries the verdict fields (review_of_tool_use_id, review_verdict, branch, writer) the reviewer-quality
  // readers fold on, from --session-id / --tool-use-id (the guard passes them); this row is the verdict row of a routed review.
  let briefText = '';
  let projectTier = '';
  // 0.36.1: what a failed row adds: where it ran (repo, cwd), a reason code (the full text moves to detail), and the diff size and turn cap once known.
  const info = { lines: null, files: null, cap: null, used: null, code: '' };
  // 0.36.1: the failover record every row carries: the org tried first, the org that ran, and the reason code (no key or value ever goes in). The spawn guard
  // passes --failover-from/--failover-why when its own governor answer already skipped an exhausted org before this run started.
  const saneName = (v) => (typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,40}$/.test(v) ? v : null);
  const preFrom = saneName(o['failover-from']);
  const preWhy = typeof o['failover-why'] === 'string' && /^[a-z_]{1,24}$/.test(o['failover-why']) ? o['failover-why'] : 'capped';
  const fo = { tried: preFrom, used: null, why: preFrom ? preWhy : null };
  const routeRow = (ok, exit, text = null, reason = null) => {
    try {
      const fail = !ok && exit === EXIT_FAILED;
      const failFields = fail ? {
        repo: repoOf(o.cwd) || null, cwd: String(o.cwd || '').slice(0, 300),
        ...(info.lines !== null ? { diffLines: info.lines, diffFiles: info.files } : {}),
        ...(info.cap !== null ? { turnCap: info.cap } : {}), ...(info.used !== null ? { turnsUsed: info.used } : {}),
      } : {};
      const row = { at: new Date().toISOString(), source: 'api-review', route: 'api', route_reason: 'api', review_id: reviewId, diff_ref: String(o['diff-ref']).slice(0, 120), model: o.model, ok, exit, ...(reason ? (fail ? { reason: reasonCode(reason, info.code), detail: String(reason).slice(0, 300) } : { reason: String(reason).slice(0, 300) }) : {}), ...failFields, target_tried: fo.tried, target_used: fo.used, failover_reason: fo.why, ...(briefText ? { brief_hash: briefHash(briefText), brief_hash_c: reviewBriefHash(briefText), brief_hash_r: retryBriefHash(briefText) } : {}) }; // brief_hash: the guard's repeat check
      const v = ok && text ? apiVerdictFields({ text, brief: briefText, sid: o['session-id'], tu: o['tool-use-id'], writer: o.writer, model: o.model, effort: o.effort, risk: o.risk, projectTier, branch: o.branch }) : null;
      if (v) Object.assign(row, v);
      appendLog('review-verdicts.jsonl', row);
      if (v) recordPostPassDefect(row);
    } catch { /* telemetry never fails a review */ }
  };
  // Read once, here, and inlined: the model's tools cannot read outside the repository.
  let brief;
  try { brief = readFileSync(o['brief-file'], 'utf8'); } catch (e) { const why = `cannot read the brief file (${e.code || 'error'})`; out(`API review failed: ${why}`); routeRow(false, EXIT_FAILED, null, why); return EXIT_FAILED; }
  briefText = brief;
  if (briefIsOnlyAPath(brief)) { out('API review failed: the brief file holds a file path or no text, not the lead\'s brief itself (the reviewer cannot read outside the repository); put the brief text in the file'); routeRow(false, EXIT_FAILED, null, 'the brief file holds a file path or no text, not the brief itself'); return EXIT_FAILED; }
  // The reviewer reads the files in its cwd, so a cwd that is not at the range head gets a temporary detached worktree at the head.
  let cwd = o.cwd;
  let temp = null;
  let diffRange = o['diff-ref'];
  if (headMismatch(o.cwd, o['diff-ref'])) {
    const sha = rangeHead(o.cwd, o['diff-ref']);
    // A single ref is not a range (its temporary tree would show an empty diff): refused, as it was before the temporary worktree.
    const why = !sha ? 'cannot resolve the range head in the working directory' : (/\.{2,3}/.test(String(o['diff-ref'])) ? null : `the diff ref ${String(o['diff-ref']).slice(0, 60)} is one ref, not a range: give <base>..<head>`);
    let gitWhy = '';
    if (!why) { try { diffRange = resolveRange(o.cwd, o['diff-ref']) || diffRange; temp = tempWorktreeAt(o.cwd, sha); cwd = temp.dir; } catch (e) { temp = null; gitWhy = String((e && e.message) || ''); } }
    const fail = why || (temp ? null : `cannot create a temporary worktree at the range head ${sha.slice(0, 9)}${gitWhy ? ` (${gitWhy})` : ''}`);
    if (fail) { out(`API review failed: ${fail}; use the subagent reviewer`); routeRow(false, EXIT_FAILED, null, fail); return EXIT_FAILED; }
  }
  try {
    return await reviewIn(cwd);
  } finally { if (temp) temp.remove(); }

  async function reviewIn(cwd) {
  let d;
  try { d = gitDiff(cwd, diffRange); } catch (e) { const why = `cannot read the diff ${o['diff-ref']} in ${cwd}`; out(`API review failed: ${why}`); routeRow(false, EXIT_FAILED, null, why); return EXIT_FAILED; }
  info.lines = d.lines; info.files = d.files;
  const lim = turnLimits((k, def) => opt(k, def));
  // An explicit --max-turns wins over the scaled cap.
  const turnsFor = o['max-turns'] ? Number(o['max-turns']) : turnCap(d, lim);
  info.cap = turnsFor;
  const big = tooLarge(d, lim);
  if (big) {
    out(declineText({ big, diffRef: o['diff-ref'], briefFile: o['brief-file'] }));
    info.code = 'too_large';
    routeRow(false, EXIT_FAILED, null, `too large: ${big}`);
    return EXIT_FAILED;
  }
  const runner = chooseRunner({ flag: o.runner, option: opt('api_review_runner', '') });
  // The ledger meta carries the stated risk and the project's tier, so the weekly report can split API reviews like the others (this path bypasses the spawn guard).
  try { projectTier = tierFor(o.cwd).tier || ''; } catch { projectTier = ''; }
  const metaTail = `${o.risk ? ` risk=${o.risk}` : ''}${projectTier ? ` project_tier=${projectTier}` : ''}`;
  const meta = `review ${String(o['diff-ref']).slice(0, Math.max(0, 120 - 7 - metaTail.length))}${metaTail}`;
  // The soft note and the one hard spend backstop (0 = none); --max-usd takes precedence over the hard option for this review.
  // A soft note that is not below an active backstop is clamped, and said so once.
  let limits;
  try { limits = reviewLimits({ softRaw: opt('api_review_soft_usd', ''), hardRaw: opt('api_review_hard_usd', ''), maxUsdFlag: o['max-usd'] }); } catch (e) { out(e.message); return EXIT_USAGE; }
  const { softUsd, maxUsd, clamped } = limits;
  if (clamped) err(`API review note: ${clamped}`);
  const runOnce = async (tgt) => {
  let r = null;
  if (runner === 'sdk') {
    r = await runApiSdk({
      prompt: buildPrompt({ brief, diffRef: o['diff-ref'], writer: o.writer, risk: o.risk, shell: true, tempTree: !!temp, ...d }),
      model: o.model, effort: o.effort || null, cwd, category: 'review', meta,
      maxUsd, softUsd, reviewId, ...(tgt ? { target: tgt } : {}),
      maxTurns: turnsFor,
      sdkVersion: String(opt('api_sdk_version', DEFAULT_SDK_VERSION)),
      userGuards: opt('api_review_user_guards', true),
      requireVerdict: true, env, ...(sdk ? { sdk } : {}), ...(loadSdk ? { load: loadSdk } : {}),
      ...(now ? { now } : {}), ...(cfg ? { cfg } : {}),
    });
    if (r.sdkUnavailable) { err(`${r.reason}; using the fetch engine`); r = null; }
  }
  if (!r) r = await runApi({
    prompt: buildPrompt({ brief, diffRef: o['diff-ref'], writer: o.writer, risk: o.risk, tempTree: !!temp, ...d }),
    system: fetchSystem(REVIEW_SYSTEM, readProjectRules(cwd)),
    model: o.model, effort: o.effort || null, cwd, category: 'review', meta,
    maxUsd, softUsd, reviewId, ...(tgt ? { target: tgt } : {}),
    maxTurns: turnsFor,
    ...(o['max-tokens'] ? { maxTokens: Number(o['max-tokens']) } : {}),
    requireVerdict: true, ...(clock ? { clock } : {}),
    env, ...(fetchImpl ? { fetchImpl } : {}), ...(endpoint ? { endpoint } : {}), ...(sleep ? { sleep } : {}),
    ...(now ? { now } : {}), ...(cfg ? { cfg } : {}),
  });
  return r;
  };
  // The first target of the list (primary only, with the options unset); a run that ends capped (spend-limit 400, the enforced 429, credit
  // exhausted) goes to the next target the governor still answers api for. Past the last, it is the unavailable result below: the plan, as today.
  let tgt = chain[0].name === PRIMARY ? null : chain[0].name;
  let attempts = 1;
  let failedOver = null; // {from, why}: the last failover, named on the result line
  if (!fo.tried) fo.tried = tgt || PRIMARY;
  fo.used = tgt || PRIMARY;
  let r = await runOnce(tgt);
  let exhaustedNote = '';
  while (!r.ok && (r.capped || r.keyFailed)) {
    const at = chain.findIndex((t) => t.name === (tgt || PRIMARY));
    // 0.36.1: the next target the governor still answers api for, skipping any that is itself exhausted; none left is the both-exhausted result.
    let nd = null;
    for (const next of chain.slice(at + 1)) {
      let d1;
      try { d1 = decide('review', { cfg: cfgEff, env, target: next.name, ...(now ? { now } : {}) }); } catch { continue; }
      if (d1.decision === 'api' && (d1.target || PRIMARY) === next.name) { nd = d1; break; }
    }
    if (!nd) {
      if (chain.length >= 2) exhaustedNote = `${chain.length === 2 ? 'both API orgs are' : `all ${chain.length} API targets are`} exhausted (${chain.map((t) => t.name).join(', ')}); last: `;
      break;
    }
    // The failed attempt's own ledger error and notes are said now: only the last attempt's are printed after the loop.
    if (r.ledgerError) err(`target ${tgt || PRIMARY}: ${r.ledgerError}`);
    for (const n of r.notes || []) err(`API review note: target ${tgt || PRIMARY}: ${n}`);
    err(r.keyFailed ? `API review note: target ${tgt || PRIMARY} has no usable key (${String(r.reason).slice(0, 80)}); skipping to ${nd.target || PRIMARY}` : `API review note: target ${tgt || PRIMARY} is capped (${String(r.reason).slice(0, 80)}); failing over to ${nd.target || PRIMARY}`);
    failedOver = { from: tgt || PRIMARY, why: r.keyFailed ? 'had no usable key' : `was capped (${String(r.reason).split(':')[0].trim().slice(0, 40)})` };
    fo.why = r.keyFailed ? 'no_key' : failoverCode(r.reason);
    tgt = nd.target && nd.target !== PRIMARY ? nd.target : null;
    fo.used = tgt || PRIMARY;
    attempts += 1;
    reviewId = `${baseReviewId}-${attempts}`;
    r = await runOnce(tgt);
  }
  if (r.ledgerError) err(r.ledgerError); // the spend is not in the ledger: say so
  for (const n of r.notes || []) err(`API review note: ${n}`);
  if (!r.ok) {
    const idNote = r.ledgerError ? '' : ` (review id: ${reviewId})`; // no ledger entry, no id to record a fallback against
    info.used = Number.isFinite(Number(r.turns)) ? Number(r.turns) : null;
    if (r.maxTurns || /maximum number of turns/i.test(String(r.reason))) info.code = 'max_turns';
    if (exhaustedNote) { r.reason = `${exhaustedNote}${String(r.reason).slice(0, 120)}`; r.unavailable = true; fo.why = fo.why || failoverCode(r.reason); }
    out(r.unavailable ? `API review unavailable: ${r.reason}${idNote}` : `API review failed: ${r.reason}${idNote}`);
    if (info.code === 'max_turns') { const p = partialText(r.partialText, { cap: turnsFor, used: info.used }); if (p) out(p); }
    routeRow(false, r.unavailable ? EXIT_UNAVAILABLE : EXIT_FAILED, null, r.reason);
    return r.unavailable ? EXIT_UNAVAILABLE : EXIT_FAILED;
  }
  const text = `${r.text}\n\n(review path: API credits, ${r.path || runner}, ${r.model}, ${r.turns} turn${r.turns === 1 ? '' : 's'}, $${r.usd.toFixed(2)}, ${targetNote(tgt || PRIMARY, failedOver)}${(r.notes || []).length ? `; ${r.notes.join('; ')}` : ''}${r.ledgerError ? `; ${r.ledgerError}` : ''})`;
  if (o['review-file']) {
    try { writeFileSync(o['review-file'], `${text}\n`); } catch (e) { out(`API review failed: cannot write the review file (${e.code || 'error'})`); return EXIT_FAILED; }
  }
  out(text);
  routeRow(true, EXIT_OK, r.text, temp ? TEMP_TREE_REASON : null);
  // 0.35.0: one api-reviews row per API-routed review that ended with a result (the ledger prices plan_equiv_units later). in_tok = input + cache reads + cache writes.
  try {
    const t = r.tokens || {};
    appendLog('api-reviews.jsonl', { at: new Date().toISOString(), session_id: String(o['session-id'] || ''), route: 'api', target_tried: fo.tried, target_used: fo.used, model: r.model || o.model, usd: Number.isFinite(Number(r.usd)) ? Number(r.usd) : null, in_tok: (Number(t.input) || 0) + (Number(t.cacheRead) || 0) + (Number(t.cacheWrite) || 0), out_tok: Number(t.output) || 0, risk: o.risk || null, plan_equiv_units: null });
  } catch { /* telemetry never fails a review */ }
  return EXIT_OK;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
