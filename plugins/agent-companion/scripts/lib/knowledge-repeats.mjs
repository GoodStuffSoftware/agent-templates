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
import { similarity } from '../../hooks/lib/knowledge-store.mjs';
import { tokenize } from '../../hooks/lib/memory-index.mjs';
import { readLessons, logPathFor } from '../../hooks/lib/knowledge-lesson-log.mjs';
import { writeTextAtomic } from '../../hooks/lib/context.mjs';

export const FIXES_FILE = 'knowledge-fixes.jsonl';
export const WINDOW_DAYS = 28;
export const MAX_ITEMS = 10;
export const MIN_LEADS = 2;
export const SAME_TEXT = 0.35; // similarity at which two reports are one problem (together with the same anchor); it worked in the replay

// Cost of one report. Measured by the maintainer on 2026-12-13 over 14 days of transcripts on one Windows machine: a rough guide only.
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

// Text about a guard, hook, check or permission: only the operator decides what happens to those.
const OPERATOR_WORDS = /\b(?:guards?|hooks?|checks?|permissions?)\b/i;
export const isOperatorOnly = (text) => OPERATOR_WORDS.test(String(text ?? '')) || isGuardBypass(text);

const isShellAnchor = (anchor) => {
  const first = clean(anchor || '').split(' ')[0];
  return !!first && (SHELL_SET.has(first) || first === '<<');
};

// ---- suggested fix ----------------------------------------------------------------------------------------------

export function suggestFix({ operatorOnly, anchor, projects, roles }) {
  if (operatorOnly) return 'only the operator decides: change the guard, or the brief line that leads into it';
  if (isShellAnchor(anchor)) return 'a hook that corrects the command';
  if (projects.length === 1) return `a line or script in that project (${projects[0]})`;
  if (roles.length === 1) return `a sentence in the brief of the ${roles[0]} role`;
  return 'a sentence in the worker brief';
}

// ---- reading the rows ---------------------------------------------------------------------------------------------

const atMs = (r) => { const t = Date.parse(r?.at); return Number.isFinite(t) ? t : NaN; };
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'when', 'you', 'your', 'are', 'was', 'not', 'but', 'use', 'run', 'then', 'into', 'from']);

// A short, stable key: the anchor plus the two words the reports use most.
function keyOf(rows, anchor) {
  const n = new Map();
  for (const r of rows) for (const w of new Set(String(r.text).toLowerCase().match(/[a-z][a-z0-9]{3,}/g) || [])) if (!STOP.has(w)) n.set(w, (n.get(w) || 0) + 1);
  const top = [...n.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 2).map((e) => e[0]);
  return [slug(anchor), ...top].filter(Boolean).join('-') || `report-${createHash('sha1').update(rows[0]?.text || '').digest('hex').slice(0, 6)}`;
}

// The report most like the others (the clearest one); ties go to the one a person can read in one go.
function clearest(rows) {
  let best = rows[0]; let bestScore = -1;
  for (const r of rows) {
    let s = 0; for (const o of rows) if (o !== r) s += similarity(r.text, o.text);
    if (r.text.length <= 240) s += 0.001 * Math.min(r.text.length, 240);
    if (s > bestScore) { best = r; bestScore = s; }
  }
  return best;
}

// Single-link grouping: two reports with the same anchor and a similarity of at least `threshold` are one problem, and so is everything
// linked to them. The tokens are those of similarity() in knowledge-store; each row is tokenized once.
function group(rows, threshold) {
  const parent = rows.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const sets = rows.map((r) => new Set(tokenize(r.text)));
  const byAnchor = new Map();
  rows.forEach((r, i) => { const k = r._anchor.toLowerCase(); if (!byAnchor.has(k)) byAnchor.set(k, []); byAnchor.get(k).push(i); });
  for (const ids of byAnchor.values()) {
    for (let x = 0; x < ids.length; x += 1) {
      for (let y = x + 1; y < ids.length; y += 1) {
        const A = sets[ids[x]]; const B = sets[ids[y]];
        if (!A.size || !B.size || find(ids[x]) === find(ids[y])) continue;
        let n = 0; for (const t of A) if (B.has(t)) n += 1;
        if (n / (A.size + B.size - n) >= threshold) parent[find(ids[y])] = find(ids[x]);
      }
    }
  }
  const groups = new Map();
  rows.forEach((r, i) => { const root = find(i); if (!groups.has(root)) groups.set(root, { anchor: r._anchor, rows: [] }); groups.get(root).rows.push(r); });
  return [...groups.values()];
}

