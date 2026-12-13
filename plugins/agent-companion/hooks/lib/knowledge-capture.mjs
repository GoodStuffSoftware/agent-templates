// Knowledge capture (section C of docs/KNOWLEDGE.md): the prompt detector (remember words, frustration),
// and the LESSON: harvest from a worker's final message (into the lesson log, never into knowledge.json).
// Nothing here throws into a hook: each entry point returns a plain value and catches its own errors.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { userOwnText } from './rules.mjs';
import { configDir, appendLog, opt } from './context.mjs';
import { knowledgeMode, deliversAny } from './knowledge-hook-mode.mjs';
import { appendLessons } from './knowledge-lesson-log.mjs';
import { projectName } from './project-name.mjs';

export const REMEMBER_MAX = 200;
export const FRUSTRATION_MAX = 350;
export const THRESHOLD = 2;
export const USER_PATTERN_FILE = 'knowledge-patterns.json';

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
      let operatorText = '';
      try {
        const room = FRUSTRATION_MAX - text.length - 1;
        if (room > 20) {
          const { knowledgeFrustration } = await import('./knowledge-hook.mjs');
          const d = await knowledgeFrustration(p, { text: userOwnText(prompt), maxChars: room });
          included = d.included; dropped = d.dropped;
          if (live && d.context) text = `${text}\n${d.context}`;
          else if (!live && deliversAny(mode) && d.context) operatorText = d.context;
        }
      } catch { /* the refine line still goes out */ }
      if (live) parts.push(text.slice(0, FRUSTRATION_MAX));
      else if (operatorText) parts.push(operatorText.slice(0, FRUSTRATION_MAX)); // operator mode: the operator's records only, not the refine line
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

// SubagentStop: a worker's LESSON: lines go to the lesson log (knowledge-lessons.jsonl), one row each. A lesson is never a record:
// this writes nothing to knowledge.json. Returns the rows written.
export function harvestLessons(p, { now = new Date() } = {}) {
  try {
    const lessons = extractLessons(p?.last_assistant_message);
    if (!lessons.length) return [];
    const at = now.toISOString();
    const cwd = typeof p?.cwd === 'string' ? p.cwd : '';
    const rows = lessons.map((text) => ({
      at, session: String(p.session_id ?? ''), agent_id: String(p.agent_id ?? ''), agent_type: String(p.agent_type ?? ''),
      role: lessonRole(p), project: projectName(cwd), text,
    }));
    appendLessons(rows);
    return rows;
  } catch (e) {
    captureError('lesson', e, p);
    return [];
  }
}

// The role the worker was briefed with: the ROLE: line of its brief when the payload carries one, else empty.
function lessonRole(p) {
  const m = /^[ \t]*ROLE:[ \t]*([A-Za-z-]+)/m.exec(String(p?.prompt ?? p?.brief ?? ''));
  return m ? m[1].toLowerCase() : '';
}

// ---- repeated guard refusals ------------------------------------------------------
// Not a record writer: the weekly repeat list reads it.

export const GUARD_MIN = 3;
export const GUARD_WINDOW_MS = 7 * 24 * 3600 * 1000;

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
