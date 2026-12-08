// Code store upkeep hook (0.36.0, plan 1.4 and 1.7). Reads files and the index read-only; every real job is a detached hidden kick of
// scripts/code-index.mjs, so the hook itself never parses, never runs git, never starts anything else.
//
//   SessionStart  catch-up kick when the view's HEAD (read from .git files) differs from the stored head; a sweep kick at most once
//                 per 6 h; a gc kick when gc.json is over 7 days old; an ingest kick for sessions that ended without a SessionEnd
//                 (transcript_store); and the one session-start line (code_index on and the repo listed in code_index_projects).
//   PostToolUse   Edit, Write, MultiEdit, NotebookEdit: append the path to dirty/<view>.jsonl and kick `catchup` (once per 30 s per view).
//   SessionEnd    kick `ingest --session <id>` (transcript_store).
//
// Everything is off unless code_store is on. The line also needs code_index (so the holdout removes it) and transcript work needs
// transcript_store. Fails open: any error is exit 0 with no output.

import { basename, dirname, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdin, opt, passthrough, writeAndExit } from './lib/context.mjs';
import {
  gateOn, findRoot, viewKey, loadRepos, openIndexRo, closeQuiet, kickCli, debounce, ageMs, appendDirty, logRow, editedPath, isMain,
} from './lib/code-index-hook.mjs';

const SWEEP_EVERY_MS = 6 * 3600 * 1000;
const GC_EVERY_MS = 7 * 86400 * 1000;
const CATCHUP_EVERY_MS = 30 * 1000;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const listOf = (v) => String(v || '').split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

/** Is the repo at `root` listed in code_index_projects (prefix of its folder name, or of the main checkout's folder name)? */
async function projectListed(root) {
  const wanted = listOf(opt('code_index_projects', ''));
  if (!wanted.length) return false;
  const { gitDirs } = await loadRepos();
  const names = [basename(root)];
  const d = gitDirs(root);
  if (d) names.push(basename(dirname(d.commonDir)));
  return names.some((n) => wanted.some((w) => n.toLowerCase().startsWith(w)));
}

export function sessionLine() {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'code-index.mjs').split(sep).join('/');
  return '[code-index] Search code with `node "' + script + '" search <name or words>` first (definitions, text, memory lessons; `--kind transcript` for earlier sessions). '
    + 'Fall back to grep after an empty or ambiguous answer, and for logs, config and files created this session.';
}

/** SessionStart. Returns the additionalContext text ('' for none). */
export async function onSessionStart(p, { now = Date.now() } = {}) {
  if (!gateOn('code_store')) return '';
  const root = findRoot(p.cwd);
  const db = await openIndexRo();
  if (!db) return '';
  try {
    if (root) {
      const r = await loadRepos();
      const head = r.readHead(root);
      let row = null;
      try { row = db.prepare('SELECT head FROM view WHERE path = ?').get(r.normPath(root)); } catch { /* old schema */ }
      if (row && head && row.head !== head && debounce('catchup', await viewKey(root), CATCHUP_EVERY_MS, now)) kickCli(['catchup', '--cwd', root], { cwd: root });
    }
    if (debounce('sweep', 'all', SWEEP_EVERY_MS, now)) kickCli(['sweep']);
    if (ageMs('gc.json', now) > GC_EVERY_MS && debounce('gc', 'all', 6 * 3600 * 1000, now)) kickCli(['gc']);
    if (gateOn('transcript_store') && debounce('ingest-backfill', 'all', SWEEP_EVERY_MS, now)) kickCli(['ingest', '--backfill']);
    if (root && gateOn('code_index') && await projectListed(root)) {
      const text = sessionLine();
      logRow('code_index', 'line', p, { where: 'session-start', chars: text.length });
      return text;
    }
    return '';
  } finally { closeQuiet(db); }
}

/** PostToolUse on an edit tool: dirty mark plus a debounced catch-up kick. Returns true when marked. */
export async function onPostEdit(p, { now = Date.now() } = {}) {
  if (!gateOn('code_store') || !EDIT_TOOLS.has(p.tool_name)) return false;
  const f = editedPath(p);
  if (!f) return false;
  const abs = isAbsolute(f) ? f : resolve(p.cwd || process.cwd(), f);
  const root = findRoot(dirname(abs));
  if (!root) return false;
  const rel = relative(root, abs).split(sep).join('/');
  if (!rel || rel.startsWith('..')) return false;
  const key = await viewKey(root);
  appendDirty(key, rel, now);
  if (debounce('catchup', key, CATCHUP_EVERY_MS, now)) kickCli(['catchup', '--cwd', root], { cwd: root });
  return true;
}

/** SessionEnd: transcript ingest kick. */
export function onSessionEnd(p) {
  if (!gateOn('code_store', 'transcript_store') || !p.session_id) return false;
  return kickCli(['ingest', '--session', String(p.session_id)]);
}

async function main() {
  try {
    if (!gateOn('code_store')) passthrough();
    const p = readStdin();
    const ev = p.hook_event_name;
    if (ev === 'SessionStart') {
      const text = await onSessionStart(p);
      if (text) writeAndExit(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
    } else if (ev === 'PostToolUse') await onPostEdit(p);
    else if (ev === 'SessionEnd') onSessionEnd(p);
  } catch { /* fail open */ }
  passthrough();
}

if (isMain(import.meta.url)) await main();
