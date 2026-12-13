// knowledge-lesson: pure helpers for agent lessons (no I/O, no clock).
//   parseLessonLine / parseLessons  `LESSON [anchor]: text` and the old `LESSON: text`
//   deriveAnchor                    a code span, a file name, or a known command or tool name in the text
//   acceptLesson                    length, anchor and "already a rule" filter with a reason code
//   triggersFor                     spawn trigger from the anchor, plus before-tool for shell commands and flags
//   isIndependent / independentSessions   what counts as a separate sighting
// The settle job (scripts/lib/knowledge-settle.mjs) and, later, the capture hook use these.

import { similarity } from './knowledge-store.mjs';
import { regexProblem } from './regex-safety.mjs';

export const LESSON_MIN = 40;
export const LESSON_MAX = 240;
export const RULE_OVERLAP = 0.35; // similarity with an operator or built-in record at which a lesson is "already a rule"
export const ANCHOR_MAX = 60;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
export const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');

// ---- parsing -------------------------------------------------------------------------------------

const LINE = /^\s*(?:[-*>]\s*)*\**LESSON(?:\s*\[([^\]\n]{1,80})\])?\s*:\**\s+(\S.*)$/;

// -> { anchor: string|'' , text } | null
export function parseLessonLine(line) {
  const m = LINE.exec(String(line ?? '').replace(/\r$/, ''));
  if (!m) return null;
  const text = m[2].trim();
  if (text.length < 8) return null;
  return { anchor: (m[1] || '').trim(), text };
}

// Every LESSON line of a message, distinct, at most `max` (a worker gets one lesson per message).
export function parseLessons(message, { max = 1 } = {}) {
  const out = []; const seen = new Set();
  for (const line of String(message ?? '').split(/\n/)) {
    const p = parseLessonLine(line);
    if (p && !seen.has(p.text)) { seen.add(p.text); out.push(p); }
    if (out.length >= max) break;
  }
  return out;
}

// ---- anchors -------------------------------------------------------------------------------------

export const SHELL_COMMANDS = ['git', 'gh', 'npm', 'npx', 'pnpm', 'yarn', 'node', 'docker', 'curl', 'ssh', 'scp', 'rsync', 'sed', 'awk', 'jq',
  'python', 'python3', 'pip', 'cargo', 'kubectl', 'terraform', 'make', 'tar', 'find', 'grep', 'rg', 'bash', 'powershell', 'pwsh', 'cmd', 'wsl',
  'schtasks', 'taskkill', 'robocopy', 'winget', 'nvm', 'cat', 'echo', 'rm', 'cp', 'mv', 'chmod', 'sleep', 'gradle', 'adb'];
export const TOOL_NAMES = ['Bash', 'PowerShell', 'TeamCreate', 'SendMessage', 'TodoWrite', 'WebFetch', 'ToolSearch', 'NotebookEdit', 'ExitWorktree', 'EnterWorktree'];
// Common words: only a tool when followed by "tool".
const SOFT_TOOLS = ['Edit', 'Write', 'Read', 'Grep', 'Glob', 'Agent', 'Skill', 'Monitor'];
const ALIASES = { heredoc: '<<', heredocs: '<<' };
const SHELL_SET = new Set(SHELL_COMMANDS);
const FILE_EXT = 'json|jsonl|mjs|cjs|js|ts|tsx|md|yml|yaml|ps1|sh|py|toml|txt|cmd|bat|html|css|lock';
const FILE_RE = new RegExp(`(?<![\\w./\\\\-])([\\w@.-]+(?:[/\\\\][\\w@.-]+)*\\.(?:${FILE_EXT}))(?![\\w])`);

const clean = (s) => String(s).trim().replace(/\s+/g, ' ');
const usableSpan = (s) => s.length >= 2 && s.length <= ANCHOR_MAX && /[A-Za-z0-9]/.test(s);

