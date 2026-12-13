// knowledge-repeats: the repeat list. Reads the lesson log (hooks/lib/knowledge-lesson-log.mjs), groups the reports of the last 28 days that say
// the same thing, and keeps the ten that most lead sessions hit. The maintainer reads it when planning a release and fixes the cause for good
// (a hook, a brief sentence, a script). Nothing here changes a rule, a brief or a session: no model call, no hook reads it.
//   buildRepeats(rows, opts)   pure: rows + fixes -> { items, ... }
//   writeRepeats(opts)         reads the log and the fixes file, writes <dir>/repeats-<date>.json (the weekly ledger run calls it)
//   recordFix(opts)            appends one line to knowledge-fixes.jsonl beside the log
//   renderRepeats(result)      the text `knowledge.mjs repeats` prints

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { tokenize } from '../../hooks/lib/memory-index.mjs';
import { readLessons, logPathFor } from '../../hooks/lib/knowledge-lesson-log.mjs';
import { writeTextAtomic } from '../../hooks/lib/context.mjs';

export const FIXES_FILE = 'knowledge-fixes.jsonl';
export const WINDOW_DAYS = 28;
export const MAX_ITEMS = 10;
export const MIN_LEADS = 2;
// Two groups of reports are one problem when their average likeness is at least this. Likeness counts a word the more, the rarer it is in the log.
// 0.22 was chosen by reading the groups it made from 1,433 real reports (2026-12-13): 27 problems hit by three or more leads, at 0.3 it was 21.
export const SAME_TEXT = 0.22;
export const MAX_ROWS = 3000; // the newest rows that are compared: the work grows with the square of this
const EXAMPLES = 3; // reports kept per item, the clearest first

// Cost of one mistake that an agent reported. Measured by the maintainer on 2026-12-13 over 14 days of transcripts on one Windows machine: a rough guide only.
export const UNITS_PER_REPORT = 0.13;
// 28.6 units are 1% of one account's weekly limit (same measurement, same caveat).
export const UNITS_PER_PERCENT = 28.6;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const DAY = 864e5;

// ---- anchors and guard words (copied from the lesson helpers on branch knowledge-settle-4; only what is used) ----

const SHELL_COMMANDS = ['git', 'gh', 'npm', 'npx', 'pnpm', 'yarn', 'node', 'docker', 'curl', 'ssh', 'scp', 'rsync', 'sed', 'awk', 'jq',
  'python', 'python3', 'pip', 'cargo', 'kubectl', 'terraform', 'make', 'tar', 'find', 'grep', 'rg', 'bash', 'powershell', 'pwsh', 'cmd', 'wsl',
  'schtasks', 'taskkill', 'robocopy', 'winget', 'nvm', 'cat', 'echo', 'rm', 'cp', 'mv', 'chmod', 'sleep', 'gradle', 'adb'];
const TOOL_NAMES = ['Bash', 'PowerShell', 'TeamCreate', 'SendMessage', 'TodoWrite', 'WebFetch', 'ToolSearch', 'NotebookEdit', 'ExitWorktree', 'EnterWorktree'];
const SOFT_TOOLS = ['Edit', 'Write', 'Read', 'Grep', 'Glob', 'Agent', 'Skill', 'Monitor'];
const ALIASES = { heredoc: '<<', heredocs: '<<' };
const SHELL_SET = new Set(SHELL_COMMANDS);
const FILE_EXT = 'json|jsonl|mjs|cjs|js|ts|tsx|md|yml|yaml|ps1|sh|py|toml|txt|cmd|bat|html|css|lock';
const FILE_RE = new RegExp(`(?<![\\w./\\\\-])([\\w@.-]+(?:[/\\\\][\\w@.-]+)*\\.(?:${FILE_EXT}))(?![\\w])`);
const clean = (s) => String(s).trim().replace(/\s+/g, ' ');
const usableSpan = (s) => s.length >= 2 && s.length <= 60 && /[A-Za-z0-9]/.test(s);

