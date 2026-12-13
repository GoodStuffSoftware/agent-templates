// Writer split (0.36.1): a footprint estimate for a writer spawn, a warning to the lead when the brief looks too big for one worker,
// and a map of file line ranges for the writer. Called by the spawn guard (lib/sg-finish.mjs). Never blocks: the estimate goes to
// the lead's additional context, the map to the writer's brief, one telemetry row per writer spawn (telemetry/writer-split.jsonl).
//
// The estimate (all numbers are options or constants below, labelled in plugin.json):
//   tokens = BASE + brief tokens + PER_DELIVERABLE x deliverables + FILE_FACTOR x (named file bytes / CHARS_PER_TOKEN)
// A writer reads a named file about once and again as it edits and re-reads, so a file counts twice (FILE_FACTOR).
// Sizes come from the code index when it is active for the cwd (view_file.size), else from a file stat.
// Flag: share of the window over writer_split_max_share, or more deliverables than writer_split_max_deliverables, or a brief that
// spans code plus a build/stage/install step plus a review.
// The map: with the code index active, each named file over MAP_MIN_LINES lines lists its top-level symbols and line ranges,
// cut to writer_split_map_budget_tokens, so the writer reads ranges instead of whole files.

import { statSync } from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { appendLog, opt } from './context.mjs';
import { DIRECTIVE_LABELS, declarationLines } from './brief-directives.mjs';
import { countDeliverables } from './writer-brief.mjs';
import { scopeKind } from './scope-rule.mjs';

export const CHARS_PER_TOKEN = 2.4; // the code index's own budget unit (see code_index_budget_tokens)
export const BASE_TOKENS = 12000; // system prompt, tool schemas, the brief's own appended clauses
export const PER_DELIVERABLE_TOKENS = 6000; // working room per deliverable (reads, edits, a test run)
export const FILE_FACTOR = 2; // a named file is read and re-read
export const MAP_MIN_LINES = 300;
const BYTES_PER_LINE = 32; // only to decide which files are worth a symbol query
export const WRITER_SPLIT_LOG = 'writer-split.jsonl';

