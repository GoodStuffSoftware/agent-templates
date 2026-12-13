// Lesson recall (0.36.0, plan 1.7 and 1.9). PreToolUse on Edit, Write, MultiEdit and NotebookEdit: when memory lessons are anchored to the
// file about to change (anchor table of the code index), add them as context, once per file per agent per session, at most 600 chars.
//
// Order (plan 1.9): symbol anchors whose symbol contains the edited range (the range is found by locating old_string in the file; the
// containing symbols come from the DB), then path anchors, then the file's other symbol anchors.
// TODO 0.36.x: third tier (repo-wide lessons tagged with a library found in the file's imports); needs a library tag in the core anchor schema.
// An anchor whose code moved on is labelled `[code changed since <rev>]` or `[stale since <rev>]`.
//
// Read-only SQLite with a 50 ms busy timeout, no parse, no process. Needs lesson_recall and code_store. Fails open.

import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readStdin, passthrough, writeAndExit } from './lib/context.mjs';
import {
  gateOn, findRoot, loadRepos, openIndexRo, closeQuiet, logRow, editedPath, isMain, readAgentState, writeAgentState,
} from './lib/code-index-hook.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const RECALL_MAX_CHARS = 600;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** 1-based inclusive line ranges the edit touches, found by locating each old_string in the file; [] when none is found. */
export function editRanges(p, text) {
  const i = p.tool_input || {};
  const olds = [];
  if (typeof i.old_string === 'string' && i.old_string) olds.push(i.old_string);
  if (Array.isArray(i.edits)) for (const e of i.edits) if (e && typeof e.old_string === 'string' && e.old_string) olds.push(e.old_string);
  const out = [];
  for (const o of olds) {
    let at = text.indexOf(o);
    if (at < 0 && text.includes('\r\n')) at = text.replace(/\r\n/g, '\n').indexOf(o.replace(/\r\n/g, '\n'));
    if (at < 0) continue;
    const norm = text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text;
    const start = norm.slice(0, at).split('\n').length;
    out.push([start, start + o.replace(/\r\n/g, '\n').split('\n').length - 1]);
  }
  return out;
}

/** One-line text for a memory id: its file's description or name when the id is a readable path, else the id itself. */
function describe(memory, bases = []) {
  try {
    const file = isAbsolute(memory) ? memory : bases.map((b) => resolve(b, memory)).find((c) => { try { return statSync(c).isFile(); } catch { return false; } });
    if (file) {
      const t = readFileSync(file, 'utf8');
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(t);
      const g = (k) => { const m = fm && new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm[1]); return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''; };
      const d = g('description') || g('name');
      if (d) return `${d} (${basename(file)})`;
      return basename(file);
    }
  } catch { /* fall back to the id */ }
  return String(memory);
}

const label = (a) => (a.status === 'changed' ? ` [code changed since ${a.rev || '?'}]` : a.status === 'stale' ? ` [stale since ${a.rev || '?'}]` : a.status === 'missing' ? ' [anchor missing]' : '');

/** Compose the recall text (<= max chars) from ordered anchors; also returns how many lessons made it in. */
export function formatRecall(rel, ordered, max = RECALL_MAX_CHARS, bases = []) {
  const head = `[lesson-recall] Lessons anchored to ${rel}:`;
  let text = head;
  let n = 0;
  for (const a of ordered) {
    const line = `\n- ${describe(a.memory, bases)}${a.symbol ? ` @${a.symbol}` : ''}${label(a)}`;
    if (text.length + line.length > max) {
      if (n === 0) { text += line.slice(0, Math.max(0, max - text.length - 1)) + '…'; n = 1; }
      break;
    }
    text += line;
    n += 1;
  }
  return { text, shown: n };
}

/** PreToolUse handler. Returns the additionalContext text, or ''. */
export async function recallFor(p) {
  if (!gateOn('lesson_recall', 'code_store') || !EDIT_TOOLS.has(p.tool_name)) return '';
  const f = editedPath(p);
  if (!f) return '';
  const abs = isAbsolute(f) ? f : resolve(p.cwd || process.cwd(), f);
  const root = findRoot(dirname(abs), { unscoped: true });
  if (!root) return '';
  const rel = relative(root, abs).split(sep).join('/');
  if (!rel || rel.startsWith('..')) return '';
  const sid = String(p.session_id ?? '');
  const aid = String(p.agent_id ?? '');
  const state = readAgentState(sid, aid);
  if (state.recalled.includes(abs)) return '';
  const db = await openIndexRo();
  if (!db) return '';
  try {
    const r = await loadRepos();
    const view = db.prepare('SELECT v.view_id, r.key FROM view v JOIN repo r ON r.repo_id = v.repo_id WHERE v.path = ? AND v.state = \'live\'').get(r.normPath(root));
    if (!view) return '';
    const { anchorsForPath } = await import('../scripts/lib/code-index/anchors.mjs');
    const anchors = anchorsForPath(db, view.key, rel);
    state.recalled.push(abs);
    writeAgentState(sid, aid, state);
    if (!anchors.length) return '';

    // Symbols that contain the edit.
    const inEdit = new Set();
    try {
      const st = statSync(abs);
      if (st.isFile() && st.size <= MAX_FILE_BYTES && anchors.some((a) => a.symbol)) {
        const ranges = editRanges(p, readFileSync(abs, 'utf8'));
        if (ranges.length) {
          const q = db.prepare(
            `SELECT s.qual FROM view_file vf JOIN symbol s ON s.content_id = vf.content_id
              WHERE vf.view_id = ? AND vf.path = ? AND s.start_line <= ? AND s.end_line >= ?`);
          for (const [a, b] of ranges) for (const row of q.all(view.view_id, rel, b, a)) inEdit.add(row.qual);
        }
      }
    } catch { /* no symbol ordering */ }

    const tier = (a) => (a.symbol && inEdit.has(a.symbol) ? 0 : !a.symbol ? 1 : 2);
    const ordered = anchors.map((a, i) => ({ a, i })).sort((x, y) => tier(x.a) - tier(y.a) || x.i - y.i).map((x) => x.a);
    const seen = new Set();
    const uniq = ordered.filter((a) => { const k = `${a.memory}|${a.symbol || ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
    const { text, shown } = formatRecall(rel, uniq, RECALL_MAX_CHARS, [root, p.cwd].filter(Boolean));
    logRow('lesson_recall', 'recall', p, { path: r.hashId(abs), lessons: shown, statuses: [...new Set(uniq.slice(0, shown).map((a) => a.status))], chars: text.length });
    return text;
  } finally { closeQuiet(db); }
}

async function main() {
  try {
    if (!gateOn('lesson_recall', 'code_store')) passthrough();
    const text = await recallFor(readStdin());
    if (text) writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } }));
  } catch { /* fail open */ }
  passthrough();
}

if (isMain(import.meta.url)) await main();
