// Code index indexer (ADR 0011, plan sections 1.3-1.5 and 1.9).
//
// Turns one repo view (a work tree) into rows in code.db: repo, view, content (one row per git blob OID, shared by
// every view that holds the same bytes), symbol, xref, the two FTS tables and view_file. Incremental by blob OID: a
// file whose OID is already stored for its path costs nothing, a changed file is parsed once, a deleted file loses its
// view_file row. After a reindex of a main view the memory anchors of that repo are re-checked (checkAnchors).
//
// The parser is injected. Contract used here (adapted in normalizeParse, so a differently named field still lands):
//   parser.parse({ path, text, lang }) -> result | Promise<result> | null
//   result = { lang?, parse?: 'ok'|'idents-only'|'error', parser?: string,
//              symbols: [{ ord, parent_ord, name, qual, kind, sig, sig_hash, body_hash, start_line, end_line }],
//              xrefs:   [{ line, name, kind: 'call'|'ref'|'import', in_ord }] }
//   parser.name (optional) labels content.parser; parser.languageFor(path) (optional) overrides the extension lookup.
// A null parser, an unknown language, or a throwing parse still stores the file (identifiers only), so FTS works.
//
// Writes only. Never runs in a hook (parsing loads WASM); the worker (index-worker.mjs) calls it outside the session.
// Zero dependencies: node built-ins plus the sibling modules.

import { readFileSync, lstatSync } from 'node:fs';
import { extname, basename } from 'node:path';
import { ftsDelete, transaction, setMeta, internName, withWriteLock, touchLock, TOKENIZER_VERSION, viewTokenizerStale, settleTokenizerMark, clearRetokFailure, recordRetokFailure } from './db.mjs';
import { tokenString, symbolFtsText } from './tokens.mjs';
import {
  normPath, originKey, repoKey, repoInfo, listViewFiles, listViews, discoverRepos, mergeBase, git, hashFile,
  pathExclusion, looksBinary, userExcludeDirs, MAX_FILE_BYTES,
} from './repos.mjs';
import { detectStack } from './stack.mjs';
import { languageForExtension, loadPins, LANGUAGE_QUERY_REV, queryRevOf, pluginVersion } from './grammars.mjs';
import { hash8 } from './anchors.mjs';

const BATCH = 100;
const RENAME_LOG_LIMIT = 400;

let _pins;
function pins() {
  if (_pins === undefined) { try { _pins = loadPins(); } catch { _pins = null; } }
  return _pins;
}

/** Language id for a path: the parser's own answer when it has one, else the pinned extension table; null when unknown. */
export function languageOf(path, parser) {
  try {
    const own = parser && typeof parser.languageFor === 'function' ? parser.languageFor(path) : undefined;
    if (own !== undefined) return own || null;
  } catch { /* fall through */ }
  const ext = extname(path);
  if (!ext || !pins()) return null;
  try { const r = languageForExtension(ext, pins()); return r ? r.language : null; } catch { return null; }
}

const num = (v, d) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);

/** Coerce whatever the parser returned into the rows this module writes. Never throws. */
export function normalizeParse(res, { lang, parserName }) {
  const out = { lang: lang || null, parse: 'idents-only', parser: parserName || null, symbols: [], xrefs: [] };
  if (!res || typeof res !== 'object') return out;
  out.lang = res.lang || res.language || out.lang;
  out.parser = res.parser || out.parser;
  const syms = Array.isArray(res.symbols) ? res.symbols : (Array.isArray(res.outline) ? res.outline : []);
  syms.forEach((s, i) => {
    if (!s || !s.name) return;
    const sig = s.sig == null ? null : String(s.sig).slice(0, 200);
    out.symbols.push({
      ord: num(s.ord, i), parent_ord: s.parent_ord == null ? null : num(s.parent_ord, null),
      name: String(s.name), qual: String(s.qual || s.name), kind: String(s.kind || 'symbol'), sig,
      sig_hash: String(s.sig_hash || hash8(sig || s.name)), body_hash: String(s.body_hash || hash8('')),
      start_line: num(s.start_line, 1), end_line: num(s.end_line, num(s.start_line, 1)),
    });
  });
  const refs = Array.isArray(res.xrefs) ? res.xrefs : (Array.isArray(res.refs) ? res.refs : []);
  for (const x of refs) {
    if (!x || !x.name) continue;
    out.xrefs.push({ line: num(x.line, 1), name: String(x.name), kind: String(x.kind || 'ref'), in_ord: x.in_ord == null ? null : num(x.in_ord, null) });
  }
  out.parse = res.parse === 'error' ? 'error' : (res.parse === 'idents-only' ? 'idents-only' : 'ok');
  return out;
}

// ---- repo and view rows ----------------------------------------------------------------------------------------

