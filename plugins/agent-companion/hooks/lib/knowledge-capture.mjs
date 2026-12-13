// Knowledge capture (section C of docs/KNOWLEDGE.md): the prompt detector (remember words, frustration),
// LESSON: harvest from a worker's final message, and repeated-guard-refusal proposals.
// Every write goes through editKnowledge + upsertInto (the store's one upsert path), so a repeat updates the one
// record. Nothing here throws into a hook: each entry point returns a plain value and catches its own errors.
import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { userOwnText } from './rules.mjs';
import { configDir, stateDir, appendLog, telemetryDir, opt } from './context.mjs';
import { knowledgeMode } from './knowledge-hook-mode.mjs';
import { editKnowledge, upsertInto, isLive, readKnowledgeFile, knowledgePath } from './knowledge-store.mjs';

export const REMEMBER_MAX = 200;
export const FRUSTRATION_MAX = 350;
export const THRESHOLD = 2;
export const USER_PATTERN_FILE = 'knowledge-patterns.json';
export const GUARD_MIN = 3;
export const GUARD_WINDOW_MS = 7 * 24 * 3600 * 1000;

export const REMEMBER_TEXT = 'Remember-type words: load the `remember` skill before acting, then store it with knowledge.mjs.';
export const REFINE_TEXT = 'Frustration signal: load the `refine` skill. Name in one line what went wrong, run knowledge.mjs match on it; if a record governs it, run ignored <id> and fix the behaviour now; if none, capture it with `remember`.';

// ---- text preparation ------------------------------------------------------

