// A new worktree of an indexed repository gets its own view by itself (0.36.20).
//
// The build indexes the repositories under the configured roots once. A worktree a worker (or anyone) creates later has no view: a search
// there used to fall back to the main checkout's view and say "fresh". This module decides, from the store and from .git files only (no
// process, no write), whether a folder is such a worktree and what an answer for it must say. It never starts anything: the callers
// (hooks/code-store.mjs on an edit, freshen() on a search, the `view` command) do, through one single-folder `wtview` job.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitDirs, normPath } from './repos.mjs';

/** Nearest folder at or above `cwd` with a .git entry (the checkout the folder belongs to), else null. Existence checks only. */
export function checkoutRootOf(cwd) {
  try {
    let d = String(cwd || '');
    for (let i = 0; d && i < 40; i++) {
      if (existsSync(join(d, '.git'))) return d;
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
  } catch { /* none */ }
  return null;
}

/**
 * What the store knows about the checkout `cwd` is in. `db` is read-only. Returns { state, root, repo?, view? }:
 *   'not-a-checkout'  no .git at or above cwd
 *   'has-view'        the checkout has its own live view (view)
 *   'not-indexed'     no repo row for its git common dir (the repository was never indexed)
 *   'excluded'        the repo is excluded (engine checkout, over-size, ...): never given a view
 *   'needs-view'      an indexed repository, no view for this checkout yet (repo: { repo_id, key, main_path })
 */
export function viewNeed(db, cwd) {
  const root = checkoutRootOf(cwd);
  if (!root) return { state: 'not-a-checkout', root: null };
  try {
    const view = db.prepare("SELECT view_id, path, kind, branch, head, synced_at FROM view WHERE path = ? AND state = 'live'").get(normPath(root));
    if (view) return { state: 'has-view', root, view };
    const d = gitDirs(root);
    if (!d) return { state: 'not-a-checkout', root: null };
    const repo = db.prepare('SELECT repo_id, key, main_path, excluded FROM repo WHERE common_dir = ?').get(normPath(d.commonDir));
    if (!repo) return { state: 'not-indexed', root };
    if (repo.excluded) return { state: 'excluded', root, repo };
    return { state: 'needs-view', root, repo };
  } catch { return { state: 'not-indexed', root }; }
}

/** The repo's live main view (the copy an answer falls back on), or null: another checkout's copy is never passed off as the main checkout's. */
export function mainViewOf(db, repoId) {
  try {
    return db.prepare("SELECT v.view_id, v.repo_id, v.path, v.kind, v.branch, v.head, v.synced_at, r.key AS repo_key, r.main_path, r.stack FROM view v JOIN repo r ON r.repo_id = v.repo_id WHERE v.repo_id = ? AND v.state = 'live' AND v.kind = 'main' AND r.excluded = 0 ORDER BY v.view_id LIMIT 1").get(repoId) || null;
  } catch { return null; }
}

/** The line a search or outline header carries while a folder answers from another checkout's copy. */
export const MAIN_COPY_NOTE = "from the main checkout's copy, not this folder (this folder has no index of its own yet)";