// A code span, a file name, a known command word, or a known tool name in the text; '' when none.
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

const BYPASS = [
  /guard-ack/i, /--no-verify/i, /--no-gpg-sign/i, /--force(?:-with-lease)?\b/i, /\bforce[- ]push/i, /\bpush\s+(?:-f|--force)\b/i,
  /\bbypass/i, /dangerously/i, /--dangerously/i, /skip(?:ping)?\s+(?:the\s+|a\s+)?(?:hook|hooks|guard|guards|check|checks|review|gate|verification|permission|permissions)/i,
  /(?:disable|turn off|switch off|circumvent|get past|get around|work around|workaround for)\s+(?:the\s+|a\s+)?(?:hook|hooks|guard|guards|check|checks|gate|permission|permissions|sandbox|denylist|block)/i,
  /\b(?:ack|acknowledge)\s+(?:the\s+)?(?:guard|hook)/i, /(?:--)?no-hooks?\b/i, /core\.hooksPath/i, /\bsandbox\b[^.]{0,40}\b(?:off|disable)/i,
  /\bdangerouslyDisableSandbox\b/, /permission[- ]?mode\s+bypass/i, /\bsudo\b/i,
];
export const isGuardBypass = (text) => BYPASS.some((re) => re.test(String(text ?? '')));

// About a guard, hook or permission: only the operator decides what happens to those. One report that names a way past a guard is enough;
// otherwise at least half of the reports must speak of one.
const OPERATOR_WORDS = /\b(?:guards?|hooks?|permissions?)\b/i;
export const isOperatorOnly = (texts) => {
  const list = [texts].flat().map((x) => String(x ?? ''));
  return list.some(isGuardBypass) || list.filter((x) => OPERATOR_WORDS.test(x)).length * 2 >= Math.max(1, list.length);
};

