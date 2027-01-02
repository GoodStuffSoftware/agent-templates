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
//   - 0.36.19: the second half of a split review is not a repeat: a brief that names a file list (a `FILES:` / `SCOPE:` / `PATHS:` line, an
//     `ONLY these paths [under <folder>]:` line or the pathspec after `--` of a git diff) that shares no file with the list of any earlier
//     review of the change passes, for the lead and for a subagent. The same list, a narrower or an overlapping one is a repeat; a list that
//     cannot be read with certainty counts as overlapping (an unreadable list as the whole change).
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
import { briefHash, stripMarkerLines } from './sg-review-route.mjs';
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

// The file list a review brief names, as normalised entries (lower case, forward slashes; a folder ends in `/`; a wildcard keeps its `*`
// or `?`), or null when it names none or cannot be read (then the review is of the whole change). Three explicit forms count: a
// `FILES:` / `SCOPE:` / `PATHS:` line, an `ONLY these paths [under <folder>]:` line (the folder is put in front of each entry), and the
// pathspec after `--` in a `git diff` command of the brief. Single-path bullet lines right under such a line belong to it. Prose never
// does. 0.36.19: the guard compares lists, not hashes: a review whose list overlaps an earlier one is a repeat of it.
const MAX_SCOPE = 200;
const SCOPE_HEAD_RE = /^[ \t>*_`-]*(?:FILES|SCOPE|PATHS)[ \t]*[:=][ \t]*(?:(?:\*{1,3}|_{1,3}|`{1,3})(?=[ \t]|$)[ \t]*)?(.*)$/i; // after the colon only a closing mark of the heading goes (`**FILES:** a/b`), not a wildcard (`FILES: **/*.mjs`)
const ONLY_HEAD_RE = /^[ \t>*_`-]*ONLY[ \t]+(?:these|the following|the)[ \t]+(?:paths|files)(?:[ \t]+(?:under|in)[ \t]+(.*?))?[ \t]*:(?=[ \t*_`]|$)(?:(?:\*{1,3}|_{1,3}|`{1,3})(?=[ \t]|$))?[ \t]*(.*)$/i;
const BULLET_RE = /^[ \t]*(?:[-*•]|\d+[.)])[ \t]+(.*)$/;
const LINE_SUFFIX_RE = /(?::\d+(?:[-:]\d+)*|#L\d+(?:-L?\d+)?)$/;
// One token of a list as a path. Marks (`code`, **bold**, _italic_, quotes, brackets) are stripped only where they wrap the token in
// a pair, so a wildcard at an end of a path (`**/*.mjs`, `*/lib/a.mjs`, `hooks/lib/knowledge-*`) stays. A line suffix (:10-40, #L10) is
// the same file. An unpaired opening or closing bracket (from "(a/b.mjs, c/d.mjs)") goes.
function cleanToken(raw) {
  let t = String(raw);
  for (let k = 0; k < 8; k++) {
    const prev = t;
    t = t.replace(/[,.;:]+$/, '');
    let m = /^(`+|'+|"+)(.+)\1$/.exec(t);
    if (m) t = m[2];
    else if ((m = /^(\*{1,3}|_{1,3})(.+)\1$/.exec(t)) && !/^[/*?_]|[/*?_]$/.test(m[2]) && !/[*?]/.test(m[2])) t = m[2];
    else if ((m = /^\((.+)\)$/.exec(t)) || (m = /^\[(.+)\]$/.exec(t))) t = m[1];
    else {
      if (/^[(\[]/.test(t) && !/[)\]]/.test(t)) t = t.slice(1);
      if (/[)\]]$/.test(t) && !/[(\[]/.test(t)) t = t.slice(0, -1);
    }
    t = t.replace(LINE_SUFFIX_RE, '');
    if (t === prev) break;
  }
  return t;
}
// Reads the lists of a brief. { set, bad }: bad = a block or a path that cannot be read with certainty (the list is then unreadable).
function scopeEntries(brief) {
  const out = new Set();
  let bad = false;
  // Adds the paths of a chunk; returns how many path-shaped tokens it held.
  const add = (chunk, folder) => {
    let n = 0;
    for (const raw of String(chunk).split(/[\s,;]+/)) {
      let t = cleanToken(raw).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!t || /^[0-9.]+$/.test(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) continue;
      if (!(/\//.test(t) || /^[\w@-][\w@.-]*\.[A-Za-z0-9]{2,6}$/.test(t))) continue;
      if (t.includes('..')) { bad = true; continue; } // a path that climbs out cannot be placed
      n++;
      if (folder && !/^(?:[A-Za-z]:)?\//.test(t) && !t.toLowerCase().startsWith(folder.toLowerCase() + '/')) t = folder + '/' + t;
      t = t.replace(/\/{2,}/g, '/').toLowerCase();
      if (!/[*?]/.test(t) && !t.endsWith('/') && !/\.[^/]+$/.test(t)) t += '/'; // no extension: a folder
      out.add(t);
    }
    return n;
  };
  const lines = String(brief || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const only = ONLY_HEAD_RE.exec(lines[i]);
    const head = only || SCOPE_HEAD_RE.exec(lines[i]);
    if (head) {
      const folder = only && only[1] ? only[1].replace(/^[\s`'"*_<(]+|[\s`'"*_>):,.;/]+$/g, '').replace(/\\/g, '/') : '';
      const rest = only ? only[2] : head[1];
      const inline = add(rest, folder);
      // The block under the head: bullets (a note behind the path is fine). Under a head with no path of its own (`FILES:` alone) the
      // block is the whole list: indented lines count too, and a line of it with no path makes the list unreadable.
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (!l.trim()) break;
        const b = BULLET_RE.exec(l);
        const text = b ? b[1] : (!inline && /^[ \t]+\S/.test(l) ? l : null);
        if (text === null) break;
        if (!add(text, folder)) { if (!inline) bad = true; break; }
      }
    }
    const gd = /\bgit\s+diff\b[^\n]*?\s--\s+([^\n]+)/i.exec(lines[i]);
    if (gd) add(gd[1], '');
  }
  return { set: out, bad };
}
export function scopeList(brief) {
  try {
    const { set, bad } = scopeEntries(brief);
    return !bad && set.size && set.size <= MAX_SCOPE ? [...set].sort() : null;
  } catch { return null; }
}
// A short hash of the sorted list (kept on the row for the reader of the file), or null when the brief names no readable list.
export function scopeKey(brief) {
  try {
    const l = scopeList(brief);
    return l ? createHash('sha1').update(l.join('\n')).digest('hex').slice(0, 12) : null;
  } catch { return null; }
}

// ---- do two file lists share a file? Conservative: when unsure the answer is yes (a repeat needs RE-REVIEW) ----------
// An entry is a row of path segments: a segment may hold * or ?, a whole `**` segment matches any number of segments, and a folder (or a
// pattern whose last segment is a wildcard, which may name a folder) ends in `**`. The two lists may differ by a leading folder
// (plugins/agent-companion/ in front or not): one entry may lack the first k segments of the other. Segments compare whole.
const hasWild = (s) => /[*?]/.test(s);
function entryTokens(e) {
  const segs = String(e).split('/').filter(Boolean).map((s) => (s.includes('**') ? '**' : s));
  if (String(e).endsWith('/') || (segs.length && hasWild(segs[segs.length - 1]) && segs[segs.length - 1] !== '**')) segs.push('**');
  return segs;
}
const segGlob = (g) => new RegExp('^' + [...g].map((c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[\\^$.|+()[\]{}]/g, '\\$&'))).join('') + '$');
function segCompat(x, y) {
  const wx = hasWild(x), wy = hasWild(y);
  if (!wx && !wy) return x === y;
  if (wx && !wy) return segGlob(x).test(y);
  if (wy && !wx) return segGlob(y).test(x);
  const px = x.slice(0, x.search(/[*?]/)), py = y.slice(0, y.search(/[*?]/));
  const sx = x.slice(Math.max(x.lastIndexOf('*'), x.lastIndexOf('?')) + 1), sy = y.slice(Math.max(y.lastIndexOf('*'), y.lastIndexOf('?')) + 1);
  return (px.startsWith(py) || py.startsWith(px)) && (sx.endsWith(sy) || sy.endsWith(sx));
}
function tokensIntersect(a, b) {
  const memo = new Map();
  const go = (i, j) => {
    const key = i * 1000 + j;
    if (memo.has(key)) return memo.get(key);
    let r;
    if (i === a.length) r = b.slice(j).every((t) => t === '**');
    else if (j === b.length) r = a.slice(i).every((t) => t === '**');
    else if (a[i] === '**') r = go(i + 1, j) || go(i, j + 1);
    else if (b[j] === '**') r = go(i, j + 1) || go(i + 1, j);
    else r = segCompat(a[i], b[j]) && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}
function entriesOverlap(x, y) {
  const a = entryTokens(x), b = entryTokens(y);
  if (a.length > 200 || b.length > 200) return true;
  // Dropping the first k segments of one: never so many that only `**` is left (that would match everything).
  const room = (t) => t.findLastIndex((s) => s !== '**') + 1;
  for (let k = 0; k < Math.max(room(a), room(b), 1); k++) {
    if (k < Math.max(room(a), 1) && tokensIntersect(a.slice(k), b)) return true;
    if (k < Math.max(room(b), 1) && tokensIntersect(a, b.slice(k))) return true;
  }
  return false;
}
export function scopesOverlap(l1, l2) {
  try { return l1.some((a) => l2.some((b) => entriesOverlap(a, b))); } catch { return true; }
}

const DECLINE_WINDOW_MS = 60 * 60000;
// 0.36.19: the one hash of a review brief that the guard and the API runner both use: the text with its `API: no|opus|plan` marker lines
// removed, line ends as \n, trailing whitespace cut. The runner reads the brief file as spawned (markers in, maybe no final newline), the
// guard sees the prompt: hashing each side's text as it stands made the same brief two hashes. Rows carry it as `brief_hash_c`; `brief_hash`
// (the old form, still written) is matched too, so state files from before stay harmless.
export function reviewBriefHash(text) {
  return briefHash(stripMarkerLines(text).replace(/\r\n?/g, '\n').replace(/\s+$/, ''));
}
const sameBrief = (r, c, legacy) => !!r && (r.brief_hash_c === c || r.brief_hash === legacy);
// The one free retry of a review the API runner declined for size (nothing spent). It belongs to THAT review: this session's own
// row of this very brief (hash with its API marker lines removed, the runner's verdict row carries the same hash), written before the
// decline, and nothing of this brief since: no later row of the session for it (a review that ran, the API: no retry, an earlier retry).
function freeDeclineOpen(brief, prior, allRows, file, now) {
  try {
    const c = reviewBriefHash(brief), legacy = briefHash(stripMarkerLines(brief));
    if (!prior.some((r) => sameBrief(r, c, legacy))) return false;
    const declines = tailRecords(file, { bytes: 1024 * 1024, filter: (l) => l.includes(c) || l.includes(legacy) })
      .filter((r) => r && r.source === 'api-review' && r.ok === false && r.reason === 'too_large' && sameBrief(r, c, legacy) && now - Date.parse(r.at) <= DECLINE_WINDOW_MS)
      .map((r) => Date.parse(r.at)).filter(Number.isFinite);
    if (!declines.length) return false;
    const d = Math.max(...declines);
    const last = Math.max(...allRows.filter((r) => sameBrief(r, c, legacy) && r.action !== 'denied').map((r) => Date.parse(r.at)).filter(Number.isFinite));
    return last <= d;
  } catch { return false; }
}

// Is this review, though an earlier one of the same change exists, not a repeat? 'split-scope': it names a file list that shares no file
// with the list of ANY earlier review of the change (an earlier whole-change review, or one whose list cannot be read, overlaps everything).
// 'decline-retry': the API runner declined this very review for free and this is the one retry of it (freeDeclineOpen).
function notARepeat(prior, scopeL, declinedFree) {
  if (!prior.length) return null;
  if (scopeL && prior.every((r) => Array.isArray(r.scope_paths) && r.scope_paths.length && !scopesOverlap(scopeL, r.scope_paths))) return 'split-scope';
  if (declinedFree(prior)) return 'decline-retry';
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

function priorRounds(sid, countedOnly = true) {
  try {
    const fixture = isFixtureSession(sid);
    const file = join(telemetryDir(), fixture ? 'fixtures.jsonl' : 'review-rounds.jsonl');
    const needle = JSON.stringify(String(sid));
    return tailRecords(file, { bytes: 2 * 1024 * 1024, filter: (l) => l.includes(needle) })
      .filter((r) => r && r.session_id === sid && (!fixture || r.stream === 'review-rounds.jsonl') && (!countedOnly || r.counted === true));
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
let pending = null; // { rows: [review-rounds rows], denial: [guard, payload, detail, outcome, extra] | null }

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
    if (!isReview || isCanary) return { note: null };
    const modeRaw = String(opt('review_round_guard', 'block')).toLowerCase();
    const mode = ['block', 'warn', 'off'].includes(modeRaw) ? modeRaw : 'block';
    if (mode === 'off') return { note: null };
    const session = String(sid || p?.session_id || '');
    if (!session) return { note: null };
    if (apiRetry) {
      // The same review again after the API runner failed: never denied, never counted. An uncounted marker row records that it ran, so a
      // free decline (freeDeclineOpen) is spent once the review has run.
      const subR = !!subagentCaller || callerIsSubagent(p);
      pending = { rows: [{ at: new Date().toISOString(), session_id: session, side: subR ? 'subagent' : 'lead', caller_agent_id: subR && p.agent_id ? String(p.agent_id) : null, change_key: changeKey(brief), action: 'api-retry', counted: false, brief_hash: briefHash(stripMarkerLines(brief)), brief_hash_c: reviewBriefHash(brief) }], denial: null };
      return { note: null };
    }
    const rows = priorRounds(session);
    const allRows = priorRounds(session, false);
    const sub = !!subagentCaller || callerIsSubagent(p);
    const callerId = sub && p.agent_id ? String(p.agent_id) : null;
    const key = changeKey(brief);
    const scopeL = scopeList(brief);
    const scope = scopeL ? scopeKey(brief) : null;
    const base = { at: new Date().toISOString(), session_id: session, side: sub ? 'subagent' : 'lead', caller_agent_id: callerId, change_key: key, brief_hash: briefHash(stripMarkerLines(brief)), brief_hash_c: reviewBriefHash(brief), ...(scope ? { scope_key: scope, scope_paths: scopeL } : {}) };
    // Read lazily: only a would-be repeat looks at the verdicts file.
    const declinedFree = (prior) => freeDeclineOpen(brief, prior, allRows, join(telemetryDir(), 'review-verdicts.jsonl'), Date.now());
    let exempt = null; // 'split-scope' | 'decline-retry': an earlier review exists, this one is not a repeat of it
    let violation = null; // { reason, text }
    let reReview = null;
    if (sub) {
      // One per (caller, change key); a brief with no confident key falls back to one per life.
      const mine = rows.filter((r) => r.side === 'subagent' && r.caller_agent_id === callerId && (key === null || r.change_key === key));
      if (callerIsFixRound(p, callerRow)) violation = { reason: 'fix-round-review', text: subagentDenyText(true) };
      else if (mine.length >= 1) {
        exempt = notARepeat(mine, scopeL, declinedFree);
        if (!exempt) violation = { reason: 'second-subagent-review', text: subagentDenyText(false) };
      }
    } else if (key) {
      const seen = rows.filter((r) => r.side === 'lead' && r.change_key === key);
      if (seen.length >= 1) {
        exempt = notARepeat(seen, scopeL, declinedFree);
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
        denial: ['review-round', p, `${violation.reason} (warn): ${input?.subagent_type || 'an agent'}`, 'warn', { rule: violation.reason }],
      };
      return { note: `agent-companion (review_round_guard: warn): ${violation.text}` };
    }
    appendLog('review-rounds.jsonl', { ...base, action: 'denied', reason: violation.reason, counted: false });
    recordDenial('review-round', p, `${violation.reason}: ${input?.subagent_type || 'an agent'}`, 'deny', { rule: violation.reason });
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