const leadsOf =(rows) => new Set(rows.map((r) => (typeof r.session === 'string' && r.session ? r.session : '(unknown)')));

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
    if (t >= from && t <= now + DAY) inWindow.push({ ...r, _t: t, _anchor: deriveAnchor(r.text) });
  }
  inWindow.sort((a, b) => a._t - b._t);
  const fixList = (Array.isArray(fixes) ? fixes : []).filter((f) => isObj(f) && typeof f.key === 'string' && Number.isFinite(Date.parse(f.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const weeks = days / 7;
  const taken = new Set();
  const items = [];
  let hiddenByFix = 0;
  for (const g of group(inWindow, threshold)) {
    const lead = clearest(g.rows);
    let key = keyOf(g.rows, g.anchor);
    for (let n = 2; taken.has(key); n += 1) key = `${keyOf(g.rows, g.anchor)}-${n}`;
    // the latest fix that names this item, by key or by an anchor and a text like its own
    const fix = [...fixList].reverse().find((f) => f.key === key || (typeof f.text === 'string' && (f.anchor || '').toLowerCase() === g.anchor.toLowerCase() && similarity(f.text, lead.text) >= threshold));
    let rowsOf = g.rows; let cameBack = null;
    if (fix) {
      const fixT = Date.parse(fix.at);
      rowsOf = g.rows.filter((r) => r._t > fixT);
      if (leadsOf(rowsOf).size < minLeads) { hiddenByFix += 1; continue; }
      cameBack = dayOf(fixT);
    }
    const leads = leadsOf(rowsOf);
    if (leads.size < minLeads) continue;
    taken.add(key);
    const shown = rowsOf === g.rows ? lead : clearest(rowsOf);
    const projects = [...new Set(rowsOf.map((r) => r.project).filter((p) => typeof p === 'string' && p))].sort();
    const roles = [...new Set(rowsOf.map((r) => r.agent_type).filter((p) => typeof p === 'string' && p))].sort();
    const operatorOnly = isOperatorOnly(shown.text);
    const perWeek = rowsOf.length / weeks;
    items.push({
      key, text: shown.text, anchor: g.anchor, leads: leads.size, reports: rowsOf.length,
      first: dayOf(Math.min(...rowsOf.map((r) => r._t))), last: dayOf(Math.max(...rowsOf.map((r) => r._t))),
      projects, roles,
      cost: { reports_per_week: Math.round(perWeek * 100) / 100, units_per_week: Math.round(perWeek * UNITS_PER_REPORT * 1000) / 1000, percent_of_weekly_limit: Math.round((perWeek * UNITS_PER_REPORT / UNITS_PER_PERCENT) * 1e4) / 1e4, estimate: 'rough estimate' },
      operator_only: operatorOnly,
      fix: suggestFix({ operatorOnly, anchor: g.anchor, projects, roles }),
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
    lines.push(`   report: ${it.text}`);
    lines.push(`   cost: about ${it.cost.reports_per_week} reports a week, roughly ${it.cost.percent_of_weekly_limit}% of one account's weekly limit (rough estimate)`);
    lines.push(`   suggested fix: ${it.fix}`);
  });
  if (res.more) lines.push('', `${res.more} more item${res.more === 1 ? '' : 's'} below the cut`);
  lines.push('', `${res.fixes_recorded} permanent fix${res.fixes_recorded === 1 ? '' : 'es'} recorded`);
  return lines.join('\n');
}