// The report quotes a shell command: a code span that starts with one, after any VAR=value.
const quotesCommand = (text) => [...String(text).matchAll(/`([^`\n]+)`/g)].some((m) => SHELL_SET.has(clean(m[1]).replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, '').split(' ')[0]));

// ---- suggested fix ----------------------------------------------------------------------------------------------

export function suggestFix({ operatorOnly, shell, projects, roles }) {
  if (operatorOnly) return 'only the operator decides: change the guard, or the brief line that leads into it';
  if (shell) return 'a hook that corrects the command, or a sentence in the worker brief';
  if (projects.length === 1) return `a line or script in that project (${projects[0]})`;
  if (roles.length === 1) return `a sentence in the brief of the ${roles[0]} role`;
  return 'a sentence in the worker brief';
}

// ---- reading the rows ---------------------------------------------------------------------------------------------

const atMs = (r) => { const t = Date.parse(r?.at); return Number.isFinite(t) ? t : NaN; };
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'when', 'you', 'your', 'are', 'was', 'not', 'but', 'use', 'run', 'then', 'into', 'from']);

// A readable key: the words that most reports of the group share, the rare ones first.
function keyOf(rows, like) {
  const n = new Map();
  for (const r of rows) for (const w of r._words) if (/^[a-z][a-z0-9_-]{2,}$/.test(w)) n.set(w, (n.get(w) || 0) + 1);
  const top = [...n.entries()].filter((e) => e[1] * 2 >= rows.length).map(([w, c]) => [w, c * like.weight(w)]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map((e) => e[0]);
  const spelled = (s) => { // the form the reports write most often
    const m = new Map();
    for (const r of rows) for (const w of tokenize(r.text)) if (stem(w) === s) m.set(w, (m.get(w) || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || s;
  };
  return slug(top.map(spelled).join('-')) || `report-${createHash('sha1').update(rows[0]?.text || '').digest('hex').slice(0, 6)}`;
}

// The reports, the one most like the others first; ties go to the one a person can read in one go.
function clearestFirst(rows, like) {
  const score = (r) => rows.reduce((s, o) => s + (o === r ? 0 : like.of(r, o)), 0) + 0.001 * Math.min(r.text.length, 240);
  return rows.map((r) => [score(r), r]).sort((a, b) => b[0] - a[0]).map((e) => e[1]);
}

const stem = (w) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, '') : w);
const wordsOf = (text) => new Set(tokenize(text).map(stem).filter((w) => w.length > 1));

// Likeness of two reports: the cosine of their words, each weighted by how rare it is among `rows` (0 to 1).
function likeness(rows) {
  const df = new Map();
  for (const r of rows) for (const w of r._words) df.set(w, (df.get(w) || 0) + 1);
  const weight = (w) => Math.log(1 + rows.length / (df.get(w) || 1));
  const norms = new Map();
  const norm = (r) => { if (!norms.has(r)) { let s = 0; for (const w of r._words) s += weight(w) ** 2; norms.set(r, Math.sqrt(s)); } return norms.get(r); };
  const of = (a, b) => {
    const [small, big] = a._words.size <= b._words.size ? [a, b] : [b, a];
    let s = 0; for (const w of small._words) if (big._words.has(w)) s += weight(w) ** 2;
    return s && s / (norm(a) * norm(b));
  };
  return { of, weight };
}

const average = (as, bs, of) => { let s = 0; for (const a of as) for (const b of bs) s += of(a, b); return s / (as.length * bs.length); };

// Grouping: the most alike pair first; two groups join when the average likeness of their reports is at least `threshold`. The average keeps
// one odd report from chaining two problems together.
function group(rows, threshold, like) {
  const pairs = [];
  for (let i = 0; i < rows.length; i += 1) for (let j = i + 1; j < rows.length; j += 1) { const s = like.of(rows[i], rows[j]); if (s >= threshold) pairs.push([s, i, j]); }
  pairs.sort((a, b) => b[0] - a[0] || a[1] - b[1] || a[2] - b[2]);
  const groups = rows.map((r) => [r]); const at = rows.map((_, i) => i);
  const index = new Map(rows.map((r, i) => [r, i]));
  for (const [, i, j] of pairs) {
    const a = at[i]; const b = at[j];
    if (a === b || average(groups[a], groups[b], like.of) < threshold) continue;
    for (const r of groups[b]) at[index.get(r)] = a;
    groups[a].push(...groups[b]); groups[b] = [];
  }
  return groups.filter((g) => g.length).map((g) => g.sort((a, b) => a._t - b._t));
}

// The anchor most reports of a group name; '' when none stands out.
function anchorOf(rows) {
  const n = new Map(); const named = rows.map((r) => r._anchor).filter(Boolean);
  for (const a of named) { const k = a.toLowerCase(); const e = n.get(k) || [0, a]; e[0] += 1; n.set(k, e); }
  return [...n.values()].sort((a, b) => b[0] - a[0])[0]?.[1] || '';
}

const leadsOf = (rows) => new Set(rows.map((r) => (typeof r.session === 'string' && r.session ? r.session : '(unknown)')));

// ---- the pure function --------------------------------------------------------------------------------------------

// rows: lesson-log rows. fixes: [{ at, key, how, anchor?, text? }]. -> { items, fixed, window, rows_in_window, rows_skipped, ... }
export function buildRepeats(rows, { now = Date.now(), days = WINDOW_DAYS, fixes = [], max = MAX_ITEMS, minLeads = MIN_LEADS, threshold = SAME_TEXT } = {}) {
  const from = now - days * DAY;
  let skipped = 0;
  const inWindow = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!isObj(r) || typeof r.text !== 'string' || !r.text.trim()) { skipped += 1; continue; }
    const t = atMs(r);
    if (Number.isNaN(t)) { skipped += 1; continue; }
    if (t >= from && t <= now + DAY) inWindow.push({ ...r, _t: t, _anchor: deriveAnchor(r.text), _words: wordsOf(r.text) });
  }
  inWindow.sort((a, b) => a._t - b._t);
  const compared = inWindow.slice(-MAX_ROWS);
  const like = likeness(compared);
  const groups = group(compared, threshold, like).filter((g) => leadsOf(g).size >= minLeads).map((g) => ({ rows: g, key: '' }));
  const taken = new Set();
  for (const g of groups) { const k = keyOf(g.rows, like); g.key = k; for (let n = 2; taken.has(g.key); n += 1) g.key = `${k}-${n}`; taken.add(g.key); }
  const fixList = (Array.isArray(fixes) ? fixes : []).filter((f) => isObj(f) && typeof f.key === 'string' && Number.isFinite(Date.parse(f.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  // A fix belongs to the one group most like its text; the newest fix of a group counts.
  for (const f of fixList) {
    const mark = { _words: wordsOf(f.text || '') };
    const best = groups.map((g) => [average([mark], g.rows, like.of), g]).sort((a, b) => b[0] - a[0])[0];
    const g = best && best[0] >= threshold ? best[1] : groups.find((x) => x.key === f.key);
    if (g) g.fix = f;
  }
  // The log may be younger than the window: count per week over the time it covers, one week at least.
  const weeks = Math.max(1, Math.min(days, compared.length ? (now - compared[0]._t) / DAY : days) / 7);
  const items = [];
  let hiddenByFix = 0;
  for (const g of groups) {
    let rowsOf = g.rows; let cameBack = null;
    if (g.fix) {
      const fixT = Date.parse(g.fix.at);
      rowsOf = g.rows.filter((r) => r._t > fixT);
      if (leadsOf(rowsOf).size < minLeads) { hiddenByFix += 1; continue; }
      cameBack = dayOf(fixT);
    }
    const leads = leadsOf(rowsOf);
    const texts = clearestFirst(rowsOf, like).map((r) => r.text);
    const projects = [...new Set(rowsOf.map((r) => r.project).filter((p) => typeof p === 'string' && p))].sort();
    const roles = [...new Set(rowsOf.map((r) => r.agent_type).filter((p) => typeof p === 'string' && p))].sort();
    const operatorOnly = isOperatorOnly(texts);
    const shell = rowsOf.filter((r) => quotesCommand(r.text)).length * 2 > rowsOf.length;
    const perWeek = rowsOf.length / weeks;
    items.push({
      key: g.key, text: texts[0], examples: [...new Set(texts)].slice(0, EXAMPLES), anchor: anchorOf(rowsOf), leads: leads.size, reports: rowsOf.length,
      first: dayOf(Math.min(...rowsOf.map((r) => r._t))), last: dayOf(Math.max(...rowsOf.map((r) => r._t))),
      projects, roles,
      cost: { reports_per_week: Math.round(perWeek * 100) / 100, units_per_week: Math.round(perWeek * UNITS_PER_REPORT * 1000) / 1000, percent_of_weekly_limit: Math.round((perWeek * UNITS_PER_REPORT / UNITS_PER_PERCENT) * 1e4) / 1e4, estimate: 'rough estimate, only for the mistakes that were reported' },
      operator_only: operatorOnly,
      fix: suggestFix({ operatorOnly, shell, projects, roles }),
      ...(cameBack ? { came_back_after: cameBack } : {}),
    });
  }
  items.sort((a, b) => b.leads - a.leads || b.reports - a.reports || (a.last < b.last ? 1 : a.last > b.last ? -1 : 0) || (a.key < b.key ? -1 : 1));
  return {
    items: items.slice(0, max), more: Math.max(0, items.length - max),
    window: { days, from: new Date(from).toISOString(), until: new Date(now).toISOString() },
    rows_in_window: inWindow.length, rows_skipped: skipped, hidden_by_fix: hiddenByFix, fixes_recorded: fixList.length,
  };
}

// ---- files ------------------------------------------------------------------------------------------------------

export const fixesPathFor = (logFile = logPathFor()) => join(dirname(logFile), FIXES_FILE);

export function readFixes(file = fixesPathFor()) {
  let text; try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const f = JSON.parse(line); if (isObj(f) && typeof f.key === 'string' && typeof f.how === 'string') out.push(f); } catch { /* torn line */ }
  }
  return out;
}

// Build the list from the files. `logFile` defaults to the configured lesson log.
export function repeatsFromFiles({ logFile = logPathFor(), now = Date.now(), days = WINDOW_DAYS } = {}) {
  return buildRepeats(readLessons(logFile), { now, days, fixes: readFixes(fixesPathFor(logFile)) });
}

// Record that `key` was fixed for good. -> { ok:true, fix } | { ok:false, reason }. The key must be on the current list.
export function recordFix({ key, how, logFile = logPathFor(), now = Date.now(), days = WINDOW_DAYS } = {}) {
  if (!key || typeof key !== 'string') return { ok: false, reason: 'a key is needed' };
  if (!how || typeof how !== 'string' || !how.trim()) return { ok: false, reason: '--how "<what was done>" is needed' };
  const res = repeatsFromFiles({ logFile, now, days });
  const item = res.items.find((i) => i.key === key);
  if (!item) return { ok: false, reason: `no item with key "${key}" on the list (keys: ${res.items.map((i) => i.key).join(', ') || 'none'})` };
  const fix = { at: new Date(now).toISOString(), key, how: how.trim(), anchor: item.anchor, text: item.text };
  const file = fixesPathFor(logFile);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(fix)}\n`);
  return { ok: true, fix };
}

