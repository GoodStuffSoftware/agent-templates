// spawn-guard phase 8b: one review per change (review_round_guard: block | warn | off).
//
// Measured: agents ran review -> fix -> review -> fix loops on one change, started half by the lead and half by
// writer/fixer/lander subagents, even with the self-review protocol text in the brief. The protocol is one reviewer,
// one fix round, then land; anything found later goes to the next release's follow-up list. This enforces it:
//   - a SUBAGENT may spawn at most ONE review over its lifetime; a subagent whose own brief is a fix round (ROLE: fixer,
//     or a brief naming a fix round / findings to fix) may spawn none;
//   - the MAIN session's second and later review spawn for the same change (branch, PR or release version named in
//     the brief) is denied unless the brief carries `RE-REVIEW: <reason>` (at least 15 characters). No key: allowed.
// Every allowed review is one row in telemetry/review-rounds.jsonl (the counting state); every deny also goes to
// denials.jsonl (guard `review-round`). Fails open on anything unreadable.

import { existsSync, openSync, readSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendLog, deny, opt, recordDenial, tailRecords, telemetryDir, isFixtureSession, callerIsSubagent } from './context.mjs';
import { branchOf } from './review-verdict.mjs';
import { callerSidecarPath } from './self-review.mjs';

const MIN_REASON = 15;

// The change a review brief is about: its branch (release/x.y.z included), else a PR number; null when none is named.
export function changeKey(brief) {
  try {
    const b = branchOf(brief);
    if (b) return `branch:${b}`;
    const m = /(?:\bPR\s*#\s*(\d+)\b|\/pull\/(\d+)\b|\bpull request\s*#\s*(\d+)\b)/i.exec(String(brief || ''));
    if (m) return `pr:${m[1] || m[2] || m[3]}`;
    return null;
  } catch { return null; }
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

// Is the CALLING subagent itself on a fix round? Its own spawn row says ROLE: fixer, or its own brief (the first user
// message of its transcript) names a fix round or review findings to fix. False when nothing can be read.
const FIX_ROUND_RE = /\bfix[- ]round\b|\bfindings? to fix\b|\bfix (?:the )?(?:review )?findings?\b|\breview findings?\b[^\n]{0,40}\bfix\b|\bROLE\s*:\s*\**\s*fixer\b/i;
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
    const line = head.split('\n')[0];
    const rec = JSON.parse(line);
    const c = rec && rec.message ? rec.message.content : '';
    const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '');
    return FIX_ROUND_RE.test(text);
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
    ? 'One review per change: this agent is on a fix round, and a fix round spawns no review. Land your fix, put anything ' +
      'still open in your final report as follow-ups for the next release, and return. Whether the fix needs another review ' +
      'is the lead\'s call, not yours. (review_round_guard is "block"; set it to "warn" or "off" to change that.)'
    : 'One review per change: this agent already spawned its one review. Do not spawn another: land your work, put the ' +
      'remaining findings in your final report as follow-ups for the next release, and return. A further review is the ' +
      'lead\'s call, not yours. (review_round_guard is "block"; set it to "warn" or "off" to change that.)';
}
export function leadDenyText(key) {
  return `One review per change: a review of ${key.replace(/^(branch|pr):/, '')} was already spawned in this session. Later findings go to the ` +
    'next release\'s follow-up list. To proceed anyway, add a line to the brief:\n' +
    '  RE-REVIEW: <why this needs another review, e.g. a new diff the first review did not see>\n' +
    '(review_round_guard is "block"; set it to "warn" or "off" to change that.)';
}

// Returns { note } (warn mode, or nothing to say) and denies in block mode. `isReview`: the spawn is a review.
export function reviewRoundGuard({ isReview, isCanary, p, input, brief, subagentCaller, callerRow, sid }) {
  try {
    if (!isReview || isCanary) return { note: null };
    const modeRaw = String(opt('review_round_guard', 'block')).toLowerCase();
    const mode = ['block', 'warn', 'off'].includes(modeRaw) ? modeRaw : 'block';
    if (mode === 'off') return { note: null };
    const session = String(sid || p?.session_id || '');
    if (!session) return { note: null };
    const rows = priorRounds(session);
    const sub = !!subagentCaller || callerIsSubagent(p);
    const callerId = sub && p.agent_id ? String(p.agent_id) : null;
    const key = changeKey(brief);
    const base = { at: new Date().toISOString(), session_id: session, side: sub ? 'subagent' : 'lead', caller_agent_id: callerId, change_key: key };
    let violation = null; // { reason, text }
    let reReview = null;
    if (sub) {
      const mine = rows.filter((r) => r.caller_agent_id === callerId).length;
      const fix = callerIsFixRound(p, callerRow);
      if (fix) violation = { reason: 'fix-round-review', text: subagentDenyText(true) };
      else if (mine >= 1) violation = { reason: 'second-subagent-review', text: subagentDenyText(false) };
    } else if (key) {
      const seen = rows.filter((r) => r.side === 'lead' && r.change_key === key).length;
      if (seen >= 1) {
        reReview = reReviewReason(brief);
        if (!reReview) violation = { reason: 'lead-second-review', text: leadDenyText(key) };
      }
    }
    if (!violation) {
      appendLog('review-rounds.jsonl', { ...base, action: reReview ? 're-review-allowed' : 'allowed', counted: true, re_review_reason: reReview });
      return { note: null };
    }
    if (mode === 'warn') {
      appendLog('review-rounds.jsonl', { ...base, action: 'warned', reason: violation.reason, counted: true });
      recordDenial('review-round', p, `${violation.reason} (warn): ${input?.subagent_type || 'an agent'}`, 'warn');
      return { note: `agent-companion (review_round_guard: warn): ${violation.text}` };
    }
    appendLog('review-rounds.jsonl', { ...base, action: 'denied', reason: violation.reason, counted: false });
    recordDenial('review-round', p, `${violation.reason}: ${input?.subagent_type || 'an agent'}`);
    deny(violation.text);
    return { note: null };
  } catch { return { note: null }; }
}
