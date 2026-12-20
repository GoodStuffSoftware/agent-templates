// Code store upkeep hook (0.36.0, plan 1.4 and 1.7). Reads files and the index read-only; every real job is a detached hidden kick of
// scripts/code-index.mjs, so the hook itself never parses, never runs git, never starts anything else.
//
//   SessionStart  catch-up kick when the view's HEAD (read from .git files) differs from the stored head; a sweep kick at most once
//                 per 6 h (10 min while a store upgrade has left the token rows stale); a gc kick when gc.json is over 7 days old;
//                 an ingest kick for sessions that ended without a SessionEnd (transcript_store); and the one session-start line
//                 (code_index on and the repo listed in code_index_projects).
//   PostToolUse   Edit, Write, MultiEdit, NotebookEdit: append the path to dirty/<view>.jsonl and kick `catchup` (once per 30 s per view);
//                 in a worktree with no view of its own yet, kick `view` (the single-folder job; once per 3 min per folder).
//   SessionEnd    kick `ingest --session <id>` (transcript_store).
//
// Everything is off unless code_store is on. The line also needs code_index (so the holdout removes it) and transcript work needs
// transcript_store. Fails open: any error is exit 0 with no output.

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdin, opt, passthrough, writeAndExit } from './lib/context.mjs';
import {
  gateOn, findRoot, viewKey, loadRepos, loadDb, openIndexRo, closeQuiet, kickCli, debounce, ageMs, appendDirty, logRow, editedPath, isMain, projectListed, isThrowawayCopy, fillUnfinished, needsOwnView, needsOwnViewIn,
} from './lib/code-index-hook.mjs';

const SWEEP_EVERY_MS = 6 * 3600 * 1000;
const UPGRADE_SWEEP_EVERY_MS = 10 * 60 * 1000;
const GC_EVERY_MS = 7 * 86400 * 1000;
const CATCHUP_EVERY_MS = 30 * 1000;
const NEWVIEW_EVERY_MS = 3 * 60 * 1000; // same pause as code-index.mjs NEWVIEW_PAUSE_MS (the two share one stamp)
const FIRST_BUILD_EVERY_MS = 3600 * 1000;
const FILL_RESTART_EVERY_MS = 5 * 60 * 1000; // a driver that keeps dying is not restarted more often than this
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** The session-start line. `--kind transcript` is advertised only while the transcript store is on (it is off by default, and a query there finds nothing). */
export function sessionLine({ transcripts = gateOn('transcript_store') } = {}) {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'code-index.mjs').split(sep).join('/');
  return '[code-index] Search code with `node "' + script + '" search <one name>` first (function, class, file or exact string; sentence only as fallback; one function: outline <file> --symbol NAME' + (transcripts ? '; `--kind transcript` for earlier sessions' : '') + '). '
    + 'Grep if empty or ambiguous, for logs, config, new files.';
}

/** Plain folder (no .git at or above it): is a listed repo within two levels below? Bounded scan, dot folders and node_modules skipped. */
export function listedRepoBelow(cwd) {
  let seen = 0;
  const walk = (d, depth) => {
    let ents = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return false; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules' || ++seen > 400) continue;
      const sub = join(d, e.name);
      if (existsSync(join(sub, '.git'))) { if (projectListed(sub)) return true; continue; }
      if (depth < 2 && walk(sub, depth + 1)) return true;
    }
    return false;
  };
  return !!cwd && walk(String(cwd), 1);
}

/** SessionStart. Returns the additionalContext text ('' for none). */
export async function onSessionStart(p, { now = Date.now() } = {}) {
  if (!gateOn('code_store')) return '';
  const root = findRoot(p.cwd, { unscoped: true });
  const db = await openIndexRo();
  try {
    // A throwaway review copy starts nothing: the main checkout's own kick covers the same repository.
    const quiet = !!root && isThrowawayCopy(root);
    if (root && !quiet) {
      const r = await loadRepos();
      const head = r.readHead(root);
      let row = null;
      if (db) { try { row = db.prepare("SELECT head FROM view WHERE path = ? AND state = 'live'").get(r.normPath(root)); } catch { /* old schema */ } }
      // No code.db, or no view for this folder. A checkout of a repository that is already indexed (a new worktree) gets the ONE single-folder
      // `view` job, at the pause the edit and search paths share; the whole-repository `build` is for a repository that is not indexed yet.
      // Else catch up when HEAD moved.
      if (!row) {
        const key = await viewKey(root);
        const state = db ? await needsOwnViewIn(db, root) : 'not-indexed';
        if (state === 'needs-view') { if (debounce('newview', key, NEWVIEW_EVERY_MS, now)) kickCli(['view', '--root', root], { cwd: root }); }
        else if (state !== 'excluded' && debounce('build', key, FIRST_BUILD_EVERY_MS, now)) kickCli(['build', '--background', '--root', root], { cwd: root });
      }
      else if (head && row.head !== head && debounce('catchup', await viewKey(root), CATCHUP_EVERY_MS, now)) kickCli(['catchup', '--cwd', root], { cwd: root });
    }
    if (!db) return '';
    // After a schema upgrade the token rows of views are stale: sweep (the forced full passes) at the short debounce, not the 6 h one. Derived from the
    // live views; a view whose pass keeps failing backs off (its delay grows to the 6 h cap), and with no stale view the normal debounce applies.
    let sweepEvery = SWEEP_EVERY_MS;
    try { const d = (await loadDb()).tokenizerSweepDelay(db); if (d !== null) sweepEvery = Math.min(SWEEP_EVERY_MS, Math.max(UPGRADE_SWEEP_EVERY_MS, d)); } catch { /* fail open: normal debounce */ }
    if (!quiet) {
      if (debounce('sweep', 'all', sweepEvery, now)) kickCli(['sweep']);
      // An unfinished fill with no live driver (stopped mid-fill) restarts now, whatever the sweep stamp says; a short pause keeps a driver that dies again from restarting at every hook call. The refill kick is single-flight (pending marker).
      if (fillUnfinished() && debounce('fill-restart', 'all', FILL_RESTART_EVERY_MS, now)) kickCli(['refill']);
      if (ageMs('gc.json', now) > GC_EVERY_MS && debounce('gc', 'all', 6 * 3600 * 1000, now)) kickCli(['gc']);
      if (gateOn('transcript_store') && debounce('ingest-backfill', 'all', SWEEP_EVERY_MS, now)) kickCli(['ingest', '--backfill']);
    }
    if (gateOn('code_index') && (root ? projectListed(root) : listedRepoBelow(p.cwd))) {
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
  const root = findRoot(dirname(abs), { unscoped: true });
  if (!root) return false;
  const rel = relative(root, abs).split(sep).join('/');
  if (!rel || rel.startsWith('..')) return false;
  const key = await viewKey(root);
  appendDirty(key, rel, now);
  if (!isThrowawayCopy(root)) {
    if (debounce('catchup', key, CATCHUP_EVERY_MS, now)) kickCli(['catchup', '--cwd', root], { cwd: root });
    // A worktree with no view of its own yet (a new worker's): its first edit starts the ONE single-folder job (`view`). The stamp is shared with
    // the search path (code-index.mjs kickNewView), so an edit and a search together start one job per pause; the store is read only once per pause.
    if (debounce('newview', key, NEWVIEW_EVERY_MS, now) && await needsOwnView(root)) kickCli(['view', '--root', root], { cwd: root });
  }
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