const FILE_RE = /(?:^|[\s`'"(\[,])((?:[\w.@-]+\/)*[\w.@-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|md|py|go|rs|java|cs|css|html|ya?ml|sh|ps1))(?=$|[\s`'")\],.:;])/gi;
const DECL_LINE = new RegExp(`^[\\s>*_-]*(?:\\*\\*|__)?(?:${DIRECTIVE_LABELS.join('|')})(?:\\*\\*|__)?[ \\t]*:`, 'i');
const BUILD_RE = /\b(install|reinstall|build|deploy|stage|staging)\b/i;
const REVIEW_RE = /\breview(?:er|ers)?\b/i;
const NEGATED_RE = /\b(no|not|never|without|don'?t|skip|spawn no)\b/i;

/** The option values, with the labelled defaults. */
export function splitConfig() {
  const num = (k, d) => { const v = Number(opt(k, d)); return Number.isFinite(v) && v >= 0 ? v : d; };
  return {
    on: opt('writer_split', true) === true,
    maxDeliverables: num('writer_split_max_deliverables', 4),
    windowTokens: num('writer_split_window_tokens', 150000),
    maxShare: num('writer_split_max_share', 0.6),
    mapBudgetTokens: num('writer_split_map_budget_tokens', 800),
  };
}

/** True for a writer spawn (the scope rule's reading; ROLE: lander and a read-only plan leg are not). */
export function isSplitWriter(type, role, planLeg = false) {
  return !planLeg && scopeKind(type, role) === 'writer';
}

/** File paths a brief names (declaration lines and code fences left out), in order, unique. */
export function namedFiles(brief) {
  const seen = new Set();
  for (const line of declarationLines(brief)) {
    if (DECL_LINE.test(line)) continue;
    FILE_RE.lastIndex = 0;
    let m;
    while ((m = FILE_RE.exec(line))) {
      const f = m[1].replace(/^\.\//, '');
      if (/(^|\/)(node_modules|\.git)\//.test(f) || /^\d+(\.\d+)+\.\w+$/.test(f)) continue;
      seen.add(f);
    }
  }
  return [...seen];
}

/** Does the brief span code plus a build/stage/install step plus a review? Negated lines ("no reviewer") do not count. */
export function spansBuildAndReview(brief, files) {
  if (!files.length) return false;
  let build = false;
  let review = false;
  for (const line of declarationLines(brief)) {
    if (DECL_LINE.test(line)) continue;
    if (BUILD_RE.test(line) && !NEGATED_RE.test(line.slice(0, line.search(BUILD_RE)))) build = true;
    if (REVIEW_RE.test(line) && !NEGATED_RE.test(line.slice(0, line.search(REVIEW_RE)))) review = true;
  }
  return build && review;
}

function statSize(cwd, f) {
  try {
    const abs = isAbsolute(f) ? f : join(cwd, f);
    const s = statSync(abs);
    return s.isFile() ? { path: f, size: s.size } : null;
  } catch { return null; }
}

// Sizes (and, with the index, the symbol map) for the named files. Returns { source, files: [{path, size, lines?, symbols?}] }.
async function sizeFiles(cwd, files, wantMap) {
  const out = { source: 'none', files: [] };
  if (!files.length) return out;
  let db = null;
  let hook = null;
  let viewId = null;
  try {
    hook = await import('./code-index-hook.mjs');
    if (hook.indexActiveFor(cwd)) {
      const root = hook.findRoot(cwd);
      db = root ? await hook.openIndexRo() : null;
      if (db) {
        const r = await hook.loadRepos();
        const v = db.prepare('SELECT view_id FROM view WHERE path = ? AND state = \'live\'').get(r.normPath(root));
        viewId = v ? v.view_id : null;
      }
    }
  } catch { db = null; viewId = null; }
  try {
    for (const f of files) {
      let entry = null;
      if (db && viewId !== null) {
        try {
          let rows = db.prepare('SELECT path, size, content_id AS cid FROM view_file WHERE view_id = ? AND path = ?').all(viewId, f);
          if (!rows.length) rows = db.prepare("SELECT path, size, content_id AS cid FROM view_file WHERE view_id = ? AND path LIKE ? ESCAPE '\\'").all(viewId, '%/' + f.replace(/[\\%_]/g, '\\$&'));
          if (rows.length === 1 && Number.isFinite(rows[0].size)) {
            entry = { path: rows[0].path, size: rows[0].size, source: 'index' };
            if (wantMap && rows[0].size >= MAP_MIN_LINES * BYTES_PER_LINE / 2) {
              const syms = db.prepare('SELECT s.qual AS qual, s.kind AS kind, s.start_line AS a, s.end_line AS b, s.parent_ord AS parent FROM symbol s WHERE s.content_id = ? ORDER BY s.start_line').all(rows[0].cid);
              entry.lines = syms.reduce((m, x) => Math.max(m, x.b), 0);
              entry.symbols = syms.filter((x) => x.parent === null || x.parent === undefined);
            }
          }
        } catch { /* fall back to a stat */ }
      }
      if (!entry) {
        const s = statSize(cwd, f);
        if (s) entry = { ...s, source: 'stat' };
      }
      if (entry) out.files.push(entry);
    }
  } finally { if (hook) hook.closeQuiet(db); }
  const sources = new Set(out.files.map((x) => x.source));
  out.source = !sources.size ? 'none' : sources.size > 1 ? 'mixed' : [...sources][0];
  return out;
}

/** Group file paths by directory (tests, docs and the rest apart), for the split suggestion. */
export function groupFiles(files) {
  const groups = new Map();
  for (const f of files) {
    const dir = dirname(f).replace(/\\/g, '/');
    const base = f.split('/').pop();
    const key = /(^|\/)(tests?|__tests__|spec)(\/|$)|\.(test|spec)\./.test(f) ? 'tests'
      : /\.md$/i.test(base) || /(^|\/)docs?(\/|$)/.test(dir) ? 'docs'
        : dir === '.' ? 'top level' : dir;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(base);
  }
  return [...groups.entries()].map(([name, names]) => ({ name, files: names }));
}

function mapText(files, budgetTokens) {
  const withSyms = files.filter((x) => x.lines && x.lines > MAP_MIN_LINES && x.symbols && x.symbols.length);
  if (!withSyms.length || budgetTokens <= 0) return { text: '', files: 0 };
  const budgetChars = Math.floor(budgetTokens * CHARS_PER_TOKEN);
  const perFile = Math.max(120, Math.floor(budgetChars / withSyms.length));
  const parts = [];
  for (const f of withSyms) {
    const head = `${f.path} (${f.lines} lines): `;
    let body = '';
    let used = 0;
    for (const s of f.symbols) {
      const item = `${s.qual} ${s.a}-${s.b}`;
      if (head.length + body.length + item.length + 2 > perFile) break;
      body += (body ? ', ' : '') + item;
      used += 1;
    }
    const more = f.symbols.length - used;
    parts.push(head + body + (more > 0 ? ` (+${more} more)` : ''));
  }
  let text = `[code-index] Read these line ranges, not whole files (top-level symbols, start-end): ${parts.join('; ')}.`;
  if (text.length > budgetChars + 160) text = text.slice(0, budgetChars + 160).replace(/[^;]*$/, '').replace(/;\s*$/, '') + '.';
  return { text: `\n\n${text}`, files: withSyms.length };
}

function warningText(est, cfg, groups) {
  const why = [];
  if (est.reasons.includes('share')) why.push(`about ${Math.round(est.tokens / 1000)}K tokens of a ${Math.round(cfg.windowTokens / 1000)}K window (${Math.round(est.share * 100)}%, line ${Math.round(cfg.maxShare * 100)}%)`);
  if (est.reasons.includes('deliverables')) why.push(`${est.deliverables} deliverables (limit ${cfg.maxDeliverables})`);
  if (est.reasons.includes('span')) why.push('it spans code, a build or install step and a review');
  let split;
  if (groups.length > 1) {
    split = groups.slice(0, 5).map((g, i) => `${i + 1}) ${g.name}: ${g.files.slice(0, 4).join(', ')}${g.files.length > 4 ? ' +' + (g.files.length - 4) : ''}`).join('; ');
    split = `Split by file group into chained stages, each handed to the next: ${split}.`;
  } else {
    split = `Split into chained stages of up to ${cfg.maxDeliverables} deliverables each${est.reasons.includes('span') ? ', with the build or install and the review as their own stage' : ''}.`;
  }
  return `agent-companion (writer split): this writer brief looks too big for one worker: ${why.join('; ')}. Writers in the 0.36.0 build reached the handoff limit after 40 to 90 tool calls. ${split} Not blocking; writer_split=false turns this off.`;
}

/**
 * Plan for one spawn. Returns null when the feature is off or the spawn is not a writer's. Otherwise
 * { note, mapSuffix, row } where note is lead context ('' when not flagged), mapSuffix is text for the writer's brief
 * ('' when none) and row is the telemetry row (the caller writes it with logWriterSplit).
 */
export async function planWriterSplit({ type, role, brief, cwd, planLeg = false, session, agent, name }) {
  try {
    if (!isSplitWriter(type, role, planLeg)) return null;
    const cfg = splitConfig();
    if (!cfg.on) return null;
    const text = String(brief ?? '');
    const files = namedFiles(text);
    const sized = await sizeFiles(String(cwd || ''), files, cfg.mapBudgetTokens > 0);
    const bytes = sized.files.reduce((a, f) => a + f.size, 0);
    const deliverables = countDeliverables(text);
    const tokens = Math.round(BASE_TOKENS + text.length / CHARS_PER_TOKEN + PER_DELIVERABLE_TOKENS * Math.max(1, deliverables) + FILE_FACTOR * bytes / CHARS_PER_TOKEN);
    const share = cfg.windowTokens > 0 ? tokens / cfg.windowTokens : 0;
    const span = spansBuildAndReview(text, files);
    const reasons = [];
    if (cfg.windowTokens > 0 && share > cfg.maxShare) reasons.push('share');
    if (deliverables > cfg.maxDeliverables) reasons.push('deliverables');
    if (span) reasons.push('span');
    const est = { tokens, share, deliverables, reasons };
    const note = reasons.length ? warningText(est, cfg, groupFiles(sized.files.map((f) => f.path))) : '';
    const map = sized.source === 'index' || sized.source === 'mixed' ? mapText(sized.files, cfg.mapBudgetTokens) : { text: '', files: 0 };
    const row = {
      at: new Date().toISOString(), session_id: String(session ?? ''), agent_id: String(agent ?? ''), name: name ?? null,
      type: type || null, role: role || null,
      est_tokens: tokens, est_share: Number(share.toFixed(3)), deliverables, files_named: files.length, files_sized: sized.files.length,
      bytes, size_source: sized.source, span, flagged: reasons.length > 0, reasons,
      map_files: map.files, map_chars: map.text.trim().length,
    };
    return { note, mapSuffix: map.text, row };
  } catch { return null; }
}

/** One telemetry row (never for a canary spawn). */
export function logWriterSplit(row) {
  try { if (row) appendLog(WRITER_SPLIT_LOG, row); } catch { /* telemetry never changes a spawn */ }
}

