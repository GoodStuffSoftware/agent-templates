// Code index freshness sweep (ADR 0011, plan 1.4): which files of each live view changed since the last pass.
//
// Finds the changed paths and hands them to a reindex callback the caller injects (the indexer is a separate module; this one
// imports none of it). Needs a writable code.db handle for the pass bookkeeping (view.swept_at in ms, and one meta row per view,
// "sweep.dirs.<view_id>", holding the directory-mtime snapshot).
//
// Contract other legs import:
//   sweepViews(db, { reindex, now, mode, minIntervalMs, viewId, userDirs, maxChanges }) -> Promise<{ views: [result], changed }>
//   sweepView(db, view, opts)                 -> Promise<result> for one view row
//   result: { viewId, path, status: 'ok'|'unchanged'|'missing'|'skipped'|'error', headMoved, full, changes: [{ path, status }],
//             cost: { stats, dirs, gitProcesses }, error? }
//   reindex({ view, root, head, oldHead, headMoved, full, changes, partial }) is awaited per view with changes. status is
//   'A' (new), 'M' (modified), 'D' (gone); a rename arrives as D + A. full:true = HEAD moved and the diff is unavailable (or a
//   first pass found nothing to compare): reindex the whole view. If it throws or rejects the view's snapshot and swept_at are
//   left alone, so the next pass retries. The callback owns view.head / synced_at (this module only writes swept_at).
//
// What a pass does (per live view, no file is ever read or hashed here)
//   1. HEAD from .git files (repos.viewFreshness). Moved: one `git diff --name-status` between the stored and the new commit.
//   2. Stat check: lstat each indexed file (view_file) and compare mtime_ms and size with the row; ENOENT = deleted.
//      mode 'quick' skips this for files whose directory mtime is unchanged (hooks' dirty list covers edits made by agents; the
//      6-hourly 'full' pass catches the rest).
//   3. New and removed files: NTFS (and ext4, APFS) set a directory's mtime when an entry is added, removed or renamed, never
//      for an in-place edit. Each directory's mtime is compared with the snapshot; only a moved directory is read (readdir) and
//      its unknown entries are filtered (path exclusions, size, NUL probe, one `git check-ignore`) into 'A'. Directories whose
//      stored mtime was within 2 s of the pass are "racy" and are re-read next time (coarse timestamps cannot hide an add).
//   First pass of a view (no snapshot): every directory is read once to take the baseline; adds are reported.
// Cost when nothing changed: the three .git file reads of readHead/readBranch, one lstat per indexed directory (D), and in
// 'full' mode one lstat per indexed file (F); in 'quick' mode only D plus F of changed directories. Zero git processes, zero
// file reads. Changed views add one git diff and one check-ignore per pass.

import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { viewFreshness, diffNameStatus, pathExclusion, looksBinary, MAX_FILE_BYTES, git } from './repos.mjs';
import { getMeta, setMeta, withWriteLock, transaction, viewTokenizerStale, retokBackingOff } from './db.mjs';
import { stateDir } from '../../../hooks/lib/context.mjs';

const RACY_MS = 2000;
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);
const metaKey = (id) => `sweep.dirs.${id}`;
const posix = (p) => p.split(sep).join('/');

