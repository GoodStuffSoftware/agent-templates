// spawn-guard phase 8b: one review per change (review_round_guard: block | warn | off).
//
// Measured: agents ran review -> fix -> review -> fix loops on one change, started half by the lead and half by
// writer/fixer/lander subagents, even with the self-review protocol text in the brief. The protocol is one reviewer,
// one fix round, then land; anything found later goes to the next release's follow-up list. This enforces it:
//   - a SUBAGENT may spawn at most ONE review per change (its caller id + the change key; a brief that names no change
//     falls back to one per life). A subagent on a fix round may spawn none. Fix-round status comes ONLY from an explicit
//     declaration: the caller's own spawn row says ROLE: fixer, or its own brief has a `ROLE: fixer` header line. Prose
//     ("fix round", "findings ... fix") never counts: the self-review clause the spawn hook appends to every writer brief
//     says "Do one fix round", and lead briefs routinely mention findings and fixes;
//   - the MAIN session's second and later review spawn for the same change is denied unless the brief carries
//     `RE-REVIEW: <reason>` (at least 15 characters). Subagents get no RE-REVIEW escape: a further review is the lead's call.
//   - 0.36.19: the second half of a split review is not a repeat: a brief that names a file scope (a `FILES:` / `SCOPE:` / `PATHS:` line or
//     the pathspec after `--` of a git diff) that every earlier review of the change named differently passes, for the lead and for a subagent.
//     So does the one retry of a review the API runner declined for free (diff over the size limit, nothing spent: review-verdicts.jsonl
//     reason too_large, same brief or diff range, last hour). A whole-change review is still a repeat of any earlier review of it.
//   - the change is named by `REVIEW-OF: <branch|PR>` when the brief has that line; else a diff range's right-hand side
//     (A..B, A...B); else the branch named next to the review wording (not one named as a base); else the only branch the
//     brief names; else a PR number. No confident key: the lead check does not apply (fail open).
// Only a review spawn that this hook (and every later gate of the spawn guard) actually allows counts: the guard decides,
// the count is written by commitPendingReviewRound(), which allowWith calls when the spawn goes through. A review the API
// route asked to be spawned again (`API: no` after a recorded API failure) is the same review: not denied, not counted.
// Every counted review is one row in telemetry/review-rounds.jsonl (the counting state); every deny also goes to
// denials.jsonl (guard `review-round`). Fails open on anything unreadable.

import { existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { appendLog, deny, opt, recordDenial, runningCopyStamp, tailRecords, telemetryDir, isFixtureSession, callerIsSubagent } from './context.mjs';
import { callerSidecarPath } from './self-review.mjs';
import { recentFreeDecline, diffRangeOf } from './sg-review-route.mjs';
import { createHash } from 'node:crypto';

const MIN_REASON = 15;

// ---- the change key -------------------------------------------------------------------------------------------------
const BR_TOKEN = String.raw`(?:(?:origin|upstream)\/)?(?:feat|fix|chore|docs|refactor|release|wip)\/[A-Za-z0-9._/-]+`;
const BR_LOOKBEHIND = String.raw`(?<![A-Za-z0-9_/-]|[^.]\.)`;
const BASE_WORD = /(?:\bbased?\s+on|\brebased\s+(?:on|onto)|\bonto|\bbase|\bagainst|\bfrom|\binto|\bvs\.?|\bthan|\bafter|\bmerged?\s+(?:to|into))\s+[`'"]?$/i;
const PR_RE = /(?:\bPR\s*#?\s*(\d+)\b|\/pull\/(\d+)\b|\bpull request\s*#?\s*(\d+)\b|^#(\d+)$)/i;

// A ref name as a bare branch key: refs/heads/, refs/remotes/, origin/ and upstream/ stripped, trailing punctuation cut.
function refKey(tok) {
  let t = String(tok || '').trim().replace(/^[`'"]+|[`'",;:)]+$/g, '').replace(/^refs\/(?:heads|remotes)\//, '').replace(/^(?:origin|upstream)\//, '');
  t = t.replace(/[._/-]+$/, '');
  if (!t || !/[A-Za-z0-9]/.test(t)) return null;
  if (/^[0-9.]+$/.test(t)) return null; // a bare version or number is no branch
  if (/\.[A-Za-z][A-Za-z0-9]{0,4}$/.test(t)) return null; // docs/TELEMETRY.md is a file
  return t;
}

// The value of a `REVIEW-OF:` / `BRANCH:` line as a key, or null (PR forms: #62, PR 62, .../pull/62).
function declaredKey(brief, name) {
  const m = new RegExp('^[\\s>*_-]*' + name + '\\s*[:=][\\s*_`\'"]*([^\\s*`]+(?:\\s+#?\\d+)?)', 'im').exec(brief);
  if (!m) return null;
  const pr = PR_RE.exec(m[1].trim()) || /^\s*PR\s*#?\s*(\d+)/i.exec(m[1]);
  if (pr) return `pr:${pr[1] || pr[2] || pr[3] || pr[4]}`;
  const k = refKey(m[1].split(/\s/)[0]);
  return k ? `branch:${k}` : null;
}

// The first diff range A..B or A...B, resolved to its right-hand side (an empty side means HEAD: no key).
function rangeKey(brief) {
  for (const m of brief.matchAll(/([A-Za-z0-9_@~^][\w@~^./-]*?)\.{2,3}([A-Za-z0-9_][\w./-]*)/g)) {
    if (/^[0-9.]+$/.test(m[1]) && /^[0-9.]+$/.test(m[2])) continue; // 1.2..3.4 prose, not refs
    const k = refKey(m[2]);
    // "wait...then" is prose: a real right-hand side has a slash, hyphen, underscore or digit; HEAD means the checkout.
    if (k && /[A-Za-z]/.test(k) && /[/_0-9-]/.test(k) && !/^(?:FETCH_)?HEAD$/.test(k)) return `branch:${k}`;
  }
  return null;
}

// Branch tokens in `text` that are not named as a base (rebased on X, against X, from X ...).
function nonBaseBranches(text) {
  const out = [];
  for (const m of text.matchAll(new RegExp(BR_LOOKBEHIND + '(' + BR_TOKEN + ')', 'g'))) {
    if (BASE_WORD.test(text.slice(Math.max(0, m.index - 24), m.index))) continue;
    const k = refKey(m[1]);
    if (k && /^(?:feat|fix|chore|docs|refactor|release|wip)\//.test(k)) out.push(k);
  }
  return out;
}

// The change a review brief is about, as `branch:<name>` or `pr:<n>`; null when no key is confident.
export function changeKey(brief) {
  try {
    const text = String(brief || '');
    const declared = declaredKey(text, 'REVIEW-OF') || declaredKey(text, 'BRANCH');
    if (declared) return declared;
    const range = rangeKey(text);
    if (range) return range;
    // The branch named next to the review wording: the rest of the line after "review"/"reviewing", base-named ones skipped.
    for (const m of text.matchAll(/\breview(?:ing)?\b([^\n]{0,160})/gi)) {
      const near = nonBaseBranches(m[1]);
      if (near.length) return `branch:${near[0]}`;
      const lb = /\bbranch\s+[`'"]?([A-Za-z0-9][\w./-]*[-_/.\d][\w./-]*)/i.exec(m[1]);
      const k = lb ? refKey(lb[1]) : null;
      if (k) return `branch:${k}`;
    }
    const pr = PR_RE.exec(text);
    if (pr) return `pr:${pr[1] || pr[2] || pr[3]}`;
    const all = [...new Set(nonBaseBranches(text))];
    if (all.length === 1) return `branch:${all[0]}`;
    return null; // none, or several: no confident key
  } catch { return null; }
}

// The file scope a review brief names, as a short hash of its sorted paths, or null when it names none (a review of the whole change).
// Only two explicit forms count: a `FILES:` / `SCOPE:` / `PATHS:` line, and the pathspec after `--` in a `git diff` command of the brief.
// Prose never does. The row keeps the hash, not the paths. 0.36.19: the second half of a split review (the same change, other files)
// is not a repeat of the first half.
export function scopeKey(brief) {
  try {
    const text = String(brief || '');
    const paths = new Set();
    const add = (chunk) => {
      for (const raw of String(chunk).split(/[\s,;]+/)) {
        const t = raw.replace(/^[`'"(\[*_]+|[`'")\],.;:*_]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (!t || /^[0-9.]+$/.test(t) || t.includes('..') || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) continue;
        if (/\//.test(t) || /^[\w@-][\w@.-]*\.[A-Za-z0-9]{2,6}$/.test(t)) paths.add(t);
      }
    };
    for (const m of text.matchAll(/^[ \t>*_`-]*(?:FILES|SCOPE|PATHS)[ \t]*[:=][ \t*_`]*(.+)$/gim)) add(m[1]);
    for (const m of text.matchAll(/\bgit\s+diff\b[^\n]*?\s--\s+([^\n]+)/gi)) add(m[1]);
    if (!paths.size) return null;
    return createHash('sha1').update([...paths].sort().join('\n')).digest('hex').slice(0, 12);
  } catch { return null; }
}

// Is this review, though an earlier one of the same change exists, not a repeat? 'split-scope': it names a file scope that every
// earlier review of the change named differently (an earlier whole-change review has no scope, so it never qualifies). 'decline-retry':
// the API runner declined this review for free (nothing spent, no review done) and this is the one subagent retry of it.
function notARepeat(prior, scope, declinedFree) {
  if (!prior.length) return null;
  if (scope && prior.every((r) => r.scope_key && r.scope_key !== scope)) return 'split-scope';
  if (!prior.some((r) => r.action === 'decline-retry-allowed') && declinedFree()) return 'decline-retry';
  return null;
}

// The RE-REVIEW: reason, or null when absent or too short.
export function reReviewReason(brief) {
  try {
    const m = /^[\s>*_-]*RE-REVIEW\s*:[\s*_`]*(.+)$/im.exec(String(brief || ''));
    if (!m) return null;
    const reason = m[1].replace(/[\s*_`]+$/, '').trim();
    return reason.replace(/[\s*_`]/g, '').length >= MIN_REASON ? reason : null;
  } catch { return null; }
}

// ---- fix-round status: explicit declaration only ---------------------------------------------------------------------
const FIXER_LINE_RE = /^[ \t>*_`-]*ROLE\s*:[ \t*_`]*fixer\b/im;
// Is the CALLING subagent itself on a fix round? Its own spawn row declared ROLE: fixer, or its own brief (the first user
// message of its transcript) has a `ROLE: fixer` line. Never prose. False when nothing can be read.
export function callerIsFixRound(p, callerRow) {
  try {
    if (callerRow && callerRow.state === 'found' && callerRow.row && callerRow.row.declared_role === 'fixer') return true;
    const meta = callerSidecarPath(p);
    if (!meta) return false;
    const jsonl = meta.replace(/\.meta\.json$/i, '.jsonl');
    if (!existsSync(jsonl)) return false;
    const fd = openSync(jsonl, 'r');
    let head;
    try { const buf = Buffer.alloc(65536); const n = readSync(fd, buf, 0, buf.length, 0); head = buf.toString('utf8', 0, n); } finally { closeSync(fd); }
    const rec = JSON.parse(head.split('\n')[0]);
    const c = rec && rec.message ? rec.message.content : '';
    const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '');
    return FIXER_LINE_RE.test(text);
  } catch { return false; }
}

function priorRounds(sid) {
  try {
    const fixture = isFixtureSession(sid);
    const file = join(telemetryDir(), fixture ? 'fixtures.jsonl' : 'review-rounds.jsonl');
    const needle = JSON.stringify(String(sid));
    return tailRecords(file, { bytes: 2 * 1024 * 1024, filter: (l) => l.includes(needle) })
      .filter((r) => r && r.session_id === sid && (!fixture || r.stream === 'review-rounds.jsonl') && r.counted === true);
  } catch { return []; }
}

export function subagentDenyText(fixRound) {
  return fixRound
    ? 'One review per change: this agent is on a fix round (ROLE: fixer), and a fix round spawns no review. Land your fix, put anything ' +
      'still open in your final report as follow-ups for the next release, and return. Whether the fix needs another review ' +
      'is the lead\'s call, not yours. (review_round_guard is "block"; set it to "warn" or "off" to change that.)'
    : 'One review per change: this agent already spawned its one review of this change. Do not spawn another: land your work, put the ' +
      'remaining findings in your final report as follow-ups for the next release, and return. A further review is the ' +
      'lead\'s call, not yours. (review_round_guard is "block"; set it to "warn" or "off" to change that.)';
}
export function leadDenyText(key) {
  return `One review per change: a review of ${key.replace(/^(branch|pr):/, '')} was already spawned in this session. Later findings go to the ` +
    'next release\'s follow-up list. To proceed anyway, add a line to the brief:\n' +
    '  RE-REVIEW: <why this needs another review, e.g. a new diff the first review did not see>\n' +
    'If this is a different change and the guard read the wrong one from the brief, name it with a line:\n' +
    '  REVIEW-OF: <branch or PR, e.g. release/0.31.91 or PR 64>\n' +
    '(review_round_guard is "block"; set it to "warn" or "off" to change that.)';
}

// ---- the count: written only when the spawn goes through -----------------------------------------------------------
let pending = null; // { rows: [review-rounds rows], denial: [guard, payload, detail, outcome] | null }

// Called by allowWith (hooks/lib/sg-helpers.mjs) when the spawn is allowed: writes the counted row(s). A denied spawn never
// gets here, so a review denied later in the hook (premium cap, warrant) does not burn the one allowance.
export function commitPendingReviewRound() {
  const pend = pending;
  pending = null;
  if (!pend) return;
  try {
    for (const r of pend.rows) appendLog('review-rounds.jsonl', r);
    if (pend.denial) recordDenial(...pend.denial);
  } catch { /* fail open */ }
}

// Returns { note } (warn mode, or nothing to say) and denies in block mode. `isReview`: the spawn is a review.
// `apiRetry`: the API route's `caller-no` retry (the runner asked for this spawn): the same review, so never denied or counted.
export function reviewRoundGuard({ isReview, isCanary, p, input, brief, subagentCaller, callerRow, sid, apiRetry = false }) {
  try {
    pending = null;
    if (!isReview || isCanary || apiRetry) return { note: null };
    const modeRaw = String(opt('review_round_guard', 'block')).toLowerCase();
    const mode = ['block', 'warn', 'off'].includes(modeRaw) ? modeRaw : 'block';
    if (mode === 'off') return { note: null };
    const session = String(sid || p?.session_id || '');
    if (!session) return { note: null };
    const rows = priorRounds(session);
    const sub = !!subagentCaller || callerIsSubagent(p);
    const callerId = sub && p.agent_id ? String(p.agent_id) : null;
    const key = changeKey(brief);
    const scope = scopeKey(brief);
    const base = { at: new Date().toISOString(), session_id: session, side: sub ? 'subagent' : 'lead', caller_agent_id: callerId, change_key: key, ...(scope ? { scope_key: scope } : {}) };
    // Read lazily: only a would-be repeat looks at the verdicts file.
    const declinedFree = () => { try { return recentFreeDecline(brief, diffRangeOf(brief), join(telemetryDir(), 'review-verdicts.jsonl'), Date.now()); } catch { return false; } };
    let exempt = null; // 'split-scope' | 'decline-retry': an earlier review exists, this one is not a repeat of it
    let violation = null; // { reason, text }
    let reReview = null;
    if (sub) {
      // One per (caller, change key); a brief with no confident key falls back to one per life.
      const mine = rows.filter((r) => r.side === 'subagent' && r.caller_agent_id === callerId && (key === null || r.change_key === key));
      if (callerIsFixRound(p, callerRow)) violation = { reason: 'fix-round-review', text: subagentDenyText(true) };
      else if (mine.length >= 1) {
        exempt = notARepeat(mine, scope, declinedFree);
        if (!exempt) violation = { reason: 'second-subagent-review', text: subagentDenyText(false) };
      }
    } else if (key) {
      const seen = rows.filter((r) => r.side === 'lead' && r.change_key === key);
      if (seen.length >= 1) {
        exempt = notARepeat(seen, scope, declinedFree);
        if (!exempt) {
          reReview = reReviewReason(brief);
          if (!reReview) violation = { reason: 'lead-second-review', text: leadDenyText(key) };
        }
      }
    }
    if (!violation) {
      pending = { rows: [{ ...base, action: exempt === 'split-scope' ? 'split-review-allowed' : exempt === 'decline-retry' ? 'decline-retry-allowed' : reReview ? 're-review-allowed' : 'allowed', counted: true, re_review_reason: reReview }], denial: null };
      return { note: null };
    }
    if (mode === 'warn') {
      pending = {
        rows: [{ ...base, action: 'warned', reason: violation.reason, counted: true }],
        denial: ['review-round', p, `${violation.reason} (warn): ${input?.subagent_type || 'an agent'}`, 'warn'],
      };
      return { note: `agent-companion (review_round_guard: warn): ${violation.text}` };
    }
    appendLog('review-rounds.jsonl', { ...base, action: 'denied', reason: violation.reason, counted: false });
    recordDenial('review-round', p, `${violation.reason}: ${input?.subagent_type || 'an agent'}`);
    // 0.31.91: the denied attempt is a spawns.jsonl row too (no tool_use_id: nothing ran), so telemetry and the release watch see it.
    // No change_key here: it is derived from the brief, and spawns.jsonl is uploaded when telemetry is on
    // (review-rounds.jsonl keeps it, local only). Consumers that count spawns must skip denied rows.
    try {
      appendLog('spawns.jsonl', {
        at: base.at, session_id: session, ...runningCopyStamp(p?.cwd, session), subagent_type: input?.subagent_type ?? null,
        spawned_by_agent_type: p?.agent_type, caller_is_subagent: sub, caller_agent_id: callerId,
        denied: true, denied_by: 'review-round', denied_reason: violation.reason,
      });
    } catch { /* fail open: the denial itself still stands */ }
    deny(violation.text);
    return { note: null };
  } catch { return { note: null }; }
}