// The operator's own words only: no fenced or inline code, no quoted lines, no "double quoted" spans.
export function ownWords(prompt) {
  let t = userOwnText(String(prompt ?? ''));
  t = t.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/~~~[\s\S]*?(~~~|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
  t = t.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  t = t.replace(/"[^"\n]{1,300}"/g, ' ').replace(/“[^”\n]{1,300}”/g, ' ').replace(/‘[^’\n]{1,300}’/g, ' ');
  t = t.replace(/(?<![A-Za-z0-9])'[^'\n]{1,300}'(?![A-Za-z0-9])/g, ' '); // 'single quoted' spans, not apostrophes
  return t;
}

// ---- remember words ---------------------------------------------------------

const SENT = '(?:^|[.!?\\n]\\s*)';
export const REMEMBER_PATTERNS = [
  { id: 'remember', re: /\b(?:please\s+)?remember\s+(?:that|this|to|:|,|-)/i },
  // "going forward" counts only as a sentence-opening rule preamble ("Going forward, always ..."), never as ordinary prose
  { id: 'from-now-on', re: new RegExp(`\\bfrom now on\\b|${SENT}going forward\\s*[,:]\\s*(?:please\\s+)?(?:always|never|do not|don'?t|use|run|make|ask|check|every|all)\\b`, 'i') },
  { id: 'make-rule', re: /\bmake\s+(?:it|that|this)\s+(?:into\s+)?(?:a\s+)?(?:standing\s+)?rule\b|\badd\s+(?:it|that|this)\s+as\s+a\s+rule\b/i },
  { id: 'dont-forget', re: /\b(?:don'?t|do not)\s+forget\b/i },
  { id: 'note-that', re: new RegExp(`${SENT}(?:please\\s+)?note that\\b`, 'i') },
  // a sentence that opens with Always or Never and then a verb phrase; not "never mind", "always on time", "never again"
  { id: 'always-never', re: new RegExp(`${SENT}(?:please\\s+)?(?:always|never)\\s+(?!(?:mind|again|ever|before|been|was|were|is|are|so|too|there|the|a|an|on|in|at|thought|knew|seen|heard|happy|right|good|fine|ok|okay)\\b)[a-z]`, 'i') },
  { id: 'every-agent', re: /\bevery (?:agent|worker|session) (?:must|should|needs to)\b/i },
];

// ---- frustration -------------------------------------------------------------

// Weighted families; THRESHOLD 2 means one strong signal fires, two weak ones fire. "again" is weak and only
// counts beside another signal.
export const FRUSTRATION_FAMILIES = [
  { id: 'repeat', w: 2, res: [
    /\bI\s+(?:already|just)\s+(?:told|said|asked|explained|mentioned)\b/i,
    /\bI\s+told\s+you\b/i,
    /\bhow many times\b/i,
    /\bI(?:'ve| have)\s+(?:already\s+)?(?:told|said|asked)\b/i,
  ] },
  { id: 'blame', w: 2, res: [
    /\bwhy\s+(?:are|were|did|didn'?t)\s+you\b/i,
    /\bwhy\s+(?:are|were|is)\s+(?:the|my)\s+(?:rules?|instructions?)\b/i,
    /\bwhy\s+(?:do|does)\s+(?:it|this|that)\s+keep\b/i,
  ] },
  { id: 'negation', w: 2, res: [
    /\bno,?\s+I\s+(?:said|meant|asked|told)\b/i,
    /\bthat'?s\s+not\s+what\s+I\s+(?:asked|said|meant|wanted)\b/i,
    /\bI\s+never\s+(?:agreed|said|asked|approved)\b/i,
    /\bI\s+didn'?t\s+(?:ask|say|agree)\b/i,
  ] },
  { id: 'escalation', w: 2, res: [
    /\b(?:madness|ridiculous|unacceptable|infuriating|absurd|flooding)\b/i,
  ] },
  // a run of 3+ all-caps words with at least one of 4+ letters (a run of acronyms is not shouting)
  { id: 'caps', w: 2, res: [{ test: (t) => (t.match(/\b[A-Z]{2,}(?:\s+[A-Z]{2,}){2,}\b/g) || []).some((r) => /[A-Z]{4,}/.test(r)) }] },
  { id: 'punct', w: 2, res: [/!{2,}(?=\s|$)/, /\?{2,}(?=\s|$)/] },
];
const AGAIN_RE = /\bagain\b/i;

function compileUser(list, max = 200) {
  const out = [];
  for (const s of Array.isArray(list) ? list : []) {
    try {
      const src = typeof s === 'string' ? s : s?.re;
      if (typeof src === 'string' && src && src.length <= max) out.push({ id: typeof s === 'object' && s.id ? String(s.id).slice(0, 40) : 'user', w: typeof s === 'object' && Number(s.w) > 0 ? Number(s.w) : 2, re: new RegExp(src, 'i') });
    } catch { /* bad user pattern: skip */ }
  }
  return out;
}

// { remember: [{id,re}], frustration: [{id,w,re}] } from the user's config file; empty when absent or unreadable.
export function loadUserPatterns(dir) {
  try {
    const j = JSON.parse(readFileSync(join(dir || configDir(), USER_PATTERN_FILE), 'utf8'));
    return { remember: compileUser(j?.remember), frustration: compileUser(j?.frustration) };
  } catch {
    return { remember: [], frustration: [] };
  }
}

export function detectRemember(text, user = { remember: [] }) {
  const t = ownWords(text);
  if (!t.trim()) return [];
  return [...REMEMBER_PATTERNS, ...(user.remember || [])].filter((p) => p.re.test(t)).map((p) => p.id);
}

// -> { score, patterns: id[] , fired }
export function scoreFrustration(text, user = { frustration: [] }) {
  const t = ownWords(text);
  if (!t.trim()) return { score: 0, patterns: [], fired: false };
  let score = 0;
  const patterns = [];
  for (const f of FRUSTRATION_FAMILIES) {
    if (f.res.some((re) => re.test(t))) { score += f.w; patterns.push(f.id); }
  }
  for (const u of user.frustration || []) if (u.re.test(t)) { score += u.w; patterns.push(u.id); }
  if (score > 0 && AGAIN_RE.test(t)) { score += 1; patterns.push('again'); }
  return { score, patterns, fired: score >= THRESHOLD };
}

// One frustration owner (spec C: one UserPromptSubmit detector): this module scores and injects the lead-facing line. The
// windowed struggle detector keeps its operator notice and telemetry, and asks here before it adds its own context line, so one
// prompt never yields two frustration injections. True only when promptCapture would deliver the refine line for this prompt.
export function captureOwnsFrustration(prompt) {
  try {
    if (!opt('knowledge_capture', true) || knowledgeMode() !== 'active') return false;
    if (typeof prompt !== 'string' || /^\s*</.test(prompt)) return false;
    return scoreFrustration(prompt, loadUserPatterns()).fired;
  } catch { return false; }
}

const excerpt = (t) => String(t).replace(/\s+/g, ' ').trim().slice(0, 120);

// UserPromptSubmit logic. Returns the additionalContext string or ''. `p` is the hook payload.
// Mode (knowledge_actions): off = nothing at all; shadow = the frustration records are matched and their fire rows written, but
// nothing is injected; active = the pointer lines and the matched records are delivered.
// Writes one local telemetry row per frustration hit (ts, session, pattern ids, excerpt <= 120 chars).
export async function promptCapture(p, { now = new Date() } = {}) {
  try {
    const mode = knowledgeMode();
    if (mode === 'off') return '';
    const live = mode === 'active';
    const prompt = p?.prompt ?? p?.user_input ?? '';
    if (typeof prompt !== 'string' || !prompt.trim() || /^\s*</.test(prompt)) return '';
    const user = loadUserPatterns();
    const remember = detectRemember(prompt, user);
    const fr = scoreFrustration(prompt, user);
    if (!remember.length && !fr.fired) return '';
    const parts = [];
    if (remember.length && live) parts.push(REMEMBER_TEXT.slice(0, REMEMBER_MAX));
    if (fr.fired) {
      let text = REFINE_TEXT;
      let included = [];
      let dropped = [];
      try {
        const room = FRUSTRATION_MAX - text.length - 1;
        if (room > 20) {
          const { knowledgeFrustration } = await import('./knowledge-hook.mjs');
          const d = await knowledgeFrustration(p, { text: userOwnText(prompt), maxChars: room });
          included = d.included; dropped = d.dropped;
          if (live && d.context) text = `${text}\n${d.context}`;
        }
      } catch { /* the refine line still goes out */ }
      if (live) parts.push(text.slice(0, FRUSTRATION_MAX));
      appendLog('knowledge-frustration.jsonl', {
        ts: now.toISOString(), session_id: String(p.session_id ?? ''), patterns: fr.patterns, score: fr.score,
        excerpt: excerpt(prompt), records: included, dropped, shadow: !live,
      });
    }
    return parts.join('\n');
  } catch (e) {
    captureError('prompt', e, p);
    return '';
  }
}

export function captureError(where, e, p) {
  try {
    appendLog('knowledge-capture-errors.jsonl', { ts: new Date().toISOString(), session_id: String(p?.session_id ?? ''), where, error: String(e?.message || e).slice(0, 200) });
  } catch { /* nothing left to do */ }
}

// ---- LESSON: lines -------------------------------------------------------------

export function extractLessons(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:[-*>]\s*)?\**LESSON:\**\s+(.{8,})$/.exec(line);
    if (m) out.push(m[1].trim().slice(0, 500));
  }
  return [...new Set(out)].slice(0, 3);
}

// SubagentStop: harvest LESSON: lines into pending records (source agent). Returns the upsert results.
export function harvestLessons(p, { now = new Date() } = {}) {
  try {
    const lessons = extractLessons(p?.last_assistant_message);
    if (!lessons.length) return [];
    const at = now.toISOString();
    const res = editKnowledge((recs) => lessons.map((text) => upsertInto(recs, {
      text, kind: 'lesson', triggers: [], enforce: 'inform',
      source: { by: 'agent', at, session: String(p.session_id ?? ''), project: p.cwd ? String(p.cwd).split(/[\\/]/).filter(Boolean).pop() : undefined, quote: text.slice(0, 200) },
    }, { now: at })));
    if (!res.ok) { captureError('lesson', new Error(res.reason), p); return []; }
    return res.result;
  } catch (e) {
    captureError('lesson', e, p);
    return [];
  }
}

// ---- repeated guard refusals ------------------------------------------------------

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';

// Counts denials.jsonl rows per (guard, agent_type) inside the window; returns [{guard, agentType, n}] for n >= GUARD_MIN.
export function repeatedRefusals(rows, { now = Date.now(), minCount = GUARD_MIN, windowMs = GUARD_WINDOW_MS } = {}) {
  const counts = new Map();
  for (const r of rows) {
    if (!r || r.outcome !== 'deny' || !r.guard || !r.agent_type) continue;
    const t = Date.parse(r.at);
    if (!Number.isFinite(t) || now - t > windowMs || t > now + 60000) continue;
    const k = `${r.guard}\u0000${r.agent_type}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= minCount).map(([k, n]) => { const [guard, agentType] = k.split('\u0000'); return { guard, agentType, n }; });
}

function readTailRows(file, bytes = 512 * 1024) {
  try {
    const size = statSync(file).size;
    const buf = readFileSync(file, 'utf8');
    const s = size > bytes ? buf.slice(-bytes) : buf;
    const rows = [];
    for (const l of s.split('\n')) { if (l.includes('"deny"')) { try { rows.push(JSON.parse(l)); } catch { /* partial line */ } } }
    return rows;
  } catch { return []; }
}

// SubagentStop (throttled to once an hour): propose a pending record per repeated refusal. The id and text are fixed per
// (guard, agent type), so a later pass updates the one record. Returns the upsert results.
export function guardRefusalCapture({ now = new Date(), file, throttleMs = 3600 * 1000 } = {}) {
  try {
    const marker = join(stateDir(), 'knowledge-guard-capture.txt');
    try { if (existsSync(marker) && Math.abs(now.getTime() - Date.parse(readFileSync(marker, 'utf8'))) < throttleMs) return []; } catch { /* run */ }
    const found = repeatedRefusals(readTailRows(file || join(telemetryDir(), 'denials.jsonl')), { now: now.getTime() });
    try { writeFileSync(marker, now.toISOString()); } catch { /* fail open */ }
    if (!found.length) return [];
    const at = now.toISOString();
    // Each (guard, agent type) pair is its own proposal under its own fixed id. mode 'add' skips the overlap search: the text is a
    // template around the pair, so two pairs always look like near-copies and 'auto' would supersede one with the next (a chain that
    // closes every older proposal). The id alone finds the pair's own record, which is then updated. A record under that id that
    // is retired or superseded was closed on purpose (or by an older run of this bug): leave it, do not re-propose, do not throw
    // (a throw aborts the whole batch and logs one error row every hour).
    const res = editKnowledge((recs) => found.flatMap(({ guard, agentType, n }) => {
      const id = `guard-refusals-${slug(guard)}-${slug(agentType)}`;
      const have = recs.find((r) => r && r.id === id);
      if (have && !isLive(have)) {
        // Retired by the pending sweep itself (its refusals stopped): the same refusal is back, so reopen it as pending.
        // A record a person closed (no retired_by mark) or a superseded one stays closed.
        if (!(have.status === 'retired' && have.retired_by === 'sweep')) return [];
        for (const k of ['retired_from', 'retired_by', 'valid_to']) delete have[k];
        have.status = 'pending';
      }
      return [upsertInto(recs, {
        id,
        text: `The ${guard} guard keeps refusing ${agentType} workers: add a clause to the ${agentType} brief that avoids the refused call, or tune the guard.`,
        kind: 'lesson', triggers: [], enforce: 'inform',
        source: { by: 'agent', at, quote: `${n} refusals in 7 days` },
      }, { now: at, mode: 'add' })];
    }));
    if (!res.ok) { captureError('guard', new Error(res.reason), {}); return []; }
    return res.result;
  } catch (e) {
    captureError('guard', e, {});
    return [];
  }
}

// ---- retire stale pending records ----------------------------------------------------

// A pending record is an agent's proposal that nobody confirmed. Measured on one real store on 2026-12-13: 1234 pending
// records, every one written by an agent, none ever corroborated or activated; ages 0 to 7.3 days (median 4.3), so the store was
// about a week old and no proposal had been confirmed in all that time. A week is long enough for a proposal that matters to be
// seen again (a repeat updates the record and so renews it) or confirmed, and it leaves nothing retiring on the first day.
// The older rule in scripts/lib/knowledge-lifecycle.mjs (30 days, only when `promote --auto` is run by hand) never ran, so
// nothing retired. Setting: `knowledge_pending_days` (0 = never retire).
export const PENDING_RETIRE_DAYS = 7;
const DAY_MS = 24 * 3600 * 1000;

// Last time anyone touched the record: creation, an update (a repeated proposal bumps it), or a confirmation.
function lastTouchMs(r) {
  const times = [r.valid_from, r.source?.at, r.updated_at, ...(Array.isArray(r.corroboration) ? r.corroboration.map((c) => c?.at) : [])]
    .map((t) => Date.parse(t || '')).filter(Number.isFinite);
  return times.length ? Math.max(...times) : NaN;
}

function stalePendingRecords(records, { now, days }) {
  if (!(days > 0)) return [];
  return records.filter((r) => r && typeof r === 'object' && r.status === 'pending' && r.source?.by === 'agent'
    && !(Array.isArray(r.corroboration) && r.corroboration.some((c) => c && typeof c === 'object' && c.by && c.by !== 'agent'))
    && (now - lastTouchMs(r)) > days * DAY_MS);
}

// Ids of pending records past `days` with no confirmation. A record with any corroboration entry is confirmed and stays;
// one with no readable time is left alone. Only an agent's own pending record is ever looked at (never an operator's rule).
// Confirmed means an entry from anyone but an agent: a second agent session proposing the same lesson is not a confirmation.
export function stalePendingIds(records, { now = Date.now(), days = PENDING_RETIRE_DAYS } = {}) {
  if (!(days > 0)) return [];
  return stalePendingRecords(records, { now, days }).map((r) => r.id);
}

// SubagentStop (throttled to once an hour, after the other captures so a proposal repeated just now has renewed itself):
// retire stale pending records. Retired, never deleted: `knowledge.mjs restore <id>` brings one back. Returns the retired ids.
export function retireStalePending({ now = new Date(), days, throttleMs = 3600 * 1000 } = {}) {
  try {
    const d = days ?? opt('knowledge_pending_days', PENDING_RETIRE_DAYS);
    if (!(d > 0)) return [];
    const marker = join(stateDir(), 'knowledge-pending-sweep.txt');
    try { if (existsSync(marker) && Math.abs(now.getTime() - Date.parse(readFileSync(marker, 'utf8'))) < throttleMs) return []; } catch { /* run */ }
    // No marker means no throttle: with an unwritable state folder every stop would parse the whole file. Skip the sweep then.
    try { writeFileSync(marker, now.toISOString()); } catch { return []; }
    const have = readKnowledgeFile(knowledgePath());
    if (have.state === 'invalid') return [];
    const ids = stalePendingIds(have.doc?.records || [], { now: now.getTime(), days: d });
    if (!ids.length) return [];
    const at = now.toISOString();
    // Per record object, not by id: ids can repeat after a hand edit, and one record that fails must not stop the rest.
    const res = editKnowledge((recs) => stalePendingRecords(recs, { now: now.getTime(), days: d }).flatMap((r) => {
      try { Object.assign(r, { retired_from: 'pending', status: 'retired', valid_to: at, retired_by: 'sweep' }); return [r.id]; } catch { return []; }
    }));
    if (!res.ok) { captureError('pending', new Error(res.reason), {}); return []; }
    return res.result;
  } catch (e) {
    captureError('pending', e, {});
    return [];
  }
}
