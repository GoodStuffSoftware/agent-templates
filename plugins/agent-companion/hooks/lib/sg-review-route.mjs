// spawn-guard: route a review spawn to the plan's API credits (0.31.63, options api_review_route and api_review_high).
//
// Measured over a week (the usage root-cause), about 40% of reviews are lead-spawned and 60% writer-spawned, 65% of the writer
// reviews are RISK high, and the manual path in the writer's self-review text left half of the rest unrouted. So the guard routes:
// for a review spawn (a parity TYPE) it asks the credit governor in-process (scripts/lib/api-credits.mjs decide, the one call that
// advances the alternation counter), and on `api` rewrites the spawn into an ac-haiku run of scripts/api-review.mjs, with the
// original brief kept in a state file (state/review-briefs/). Rewrites go through `updatedInput`, never a deny.
//
// Passes through (the spawn runs as written, with a route_reason for the telemetry row) when:
//   - api_review_route is off (the default), or `writers` and the caller is the lead            -> off
//   - the brief carries `API: no` AND an API run failed for that brief or its diff range in the    -> caller-no
//     last 60 minutes (the retry marker after a failed API run; never loops; the round guard neither
//     denies nor counts it). Without a recorded failure the caller asked for a subagent itself: honoured
//     (0.36.18), as caller-no-first, which the round guard counts like any review. `API: plan` is the
//     deliberate opt-out                                                                            -> caller-plan
//   - the brief orders the reviewer to run its own experiment (needs-run, below; not with `API: target=`) -> needs-run
//   - the same brief was routed and failed in the last 30 minutes (a caller that left `API: no`  -> repeat
//     off would loop)
//   - the review has no diff range in its brief (the runner needs one), or two ranges compete   -> no-range | ambiguous-range
//   - RISK is high and api_review_high is `plan` (the default), or the review runs on Opus
//     (unless the brief says `API: opus`)                                                       -> high-risk
//   - the governor answers plan (pace, balance, breaker, no key: governor-fallback; alternation, cap) -> plan-alternation | plan-cap | governor-fallback
//   - the caller is itself a reviewer (the recursion deny owns that spawn)                      -> (no row fields)
// Any error passes through (reason error; fail open). The decision uses the booked ledger only (billing: null): the guard cannot wait on
// the Admin API, so the pace cap, balance and workspace limit see booked spend (README, api_review_route).
// Denials a routed spawn skips: finishSpawn's fit, warrant and premium-cap checks for the ORIGINAL spawn. It is an ac-haiku runner now
// (never premium, nothing to fit), so they do not apply; the hard denials (foreground block, missing TYPE, recursion) ran before the
// rewrite, and notePendingRouted() records the rewritten spawn for SubagentStart pairing, as finishSpawn does for every allowed spawn. The hook never holds a key and never calls the API itself.
//
// Hooks may call scripts/ helpers (precedent: hooks/git-brief.mjs); the governor import is dynamic and inside the try block.

import { mkdirSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { opt, stateDir, telemetryDir, tailRecords } from './context.mjs';
import { declarationValue } from './brief-directives.mjs';
import { isParityType } from './self-review.mjs';
import { plausibleRange, collapseSameEnds, spaceRanges, findWorkdir, sameFolder } from './review-range.mjs';

const PLUGIN_ROOT = (() => {
  try { return join(dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/'); } catch { return '.'; }
})();

const RANGE_G = /(?:^|[\s`'"(=])((?!\.)[\w./~^@{}-]+\.{2,3}(?!\.)[\w./~^@{}-]+)/g;
const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;

// The `API:` marker line of a brief: `no` (the retry marker: honoured only after a recorded API failure), `plan` (deliberate opt-out: run on the plan) or `opus` (an Opus review may be routed).
export function apiMarker(brief) {
  const m = /^[ \t>*_`-]*API[ \t]*:[ \t]*\**[ \t]*(no|opus|plan)\b/im.exec(String(brief || ''));
  return m ? m[1].toLowerCase() : null;
}

// 0.31.72: `API: target=<name>` names the API target this review should run on (api_targets); its failover is only the targets after it in the review list.
export function apiTarget(brief) {
  const m = /^[ \t>*_`-]*API[ \t]*:[ \t]*\**[ \t]*target[ \t]*=[ \t]*`?([a-z0-9][a-z0-9_-]*)/im.exec(String(brief || ''));
  return m ? m[1].toLowerCase() : null;
}

// The range the brief means: tokens on a line that names the review's range (`Diff:`, `diff range`, `range`) win over the same shape
// anywhere else (a tag range in prose, `tests...pass`); two different candidates at the winning level are ambiguous (no route).
// 0.36.21: a `..` token that is a file path, a date span or line numbers is not a range, and `X..Y` with `X...Y` is one range. With no
// dotted range, `git diff X Y` and "after X up to Y" are read as one (fromWords: true; the caller must check it in a folder).
export function diffRangeInfo(brief) {
  const tokens = (text) => collapseSameEnds([...new Set([...String(text).matchAll(RANGE_G)].map((m) => m[1].replace(/\.+$/, '')))].filter(plausibleRange)); // a sentence-ending period is not part of the ref
  const lines = String(brief || '').split(/\r?\n/);
  const labelled = tokens(lines.filter((l) => /\b(?:diff|range)\b/i.test(l)).join('\n'));
  const found = labelled.length ? labelled : tokens(lines.join('\n'));
  if (found.length > 1) return { range: null, ambiguous: true };
  if (found.length === 1) return { range: found[0], ambiguous: false };
  const spoken = spaceRanges(brief);
  if (spoken.length > 1) return { range: null, ambiguous: true };
  return spoken.length === 1 ? { range: spoken[0], ambiguous: false, fromWords: true } : { range: null, ambiguous: false };
}
export function diffRangeOf(brief) { return diffRangeInfo(brief).range; }

// 0.36.18: a brief that tells the reviewer to run its own experiment (execute something the API reviewer cannot: it has the diff and
// can read files, nothing more) goes to a subagent at once, reason needs-run. Only CLEAR ORDERS match: write and run a probe or
// script, run e2e specs, reproduce by running, run the tests yourself, run through the resource queue. A plain "run only the tests
// covering the change" does not: the API reviewer answers those from the diff (measured: 4 of 4 got a verdict). A sentence with a
// negation ("do not build or run tests", "no builds or runs", "read-only") or a bare "if you can" never matches.
const NEEDS_RUN = [
  /\b(?:write|create|author|craft|add)\b[^.;\n]{0,50}\b(?:probe|script|experiment|repro(?:duction)?|harness)\b[^.;\n]{0,50}\b(?:run|execute)\b/i, // write and run a probe
  /\b(?:run|execute)\b[^.;\n]{0,30}\b(?:throwaway|scratch|temporary|temp|small|tiny|minimal)\s+(?:probe|script|experiment|repro(?:duction)?)/i,
  /\bby\s+(?:running|executing)\b[^.;\n]{0,40}\b(?:probes?|scripts?|experiments?|commands?)\b/i, // by running small scripts
  /\b(?:run|execute)\b[^.;\n]{0,40}\b(?:e2e|end-to-end|playwright|cypress)\b/i, // run e2e specs
  /\b(?:run|execute)\s+(?:the|these|those|that|this|each|every)\s+(?:\w+\s+){0,2}specs?\b/i, // run the spec on chromium
  /\breproduc\w*\b[^.;\n]{0,50}\b(?:by\s+)?(?:running|executing|a\s+run)\b/i, // reproduce by running
  /\b(?:run|execute)\s+(?:the|these|those|all|your|each)\s+(?:\w+\s+){0,2}(?:tests?|suite|checks?|commands?|scripts?)\b[^.;\n]{0,40}\byourself\b/i, // run the tests yourself
  /\b(?:run|execute)\s+(?:the|these|those|all|your|each)\s+(?:\w+\s+){0,2}(?:tests?|specs?|suite|checks?)\b[^.;\n]{0,40}\b(?:through|via|on)\s+the\s+(?:resource[ -])?queue\b/i, // run the tests through the queue
];
const RUN_NEGATION = /\b(?:do\s*n[o']t|don't|never|no|not|cannot|can't|without|avoid|nor|read-only|only read|instead of|rather than)\b/i;
export function briefNeedsRun(brief) {
  try {
    const segs = String(brief || '').replace(/```[\s\S]*?```/g, ' ').split(/\r?\n|(?<=[.;!?])\s+(?=[A-Z`*(])/);
    for (const raw of segs) {
      const seg = raw.replace(/[*`]/g, ''); // markdown emphasis and code ticks sit between the words
      for (const re of NEEDS_RUN) {
        const m = re.exec(seg);
        if (!m) continue;
        if (RUN_NEGATION.test(seg.slice(Math.max(0, m.index - 60), m.index + m[0].length))) continue; // a negated or ruled-out run
        return m[0].replace(/\s+/g, ' ').trim();
      }
    }
  } catch { /* none */ }
  return null;
}

// A short stable hash of the brief text: the repeat guard's key (api-review.mjs writes it on its failed rows).
export function briefHash(brief) { return createHash('sha1').update(String(brief || '')).digest('hex').slice(0, 16); }

const REPEAT_WINDOW_MS = 30 * 60000;
const PRUNE_AFTER_MS = 7 * 86400000;
// Did the API runner already fail on this very brief in the last 30 minutes? (A caller that left `API: no` off would loop.)
export function failedRecently(hash, file, now) {
  try {
    return tailRecords(file, { bytes: 1024 * 1024, filter: (l) => l.includes(hash) })
      .some((r) => r && r.source === 'api-review' && r.ok === false && r.brief_hash === hash && now - Date.parse(r.at) <= REPEAT_WINDOW_MS);
  } catch { return false; }
}
// 0.31.75: an `API: no` is honoured only after an API run failed for this brief (hash with its marker lines removed, as the runner saw it)
// or for the same diff range within the last hour. Plugin text used to put `API: no` in every writer-spawned reviewer brief, which
// silently kept those reviews off the API.
const FALLBACK_WINDOW_MS = 60 * 60000;
export function stripMarkerLines(brief) { return String(brief || '').replace(/^[ \t>*_`-]*API[ \t]*:[ \t]*\**[ \t]*(?:no|opus|plan)\b[^\r\n]*(?:\r?\n|$)/gim, ''); }
export function recentApiFailure(brief, range, file, now, reason = null) {
  try {
    const hash = briefHash(stripMarkerLines(brief));
    return tailRecords(file, { bytes: 1024 * 1024, filter: (l) => l.includes('api-review') })
      .some((r) => r && r.source === 'api-review' && r.ok === false && now - Date.parse(r.at) <= FALLBACK_WINDOW_MS
        && (!reason || r.reason === reason)
        && (r.brief_hash === hash || (range && r.diff_ref === range)));
  } catch { return false; }
}
// 0.36.21: the range failures of the last hour for this range (rows the runner wrote with reason range_head): how many, and where the
// last one ran. One failure is retried once (with the lines the failure message names); a second goes to the plan.
// 0.36.22: the identity of a review across its one retry: the brief without its marker lines and without the lines the failure message tells the
// agent to add or replace (WORKTREE, CWD, Diff). The failure row carries it as brief_hash_r; only the spawn that hashes the same is that retry.
export function retryBriefHash(brief) {
  const t = stripMarkerLines(brief).replace(/\r\n?/g, '\n').replace(/^[ \t>*_`-]*(?:WORKTREE|CWD|Diff)[ \t]*:[^\n]*(?:\n|$)/gim, '').replace(/\n{2,}/g, '\n').replace(/\s+$/, '');
  return briefHash(t);
}
export function rangeFailures(range, file, now) {
  const out = { count: 0, cwd: null, hashes: [] };
  try {
    if (!range) return out;
    for (const r of tailRecords(file, { bytes: 1024 * 1024, filter: (l) => l.includes('range_head') })) {
      if (r && r.source === 'api-review' && r.ok === false && r.reason === 'range_head' && r.diff_ref === range && now - Date.parse(r.at) <= FALLBACK_WINDOW_MS) {
        out.count += 1; out.cwd = r.cwd || out.cwd;
        if (typeof r.brief_hash_r === 'string') out.hashes.push(r.brief_hash_r);
      }
    }
  } catch { /* none */ }
  return out;
}
// Brief and review files older than 7 days (the full brief text is kept on disk for the runner and the relay).
export function pruneBriefs(dir, now) {
  try {
    for (const n of readdirSync(dir)) {
      const f = join(dir, n);
      try { if (now - statSync(f).mtimeMs > PRUNE_AFTER_MS) rmSync(f, { force: true }); } catch { /* best effort */ }
    }
  } catch { /* none yet */ }
}

// A routed spawn still joins the session's pending list (what finishSpawn's notePending does for every allowed spawn), as the
// ac-haiku run it now is, so SubagentStart pairs the start with this spawn and consumes no other spawn's entry.
export async function notePendingRouted({ input, sid, isCanary, rewriteState, rewriteModule }) {
  try {
    if (isCanary || (input && input.team_name)) return;
    if (rewriteState && rewriteState.ignored) return;
    const armed = !!rewriteState && (typeof rewriteState.armedAt === 'number' || rewriteState.pending.length > 0);
    if (!armed) return;
    const { notePendingSpawn } = await rewriteModule();
    notePendingSpawn(sid, { type: 'agent-companion:ac-haiku', from: (input && input.subagent_type) || 'general-purpose', rewrite: false, arm: false });
  } catch { /* fail open */ }
}

function worktreeOf(brief, fallback) {
  const m = /^[ \t>*_`-]*(?:WORKTREE|CWD)[ \t]*:[ \t]*\**[ \t]*`?([^`\r\n]+?)`?[ \t]*$/im.exec(String(brief || ''));
  return (m && m[1].trim()) || fallback || process.cwd();
}

// `sonnet/high` from a WRITER line, or null.
function writerOf(decls) {
  const m = decls.WRITER ? /^[ \t*_`]*([a-z][a-z0-9.-]*(?:\/[a-z]+)?)/i.exec(decls.WRITER.rest) : null;
  return m ? m[1].toLowerCase() : null;
}

// The ac-haiku prompt that runs the API review and hands its stdout back unchanged.
export function runnerPrompt({ briefFile, reviewFile, range, writer, risk, cwd, sid, tu, reviewModel = 'sonnet', reviewEffort = 'high', target = null, failover = null, retry = false }) {
  // --session-id and --tool-use-id are the ORIGINAL spawn's: the runner writes them on its verdict row so the reviewer-quality readers join it.
  const cmd = `node ${q(`${PLUGIN_ROOT}/scripts/api-review.mjs`)} run --brief-file ${q(briefFile)} --diff-ref ${q(range)} --model ${reviewModel} --effort ${reviewEffort}${target ? ` --target ${target}` : ''}${failover && /^[a-z0-9][a-z0-9_-]{0,40}$/.test(String(failover.from)) ? ` --failover-from ${failover.from} --failover-why ${/^[a-z_]{1,24}$/.test(String(failover.why)) ? failover.why : 'capped'}` : ''}${writer ? ` --writer ${writer}` : ''}${risk ? ` --risk ${risk}` : ''}${sid && tu ? ` --session-id ${q(sid)} --tool-use-id ${q(tu)}` : ''} --review-file ${q(reviewFile)} --cwd ${q(cwd)}`;
  return [
    'TYPE: operate',
    'ROLE: other',
    '',
    'Run one command and return its output. Do nothing else: read no files, change nothing.',
    '',
    `1. Run this in the background (run_in_background: true) and wait for its completion notice; a review takes several minutes and a foreground call is cut at 10 minutes:`,
    '',
    `   ${cmd}`,
    '',
    `2. When it finishes, if the exit code is 0, reply with its stdout exactly as printed, nothing added or removed from it (it starts with a review and has a VERDICT line), then add one last line: (full review file: ${reviewFile})`,
    '3. If the exit code is nonzero (stdout starts `API review unavailable` or `API review failed`): when the stdout ends with `(review id: <id>)`, first run',
    `   node ${q(`${PLUGIN_ROOT}/scripts/api-credits.mjs`)} record-fallback <id> --reason "<the reason printed>"`,
    '   then reply with exactly this sentence and nothing else, with <reason> the reason printed after `API review failed: ` or `API review unavailable: ` (without the review id): API review failed (<reason>); spawn the review again with the line `API: no` added to the brief.',
    ...(retry ? [] : [
      `   Exception: when the reason names the range head, says it is one ref and not a range, or mentions a temporary worktree, reply instead with exactly this (with <reason> as above and <folder> the repository folder that holds the commits): API review failed (<reason>); spawn the review again once, with these lines in the brief (replace any existing WORKTREE line): \`WORKTREE: <folder>\` and \`Diff: <base>..<head>\` (both ends as commit ids). A second failure runs the review on the plan.`,
    ]),
  ].join('\n');
}

const row = (route, route_reason) => ({ route, route_reason, updatedInput: null });

export async function routeReview({
  typeIsParity, declaredType, brief, decls, p, input, subagentCaller, model, isCanary, sid, recursionDeny,
  callerDeclaredType, updatedInput, deps = {},
}) {
  try {
    if (!typeIsParity && !(declaredType && isParityType(declaredType))) return null; // not a review
    if (isCanary || recursionDeny) return null;
    if (callerDeclaredType && isParityType(callerDeclaredType)) return null; // a reviewer spawning a reviewer: the recursion rule's, never routed
    const mode = String((deps.opt || opt)('api_review_route', 'off') || 'off').toLowerCase();
    if (mode !== 'writers' && mode !== 'all') return row('subagent', 'off');
    if (mode === 'writers' && !subagentCaller) return row('subagent', 'off');
    const marker = apiMarker(brief);
    if (marker === 'plan') return row('subagent', 'caller-plan');
    const info = diffRangeInfo(brief);
    if (marker === 'no') {
      // After a recorded API failure it is the retry of that run (caller-no: the round guard neither denies nor counts it). Without one
      // the caller asked for a subagent on its own (0.36.18: honoured, as caller-no-first, which the round guard counts as a review).
      const tdir0 = deps.telemetryDir ? deps.telemetryDir() : telemetryDir();
      if (recentApiFailure(brief, info.range, join(tdir0, 'review-verdicts.jsonl'), Date.now())) return row('subagent', 'caller-no');
      return row('subagent', 'caller-no-first');
    }
    const plan = (why) => row('subagent', why);
    if (!apiTarget(brief) && briefNeedsRun(brief)) return plan('needs-run'); // the review has to run its own experiment: the API reviewer cannot
    if (!info.range) return plan(info.ambiguous ? 'ambiguous-range' : 'no-range');
    const range = info.range;
    const tdir = deps.telemetryDir ? deps.telemetryDir() : telemetryDir();
    const vfile = join(tdir, 'review-verdicts.jsonl');
    const prior = rangeFailures(range, vfile, Date.now());
    // The one retry after a range failure: the round guard lets THAT review through (the same brief but for the lines the failure message names), no other review of the range.
    const isRetry = prior.count === 1 && prior.hashes.includes(retryBriefHash(brief));
    const withRetry = (r) => (isRetry ? { ...r, retry: true } : r);
    const findDir = (verifyLine) => (deps.findWorkdir || findWorkdir)({ brief, range, spawnerCwd: (p && p.cwd) || null, verifyLine, deps: deps.rangeDeps || {} });
    let found = null;
    let searched = false;
    if (prior.count >= 2) return plan('repeat'); // a second range failure: the plan
    const rm = declarationValue(decls || {}, 'RISK', '(low|mid|high)\\b');
    const risk = rm ? rm[1].toLowerCase() : null;
    const highMode = String((deps.opt || opt)('api_review_high', 'plan') || 'plan').toLowerCase();
    if ((risk === 'high' && highMode !== 'api') || (/opus/i.test(String(model || '')) && marker !== 'opus')) return plan('high-risk');
    if (failedRecently(briefHash(brief), vfile, Date.now())) return withRetry(plan('repeat'));
    // A range read from words, or a retry after a range failure, needs a folder where both ends resolve BEFORE the governor is asked
    // (it advances the alternation counter): no such folder, no API try.
    if (info.fromWords || prior.count === 1) {
      searched = true;
      found = await findDir(info.fromWords);
      if (!found || (prior.count === 1 && sameFolder(found.dir, prior.cwd))) return withRetry(plan(info.fromWords && !found ? 'no-range' : 'repeat'));
    }
    const tgt = apiTarget(brief);
    const mod = await import(pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'lib', 'api-credits.mjs')).href);
    const cfg = mod.loadConfig(deps.opt);
    // An `API: target=<name>` naming no configured target (the list decide walks) is never a silent default: the review runs on the
    // plan (as for `API: plan`), and the lead is told which name was unknown and which are known.
    if (tgt && !(cfg.targets && cfg.targets[tgt])) {
      const known = Object.keys(cfg.targets || {}).join(', ');
      return { ...row('subagent', 'unknown-target'), notice: `agent-companion: this review's brief says \`API: target=${tgt}\`, but no API target of that name is configured (known: ${known}). It was NOT sent to the API: it runs as a plan subagent, as for \`API: no\`. Fix the target name in the brief (targets are set in api_targets) or drop the line.` };
    }
    const d = (deps.decide || mod.decide)('review', { billing: null, env: process.env, cfg, ...(tgt ? { target: tgt } : {}) });
    if (!d || d.decision !== 'api') {
      const why = String((d && d.reason) || '');
      if (/^alternation/.test(why)) return plan('plan-alternation');
      if (/^(no API key|failed closed|API runs failed)/.test(why) || !d) return plan('governor-fallback');
      // 0.36.1: every org of the review list is exhausted: the subagent reviewer runs, and the lead is told why.
      if (/^(both API orgs|all \d+ API targets) (are|is) exhausted/.test(why)) return { ...plan('plan-cap'), notice: `agent-companion: ${why.slice(0, 300)}. This review runs as a plan subagent reviewer.` };
      return plan('plan-cap');
    }
    if (!searched) found = await findDir(false); // lazily, once the governor said api: a brief with a usable WORKTREE line costs no git call
    const id = String(p && p.tool_use_id || '').replace(/[^\w-]/g, '') || randomUUID();
    const dir = join(deps.stateDir ? deps.stateDir() : stateDir(), 'review-briefs');
    mkdirSync(dir, { recursive: true });
    pruneBriefs(dir, Date.now());
    const briefFile = join(dir, `${id}.md`).replace(/\\/g, '/');
    const reviewFile = join(dir, `${id}-review.md`).replace(/\\/g, '/');
    writeFileSync(briefFile, String(brief || ''));
    const out = {
      ...(updatedInput || input),
      subagent_type: 'agent-companion:ac-haiku',
      model: 'haiku',
      prompt: runnerPrompt({ briefFile, reviewFile, range, writer: writerOf(decls || {}), risk, cwd: (found && found.dir) || worktreeOf(brief, p && p.cwd), retry: isRetry, sid: (p && p.session_id) || sid, tu: p && p.tool_use_id, reviewModel: marker === 'opus' ? 'opus' : 'sonnet', target: d.target || tgt || null, failover: d.failover || null }),
    };
    delete out.effort;
    delete out.isolation; // a worktree for a command runner is wasted, and the runner must see the brief's own worktree path
    delete out.team_name;
    return withRetry({ route: 'api', route_reason: 'api', updatedInput: out });
  } catch {
    return row('subagent', 'error'); // fail open: the spawn runs as written
  }
}