function loadSnapshot(db, viewId) {
  try {
    const raw = getMeta(db, metaKey(viewId));
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function dirsOf(paths) {
  const dirs = new Set(['']);
  for (const p of paths) {
    let d = dirname(p);
    while (d && d !== '.' && !dirs.has(d)) { dirs.add(d); d = dirname(d); }
  }
  return dirs;
}

const dirMtime = (root, d) => { try { return Math.floor(lstatSync(d ? join(root, d) : root).mtimeMs); } catch { return null; } };

/** Walk a directory subtree (relative path d), pushing file paths; skips .git, node_modules and the vendor names. */
function walk(root, d, out, seen, userDirs) {
  let ents;
  try { ents = readdirSync(d ? join(root, d) : root, { withFileTypes: true }); } catch { return; }
  seen.add(d);
  for (const e of ents) {
    const rel = d ? `${d}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (SKIP_DIR_NAMES.has(e.name) || pathExclusion(`${rel}/x`, userDirs)) continue;
      walk(root, rel, out, seen, userDirs);
    } else if (e.isFile() && e.name !== '.git') out.push(rel);
  }
}

/** New-file candidates: not excluded by name, a regular file within the size cap, no NUL in its first bytes, not git-ignored. */
function filterNew(root, paths, userDirs, cost) {
  const ok = [];
  for (const p of paths) {
    if (pathExclusion(p, userDirs) || /[\r\n]/.test(p)) continue;
    try {
      const st = lstatSync(join(root, p));
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
    } catch { continue; }
    if (looksBinary(join(root, p))) continue;
    ok.push(p);
  }
  if (!ok.length) return ok;
  cost.gitProcesses++;
  const out = git(root, ['check-ignore', '-z', '--stdin'], { input: `${ok.join('\0')}\0` });
  const ignored = new Set((out || '').split('\0').filter(Boolean));
  return ok.filter((p) => !ignored.has(p));
}

/** One view row -> result. Does not write; sweepViews records the pass after a successful reindex. */
export async function sweepView(db, view, opts = {}) {
  const { reindex, userDirs = [], mode = 'quick', now = Date.now(), maxChanges = 5000, commit = true } = opts;
  const root = view.path;
  const res = { viewId: view.view_id, path: root, status: 'ok', headMoved: false, full: false, changes: [], cost: { stats: 0, dirs: 0, gitProcesses: 0 } };
  if (dirMtime(root, '') === null) return { ...res, status: 'missing' };

  const fresh = viewFreshness(root, { head: view.head });
  res.headMoved = !!(view.head && fresh.head && fresh.head !== view.head);
  const indexed = new Map();
  for (const r of db.prepare('SELECT path, mtime_ms, size FROM view_file WHERE view_id = ?').all(view.view_id)) indexed.set(r.path, r);

  const snap = loadSnapshot(db, view.view_id);
  const base = !snap;
  const oldDirs = snap || {};
  const touched = new Set(); // paths to re-judge against disk
  let full = false;

  if (res.headMoved) {
    res.cost.gitProcesses++;
    const diff = diffNameStatus(root, view.head, fresh.head);
    if (diff === null) full = true;
    else for (const d of diff) { touched.add(d.path); if (d.oldPath) touched.add(d.oldPath); }
  }

  // directory mtimes: which directories moved since the snapshot
  const dirs = dirsOf(indexed.keys());
  const newSnap = {};
  const moved = new Set();
  for (const d of dirs) {
    res.cost.dirs++;
    const m = dirMtime(root, d);
    if (m === null) { moved.add(d); continue; } // directory removed: its files are caught by the stat check
    newSnap[d] = now - m < RACY_MS ? -1 : m;
    if (base || oldDirs[d] === undefined || oldDirs[d] === -1 || oldDirs[d] !== m) moved.add(d);
  }

  // new files: read each moved directory (all of them on the baseline pass)
  const found = [];
  for (const d of moved) {
    let ents;
    try { ents = readdirSync(d ? join(root, d) : root, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const rel = d ? `${d}/${e.name}` : e.name;
      if (e.isFile() && e.name !== '.git' && !indexed.has(rel)) found.push(rel);
      else if (e.isDirectory() && !dirs.has(rel) && !SKIP_DIR_NAMES.has(e.name) && !pathExclusion(`${rel}/x`, userDirs)) {
        const sub = [];
        walk(root, rel, sub, new Set(), userDirs);
        for (const p of sub) if (!indexed.has(p)) found.push(p);
        const m = dirMtime(root, rel);
        if (m !== null) newSnap[rel] = now - m < RACY_MS ? -1 : m;
      }
    }
  }
  for (const p of filterNew(root, found, userDirs, res.cost)) touched.add(p);

  // stat check of indexed files: all in 'full' mode, only those in moved directories in 'quick' mode
  for (const [p, row] of indexed) {
    if (mode !== 'full' && !moved.has(dirname(p) === '.' ? '' : posix(dirname(p))) && !touched.has(p)) continue;
    res.cost.stats++;
    try {
      const st = lstatSync(join(root, p));
      if (!st.isFile() || Math.floor(st.mtimeMs) !== row.mtime_ms || st.size !== row.size) touched.add(p);
    } catch { touched.add(p); }
  }

  // judge every touched path against the disk
  for (const p of touched) {
    let present = false;
    try { present = lstatSync(join(root, p)).isFile(); } catch { /* gone */ }
    const known = indexed.has(p);
    if (present) {
      if (!known && (pathExclusion(p, userDirs))) continue;
      res.changes.push({ path: p, status: known ? 'M' : 'A' });
    } else if (known) res.changes.push({ path: p, status: 'D' });
  }
  res.changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // Token rows built by an older tokenizer: ask for a whole-view pass (the caller's full-reindex route, a background worker), which rebuilds them.
  // A view whose last whole-view passes threw is inside its backoff window: it is not asked for again until the window ends.
  if (!full && viewTokenizerStale(db, view.view_id) && !retokBackingOff(db, view.view_id, now)) full = true;
  res.full = full;
  const partial = res.changes.length > maxChanges;
  if (partial) res.changes = res.changes.slice(0, maxChanges);
  if (!res.changes.length && !full) res.status = 'unchanged';

  if (res.status === 'ok' && reindex) {
    try {
      await reindex({ view, root, head: fresh.head, oldHead: view.head || '', headMoved: res.headMoved, full, changes: res.changes, partial });
    } catch (e) { return { ...res, status: 'error', error: String(e && e.message || e) }; }
  }
  if (commit && (reindex || res.status === 'unchanged')) {
    withWriteLock(db, () => transaction(db, () => {
      setMeta(db, metaKey(view.view_id), JSON.stringify(newSnap));
      db.prepare('UPDATE view SET swept_at = ? WHERE view_id = ?').run(now, view.view_id);
      // HEAD moved but no indexed file differs: no reindex callback runs, so record the new head here (else view.head never
      // advances, every grep re-sweeps and search keeps saying stale(head moved)).
      if (res.status === 'unchanged' && res.headMoved && fresh.head) {
        db.prepare('UPDATE view SET head = ?, synced_at = ? WHERE view_id = ?').run(fresh.head, now, view.view_id);
      }
    }), { kind: 'sweep' });
  }
  return res;
}

const LEGACY_KEY = 'legacy.code-graph.removed';

/** H5: the first build or sweep command after upgrading from the graphify code graph deletes its old <state>/code-graph/ directory, once (a meta
 *  marker), failing quietly: a busy lock or an undeletable file only means the next sweep tries again. Called by the build job and the
 *  sweep command only, never by sweepViews (the grep path runs that). Does nothing while scripts/code-graph.mjs ships (0.36.0 keeps the
 *  code graph for its trial, so its graphs are live data); it starts working in the release that deletes that script. */
const CODE_GRAPH_SCRIPT = fileURLToPath(new URL('../../code-graph.mjs', import.meta.url));
export function removeLegacyCodeGraph(db, { codeGraphShips = existsSync(CODE_GRAPH_SCRIPT) } = {}) {
  try {
    if (codeGraphShips) return;
    if (getMeta(db, LEGACY_KEY)) return;
    rmSync(join(stateDir(), 'code-graph'), { recursive: true, force: true });
    withWriteLock(db, () => setMeta(db, LEGACY_KEY, String(Date.now())), { kind: 'sweep' });
  } catch { /* fail open: retried by the next sweep */ }
}

/** Sweep every live view (or one with viewId). minIntervalMs skips views swept recently. Sequential; one view's error does not stop the rest. */
export async function sweepViews(db, opts = {}) {
  const now = opts.now ?? Date.now();
  const rows = opts.viewId
    ? db.prepare("SELECT * FROM view WHERE view_id = ? AND state = 'live'").all(opts.viewId)
    : db.prepare("SELECT * FROM view WHERE state = 'live' ORDER BY view_id").all();
  const views = [];
  let changed = 0;
  for (const row of rows) {
    if (opts.minIntervalMs && row.swept_at && now - row.swept_at < opts.minIntervalMs) {
      views.push({ viewId: row.view_id, path: row.path, status: 'skipped', changes: [] });
      continue;
    }
    let r;
    try { r = await sweepView(db, row, { ...opts, now }); } catch (e) { r = { viewId: row.view_id, path: row.path, status: 'error', error: String(e && e.message || e), changes: [] }; }
    changed += r.changes.length;
    views.push(r);
  }
  return { views, changed };
}