// Derive an anchor from the text, or '' when there is none. Order: first usable code span, a file name, a known
// command word, a known tool name.
export function deriveAnchor(text) {
  const t = String(text ?? '');
  for (const m of t.matchAll(/`([^`\n]+)`/g)) { const s = clean(m[1]); if (usableSpan(s)) return s; }
  const f = FILE_RE.exec(t);
  if (f && usableSpan(f[1])) return f[1];
  const words = t.match(/[A-Za-z][A-Za-z0-9_-]*/g) || [];
  for (const w of words) { if (ALIASES[w.toLowerCase()]) return w.toLowerCase(); if (SHELL_SET.has(w)) return w; }
  for (const w of words) if (TOOL_NAMES.includes(w)) return w;
  for (const w of SOFT_TOOLS) if (new RegExp(`\\b${w} tool\\b`).test(t)) return w;
  return '';
}

// ---- the accept filter ----------------------------------------------------------------------------

// `rules`: the operator's records and the built-in records ({ text }). Any record handed in counts as a rule.
// -> { ok: true, anchor, text } | { ok: false, reason: 'too-short'|'too-long'|'no-anchor'|'already-a-rule', ... }
export function acceptLesson(input, { rules = [], threshold = RULE_OVERLAP } = {}) {
  const text = String(input?.text ?? '').trim();
  if (text.length < LESSON_MIN) return { ok: false, reason: 'too-short' };
  if (text.length > LESSON_MAX) return { ok: false, reason: 'too-long' };
  const anchor = clean(input?.anchor || '') || deriveAnchor(text);
  if (!anchor) return { ok: false, reason: 'no-anchor' };
  let best = 0; let bestId;
  for (const r of rules) {
    if (!isObj(r) || typeof r.text !== 'string') continue;
    const s = similarity(text, r.text);
    if (s > best) { best = s; bestId = r.id; }
  }
  if (best >= threshold) return { ok: false, reason: 'already-a-rule', overlap: best, with: bestId };
  return { ok: true, anchor, text };
}

// ---- triggers -------------------------------------------------------------------------------------

// Word-bounded, escaped match. A boundary is added only on a side that starts or ends with a word character.
export function wordBounded(s) {
  const a = String(s);
  return `${/^\w/.test(a) ? '\\b' : ''}${escapeRegex(a)}${/\w$/.test(a) ? '\\b' : ''}`;
}

// The shell part of an anchor: { words } for a command (command word plus up to one plain subcommand), a flag or alias, else null.
export function shellForm(anchor) {
  const a = clean(anchor);
  if (ALIASES[a.toLowerCase()]) return { args: escapeRegex(ALIASES[a.toLowerCase()]) };
  const parts = a.split(' ');
  if (/^--?[A-Za-z][\w-]*$/.test(parts[0]) && parts.length === 1) return { args: `(?:^|\\s)${escapeRegex(parts[0])}(?![\\w-])` };
  if (SHELL_SET.has(parts[0].toLowerCase())) {
    const words = [parts[0]];
    if (parts[1] && /^[a-z][a-z0-9-]*$/.test(parts[1])) words.push(parts[1]);
    return { args: `\\b${words.map(escapeRegex).join('\\s+')}\\b` };
  }
  return null;
}

// -> [] when no valid trigger can be derived, else [spawn] or [spawn, before-tool]. `roles`: limit the spawn trigger to them.
export function triggersFor(anchor, { roles } = {}) {
  const a = clean(anchor || '');
  if (!usableSpan(a)) return [];
  const spawn = { on: 'spawn', match: wordBounded(a) };
  if (Array.isArray(roles) && roles.length) spawn.roles = roles;
  if (regexProblem(spawn.match)) return [];
  const out = [spawn];
  const sh = shellForm(a);
  if (sh && !regexProblem(sh.args)) out.push({ on: 'before-tool', tool: '^(?:Bash|PowerShell)$', args: sh.args });
  return out;
}

// ---- independent sightings ------------------------------------------------------------------------

// A sighting counts when the lead session is known and the worker was not shown the lesson (nor had it in its brief).
export const isIndependent = (s) => isObj(s) && typeof s.session === 'string' && s.session !== '' && s.shown !== true && s.briefed !== true;
export const independentSessions = (sightings) => new Set((sightings || []).filter(isIndependent).map((s) => s.session));