function upsertRepo(db, info, stack, now) {
  const commonDir = normPath(info.commonDir);
  const row = db.prepare('SELECT repo_id, key FROM repo WHERE common_dir = ?').get(commonDir);
  const mainPath = normPath(info.mainPath);
  if (row) {
    db.prepare(`UPDATE repo SET main_path=?, main_branch=?, origin=?, stack=?, excluded=?, exclude_reason=?, seen_at=? WHERE repo_id=?`)
      .run(mainPath, info.mainBranch || null, info.origin || null, JSON.stringify(stack), info.excluded ? 1 : 0, info.excludeReason || null, now, row.repo_id);
    return { repoId: Number(row.repo_id), key: row.key };
  }
  const taken = new Set(db.prepare('SELECT key FROM repo').all().map((r) => r.key));
  const key = repoKey(info.origin, mainPath, commonDir, taken);
  const r = db.prepare(`INSERT INTO repo(common_dir, key, main_path, main_branch, origin, stack, excluded, exclude_reason, seen_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(commonDir, key, mainPath, info.mainBranch || null, info.origin || null, JSON.stringify(stack),
    info.excluded ? 1 : 0, info.excludeReason || null, now);
  return { repoId: Number(r.lastInsertRowid), key };
}

/** main | worktree | clone. repoInfo only knows main and worktree; a main checkout whose origin matches an earlier repo is a clone. */
function viewKind(db, info, repoId) {
  if (info.kind === 'worktree') return 'worktree';
  const want = originKey(info.origin);
  if (!want) return 'main';
  for (const r of db.prepare('SELECT repo_id, origin FROM repo WHERE repo_id < ? AND origin IS NOT NULL ORDER BY repo_id').all(repoId)) {
    if (originKey(r.origin) === want) return 'clone';
  }
  return 'main';
}

// building: the view is made with state 'building', which every search and sweep ignores (they read live views), and is set live by the pass's last
// transaction: a pass that stops half way leaves a view nobody can see, not a half-filled one that answers as complete. A live view stays live.
function upsertView(db, repoId, root, kind, info, base, now, building = false) {
  const path = normPath(root);
  const row = db.prepare('SELECT view_id, state FROM view WHERE path = ?').get(path);
  // A view some job is building stays building whoever touches it: the pass that finishes it (last transaction of reindexViewLocked) makes it live.
  const state = (building && row?.state !== 'live') || row?.state === 'building' ? 'building' : 'live';
  if (row) {
    db.prepare('UPDATE view SET repo_id=?, kind=?, branch=?, head=?, base=?, synced_at=?, state=? WHERE view_id=?')
      .run(repoId, kind, info.branch || null, info.head || null, base || null, now, state, row.view_id);
    return Number(row.view_id);
  }
  return Number(db.prepare('INSERT INTO view(repo_id, path, kind, branch, head, base, synced_at, state) VALUES (?,?,?,?,?,?,?,?)')
    .run(repoId, path, kind, info.branch || null, info.head || null, base || null, now, state).lastInsertRowid);
}

// ---- content writes ---------------------------------------------------------------------------------------------

function readText(root, rel) {
  try { return readFileSync(`${root}/${rel}`, 'utf8'); } catch { return null; }
}

/** Remove a content row's symbols, xrefs and their FTS rows. */
function clearContentRows(db, contentId) {
  ftsDelete(db, 'symbol_fts', db.prepare('SELECT symbol_id FROM symbol WHERE content_id = ?').all(contentId).map((s) => s.symbol_id));
  db.prepare('DELETE FROM symbol WHERE content_id = ?').run(contentId);
  db.prepare('DELETE FROM xref WHERE content_id = ?').run(contentId);
  ftsDelete(db, 'content_fts', [contentId]);
}

const isRetryRow = (row, retry) => !!(retry && row && (row.parse === 'idents-only' || row.parse === 'error') && row.lang);

/**
 * Write one content row with its symbols, xrefs and FTS rows. Call inside the write transaction: the stored row is looked up
 * here, not before the batch, so a row another writer added or gc removed in between is handled (INSERT ... ON CONFLICT(oid)
 * DO NOTHING). Returns the content id; an existing row is rewritten only when it is a retry target.
 */
function writeContent(db, { oid, size, text, parsed, retry, reread = false, now }) {
  const row = db.prepare('SELECT content_id, parse, lang, parser FROM content WHERE oid = ?').get(oid);
  let contentId;
  if (row) {
    contentId = Number(row.content_id);
    // reread: a refill's second kind of target, a row parsed by an older query set. Checked here, inside the write, so a row another process
    // already rewrote (its parser now current) is left alone.
    if (!isRetryRow(row, retry) && !(reread && isStaleRow(row))) return contentId;
    clearContentRows(db, contentId);
    db.prepare('UPDATE content SET lang=?, size=?, parse=?, parser=?, indexed_at=? WHERE content_id=?')
      .run(parsed.lang, size, parsed.parse, parsed.parser, now, contentId);
  } else {
    const ins = db.prepare('INSERT INTO content(oid, lang, size, parse, parser, indexed_at) VALUES (?,?,?,?,?,?) ON CONFLICT(oid) DO NOTHING')
      .run(oid, parsed.lang, size, parsed.parse, parsed.parser, now);
    if (Number(ins.changes) === 0) return Number(db.prepare('SELECT content_id FROM content WHERE oid = ?').get(oid).content_id);
    contentId = Number(ins.lastInsertRowid);
  }
  db.prepare('INSERT INTO content_fts(rowid, idents) VALUES (?, ?)').run(contentId, tokenString(text));
  const insSym = db.prepare(`INSERT INTO symbol(content_id, ord, parent_ord, name_id, qual, kind, sig, sig_hash, body_hash, start_line, end_line)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const insFts = db.prepare('INSERT INTO symbol_fts(rowid, name, qual, sig) VALUES (?,?,?,?)');
  const seen = new Set();
  for (const s of parsed.symbols) {
    if (seen.has(s.ord)) continue;
    seen.add(s.ord);
    const nameId = internName(db, s.name);
    const sid = Number(insSym.run(contentId, s.ord, s.parent_ord, nameId, s.qual, s.kind, s.sig, s.sig_hash, s.body_hash, s.start_line, s.end_line).lastInsertRowid);
    insFts.run(sid, symbolFtsText(s.name), symbolFtsText(s.qual), s.sig ? tokenString(s.sig) : '');
  }
  const insX = db.prepare('INSERT OR IGNORE INTO xref(content_id, line, name_id, kind, in_ord) VALUES (?,?,?,?,?)');
  for (const x of parsed.xrefs) insX.run(contentId, x.line, internName(db, x.name), x.kind, x.in_ord);
  return contentId;
}

/** Parse outside any transaction (WASM, slow); returns the write job for one file. */
async function prepareFile(root, f, parser, { textOnly = false } = {}) {
  const text = readText(root, f.path);
  if (text === null) return { skip: 'unreadable' };
  // The OID came from the listing, minutes ago in a long build. A file edited since then would store its new text under the old OID
  // (and every view sharing that OID would serve it), so the file must still match the listing's mtime and size: else skip, stay dirty.
  let st = null;
  try { st = lstatSync(`${root}/${f.path}`); } catch { /* gone */ }
  if (!st || Math.floor(st.mtimeMs) !== f.mtimeMs || st.size !== f.size) return { skip: 'changed' };
  if (textOnly) return { text };
  const lang = languageOf(f.path, parser);
  let res = null;
  let failed = false;
  if (parser && lang) {
    try { res = await parser.parse({ path: f.path, text, lang }); } catch { failed = true; }
  }
  const parsed = normalizeParse(res, { lang, parserName: parser?.name || null });
  if (failed) parsed.parse = 'error';
  return { oid: f.oid, size: f.size, text, parsed };
}

/** Record that a view's token rows are current; once every live view that still exists on disk is, the store is current too. */
function markViewTokenized(db, viewId) {
  if (viewId != null) { setMeta(db, `tokenizer.view.${viewId}`, String(TOKENIZER_VERSION)); clearRetokFailure(db, viewId); }
  if (settleTokenizerMark(db)) _retokDone.delete(db);
}

/** Drop view_file rows (rows: { path, content_id }) and the content rows nothing else references, so no old-tokenizer token rows outlive them. */
function dropViewFiles(db, viewId, rows) {
  const del = db.prepare('DELETE FROM view_file WHERE view_id = ? AND path = ?');
  const ref = db.prepare('SELECT 1 FROM view_file WHERE content_id = ? LIMIT 1');
  for (const r of rows) {
    del.run(viewId, r.path);
    if (r.content_id != null && !ref.get(r.content_id)) { clearContentRows(db, r.content_id); db.prepare('DELETE FROM content WHERE content_id = ?').run(r.content_id); }
  }
}

/** Thrown by an opts.yieldLock hook to stop a pass between two batches (the lock could not be taken again, or the job's time ran out). Not a failure of the view. */
export class PassStopped extends Error {
  constructor(reason) { super(`pass stopped: ${reason}`); this.name = 'PassStopped'; this.reason = reason; }
}

// ---- reindex: a whole view --------------------------------------------------------------------------------------

/**
 * Reindex one work tree. opts: { parser, excludes (raw code_store_excludes text), userDirs, now, retry, anchors = true, onProgress, prepared, building }.
 * building: a view made by this pass is invisible (state 'building') until the pass's last transaction.
 * retry re-parses files stored as idents-only/error (a grammar arrived). Returns
 * { ok, reason?, repoKey, viewId, kind, files, added, changed, unchanged, deleted, skipped, errors, anchors, ms }.
 */
export async function reindexView(db, root, opts = {}) {
  return withWriteLock(db, async () => {
    try { return await reindexViewLocked(db, root, opts); } catch (e) {
      // A pass that throws is counted per view, so the sweep backs off (growing delay, capped at 6 h) instead of re-walking it every 10 minutes.
      if (!(e instanceof PassStopped)) { try { const v = db.prepare('SELECT view_id FROM view WHERE path = ?').get(normPath(root)); if (v) recordRetokFailure(db, v.view_id); } catch { /* best effort */ } }
      throw e;
    }
  }, { kind: 'view' });
}

/**
 * The slow, store-free part of a view pass: the repo's identity, its stack, the merge base and the file listing (git and file reads, no write).
 * A caller that takes the write lock itself (a new worktree's single-view job) runs this first and hands the result to reindexView as
 * opts.prepared, so the lock is held for the store writes only. Null when the repo is not in the store yet (the pass then lists under the lock,
 * since the repo's key, which the user excludes depend on, is not known before the repo row exists) or the folder is not a work tree.
 */
export function prepareViewListing(db, root, opts = {}) {
  const info = repoInfo(root);
  if (!info) return null;
  const row = db.prepare('SELECT key FROM repo WHERE common_dir = ?').get(normPath(info.commonDir));
  if (!row) return null;
  const userDirs = opts.userDirs || userExcludeDirs([row.key, basename(info.mainPath)], opts.excludes || '');
  const listing = listViewFiles(info.root, { userDirs });
  const stack = (() => { try { return detectStack(info.mainPath); } catch { return []; } })();
  const base = !listing.excluded && info.mainBranch ? mergeBase(info.root, info.mainBranch) : '';
  return { info, listing, stack, base, key: row.key };
}

/**
 * The files of a listing whose content the store does not hold yet, one per distinct oid (read only, no lock). A new worktree that is many commits
 * behind has hundreds of these; parsing them is what used to keep the write lock for seconds.
 */
export function filesMissingContent(db, files) {
  const has = db.prepare('SELECT 1 FROM content WHERE oid = ?');
  const seen = new Set();
  const out = [];
  for (const f of files) {
    if (seen.has(f.oid)) continue;
    seen.add(f.oid);
    if (!has.get(f.oid)) out.push(f);
  }
  return out;
}

/** Read and parse files (no lock, no write): the write jobs storePreparedContent takes. A file that changed since the listing, or cannot be read, is left out. */
export async function prepareContentJobs(root, files, parser) {
  const jobs = [];
  for (const f of files) {
    const j = await prepareFile(root, f, parser);
    if (!j.skip) jobs.push(j);
  }
  return jobs;
}

/**
 * The invisible view row a new worktree's job fills (state 'building': no search or sweep reads it), made in one short transaction. The caller holds
 * the write lock. Content stored with it (storePreparedContent, `view`) is referenced by its file rows at once, so neither gc nor an older version's gc
 * can take it away as unused while the job is still running. Null when the listing does not allow a view (excluded, not a work tree).
 */
export function startBuildingView(db, prepared, { now = Date.now() } = {}) {
  if (!prepared || prepared.listing.excluded) return null;
  return transaction(db, () => {
    const { repoId } = upsertRepo(db, prepared.info, prepared.stack, now);
    return upsertView(db, repoId, prepared.info.root, viewKind(db, prepared.info, repoId), prepared.info, prepared.base, now, true);
  });
}

/**
 * Store prepared content rows in ONE short transaction. The caller holds the write lock. With `view` ({ viewId, files }: the listing's files) each
 * stored row is also given its file rows in that view, so the rows are never unused; without it (the older form) a row nobody uses is removed by gc.
 */
export function storePreparedContent(db, jobs, { now = Date.now(), view = null } = {}) {
  if (!jobs.length) return 0;
  let done = _retokDone.get(db);
  if (!done) { done = new Set(); _retokDone.set(db, done); }
  const ids = transaction(db, () => {
    const out = jobs.map((j) => writeContent(db, { ...j, retry: false, now }));
    if (view) {
      const up = db.prepare(`INSERT INTO view_file(view_id, path, content_id, mtime_ms, size) VALUES (?,?,?,?,?)
        ON CONFLICT(view_id, path) DO UPDATE SET content_id=excluded.content_id, mtime_ms=excluded.mtime_ms, size=excluded.size`);
      const idOf = new Map(jobs.map((j, i) => [j.oid, out[i]]));
      for (const f of view.files) { const cid = idOf.get(f.oid); if (cid !== undefined) up.run(view.viewId, f.path, cid, f.mtimeMs, f.size); }
    }
    return out;
  });
  for (const id of ids) done.add(id); // written by the current tokenizer: no rebuild when the view pass reuses them
  return ids.length;
}

/**
 * True when the folder's own .git entry is gone (lstat says ENOENT), so the view of that folder is retired like a vanished one.
 * Any other lstat error (locked, no permission, a drive that is away) is no proof the repo is gone: false, the view stays.
 * `lstat` is a seam for tests.
 */
export function repoEntryGone(root, lstat = lstatSync) {
  try { lstat(`${root}/.git`); return false; } catch (e) { return e?.code === 'ENOENT'; }
}

async function reindexViewLocked(db, root, opts) {
  const t0 = Date.now();
  const now = opts.now ?? Date.now();
  const pre = opts.prepared && normPath(opts.prepared.info.root) === normPath(root) ? opts.prepared : null;
  const info = pre ? pre.info : repoInfo(root);
  if (!info) {
    // The folder's own .git entry is gone (ENOENT): its view is retired like a vanished one, so it cannot hold the tokenizer mark back.
    // Any other lstat or read error, or a .git file that cannot be parsed, is no proof the repo is gone: the view stays.
    if (repoEntryGone(root)) {
      transaction(db, () => {
        db.prepare('DELETE FROM view WHERE path = ?').run(normPath(root));
        settleTokenizerMark(db);
      });
    }
    return { ok: false, reason: 'not-a-repo' };
  }
  const stack = pre ? pre.stack : (() => { try { return detectStack(info.mainPath); } catch { return []; } })();
  const { repoId, key } = transaction(db, () => upsertRepo(db, info, stack, now));
  const listing = pre && pre.key === key ? pre.listing : listViewFiles(info.root, { userDirs: opts.userDirs || userExcludeDirs([key, basename(info.mainPath)], opts.excludes || '') });
  touchLock(db);
  if (listing.excluded) {
    transaction(db, () => {
      db.prepare('UPDATE repo SET excluded=1, exclude_reason=? WHERE repo_id=?').run(listing.excluded, repoId);
      const vrow = db.prepare('SELECT view_id FROM view WHERE repo_id=? AND path=?').get(repoId, normPath(info.root));
      if (vrow) {
        // The rows go, and so do the content rows nothing else holds, so no old-tokenizer token rows survive to be reused later.
        dropViewFiles(db, vrow.view_id, db.prepare('SELECT path, content_id FROM view_file WHERE view_id = ?').all(vrow.view_id));
        // Only a real exclusion marks the view current (nothing stale is left, so it must not hold the store back). 'not-a-repo' is what a
        // failed or timed-out git ls-files looks like: transient, so the view stays unmarked and the next pass rebuilds it.
        // A pass that re-tokenizes counts it as a failure for the per-view backoff, so a repo whose listing keeps failing is not re-listed every sweep.
        if (listing.excluded !== 'not-a-repo') markViewTokenized(db, vrow.view_id);
        else if (viewTokenizerStale(db, vrow.view_id)) recordRetokFailure(db, vrow.view_id);
      }
    });
    return { ok: false, reason: `excluded:${listing.excluded}`, repoKey: key };
  }
  const kind = viewKind(db, info, repoId);
  const base = pre ? pre.base : (info.mainBranch ? mergeBase(info.root, info.mainBranch) : '');
  const viewId = transaction(db, () => {
    db.prepare('UPDATE repo SET excluded=0, exclude_reason=NULL WHERE repo_id=?').run(repoId);
    return upsertView(db, repoId, info.root, kind, info, base, now, opts.building === true);
  });

  const stored = new Map();
  for (const r of db.prepare(`SELECT vf.path, vf.content_id, vf.mtime_ms, vf.size, c.oid, c.parse, c.lang
      FROM view_file vf JOIN content c ON c.content_id = vf.content_id WHERE vf.view_id = ?`).all(viewId)) stored.set(r.path, r);

  const stats = { files: listing.files.length, added: 0, changed: 0, unchanged: 0, deleted: 0, skipped: listing.skipped.length, errors: 0 };
  const retryable = (r) => opts.retry && (r.parse === 'idents-only' || r.parse === 'error') && !!r.lang && !!opts.parser;

  const retok = viewTokenizerStale(db, viewId); // token rows built by an older tokenizer: rebuild them in this pass
  const work = [];
  const keep = new Set();
  for (const f of listing.files) {
    keep.add(f.path);
    const prev = stored.get(f.path);
    if (prev && prev.oid === f.oid && !retryable(prev)) {
      stats.unchanged++;
      if (retok) work.push({ f, prev, retok: true });
      else if (prev.mtime_ms !== f.mtimeMs || prev.size !== f.size) work.push({ f, prev, touch: true });
      continue;
    }
    work.push({ f, prev });
  }
  const gone = [...stored.keys()].filter((p) => !keep.has(p));

  await applyWork(db, info.root, viewId, work, stats, opts, now, { retokPass: retok });
  if (gone.length) {
    transaction(db, () => {
      const del = db.prepare('DELETE FROM view_file WHERE view_id=? AND path=?');
      for (const p of gone) del.run(viewId, p);
    });
    stats.deleted = gone.length;
  }
  transaction(db, () => {
    setMeta(db, 'last_index_at', String(now));
    db.prepare("UPDATE view SET state = 'live' WHERE view_id = ? AND state = 'building'").run(viewId);
    if (retok) markViewTokenized(db, viewId); // a file the pass could not re-tokenize was dropped from the view (applyWork), so nothing stale is left
    clearRetokFailure(db, viewId);
  });

  let anchors = null;
  if (kind === 'main' && opts.anchors !== false) anchors = checkAnchors(db, { repoKey: key, now });
  return { ok: true, repoKey: key, viewId, kind, ...stats, anchors, ms: Date.now() - t0 };
}

const _retokDone = new WeakMap(); // db -> content ids whose token rows were rebuilt in this process

/** Replace a content row's token rows (and its symbols' FTS text) from the file text; symbols, xrefs and parse info stay. */
function rewriteTokens(db, contentId, text) {
  ftsDelete(db, 'content_fts', [contentId]);
  db.prepare('INSERT INTO content_fts(rowid, idents) VALUES (?, ?)').run(contentId, tokenString(text));
  const ins = db.prepare('INSERT INTO symbol_fts(rowid, name, qual, sig) VALUES (?,?,?,?)');
  for (const s of db.prepare('SELECT s.symbol_id, n.name, s.qual, s.sig FROM symbol s JOIN name n ON n.name_id = s.name_id WHERE s.content_id = ?').all(contentId)) {
    ftsDelete(db, 'symbol_fts', [s.symbol_id]);
    ins.run(s.symbol_id, symbolFtsText(s.name), symbolFtsText(s.qual), s.sig ? tokenString(s.sig) : '');
  }
}

/** Parse and write the changed files in batches; one short write transaction per batch. */
// retokPass: this is a re-tokenizing pass and the view is marked current afterwards, so every content row a file in the view references must be
// on the current tokenizer. That includes a row an added or changed file reuses from another view that is not rebuilt yet (rebuilt here, once per
// process), and a file the pass cannot write leaves the view instead of keeping the old row it pointed at.
async function applyWork(db, root, viewId, work, stats, opts, now, { retokPass = false } = {}) {
  const parser = opts.parser || null;
  const retry = !!(opts.retry && parser);
  const find = db.prepare('SELECT content_id, parse, lang FROM content WHERE oid = ?');
  const upView = db.prepare(`INSERT INTO view_file(view_id, path, content_id, mtime_ms, size) VALUES (?,?,?,?,?)
    ON CONFLICT(view_id, path) DO UPDATE SET content_id=excluded.content_id, mtime_ms=excluded.mtime_ms, size=excluded.size`);
  let done = _retokDone.get(db);
  if (!done) { done = new Set(); _retokDone.set(db, done); }
  // While the store mark is not set, a content row this write reuses may still be from the old tokenizer (another view's, not rebuilt yet), and
  // the view it joins may already be marked current: so any reused row not known to be rebuilt is rebuilt here, on every write path. A view that is
  // itself stale is skipped (its own whole-view pass rebuilds everything it uses).
  const rebuildReused = retokPass || (!settleTokenizerMark(db) && !viewTokenizerStale(db, viewId));
  const step = opts.batch > 0 ? opts.batch : BATCH;
  for (let i = 0; i < work.length; i += step) {
    const slice = work.slice(i, i + step);
    const prepared = [];
    const rebuilt = []; // ids rewritten in this batch: they join `done` only once the batch commits
    const drops = []; // retok files that could not be re-tokenized: dropped from the view, so no old-tokenizer rows stay trusted
    for (const w of slice) {
      if (w.retok && w.prev && !done.has(Number(w.prev.content_id))) {
        // Token rows from an older tokenizer: rebuild them from the file's text (parse results stay).
        const j = await prepareFile(root, w.f, null, { textOnly: true });
        if (j.skip) { stats.skipped++; stats.retokDropped = (stats.retokDropped || 0) + 1; drops.push({ path: w.f.path, content_id: Number(w.prev.content_id) }); continue; }
        prepared.push({ w, retokText: j.text });
        continue;
      }
      if (w.touch || w.retok) { prepared.push({ w }); continue; }
      const existing = find.get(w.f.oid); // only decides whether to parse; the write transaction looks the row up again
      const skipFile = (why) => {
        if (why === 'unreadable') stats.errors++; else stats.skipped++;
        if (retokPass && w.prev) { stats.retokDropped = (stats.retokDropped || 0) + 1; drops.push({ path: w.f.path, content_id: Number(w.prev.content_id) }); }
      };
      if (existing && !isRetryRow(existing, retry)) {
        if (rebuildReused && !done.has(Number(existing.content_id))) {
          const j = await prepareFile(root, w.f, null, { textOnly: true });
          if (j.skip) { skipFile(j.skip); continue; }
          prepared.push({ w, retokText: j.text });
        } else prepared.push({ w });
        continue;
      }
      const job = await prepareFile(root, w.f, parser);
      if (job.skip) { skipFile(job.skip); continue; }
      prepared.push({ w, job: { ...job, retry } });
    }
    transaction(db, () => {
      for (const p of prepared) {
        const { w } = p;
        if (p.retokText !== undefined) {
          const row = find.get(w.f.oid);
          if (!row) { stats.skipped++; stats.retokDropped = (stats.retokDropped || 0) + 1; drops.push({ path: w.f.path, content_id: null }); continue; }
          rewriteTokens(db, Number(row.content_id), p.retokText);
          rebuilt.push(Number(row.content_id));
        }
        if (w.touch || w.retok) {
          if (w.f.mtimeMs !== w.prev?.mtime_ms || w.f.size !== w.prev?.size) db.prepare('UPDATE view_file SET mtime_ms=?, size=? WHERE view_id=? AND path=?').run(w.f.mtimeMs, w.f.size, viewId, w.f.path);
          continue;
        }
        let contentId;
        if (p.job) {
          contentId = writeContent(db, { ...p.job, now });
          if (p.job.parsed.parse === 'error') stats.errors++;
        } else {
          const row = find.get(w.f.oid);
          if (!row) { // content row gone since the decision (gc): the file stays dirty for the next pass
            stats.skipped++;
            if (retokPass && w.prev) { stats.retokDropped = (stats.retokDropped || 0) + 1; drops.push({ path: w.f.path, content_id: Number(w.prev.content_id) }); }
            continue;
          }
          contentId = Number(row.content_id);
        }
        upView.run(viewId, w.f.path, contentId, w.f.mtimeMs, w.f.size);
        if (w.prev) stats.changed++; else stats.added++;
      }
      if (drops.length) dropViewFiles(db, viewId, drops);
    });
    for (const id of rebuilt) done.add(id); // the transaction committed; a rolled-back batch never reaches here
    touchLock(db);
    if (typeof opts.onProgress === 'function') { try { opts.onProgress({ done: Math.min(i + step, work.length), total: work.length }); } catch { /* ignore */ } }
    // A caller that holds the lock in slices (a new worktree's job) lets go of it here, between two batches, and may stop the pass (PassStopped).
    if (typeof opts.yieldLock === 'function') await opts.yieldLock();
  }
}

// ---- reindex: a list of paths -----------------------------------------------------------------------------------

/**
 * Reindex only the given repo-relative paths of a view (post-edit dirty list, catch-up diff). A path that no longer
 * exists, is ignored, excluded or binary loses its view_file row. A view never indexed yet gets a full reindexView.
 * Returns the same shape as reindexView.
 */
export async function reindexPaths(db, root, paths, opts = {}) {
  return withWriteLock(db, () => reindexPathsLocked(db, root, paths, opts), { kind: 'paths' });
}

async function reindexPathsLocked(db, root, paths, opts) {
  const t0 = Date.now();
  const now = opts.now ?? Date.now();
  const info = repoInfo(root);
  if (!info) return { ok: false, reason: 'not-a-repo' };
  const viewRow = db.prepare(`SELECT v.view_id, v.repo_id, v.kind, r.key FROM view v JOIN repo r ON r.repo_id = v.repo_id WHERE v.path = ? AND v.state = 'live'`).get(normPath(info.root));
  // A view still being built is not this pass's to write: the job that is building it finishes it (a full pass here would flip it live, half filled, under one long hold).
  if (!viewRow && db.prepare("SELECT 1 FROM view WHERE path = ? AND state = 'building'").get(normPath(info.root))) return { ok: false, reason: 'view-building' };
  if (!viewRow) return reindexView(db, root, opts);
  const viewId = Number(viewRow.view_id);
  const rels = [...new Set([].concat(paths || []).map((p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];
  const userDirs = opts.userDirs || userExcludeDirs([viewRow.key, basename(info.mainPath)], opts.excludes || '');

  // Which of the paths git would list (tracked, or untracked and not ignored).
  const listed = new Set();
  for (let i = 0; i < rels.length; i += 200) {
    const out = git(info.root, ['--literal-pathspecs', 'ls-files', '-z', '-c', '-o', '--exclude-standard', '--', ...rels.slice(i, i + 200)]);
    for (const p of (out || '').split('\0')) if (p) listed.add(p);
  }
  const stats = { files: 0, added: 0, changed: 0, unchanged: 0, deleted: 0, skipped: 0, errors: 0 };
  const candidates = [];
  const drop = [];
  for (const rel of rels) {
    let st = null;
    try { st = lstatSync(`${info.root}/${rel}`); } catch { /* gone */ }
    const ok = st && st.isFile() && listed.has(rel) && !pathExclusion(rel, userDirs) && st.size <= MAX_FILE_BYTES && !looksBinary(`${info.root}/${rel}`);
    if (!ok) { drop.push(rel); continue; }
    candidates.push({ path: rel, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
  }
  const hashed = new Map();
  if (candidates.length) {
    const out = git(info.root, ['hash-object', '--stdin-paths'], { input: `${candidates.map((c) => c.path).join('\n')}\n` });
    const oids = out === null ? [] : out.split(/\r?\n/).filter(Boolean);
    if (oids.length === candidates.length) candidates.forEach((c, i) => hashed.set(c.path, oids[i]));
  }
  const stored = new Map();
  const sel = db.prepare(`SELECT vf.path, vf.content_id, c.oid, c.parse, c.lang FROM view_file vf JOIN content c ON c.content_id = vf.content_id
    WHERE vf.view_id = ? AND vf.path = ?`);
  for (const rel of rels) { const r = sel.get(viewId, rel); if (r) stored.set(rel, r); }

  const work = [];
  for (const c of candidates) {
    const oid = hashed.get(c.path) || hashFile(info.root, c.path);
    if (!oid) { stats.skipped++; continue; }
    const f = { ...c, oid };
    stats.files++;
    const prev = stored.get(c.path);
    if (prev && prev.oid === oid) { stats.unchanged++; continue; }
    work.push({ f, prev });
  }
  await applyWork(db, info.root, viewId, work, stats, opts, now);
  const toDelete = drop.filter((p) => stored.has(p));
  if (toDelete.length) {
    transaction(db, () => { const del = db.prepare('DELETE FROM view_file WHERE view_id=? AND path=?'); for (const p of toDelete) del.run(viewId, p); });
    stats.deleted = toDelete.length;
  }
  transaction(db, () => {
    db.prepare('UPDATE view SET synced_at=? WHERE view_id=?').run(now, viewId);
  });
  let anchors = null;
  if (viewRow.kind === 'main' && opts.anchors !== false) anchors = checkAnchors(db, { repoKey: viewRow.key, paths: rels, now });
  return { ok: true, repoKey: viewRow.key, viewId, kind: viewRow.kind, ...stats, anchors, ms: Date.now() - t0 };
}

/**
 * Reindex every work tree of every repo found under `searchRoots` (discoverRepos, then git worktree list), one at a time.
 * Returns the per-view results. opts as reindexView, plus roots-level onView(result).
 */
export async function reindexRoots(db, searchRoots, opts = {}) {
  return withWriteLock(db, () => reindexRootsLocked(db, searchRoots, opts), { kind: 'build' });
}

/**
 * Order discovered repos so the ones the operator listed (opts.firstProjects: folder-name prefixes, case-insensitive, as
 * code_index_projects reads) come first, each group keeping its discovery order. A repo matches by its own folder name or by the
 * folder name of its main work tree (the first `git worktree list` entry).
 */
export function listedFirst(repos, firstProjects) {
  const wanted = [].concat(firstProjects || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (!wanted.length) return repos;
  const hit = (p) => { const n = basename(p).toLowerCase(); return wanted.some((w) => n.startsWith(w)); };
  const listed = [], rest = [];
  for (const r of repos) {
    let main = r;
    try { const v = listViews(r); if (v.length) main = v[0].path; } catch { /* use the folder itself */ }
    (hit(r) || hit(main) ? listed : rest).push(r);
  }
  return [...listed, ...rest];
}

async function reindexRootsLocked(db, searchRoots, opts) {
  const results = [];
  const seen = new Set();
  for (const repo of listedFirst(discoverRepos(searchRoots), opts.firstProjects)) {
    const views = listViews(repo);
    const roots = views.length ? views.filter((v) => !v.prunable).map((v) => v.path) : [repo];
    for (const r of roots) {
      const k = normPath(r);
      if (seen.has(k)) continue;
      seen.add(k);
      let res;
      try { res = await reindexView(db, r, opts); } catch (e) { res = { ok: false, reason: `error:${String(e?.message || e).slice(0, 120)}` }; }
      res.root = r;
      results.push(res);
      touchLock(db); // heartbeat per view: a long run over unchanged views writes no batch
      if (typeof opts.onView === 'function') { try { opts.onView(res); } catch { /* ignore */ } }
    }
  }
  return results;
}

/** Delete content rows no view references (symbols, xrefs and FTS rows with them). Returns the number removed. */
export function gcOrphanContent(db) {
  return withWriteLock(db, () => transaction(db, () => {
    // a 'building' view is one a pass began and never finished (the process died): after a day it goes, with its file rows
    db.prepare("DELETE FROM view WHERE state = 'building' AND COALESCE(synced_at, 0) < ?").run(Date.now() - 86400000);
    const orphans = db.prepare('SELECT content_id FROM content WHERE content_id NOT IN (SELECT content_id FROM view_file)').all();
    const del = db.prepare('DELETE FROM content WHERE content_id = ?');
    for (const o of orphans) { clearContentRows(db, o.content_id); del.run(o.content_id); }
    return orphans.length;
  }), { kind: 'gc' });
}

// ---- anchor staleness (plan 1.9) ---------------------------------------------------------------------------------

const lastSegment = (qual) => String(qual).split(/::|\.|#|\//).filter(Boolean).pop() || String(qual);

/** A moved file: the newest `R` line in recent history whose old path is `path`; '' when none. */
function renameMap(viewRoot) {
  const map = new Map();
  const out = git(viewRoot, ['log', '-M', '--diff-filter=R', '--name-status', '--format=', '-n', String(RENAME_LOG_LIMIT)]);
  if (!out) return map;
  for (const line of out.split(/\r?\n/)) {
    const m = /^R\d*\t([^\t]+)\t([^\t]+)$/.exec(line);
    if (m && !map.has(m[1])) map.set(m[1], m[2]); // newest first: the first line for an old path wins
  }
  return map;
}

/**
 * Re-check anchors against the index. Sets status to fresh | changed | stale | moved | missing (path-only anchors stay
 * path-only while the file exists) and resolved_path. Nothing is deleted. opts: { repoKey, paths, now }.
 * Returns { checked, fresh, changed, stale, moved, missing, pathOnly }.
 */
export function checkAnchors(db, opts = {}) {
  return withWriteLock(db, () => checkAnchorsLocked(db, opts), { kind: 'anchors' });
}

function checkAnchorsLocked(db, { repoKey: onlyKey, paths, now = Date.now() } = {}) {
  const tally = { checked: 0, fresh: 0, changed: 0, stale: 0, moved: 0, missing: 0, pathOnly: 0 };
  let rows = onlyKey
    ? db.prepare('SELECT * FROM anchor WHERE repo_key = ?').all(onlyKey)
    : db.prepare('SELECT * FROM anchor WHERE repo_key IS NOT NULL').all();
  if (paths && paths.length) {
    const set = new Set(paths.map((p) => String(p).replace(/\\/g, '/')));
    rows = rows.filter((r) => set.has(r.path) || (r.resolved_path && set.has(r.resolved_path)));
  }
  if (!rows.length) return tally;

  const views = new Map(); // repo_key -> { viewId, root } | null
  const viewFor = (key) => {
    if (views.has(key)) return views.get(key);
    const v = db.prepare(`SELECT v.view_id, v.path FROM view v JOIN repo r ON r.repo_id = v.repo_id
      WHERE r.key = ? AND v.state = 'live' ORDER BY (v.kind = 'main') DESC, v.view_id LIMIT 1`).get(key);
    const res = v ? { viewId: Number(v.view_id), root: v.path } : null;
    views.set(key, res);
    return res;
  };
  const fileAt = db.prepare('SELECT content_id FROM view_file WHERE view_id = ? AND path = ?');
  const symAt = db.prepare('SELECT sig_hash, body_hash FROM symbol WHERE content_id = ? AND qual = ?');
  const symElsewhere = db.prepare(`SELECT vf.path AS path, s.sig_hash AS sig_hash, s.body_hash AS body_hash FROM symbol s
    JOIN view_file vf ON vf.content_id = s.content_id WHERE vf.view_id = ? AND s.qual = ? ORDER BY vf.path`);
  const sigMatch = db.prepare(`SELECT vf.path AS path FROM symbol s JOIN name n ON n.name_id = s.name_id
    JOIN view_file vf ON vf.content_id = s.content_id WHERE vf.view_id = ? AND n.name = ? AND s.sig_hash = ? ORDER BY vf.path LIMIT 1`);
  const upd = db.prepare(`UPDATE anchor SET status=?, resolved_path=?, checked_at=? WHERE memory=? AND origin=? AND idx=?`);

  // One git log per view, run before the write transaction (a missing anchor file is the only thing that needs it).
  const renames = new Map(); // view root -> Map(old path -> new path)
  for (const a of rows) {
    const view = viewFor(a.repo_key);
    if (!view || !a.path || renames.has(view.root) || fileAt.get(view.viewId, a.path)) continue;
    renames.set(view.root, renameMap(view.root));
  }
  const renamedTo = (root, path) => renames.get(root)?.get(path) || '';

  transaction(db, () => {
    for (const a of rows) {
      const view = viewFor(a.repo_key);
      if (!view) continue;
      let status;
      let resolved = a.path;
      const file = a.path ? fileAt.get(view.viewId, a.path) : null;
      if (!a.symbol) {
        if (file) status = 'path-only';
        else {
          const to = a.path ? renamedTo(view.root, a.path) : '';
          if (to && fileAt.get(view.viewId, to)) { status = 'moved'; resolved = to; } else status = 'missing';
        }
      } else {
        let hit = null;
        if (file) {
          const syms = symAt.all(file.content_id, a.symbol);
          hit = syms.find((s) => !a.sig_hash || s.sig_hash === a.sig_hash) || syms[0] || null;
        }
        if (hit) {
          if (a.sig_hash && hit.sig_hash !== a.sig_hash) status = 'stale';
          else if (a.body_hash && hit.body_hash !== a.body_hash) status = 'changed';
          else status = 'fresh';
        } else {
          const else1 = symElsewhere.all(view.viewId, a.symbol).find((s) => s.path !== a.path);
          if (else1) { status = 'moved'; resolved = else1.path; }
          else {
            const sm = a.sig_hash ? sigMatch.get(view.viewId, lastSegment(a.symbol), a.sig_hash) : null;
            if (sm && sm.path !== a.path) { status = 'moved'; resolved = sm.path; }
            else {
              const to = !file && a.path ? renamedTo(view.root, a.path) : '';
              if (to && fileAt.get(view.viewId, to) && symAt.get(fileAt.get(view.viewId, to).content_id, a.symbol)) { status = 'moved'; resolved = to; }
              else status = 'missing';
            }
          }
        }
      }
      upd.run(status, resolved, now, a.memory, a.origin, a.idx);
      tally.checked++;
      if (status === 'path-only') tally.pathOnly++; else tally[status]++;
    }
  });
  return tally;
}

// ---- refill: symbols for files stored without them ----------------------------------------------------------------
// A file stored as identifiers only (parse 'idents-only' or 'error', with a language in the grammar table) gets its symbols once the
// runtime and that language's grammar are installed. The work is per CONTENT row (one git blob), not per view: a blob shared by 1,000
// worktrees is parsed once. The file text is read from any live view that still holds that exact file (same mtime and size as indexed).
// A row is stamped content.parser = 'tried:<grammar pkg>@<version>' ONLY for a reason that lies in the file itself (too large, a parse error in it),
// and then left alone until that grammar's pinned version changes. Anything else leaves the row waiting: a parser that does not load, a failed runtime,
// a file that changed or is gone since it was indexed, and a time limit passed (a loaded machine hits it too: only the REFILL_TIMEOUT_SLICES-th
// separate slice that hits it again marks the file; the count is kept in the row as 'timeout:<n>:<grammar pkg>@<version>').


// 25 rows: one write of 200 held the store lock up to 7 s on a real store (about 10 ms of FTS and symbol writes per file), longer than a grep waits for it.
export const REFILL_BATCH = 25;
// 25 files are not always a short write: a file may carry up to 4000 symbols and 20000 references. A batch is closed by the work in it too (symbols plus
// references), so a batch of big files does not hold the store lock longer than other writers wait (3 s). A single large file may go alone.
export const REFILL_WORK_CAP = 3000;
// A file that runs into the time limit is marked only at this many separate slices (a loaded machine hits the limit too).
export const REFILL_TIMEOUT_SLICES = 3;
const TRIED = 'tried:';
const TIMEOUT = 'timeout:';

/** Marker stamped on a row that could not be parsed with the pinned grammar of `lang`. */
export function triedMarker(lang) {
  const cfg = pins();
  if (cfg) for (const g of Object.values(cfg.grammars)) if (g.languages[lang]) return `${TRIED}${g.package}@${g.version}`;
  return `${TRIED}${lang}`;
}

const pinTag = (lang) => triedMarker(lang).slice(TRIED.length);
/** Marker of a row whose file ran into the time limit in `n` separate slices (not yet marked tried). Ends with the grammar's pinned version, like the tried marker. */
export function timeoutMarker(lang, n) { return `${TIMEOUT}${n}:${pinTag(lang)}`; }
function strikesOf(row) {
  const p = row.parser;
  if (typeof p !== 'string' || !p.startsWith(TIMEOUT) || !p.endsWith(`:${pinTag(row.lang)}`)) return 0;
  const n = Number(p.slice(TIMEOUT.length).split(':')[0]);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Why a parse gave no symbols, so a caller can tell a fault of the FILE from a fault of the machine. res is what the parser returned.
 *   null           the parse is fine
 *   'file'         the file itself (too large, a parse error in it): the same file fails the same way next time
 *   'timeout'      the time limit passed: a busy machine does that too, so it says little about the file
 *   'environment'  the runtime or the grammar is missing or does not load (parse.mjs reasons runtime-*, grammar-*): every file of the language fails
 * A parser that gives no reason (a test parser, an older one) counts as 'file': that is what the stamp always meant.
 */
export function failureCause(res) {
  if (res && typeof res === 'object' && res.parse === 'ok') return null;
  const reason = String((res && res.reason) || '');
  if (reason === 'timeout') return 'timeout';
  if (/^(runtime-|grammar-|unsupported-language)/.test(reason)) return 'environment';
  return 'file';
}

const WITHOUT = "parse IN ('idents-only','error') AND lang IS NOT NULL";

// Re-read: a language with its own query revision (grammars.mjs LANGUAGE_QUERY_REV) has its stored rows read again when its queries change. A row
// that parsed fine ('ok') with a lower `+qN` at the end of content.parser (or that carries the time-limit marker of an earlier re-read) is a target
// of this same refill, in the same small batches. No other language's row is a target. A row with a NEWER revision than ours is left alone, so two
// versions of the plugin never take rows back from each other. The state is the row itself: its parser changes in the transaction that rewrites it,
// so a killed job loses nothing and the next one carries on from what the rows say.
const STORED_PARSER = /^web-tree-sitter@.*\+q(\d+)$/;
// A row parsed while the language's extra query failed to compile ends `+qN!<plugin version>` (parse.mjs): it is read again under another plugin version only.
const BROKEN_PARSER = /^web-tree-sitter@.*\+q(\d+)!(.+)$/;
// A row whose re-read failed (the file itself, or the time limit three times) keeps its old symbols and calls and is named `kept:qN:<grammar>`, N = the
// revision it was tried for: it is not tried again for N, and a later revision reads it again.
const KEPT = 'kept:q';

/** Name of a row whose re-read for the current revision of `lang` failed; the row keeps what it had. */
export function keptMarker(lang) { return `${KEPT}${queryRevOf(lang)}:${pinTag(lang)}`; }

/** True for a row an older query set of its language parsed. */
export function isStaleRow(row) {
  if (!row || row.parse !== 'ok' || !Object.hasOwn(LANGUAGE_QUERY_REV, row.lang)) return false;
  const p = String(row.parser || '');
  const rev = queryRevOf(row.lang);
  if (p.startsWith(TIMEOUT)) return true;
  if (p.startsWith(KEPT)) return Number(p.slice(KEPT.length).split(':')[0]) < rev;
  let m = STORED_PARSER.exec(p);
  if (m) return Number(m[1]) < rev;
  m = BROKEN_PARSER.exec(p);
  return !!m && (Number(m[1]) < rev || m[2] !== pluginVersion());
}

/** The same rows as an SQL condition (null for a language with no revision of its own). */
function staleSql(lang) {
  if (!Object.hasOwn(LANGUAGE_QUERY_REV, lang)) return null;
  const rev = queryRevOf(lang);
  const any = ["parser LIKE 'timeout:%'", `(parser LIKE 'web-tree-sitter@%+q${rev}!%' AND parser NOT LIKE '%!${pluginVersion()}')`];
  for (let r = 1; r < rev; r++) any.push(`parser LIKE 'web-tree-sitter@%+q${r}'`, `parser LIKE 'web-tree-sitter@%+q${r}!%'`, `parser LIKE '${KEPT}${r}:%'`);
  return `(parse = 'ok' AND (${any.join(' OR ')}))`;
}

// Languages the refill works. .vue is listed ready by grammarStatus only with the TypeScript grammar too, but a plain JavaScript .vue file parses with
// the JavaScript grammar alone, so the refill takes .vue files then as well (a lang="ts" block waits, as an environment fault, until TypeScript is there).
export const workLanguages = (st) => (st.languages.includes('javascript') && !st.languages.includes('vue') ? [...st.languages, 'vue'] : [...st.languages]);

/**
 * How much symbol work is left. languages: the languages the parser can use now (grammar and runtime installed).
 * Returns { pending: n, waiting: n, tried: n, byLanguage: {lang: n}, waitingLanguages: [lang], reread: n }:
 * pending = rows without symbols a refill can take now, waiting = rows of languages whose grammar is not installed, tried = rows given up on,
 * reread = rows that have symbols from an older query set (see isStaleRow); a refill takes those too, so its work is pending + reread.
 * Every count is of rows some live folder holds: without one no refill can read the row, and counting it would start a worker at every sweep
 * for nothing (and put "N file(s) to go" into answers about files nobody has any more). The row is counted again once a folder holds it
 * (view_file_content makes the lookup one index probe per row).
 * opts.repoIds: count only rows a live folder of one of these repositories holds (a search asks about the repository it searched).
 * opts.reread: false leaves `reread` at 0 and skips its scans (they are the costly part; only the refill worker needs the number).
 */
export function refillCounts(db, languages = [], { repoIds = null, reread = true } = {}) {
  const ready = new Set(languages);
  const out = { pending: 0, waiting: 0, tried: 0, byLanguage: {}, waitingLanguages: [], reread: 0 };
  const held = heldByLive(repoIds);
  const langs = db.prepare(`SELECT lang, COUNT(*) AS n FROM content WHERE ${WITHOUT} AND ${held} GROUP BY lang`).all();
  const tried = db.prepare(`SELECT COUNT(*) AS n FROM content WHERE ${WITHOUT} AND lang = ? AND parser = ? AND ${held}`);
  for (const { lang, n } of langs) {
    if (!ready.has(lang)) { out.waiting += Number(n); out.waitingLanguages.push(lang); continue; }
    const t = Number(tried.get(lang, triedMarker(lang)).n);
    out.tried += t;
    if (Number(n) - t > 0) { out.pending += Number(n) - t; out.byLanguage[lang] = Number(n) - t; }
  }
  // The status line and the search note do not use `reread`: they ask for { reread: false } and skip the scans of the whole store it takes.
  for (const lang of reread ? ready : []) {
    const cond = staleSql(lang);
    if (cond) out.reread += Number(db.prepare(`SELECT COUNT(*) AS n FROM content WHERE lang = ? AND ${cond} AND ${held}`).get(lang).n);
  }
  return out;
}

/** SQL condition on a content row: some live view (of one of repoIds when given) holds a file with it. */
function heldByLive(repoIds = null) {
  const ids = Array.isArray(repoIds) ? repoIds.map(Number).filter(Number.isInteger) : null;
  return `EXISTS (SELECT 1 FROM view_file vf JOIN view v ON v.view_id = vf.view_id WHERE vf.content_id = content.content_id AND v.state = 'live'${ids ? ` AND v.repo_id IN (${ids.length ? ids.join(',') : 'NULL'})` : ''})`;
}

/** The rows a refill picks for one language after content id `after`: no symbols yet (or read again), not tried, held by a live folder (of repoIds when given). */
function refillRows(db, lang, after, limit, { repoIds = null, reread = true } = {}) {
  const stale = reread ? staleSql(lang) : null;
  return db.prepare(`SELECT content_id, oid, lang, size, parser, parse FROM content WHERE lang = ? AND content_id > ?
    AND ((${WITHOUT} AND COALESCE(parser, '') <> ?)${stale ? ` OR ${stale}` : ''}) AND ${heldByLive(repoIds)} ORDER BY content_id LIMIT ?`)
    .all(lang, after, triedMarker(lang), limit);
}

/**
 * How many rows without symbols the refill would find no readable file for (it leaves them waiting, as `none`), among those it would take for
 * `languages`; read-again targets are left out. Same selection as refillPrepare, checked with one lstat per place and no file read, so it is cheap
 * and synchronous. repoIds narrows it to rows a live folder of those repositories holds; a row no folder can read is unreadable for all of them.
 */
export function refillUnreadable(db, languages = [], { repoIds = null } = {}) {
  const places = db.prepare(`SELECT v.path AS root, vf.path, vf.mtime_ms, vf.size FROM view_file vf JOIN view v ON v.view_id = vf.view_id
    WHERE vf.content_id = ? AND v.state = 'live' ORDER BY (v.kind = 'main') DESC, v.view_id LIMIT 6`);
  let n = 0;
  for (const lang of languages) {
    let after = 0;
    for (;;) {
      const rows = refillRows(db, lang, after, 500, { repoIds, reread: false });
      if (!rows.length) break;
      for (const c of rows) {
        after = c.content_id;
        let readable = false;
        for (const p of places.all(c.content_id)) {
          try { const st = lstatSync(`${p.root}/${p.path}`); if (st.isFile() && Math.floor(st.mtimeMs) === p.mtime_ms && st.size === p.size) { readable = true; break; } } catch { /* next place */ }
        }
        if (!readable) n++;
      }
    }
  }
  return n;
}

/**
 * First half of a batch, no store lock needed: pick up to `limit` rows, read each file and parse it (the slow part, WASM). Returns
 * { picked, jobs, blocked, cursors }; hand the jobs to refillWrite. A content row is keyed by its blob id, so the text read here cannot go stale.
 * opts: { parser, languages, limit, workCap, cursors }.
 * cursors (a Map, language -> last content id visited) is kept by the caller across the batches of one slice: a row that was visited and left waiting
 * (its file changed or is gone, its time limit passed, its language blocked) is not met again in the same slice, so a slice always ends.
 * Each job has a kind: 'ok' (write the symbols), 'tried' (the file itself cannot be parsed: stamp it), 'timeout' (count one more slice), and 'none' or
 * 'blocked' (nothing is written, the row stays waiting). blocked = { language: reason } for a language whose parser does not load: its remaining rows
 * of this batch are not parsed, and the caller drops the language for the rest of the slice.
 * The batch stops early when the work in it (symbols plus references) would pass workCap; the first file of a batch is always taken.
 */
export async function refillPrepare(db, opts = {}) {
  const { parser, languages = [], limit = REFILL_BATCH, workCap = REFILL_WORK_CAP, cursors = new Map() } = opts;
  const out = { picked: 0, jobs: [], blocked: {}, cursors };
  if (!parser || !languages.length) return out;
  const rows = [];
  for (const lang of languages) {
    if (rows.length >= limit) break;
    rows.push(...refillRows(db, lang, cursors.get(lang) ?? 0, limit - rows.length));
  }
  const places = db.prepare(`SELECT v.path AS root, vf.path, vf.mtime_ms, vf.size FROM view_file vf JOIN view v ON v.view_id = vf.view_id
    WHERE vf.content_id = ? AND v.state = 'live' ORDER BY (v.kind = 'main') DESC, v.view_id LIMIT 6`);
  let work = 0;
  for (const c of rows) {
    let job;
    if (out.blocked[c.lang]) job = { c, kind: 'blocked' };
    else {
      let text = null;
      let path = '';
      for (const p of places.all(c.content_id)) {
        try {
          const st = lstatSync(`${p.root}/${p.path}`);
          if (!st.isFile() || Math.floor(st.mtimeMs) !== p.mtime_ms || st.size !== p.size) continue;
          text = readFileSync(`${p.root}/${p.path}`, 'utf8');
          path = p.path;
          break;
        } catch { /* try the next view */ }
      }
      // No live view holds this exact file any more (changed since it was indexed, moved on, deleted, drive away): the row WAITS. Nothing is
      // stamped, because nothing is wrong with the file. A view refresh that meets the file again gives the row a place, and this slice moves on.
      if (text === null) job = { c, kind: 'none' };
      else {
        let res = null;
        let threw = null;
        try { res = await parser.parse({ path, text, lang: c.lang }); } catch (e) { threw = String((e && e.message) || e).slice(0, 140); }
        const parsed = normalizeParse(res, { lang: c.lang, parserName: parser.name || null });
        const cause = threw ? 'environment' : parsed.parse === 'ok' ? null : failureCause(res);
        if (threw) out.blocked[c.lang] = `the parser failed: ${threw}`;
        else if (cause === 'environment') out.blocked[c.lang] = String(res.reason || 'the parser did not load').slice(0, 160);
        job = { c, text, parsed, kind: cause === null ? 'ok' : cause === 'environment' ? 'blocked' : cause === 'timeout' ? 'timeout' : 'tried' };
        if (job.kind === 'timeout') job.strikes = strikesOf(c) + 1;
        const w = job.kind === 'ok' ? parsed.symbols.length + parsed.xrefs.length : 0;
        if (work > 0 && work + w > workCap) break; // would make the write too long: this file opens the next batch (not visited here)
        work += w;
      }
    }
    out.picked++;
    out.jobs.push(job);
    cursors.set(c.lang, c.content_id);
    if (work >= workCap) break;
  }
  return out;
}

/** True when a prepared batch has anything to write (so the store lock is worth taking): 'none' and 'blocked' rows only wait. */
export function refillNeedsWrite(jobs) { return jobs.some((j) => j.kind === 'ok' || j.kind === 'tried' || j.kind === 'timeout'); }

/**
 * Second half: write the prepared results in ONE transaction. The caller holds the store lock for this call only; it is short
 * (inserts, no parsing). Returns { filled, failed, retry, symbols }: failed = rows stamped tried (the file itself), retry = rows that hit the time limit
 * and wait for another slice.
 */
export function refillWrite(db, jobs, { now = Date.now() } = {}) {
  const out = { filled: 0, failed: 0, retry: 0, symbols: 0 };
  transaction(db, () => {
    const mark = db.prepare('UPDATE content SET parser = ? WHERE content_id = ?');
    for (const j of jobs) {
      if (j.kind === 'ok') {
        writeContent(db, { oid: j.c.oid, size: j.c.size, text: j.text, parsed: j.parsed, retry: true, reread: true, now });
        out.filled++;
        out.symbols += j.parsed.symbols.length;
      } else if (j.kind === 'tried' || (j.kind === 'timeout' && j.strikes >= REFILL_TIMEOUT_SLICES)) {
        // A row that already has symbols (a re-read target) keeps them and its calls; it is only named so this revision does not try it again.
        mark.run(j.c.parse === 'ok' ? keptMarker(j.c.lang) : triedMarker(j.c.lang), j.c.content_id); out.failed++;
      } else if (j.kind === 'timeout') {
        mark.run(timeoutMarker(j.c.lang, j.strikes), j.c.content_id); out.retry++;
      }
    }
  });
  return out;
}

/** Both halves in a row (tests, simple callers). The caller holds the store lock for the whole call. Returns { picked, filled, failed, retry, symbols }. */
export async function refillBatch(db, opts = {}) {
  const p = await refillPrepare(db, opts);
  const w = refillNeedsWrite(p.jobs) ? refillWrite(db, p.jobs, { now: opts.now }) : { filled: 0, failed: 0, retry: 0, symbols: 0 };
  return { picked: p.picked, ...w };
}