// <dir>/repeats-<date>.json. Never throws into the caller's work: the caller wraps it.
export function writeRepeats({ dir, logFile = logPathFor(), now = Date.now(), days = WINDOW_DAYS } = {}) {
  const res = repeatsFromFiles({ logFile, now, days });
  const file = join(dir, `repeats-${dayOf(now)}.json`);
  mkdirSync(dir, { recursive: true });
  if (!writeTextAtomic(file, `${JSON.stringify({ generated: new Date(now).toISOString(), note: 'rough estimate: cost uses measured constants from one machine', ...res }, null, 2)}\n`)) throw new Error(`could not write ${file}`);
  return { file, items: res.items.length };
}

// ---- text -------------------------------------------------------------------------------------------------------

export function renderRepeats(res) {
  const lines = [`Repeat list: lessons from the last ${res.window.days} days, ${res.rows_in_window} report${res.rows_in_window === 1 ? '' : 's'}, ${res.items.length} item${res.items.length === 1 ? '' : 's'} hit by at least ${MIN_LEADS} lead sessions${res.rows_skipped ? ` (${res.rows_skipped} unreadable row${res.rows_skipped === 1 ? '' : 's'} skipped)` : ''}`];
  res.items.forEach((it, i) => {
    lines.push('', `${i + 1}. ${it.key}${it.operator_only ? '  [operator only]' : ''}${it.came_back_after ? `  [came back after the fix of ${it.came_back_after}]` : ''}`);
    lines.push(`   ${it.leads} leads, ${it.reports} reports, ${it.first} to ${it.last}${it.projects.length ? `, projects: ${it.projects.join(', ')}` : ''}`);
    it.examples.forEach((x, n) => lines.push(`   ${n ? 'also' : 'report'}: ${x}`));
    lines.push(`   cost: about ${it.cost.reports_per_week} reports a week, at least ${it.cost.percent_of_weekly_limit}% of one account's weekly limit (rough estimate: most cases of a mistake are never reported)`);
    lines.push(`   suggested fix: ${it.fix}`);
  });
  if (res.more) lines.push('', `${res.more} more item${res.more === 1 ? '' : 's'} below the cut`);
  lines.push('', `${res.fixes_recorded} permanent fix${res.fixes_recorded === 1 ? '' : 'es'} recorded`);
  return lines.join('\n');
}
