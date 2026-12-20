// Code index query layer (ADR 0011, plan 1.6): symbol lookup, refs, full text over content tokens, file names,
// memory anchors and transcripts, scoped by view / repo / stack / path / language.
//
// READ ONLY. openSearchDb opens code.db with readOnly (never migrates, 50 ms busy timeout) and attaches
// transcripts.db as schema `tr` when it exists. Nothing here writes; callers that hold a writable handle may
// pass it, but every statement is a SELECT.
//
//   openSearchDb(opts)                  -> DatabaseSync (readOnly; `tr` attached when present)
//   search(db, query, opts)             -> result object (structured; JSON-serializable)
//   formatSearch(result, {budgetTokens})-> {text, shown, has_more, cursor}
//   outline(db, file, opts)             -> {ok, view, path, symbols[]} for `code-index.mjs outline`
//   resolveScope(db, scope, opts)       -> {views, current, note}
//
// Hits (result.hits) carry `type`: def | refs | text | file | memory | transcript. See each builder for fields.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openCodeDb } from './db.mjs';
import { ftsMatchQuery, queryTokens, tokenBag, splitIdentifier } from './tokens.mjs';
import { normPath, EXCLUDED_EXTS } from './repos.mjs';
import { checkoutRootOf, viewNeed, mainViewOf, MAIN_COPY_NOTE } from './new-views.mjs';
import { stackMatches } from './stack.mjs';
import { anchorsForPath } from './anchors.mjs';
import { recogniseNames, isExactFileName, MAX_PLAIN } from './names.mjs';
import { symbolsState } from './symbols-state.mjs';
import { searchEntries, parseSinceArg, sessionPrefixError } from './transcripts.mjs';

export const KINDS = ['def', 'refs', 'text', 'file', 'transcript', 'memory', 'any'];
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;
export const DEFAULT_BUDGET_TOKENS = 1500;
export const CHARS_PER_TOKEN = 2.4;
const MAX_CANDIDATES = 400; // index rows pulled per query before collapse
const MAX_RESULTS = 200; // hits kept for paging
const MAX_AMBIGUOUS = 5;
const SNIPPET_CHARS = 200;
const SIG_CHARS = 160;
const SHOWN_SIG_CHARS = 100; // signature length in the text reply (the --json field keeps SIG_CHARS)
const SHOWN_SNIPPET_CHARS = 120; // snippet length in the text reply
const MORE_DEFS = 6; // other definitions of an ambiguous name that the "more:" line lists
const MORE_TESTS = 3; // test files with a match that it lists
const MORE_DOCS = 2; // doc files with a match that it lists
const MORE_KEPT = 8; // places of each kind kept in the result, so the line can skip those the reply already shows
const REFS_TEXT_FALLBACK = 8; // text lines shown when a one-name --kind refs search found no reference and the text search answers instead
const NAME_TEXT_LINES = 4; // text lines of the names found in a sentence kept in an "any" search (definitions and files are all kept)
const NAME_AMBIGUOUS = 3; // candidates listed for an ambiguous name found in a sentence (the cursor lists the rest)
const NAME_SIG_CHARS = 70; // signature length in that list
const TEXT_AFTER_NAMES = 3; // text lines of the whole sentence kept in a several-word search (one-line matches included)
const ONE_LINE_CHECK = 20; // best-ranked files of the whole sentence read to look for one line holding every word
const WEAK_SHOWN = 3; // candidates kept when only plain words of a several-word search matched
const WEAK_SNIPPET_CHARS = 60; // snippet length of such a candidate
const EXACT_FILES = 3; // files called like a one-word query that go first
const CREATORS_CHECKED = 40; // text hits read to find the line that declares a one-word query
const CREATORS_SHOWN = 2; // declaring files that go first
const GREP_VIEWS = 3; // folders searched at most by the git grep that finds a declaring line behind many text hits
const GREP_MS = 1500; // time limit of that git grep, all folders together
const GREP_BYTES = 4 << 20; // output read from one such git grep
export const NEXT_STEP = 'search for one name (function, class, file or exact string)';

// ---------- open ----------

/** Read-only handle with transcripts attached when the store exists. Throws when code.db is missing or old (callers fail open). */
const _trOld = new WeakSet(); // read-only handles opened without a transcripts store because it is an older schema, not because it is missing

export function openSearchDb(opts = {}) {
  const base = { readOnly: true, path: opts.path, busyTimeoutMs: opts.busyTimeoutMs };
  if (opts.transcripts === false) return openCodeDb(base);
  try {
    return openCodeDb({ ...base, attachTranscripts: true, transcriptsPath: opts.transcriptsPath });
  } catch (e) {
    // no transcripts store yet, or one a writer has not migrated yet: code search still works
    if (/transcripts/.test(String(e && e.message))) {
      const db = openCodeDb(base);
      if (/schema too old/.test(String(e.message))) _trOld.add(db);
      return db;
    }
    throw e;
  }
}

function hasTranscripts(db) {
  try { return db.prepare('PRAGMA database_list').all().some((r) => r.name === 'tr'); } catch { return false; }
}

// ---------- scope ----------

const slash = (p) => String(p).replace(/\\/g, '/');

function allViews(db) {
  return db.prepare(
    `SELECT v.view_id, v.repo_id, v.path, v.kind, v.branch, v.head, v.synced_at, r.key AS repo_key, r.main_path, r.stack
       FROM view v JOIN repo r ON r.repo_id = v.repo_id
      WHERE v.state = 'live' AND r.excluded = 0 ORDER BY v.view_id`).all();
}

function viewContaining(views, cwd) {
  if (!cwd) return null;
  const c = normPath(cwd);
  let best = null;
  for (const v of views) {
    const p = normPath(v.path);
    if ((c === p || c.startsWith(p + '/')) && (!best || p.length > normPath(best.path).length)) best = v;
  }
  return best;
}

/**
 * The view that answers for cwd: the view of the folder's own checkout, else (the checkout is a new worktree with no view yet) the main
 * checkout's copy. { view, borrowed } where borrowed is true for the fallback: an answer from it is the main checkout's, not this folder's,
 * and says so. A folder inside an indexed view but in another checkout (a worktree below the main checkout) is borrowed too; a folder
 * with no view and no indexed repository is simply outside every view.
 */
export function currentView(db, views, cwd) {
  let view = viewContaining(views, cwd);
  const own = cwd ? checkoutRootOf(cwd) : null;
  if (!own || (view && normPath(own) === normPath(view.path))) return { view, borrowed: false };
  const need = viewNeed(db, own);
  if (need.state === 'has-view') return { view, borrowed: false };
  if (need.state === 'needs-view') {
    const main = mainViewOf(db, need.repo.repo_id);
    if (main) return { view: main, borrowed: true };
  }
  return { view, borrowed: !!view };
}

/**
 * scope: 'here' (default) | 'repo:<key>' | 'stack:<label>' | 'all'. opts.cwd locates the current view.
 * `all`, `repo:` and `stack:` take each repo's main view plus the current view. `here` outside every
 * indexed view widens to `all` and says so in `note`.
 */
export function resolveScope(db, scope = 'here', opts = {}) {
  const views = allViews(db);
  const cv = currentView(db, views, opts.cwd);
  const borrowed = cv.borrowed;
  // The borrowed main view is a separate row object from the one in `views`: take the listed one so the same view is never chosen twice.
  const current = cv.view ? (views.find((v) => v.view_id === cv.view.view_id) || cv.view) : cv.view;
  const mains = (list) => list.filter((v) => v.kind === 'main');
  let chosen;
  let note = null;
  const s = String(scope || 'here');
  if (s === 'here') {
    if (current) chosen = [current];
    else { chosen = mains(views); note = 'not inside an indexed view; searched all repos'; }
  } else if (s.startsWith('repo:')) {
    let key = s.slice(5);
    if (!views.some((v) => v.repo_key === key)) {
      // Not a full key: take the short name (the part after the owner) when exactly one repository has it; two owners with it stay unmatched.
      const short = key.toLowerCase();
      const owners = [...new Set(views.map((v) => v.repo_key))].filter((k) => k.toLowerCase() === short || k.toLowerCase().endsWith('/' + short));
      if (owners.length === 1) key = owners[0];
    }
    const inRepo = views.filter((v) => v.repo_key === key);
    chosen = mains(inRepo);
    if (!chosen.length) chosen = inRepo;
    if (current && current.repo_key === key && !chosen.includes(current)) chosen.push(current);
    if (!inRepo.length) note = `no indexed repo named ${key}`;
  } else if (s.startsWith('stack:')) {
    const label = s.slice(6);
    chosen = mains(views).filter((v) => stackMatches(v.stack, label));
    if (current && stackMatches(current.stack, label) && !chosen.includes(current)) chosen.push(current);
    if (!chosen.length) note = `no indexed repo with stack ${label}`;
  } else if (s === 'all') {
    chosen = mains(views);
    if (current && !chosen.includes(current)) chosen.push(current);
  } else {
    chosen = [];
    note = `unknown scope ${s}`;
  }
  return { views: chosen, current, note, borrowed: borrowed && !!current && chosen.includes(current) };
}

function snapshotOf(views) {
  const h = createHash('sha1');
  for (const v of views) h.update(`${v.view_id}:${v.head || ''}:${v.synced_at || 0};`);
  return h.digest('hex').slice(0, 12);
}

function freshness(view, opts) {
  if (!view.synced_at) return 'stale(not synced)';
  if (typeof opts.currentHead === 'function') {
    let h = null;
    try { h = opts.currentHead(view); } catch { /* unknown head: trust the index */ }
    if (h && view.head && h !== view.head) return 'stale(head moved)';
  }
  return 'fresh';
}

function indexHeader(scope, opts) {
  const views = scope.views;
  if (!views.length) return 'index: none';
  if (scope.borrowed) {
    if (views.length === 1) return `index: ${views[0].repo_key}@${views[0].branch || 'detached'} ${MAIN_COPY_NOTE}`;
    return `index: ${new Set(views.map((v) => v.repo_key)).size} repos, ${views.length} views; this folder is answered ${MAIN_COPY_NOTE}`;
  }
  if (views.length === 1) {
    const v = views[0];
    return `index: ${v.repo_key}@${v.branch || 'detached'} ${freshness(v, opts)}`;
  }
  const repos = new Set(views.map((v) => v.repo_key));
  const stale = views.filter((v) => freshness(v, opts) !== 'fresh').length;
  return `index: ${repos.size} repos, ${views.length} views ${stale ? `stale(${stale})` : 'fresh'}`;
}

// ---------- shared pieces ----------

const likeEsc = (s) => String(s).replace(/[\\%_]/g, (c) => '\\' + c);

/** A name with every separator and case dropped, to compare spellings: foo-bar, foo_bar and FooBar are the same. */
const flat = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');

function words(query) {
  return String(query).split(/\s+/).filter(Boolean);
}

function pathFilter(opts, current) {
  let p = opts.path ? slash(opts.path).replace(/^\.\//, '') : '';
  if (p && /^([A-Za-z]:)?\//.test(p) && current) {
    const root = slash(current.path).replace(/\/+$/, '');
    if (p.toLowerCase().startsWith(root.toLowerCase() + '/')) p = p.slice(root.length + 1);
  }
  return p ? { sql: " AND vf.path LIKE ? ESCAPE '\\'", arg: likeEsc(p) + '%' } : { sql: '', arg: null };
}

/** True when some indexed file of the views searched lies under the path filter (the language filter is not applied). */
function anyFileUnder(db, ctx) {
  try {
    return !!db.prepare(`SELECT 1 FROM view_file vf WHERE vf.view_id IN (${ctx.viewIds.map(() => '?').join(',')})${ctx.pf.sql} LIMIT 1`).get(...ctx.viewIds, ctx.pf.arg);
  } catch { return true; } // cannot tell: keep the plain answer
}

/** Collapse view_file rows of one content into per-(repo, path) groups; pick the view to show. */
function collapsePlacements(rows, viewsById, current) {
  const groups = new Map();
  for (const r of rows) {
    const v = viewsById.get(r.view_id);
    if (!v) continue;
    const key = `${v.repo_id}\u0000${r.path}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { repo_id: v.repo_id, path: r.path, rows: [] }));
    g.rows.push({ v, r });
  }
  const out = [];
  for (const g of groups.values()) {
    const pick = g.rows.find((x) => current && x.v.view_id === current.view_id)
      || g.rows.find((x) => x.v.kind === 'main') || g.rows[0];
    out.push({ view: pick.v, path: g.path, vf: pick.r, alsoIn: g.rows.length - 1 });
  }
  return out;
}

function placementStmt(db, viewIds, pf, langed) {
  const ph = viewIds.map(() => '?').join(',');
  return db.prepare(
    `SELECT vf.view_id, vf.path, vf.mtime_ms, vf.size FROM view_file vf
      ${langed ? 'JOIN content c ON c.content_id = vf.content_id' : ''}
      WHERE vf.content_id = ? AND vf.view_id IN (${ph})${pf.sql}${langed ? ' AND c.lang = ?' : ''}`);
}

/**
 * A filter on a candidate query's content column: the content has a file in one of the searched views, under the path filter and
 * language. It sits inside the candidate query, before its LIMIT, so a search of one view is not starved by better-ranked
 * candidates that live only in other views. Returns { sql, args }.
 */
function viewFilter(ctx, contentCol) {
  const langed = !!ctx.lang;
  const sql = ` AND EXISTS (SELECT 1 FROM view_file vf ${langed ? 'JOIN content c ON c.content_id = vf.content_id ' : ''}WHERE vf.content_id = ${contentCol} AND vf.view_id IN (${ctx.viewIds.map(() => '?').join(',')})${ctx.pf.sql}${langed ? ' AND c.lang = ?' : ''})`;
  return { sql, args: [...ctx.viewIds, ...(ctx.pf.arg !== null ? [ctx.pf.arg] : []), ...(langed ? [ctx.lang] : [])] };
}

function placementsOf(stmt, contentId, viewIds, pf, lang) {
  const args = [contentId, ...viewIds];
  if (pf.arg !== null) args.push(pf.arg);
  if (lang) args.push(lang);
  return stmt.all(...args);
}

const hitBase = (view, path, alsoIn, vf) => ({
  repo: view.repo_key, view: view.path, branch: view.branch || null, viewKind: view.kind,
  path, alsoIn: alsoIn || 0, _vf: vf || null, _repoId: view.repo_id,
});

function memberOf(views) {
  return new Map(views.map((v) => [v.view_id, v]));
}

function inCurrentRepo(hit, current) {
  return current && hit.repo === current.repo_key ? 0 : 1;
}

// ---------- definitions ----------

function symbolMatch(query) {
  // qualified names (Foo.bar, Foo::bar, a/b#c) become one word per segment: qual is indexed per identifier
  const ws = String(query).split(/[\s.:/#]+/).filter(Boolean);
  const parts = [];
  ws.forEach((w, i) => {
    let expr = ftsMatchQuery(w);
    if (!expr) return;
    const sp = splitIdentifier(w);
    const whole = sp.join('');
    if (i === ws.length - 1 && whole.length >= 3) expr += ` OR "${whole.replace(/"/g, '""')}"*`;
    parts.push(`(${expr})`);
  });
  return parts.length ? `{name qual} : (${parts.join(' AND ')})` : '';
}

function symbolTier(row, query) {
  const q = String(query).trim();
  if (row.name === q || row.qual === q) return 0;
  const qt = queryTokens(q)[0];
  if (qt && (queryTokens(row.name)[0] === qt || queryTokens(row.qual)[0] === qt)) return 1;
  const lq = q.toLowerCase();
  const lqual = row.qual.toLowerCase();
  if (lqual.endsWith('.' + lq) || lqual.endsWith('::' + lq)) return 2;
  if (row.name.toLowerCase().startsWith(lq)) return 3;
  return 4;
}

function findDefs(db, query, ctx) {
  const match = symbolMatch(query);
  if (!match || !ctx.viewIds.length) return [];
  const vfd = viewFilter(ctx, 's.content_id');
  const cands = db.prepare(
    `SELECT s.symbol_id, s.content_id, s.qual, s.kind, s.sig, s.start_line, s.end_line, n.name,
            bm25(symbol_fts, 10, 3, 1) AS rank
       FROM symbol_fts JOIN symbol s ON s.symbol_id = symbol_fts.rowid JOIN name n ON n.name_id = s.name_id
      WHERE symbol_fts MATCH ?${vfd.sql} ORDER BY rank LIMIT ?`).all(match, ...vfd.args, MAX_CANDIDATES);
  const stmt = placementStmt(db, ctx.viewIds, ctx.pf, !!ctx.lang);
  const out = [];
  for (const c of cands) {
    const places = collapsePlacements(placementsOf(stmt, c.content_id, ctx.viewIds, ctx.pf, ctx.lang), ctx.byId, ctx.current);
    for (const p of places) {
      out.push({
        type: 'def', name: c.name, qual: c.qual, kind: c.kind, sig: c.sig ? String(c.sig).slice(0, SIG_CHARS) : null,
        start: c.start_line, end: c.end_line, ...hitBase(p.view, p.path, p.alsoIn, p.vf),
        tier: symbolTier(c, query), score: c.rank, _content: c.content_id,
      });
    }
  }
  out.sort((a, b) => a.tier - b.tier || inCurrentRepo(a, ctx.current) - inCurrentRepo(b, ctx.current)
    || a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path) || a.start - b.start);
  return out;
}

function ambiguityOf(defs) {
  if (!defs.length) return null;
  const top = defs[0].tier;
  if (top > 1) return null;
  const same = defs.filter((d) => d.tier === top);
  const spots = new Set(same.map((d) => `${d.repo}\u0000${d.path}\u0000${d.start}`));
  if (spots.size < 2) return null;
  return {
    name: same[0].name, count: spots.size,
    candidates: same.slice(0, MAX_AMBIGUOUS).map((d) => ({ repo: d.repo, path: d.path, line: d.start, qual: d.qual, kind: d.kind, sig: d.sig })),
  };
}

// ---------- refs ----------

function findRefs(db, query, ctx) {
  const name = String(query).trim().split(/\s+/)[0];
  if (!name || !ctx.viewIds.length) return [];
  let ids = db.prepare('SELECT name_id FROM name WHERE name = ?').all(name);
  if (!ids.length) ids = db.prepare('SELECT name_id FROM name WHERE name = ? COLLATE NOCASE').all(name);
  if (!ids.length) return [];
  const idList = ids.map((r) => r.name_id);
  const vfr = viewFilter(ctx, 'x.content_id');
  const rows = db.prepare(
    `SELECT x.content_id, x.line, x.kind, x.in_ord FROM xref x WHERE x.name_id IN (${idList.map(() => '?').join(',')})${vfr.sql}
      ORDER BY x.content_id, x.line LIMIT ?`).all(...idList, ...vfr.args, MAX_CANDIDATES * 5);
  const byContent = new Map();
  for (const r of rows) {
    if (!byContent.has(r.content_id)) byContent.set(r.content_id, []);
    byContent.get(r.content_id).push(r);
  }
  const stmt = placementStmt(db, ctx.viewIds, ctx.pf, !!ctx.lang);
  const encl = db.prepare('SELECT qual FROM symbol WHERE content_id = ? AND ord = ?');
  const out = [];
  for (const [cid, refs] of byContent) {
    const places = collapsePlacements(placementsOf(stmt, cid, ctx.viewIds, ctx.pf, ctx.lang), ctx.byId, ctx.current);
    for (const p of places) {
      out.push({
        type: 'refs', name, resolved: false, count: refs.length, ...hitBase(p.view, p.path, p.alsoIn, p.vf),
        lines: refs.slice(0, 12).map((r) => ({
          line: r.line, kind: r.kind, in: r.in_ord == null ? null : (encl.get(cid, r.in_ord)?.qual ?? null),
        })),
        score: -refs.length, _content: cid,
      });
    }
  }
  out.sort((a, b) => inCurrentRepo(a, ctx.current) - inCurrentRepo(b, ctx.current)
    || a.score - b.score || a.path.localeCompare(b.path));
  return out;
}

// ---------- full text ----------

function findText(db, query, ctx) {
  const toks = [];
  for (const w of words(query)) { const t = queryTokens(w)[0]; if (t && !toks.includes(t)) toks.push(t); }
  if (!toks.length || !ctx.viewIds.length) return { hits: [], tokens: toks };
  const match = toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
  const vft = viewFilter(ctx, 'content_fts.rowid');
  const cands = db.prepare(
    `SELECT rowid AS content_id, bm25(content_fts) AS rank FROM content_fts WHERE content_fts MATCH ?${vft.sql} ORDER BY rank LIMIT ?`)
    .all(match, ...vft.args, MAX_CANDIDATES);
  const stmt = placementStmt(db, ctx.viewIds, ctx.pf, !!ctx.lang);
  const out = [];
  for (const c of cands) {
    const places = collapsePlacements(placementsOf(stmt, c.content_id, ctx.viewIds, ctx.pf, ctx.lang), ctx.byId, ctx.current);
    for (const p of places) {
      out.push({ type: 'text', ...hitBase(p.view, p.path, p.alsoIn, p.vf), line: null, snippet: null, score: c.rank, _content: c.content_id });
    }
  }
  out.sort((a, b) => inCurrentRepo(a, ctx.current) - inCurrentRepo(b, ctx.current)
    || a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return { hits: out, tokens: toks };
}

/** First line of the working file that carries the query tokens; null when the file changed since indexing. */
function snippetFromFile(hit, toks, onlyWhole = false) {
  const vf = hit._vf;
  if (!vf || !toks.length) return null;
  const file = join(hit.view, hit.path);
  try {
    const st = statSync(file);
    if (vf.size != null && st.size !== vf.size) return null;
    if (vf.mtime_ms != null && Math.floor(st.mtimeMs) !== Number(vf.mtime_ms)) return null;
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    let any = null;
    for (let i = 0; i < lines.length; i++) {
      if (onlyWhole && !toks.every((t) => flat(lines[i]).includes(t))) continue; // cheap string test first: most lines stop here
      const bag = new Set(tokenBag(lines[i]));
      const n = toks.filter((t) => bag.has(t)).length;
      if (n === toks.length) return { line: i + 1, text: lines[i].trim().slice(0, SNIPPET_CHARS), whole: true };
      if (n && !any) any = { line: i + 1, text: lines[i].trim().slice(0, SNIPPET_CHARS) };
    }
    return any;
  } catch { return null; }
}

/** Of the best-ranked text hits, those whose file holds every word of the query on ONE line (at most TEXT_AFTER_NAMES). */
function oneLineHits(hits, toks) {
  const out = [];
  if (toks.length < 2) return out;
  for (const h of hits.filter((x) => x.type === 'text').slice(0, ONE_LINE_CHECK)) {
    if (snippetFromFile(h, toks, true)?.whole) out.push(h);
    if (out.length >= TEXT_AFTER_NAMES) break;
  }
  return out;
}

// ---------- file names ----------

function findFiles(db, query, ctx) {
  const q = slash(query).trim().toLowerCase();
  const ws = q.split(/\s+/).filter(Boolean);
  if (!ws.length || !ctx.viewIds.length) return [];
  const ph = ctx.viewIds.map(() => '?').join(',');
  const like = ws.map(() => " AND lower(vf.path) LIKE ? ESCAPE '\\'").join('');
  const rows = db.prepare(
    `SELECT vf.view_id, vf.path, vf.content_id FROM view_file vf
      ${ctx.lang ? 'JOIN content c ON c.content_id = vf.content_id' : ''}
      WHERE vf.view_id IN (${ph})${ctx.pf.sql}${like}${ctx.lang ? ' AND c.lang = ?' : ''} LIMIT ?`)
    .all(...ctx.viewIds, ...(ctx.pf.arg !== null ? [ctx.pf.arg] : []), ...ws.map((w) => '%' + likeEsc(w) + '%'),
      ...(ctx.lang ? [ctx.lang] : []), MAX_CANDIDATES * 5);
  const groups = new Map();
  for (const r of rows) {
    const v = ctx.byId.get(r.view_id);
    const key = `${v.repo_id}\u0000${r.path}\u0000${r.content_id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ v, r });
  }
  const out = [];
  for (const g of groups.values()) {
    const pick = g.find((x) => ctx.current && x.v.view_id === ctx.current.view_id) || g.find((x) => x.v.kind === 'main') || g[0];
    const path = pick.r.path;
    const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
    const tier = base === q ? 0 : base.startsWith(q) ? 1 : base.includes(q) ? 2 : 3;
    out.push({ type: 'file', ...hitBase(pick.v, path, g.length - 1, null), tier, score: tier, _content: g[0].r.content_id });
  }
  out.sort((a, b) => a.tier - b.tier || inCurrentRepo(a, ctx.current) - inCurrentRepo(b, ctx.current)
    || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return out;
}

// ---------- one name: the file called like it, and the line that declares it ----------

/** Files named exactly like a one-word query: as typed, then in another spelling (`-`, `_`, case), then with a leading number (0062_x.sql). */
function namedFiles(db, q, ctx) {
  if (/[\/\s]/.test(q) || flat(q).length < 3 || !ctx.viewIds.length) return [];
  const parts = splitIdentifier(q.replace(/\.[A-Za-z0-9]+$/, '')).filter(Boolean);
  if (!parts.length) return [];
  const lq = q.toLowerCase(); const fq = flat(q);
  const out = [];
  for (const h of findFiles(db, parts.join(' '), ctx)) {
    const base = h.path.slice(h.path.lastIndexOf('/') + 1).toLowerCase();
    const stem = base.replace(/\.[a-z0-9]+$/, '');
    const first = base.replace(/\..*$/, '');
    const isTest = /\.(test|spec|stories|d)\./.test(base);
    let t = -1; // 0 as typed, 1 another spelling, 2 with a leading number, 3 a test, spec or story file of that name
    if (base === lq || stem === lq) t = 0;
    else if (!isTest && (flat(stem) === fq || flat(first) === fq)) t = 1;
    else if (!isTest && /^\d+[-_.]/.test(first) && flat(first.replace(/^\d+[-_.]/, '')) === fq) t = 2;
    else if (isTest && flat(first) === fq) t = 3;
    if (t >= 0) out.push({ ...h, tier: t });
  }
  const own = out.some((h) => h.tier < 3) ? out.filter((h) => h.tier < 3) : out; // a test file only when no other file has the name
  return own.sort((a, b) => a.tier - b.tier || inCurrentRepo(a, ctx.current) - inCurrentRepo(b, ctx.current) || a.path.length - b.path.length || a.path.localeCompare(b.path));
}

/** A line that creates the (last part of the) name: CREATE [OR REPLACE] TABLE|VIEW|FUNCTION... [IF NOT EXISTS] [schema.]name. */
function sqlCreateRe(q) {
  const n = q.split('.').pop().replace(/[$]/g, '\\$&');
  return new RegExp(`^\\s*create\\s+(?:or\\s+replace\\s+)?(?:\\w+\\s+){0,3}?(?:table|view|function|procedure|trigger|type|index|policy|sequence|role|schema)\\s+(?:concurrently\\s+)?(?:if\\s+not\\s+exists\\s+)?(?:["\\w]+\\.)?"?${n}"?(?![\\w$])`, 'i');
}

// Source files whose constants, macros and types the parser does not record as definitions.
const DECL_FILES = /\.(?:[cm]?[jt]sx?|vue|py|go|rs|java|kt|cs|c|cc|cpp|h|hpp|sh|ps1)$/i;

/** Of the first text hits in files matching `fileRe`, those with a line that passes `lineOk`; each gets that line as its snippet. */
function declaringHits(hits, fileRe, lineOk, stopAt = Infinity) {
  const out = [];
  for (const h of hits.filter((x) => fileRe.test(x.path)).slice(0, CREATORS_CHECKED)) {
    try {
      const lines = readFileSync(join(h.view, h.path), 'utf8').split(/\r?\n/);
      const i = lines.findIndex(lineOk);
      if (i >= 0) { h._line = { line: i + 1, text: lines[i].trim().slice(0, SNIPPET_CHARS) }; out.push(h); }
      if (out.length >= stopAt) break;
    } catch { /* the file is gone */ }
  }
  return out;
}

/** SQL has no parser, so a table or function is found by its CREATE line: of the text hits in .sql files, the newest migrations that create the name. */
function sqlCreators(hits, q) {
  if (!/^[A-Za-z_][\w$]*(\.[A-Za-z_][\w$]*)?$/.test(q)) return [];
  const re = sqlCreateRe(q);
  return declaringHits(hits, /\.sql$/i, (l) => re.test(l)).sort((a, b) => b.path.localeCompare(a.path)).slice(0, CREATORS_SHOWN);
}

/** The line that declares `q` (a constant, a macro, a type), as a case-sensitive test; null when `q` is not a plain name. */
function declarationRe(q) {
  if (!/^[A-Za-z_$][\w$]*$/.test(q)) return null;
  const n = q.replace(/[$]/g, '\\$&');
  const modifiers = '(?:(?:export|default|declare|public|private|protected|static|inline|constexpr|extern|readonly|pub|final)\\s+)*';
  const keywords = 'const|constexpr|let|var|val|static|type|enum|struct|class|interface|function|namespace';
  return new RegExp(`^\\s*(?:#\\s*define\\s+${n}\\b|${modifiers}(?:${keywords})\\s+(?:[\\w:<>*&,]+\\s+){0,3}?[*&]?${n}\\s*(?:[=:({<\\[;]|$))`);
}

/** The line that declares a name the parser records no definition for (a constant, a macro, a type), in the first text hits of code files. */
function declaredIn(hits, q) {
  const re = declarationRe(q);
  if (!re) return [];
  return declaringHits(hits, DECL_FILES, (l) => l.includes(q) && re.test(l), CREATORS_SHOWN);
}

/**
 * The same, for a name behind more text hits than declaredIn reads (the text search ignores case, so `LIMIT` sits behind every `limit`): one
 * `git grep` of the name, case-sensitive, in the code files of each folder searched. Only files the index holds for that folder, under the
 * path and language filter, count. Never a shell, never throws: git missing, failing or late gives [] (the reply as without it).
 */
function declaredByGrep(db, q, ctx) {
  const re = declarationRe(q);
  if (!re || !ctx.views.length || ctx.views.length > GREP_VIEWS) return [];
  const globs = ['c', 'cc', 'cpp', 'cs', 'go', 'h', 'hpp', 'java', 'js', 'jsx', 'kt', 'mjs', 'cjs', 'mts', 'cts', 'ps1', 'py', 'rs', 'sh', 'ts', 'tsx', 'vue'].map((e) => `*.${e}`);
  const t0 = Date.now();
  const stmt = db.prepare(`SELECT vf.content_id, vf.path, vf.mtime_ms, vf.size FROM view_file vf${ctx.lang ? ' JOIN content c ON c.content_id = vf.content_id' : ''}
    WHERE vf.view_id = ? AND vf.path = ?${ctx.pf.sql}${ctx.lang ? ' AND c.lang = ?' : ''}`);
  const out = [];
  for (const v of ctx.views) {
    const left = GREP_MS - (Date.now() - t0);
    if (left <= 0) break;
    let g;
    try {
      g = spawnSync(ctx.git[0], [...ctx.git.slice(1), '-C', v.path, '-c', 'core.quotepath=false', 'grep', '-n', '-I', '-F', ...(q.includes('$') ? [] : ['-w']), '--untracked', '-e', q, '--', ...globs],
        { encoding: 'utf8', windowsHide: true, timeout: left, maxBuffer: GREP_BYTES, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    } catch { return []; }
    if (g.error || (g.status !== 0 && g.status !== 1)) continue;
    const seen = new Set();
    for (const l of String(g.stdout || '').split('\n')) {
      const m = /^(.*?):(\d+):(.*)$/.exec(l.replace(/\r$/, ''));
      if (!m || seen.has(m[1]) || !m[3].includes(q) || !re.test(m[3])) continue;
      let vf;
      try { vf = stmt.get(v.view_id, m[1], ...(ctx.pf.arg !== null ? [ctx.pf.arg] : []), ...(ctx.lang ? [ctx.lang] : [])); } catch { continue; }
      if (!vf) continue; // a file the index does not hold, or outside the path filter
      seen.add(m[1]);
      out.push({ type: 'text', ...hitBase(v, m[1], 0, vf), line: null, snippet: null, score: 0, _content: vf.content_id, _line: { line: Number(m[2]), text: m[3].trim().slice(0, SNIPPET_CHARS) } });
    }
  }
  return out.sort((a, b) => inCurrentRepo(a, ctx.current) - inCurrentRepo(b, ctx.current) || a.path.length - b.path.length || a.path.localeCompare(b.path)).slice(0, CREATORS_SHOWN);
}

const hitKey = (h) => `${h.repo}\u0000${h.path}`;

/**
 * A one-word search in kind any: put first what the name is most likely to mean, then the rest as found.
 * Order: the definitions spelled exactly like it, the file that declares it (SQL CREATE, const, #define, type), the files called like it.
 * Returns null when there is nothing to move.
 */
function oneNameFirst(db, q, ctx, defs, all) {
  const exact = defs.filter((d) => d.tier === 0);
  const text = all.filter((h) => h.type === 'text');
  // With an exact definition the declaring line adds nothing; without one the first text hits are where it is.
  const declaring = exact.length ? [] : sqlCreators(text, q);
  if (!exact.length && !declaring.length) declaring.push(...declaredIn(text, q));
  // The 40 hits read held no declaring line and more hits follow: look for it in the files themselves (the text ranking may bury it).
  if (!exact.length && !declaring.length && text.filter((h) => DECL_FILES.test(h.path)).length > CREATORS_CHECKED) declaring.push(...declaredByGrep(db, q, ctx));
  const textAt = new Map(text.map((h) => [hitKey(h), h]));
  const taken = new Set([...exact, ...declaring].map(hitKey));
  // A file already among the text hits keeps its snippet.
  const named = namedFiles(db, q, ctx).filter((h) => !taken.has(hitKey(h))).slice(0, EXACT_FILES).map((h) => textAt.get(hitKey(h)) || h);
  if (!declaring.length && !named.length) return null;
  const moved = new Set([...declaring, ...named].map(hitKey));
  const rest = all.filter((h) => (h.type === 'def' ? h.tier !== 0 : !moved.has(hitKey(h))));
  const out = [...exact, ...declaring, ...named, ...rest];
  return out;
}

/** Only plain English words of a several-word search matched something, which is rarely the answer: keep WEAK_SHOWN candidates from both searches. */
function weakCandidates(nf, all, toks) {
  const lead = oneLineHits(all, toks);
  const whole = all.filter((h) => (h.type === 'text' || h.type === 'file') && !lead.includes(h)).slice(0, WEAK_SHOWN - 1);
  const listed = new Set();
  return [...lead, nf.all[0], ...whole, ...nf.all.slice(1)].filter((h) => {
    if (h.type !== 'def' && listed.has(hitKey(h))) return false; // a file once; several definitions in one file all count
    listed.add(hitKey(h));
    return true;
  }).slice(0, WEAK_SHOWN);
}

// File extensions beyond the archive and media ones the indexer skips: a name ending in one is a file name, not a member of something.
const SOURCE_EXTS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'json', 'jsonc', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'md', 'mdx', 'txt', 'csv', 'xml', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'vue', 'svelte', 'py', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts',
  'swift', 'cs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm', 'sql', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd', 'lua', 'pl', 'r',
  'dart', 'scala', 'ex', 'exs', 'erl', 'hs', 'lock', 'log', 'gradle', 'proto', 'graphql', 'gql', 'tf', 'svg']);

/**
 * The last part of a qualified name (A::b, a.b, A#b, a->b); '' for anything else. A file name that is not indexed (settings.json) and a
 * version number (1.2.300) have the same shape but no last part to look for: the true "no matches" is the answer. A member that is spelled
 * like an extension is rare and gets the same answer.
 */
function lastPartOf(q) {
  if (!/^[\w$]+(?:(?:::|\.|#|->)[\w$]+)+$/.test(q)) return '';
  const part = q.split(/::|\.|#|->/).pop();
  if (/^\d+$/.test(part)) return '';
  if (SOURCE_EXTS.has(part.toLowerCase()) || EXCLUDED_EXTS.has('.' + part.toLowerCase())) return '';
  return part;
}

// ---------- memory anchors ----------

function findMemory(db, query, ctx) {
  const q = slash(query).trim();
  if (!q) return [];
  const keys = [...new Set(ctx.views.map((v) => v.repo_key))];
  if (!keys.length) return [];
  const ph = keys.map(() => '?').join(',');
  const pat = '%' + likeEsc(q) + '%';
  const rows = db.prepare(
    `SELECT memory, origin, idx, repo_key, path, symbol, kind, status, resolved_path FROM anchor
      WHERE repo_key IN (${ph}) AND (path LIKE ? ESCAPE '\\' OR symbol LIKE ? ESCAPE '\\' OR resolved_path LIKE ? ESCAPE '\\')
      ORDER BY (symbol IS NULL), (origin = 'derived'), memory, idx LIMIT ?`).all(...keys, pat, pat, pat, MAX_CANDIDATES);
  return rows.map((r) => ({
    type: 'memory', memory: r.memory, origin: r.origin, repo: r.repo_key, path: r.resolved_path || r.path, anchorPath: r.path,
    symbol: r.symbol, kind: r.kind, status: r.status, score: 0,
  }));
}

// ---------- transcripts ----------

function clip(text, toks, n = SNIPPET_CHARS) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= n) return flat;
  const low = flat.toLowerCase();
  let at = -1;
  for (const t of toks) { const i = low.indexOf(t.toLowerCase()); if (i >= 0 && (at < 0 || i < at)) at = i; }
  const start = Math.max(0, Math.min(flat.length - n, (at < 0 ? 0 : at) - Math.floor(n / 4)));
  return (start > 0 ? '...' : '') + flat.slice(start, start + n) + (start + n < flat.length ? '...' : '');
}

function findTranscripts(db, query, ctx, limit, filt = {}) {
  if (!hasTranscripts(db)) return { hits: [], unavailable: true, needsUpgrade: _trOld.has(db) };
  const filtered = !!(filt.session || filt.since != null || filt.cwd);
  const narrow = ctx.scopeName !== 'all' && !filtered; // an explicit session, time or cwd filter replaces the repo narrowing
  const keys = new Set(ctx.views.map((v) => v.repo_key));
  const rows = searchEntries(db, query, { schema: 'tr', ...filt, limit: narrow ? Math.min(MAX_RESULTS, limit * 5) : limit });
  const toks = query.match(/[A-Za-z0-9]+/g) || [];
  const out = [];
  for (const r of rows) {
    if (narrow && !(r.repo_key && keys.has(r.repo_key))) continue;
    out.push({
      type: 'transcript', ts: r.ts, date: new Date(Number(r.ts)).toISOString().slice(0, 10), role: r.role,
      session: r.session_id, sessionShort: String(r.session_id).slice(0, 8), branch: r.branch || null,
      pr: r.pr ?? null, repo: r.repo_key || null, snippet: clip(r.text, toks), score: out.length,
      sessionId: r.session_id, cwd: r.cwd || null, timestamp: new Date(Number(r.ts)).toISOString(), transcriptPath: r.source || null,
    });
  }
  return { hits: out, unavailable: false };
}

// ---------- cursor ----------

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function unb64(s) { try { return JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8')); } catch { return null; } }

export function makeCursor(queryHash, offset, snapshot) { return b64({ h: queryHash, o: offset, s: snapshot }); }

function queryHashOf(query, kind, scope, opts) {
  return createHash('sha1').update(JSON.stringify([query, kind, scope, opts.lang || '', opts.path || '', opts.session || '', opts.since ?? '', opts.cwdPrefix || ''])).digest('hex').slice(0, 10);
}

// ---------- names inside a sentence ----------

/**
 * The fallback of a several-word search that found nothing: search for the names in the words (see names.mjs), one name at a time,
 * with the kind, scope, path and language filters of the search itself. Returns null when the words hold no name to search.
 * Order, for kind any: files named exactly like a name, definitions (exact first), text hits, other file hits, memory anchors.
 * A plain word (no name shape) is used only when the sentence holds no shaped name at all (not when the shaped names find nothing), only as the exact name of an indexed
 * definition (or its references, for --kind refs), never for --kind text or file.
 */
function searchNames(db, q, kind, ctx) {
  const wantDef = kind === 'def' || kind === 'any';
  const { names, plain } = recogniseNames(q);
  const tried = [];
  const defs = []; const refs = []; const text = []; const files = []; const mem = [];
  const roots = ctx.views.map((v) => String(v.path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
  const inView = (t) => { // an absolute path names a file inside a view: search for the part below the view's folder
    const low = t.toLowerCase();
    const r = roots.find((x) => low.startsWith(x + '/'));
    return r ? t.slice(r.length + 1) : t;
  };
  const fromNames = (list) => {
    for (const n0 of list) {
      const n = n0.shape === 'path' ? { ...n0, text: inView(n0.text) } : n0;
      tried.push(n.text);
      if (wantDef) defs.push(...findDefs(db, n.text, ctx));
      if (kind === 'refs') refs.push(...findRefs(db, n.text, ctx));
      if (kind === 'text' || kind === 'any') {
        const t = findText(db, n.text, ctx);
        text.push(t.hits.map((h) => { h._toks = t.tokens; return h; }));
      }
      if (kind === 'file' || kind === 'any') files.push(...findFiles(db, n.text, ctx).map((h) => ({ h, n: n.text, strong: n.shape !== 'camel' })));
      if (kind === 'any') mem.push(...findMemory(db, n.text, ctx));
    }
  };
  if (names.length) fromNames(names);
  // Plain words only when the sentence holds no shaped name at all: names that find nothing are an answer (nothing), not a reason to guess.
  if (!names.length && (kind === 'def' || kind === 'any' || kind === 'refs')) {
    let used = 0;
    for (const w of plain) {
      if (used >= MAX_PLAIN) break;
      const exact = findDefs(db, w, ctx).filter((d) => d.name === w);
      if (!exact.length) continue;
      used++;
      tried.push(w);
      if (wantDef) defs.push(...exact);
      else refs.push(...findRefs(db, w, ctx));
    }
  }
  if (!tried.length) return null;

  const key = (h) => `${h.repo}\u0000${h.path}`;
  const dedupe = (list, keyOf) => { const s = new Set(); return list.filter((h) => { const k = keyOf(h); if (s.has(k)) return false; s.add(k); return true; }); };
  // One hit of each name in turn: a noisy name (a product or language name in the sentence) cannot push the others off the page.
  const textHits = []; for (let i = 0; text.some((l) => i < l.length); i++) for (const l of text) if (i < l.length) textHits.push(l[i]);
  if (text.length > 1) {
    const held = new Map();
    for (const l of text) for (const k of new Set(l.map(key))) held.set(k, (held.get(k) || 0) + 1);
    textHits.sort((a, b) => held.get(key(b)) - held.get(key(a))); // a file holding more of the names first; stable otherwise
  }
  const exactFiles = dedupe(files.filter(({ h, n, strong }) => strong && isExactFileName(h.path, n)).map(({ h }) => h), key);
  const otherFiles = files.map(({ h }) => h);
  const uniqDefs = dedupe(defs, (d) => `${d.repo}\u0000${d.path}\u0000${d.start}\u0000${d.qual}`);
  uniqDefs.sort((a, b) => a.tier - b.tier); // stable: each name's own order is kept inside a tier
  let all;
  let ambiguous = null;
  if (kind === 'def') all = uniqDefs;
  else if (kind === 'refs') all = dedupe(refs, (r) => `${r.repo}\u0000${r.path}\u0000${r.name}`);
  else if (kind === 'text') all = dedupe(textHits, key);
  else if (kind === 'file') all = dedupe([...exactFiles, ...otherFiles], key);
  else {
    const seen = new Set(exactFiles.map(key));
    all = [...exactFiles];
    const covered = new Set(uniqDefs.map(key));
    for (const d of uniqDefs) all.push(d);
    for (const h of dedupe(textHits, key)) if (!covered.has(key(h)) && !seen.has(key(h))) all.push(h);
    const have = new Set(all.map(key));
    for (const h of dedupe(otherFiles, key)) if (!have.has(key(h))) all.push(h);
    all = all.concat(dedupe(mem, (m) => `${m.memory}\u0000${m.path}\u0000${m.symbol}`));
  }
  if (wantDef && uniqDefs.length && !exactFiles.length) {
    ambiguous = ambiguityOf(uniqDefs.filter((d) => d.name === uniqDefs[0].name));
    // A name found inside a sentence lists fewer candidates with shorter signatures; the cursor gives the rest.
    if (ambiguous) {
      ambiguous.candidates = ambiguous.candidates.slice(0, NAME_AMBIGUOUS).map((c) => ({ ...c, sig: c.sig && c.sig.length > NAME_SIG_CHARS ? c.sig.slice(0, NAME_SIG_CHARS - 3) + '...' : c.sig }));
      ambiguous.fromNames = true;
    }
  }
  return { all, ambiguous, names: tried, plainOnly: !names.length };
}

/**
 * Did the search of the whole query already answer it? Only then does a several-word search skip the name search. A direct hit is:
 *  - a definition: every word of the query matched the symbol's own name or qualified name (not its file text), or
 *  - a file whose base name contains the whole query, or
 *  - for a query written in quotes ("exact phrase"): any text match, because the caller asked for that string.
 * Plain words that all occur somewhere in a file (README lines, comments, imports) are NOT a direct hit: a sentence matches scattered
 * text far more often than it names the thing asked about.
 */
const TEST_PATH = /(^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[^/]+$|_test\.[^/]+$|(^|\/)test_[^/]+$/i;
const DOC_PATH = /\.(md|mdx|rst|txt)$|(^|\/)docs?\//i;

/**
 * Where a one-name answer has more than it lists: further definitions of an ambiguous name, and matches in test files and doc files
 * (the places a searcher often wants and the first hits seldom are). Entries are { repo, path, line? }; "n" counts what the caps leave out.
 * Null when there is nothing to add. The text reply drops the entries it already shows.
 */
function elsewhereOf(all, ambiguous, toks) {
  const place = (h, line) => ({ repo: h.repo, path: h.path, ...(line ? { line } : {}) });
  const out = {};
  if (ambiguous && ambiguous.count > ambiguous.candidates.length) {
    const listed = new Set(ambiguous.candidates.map((c) => `${c.repo}\u0000${c.path}\u0000${c.line}`));
    const seen = new Set();
    const defs = all.filter((h) => h.type === 'def' && h.tier === 0 && !listed.has(`${h.repo}\u0000${h.path}\u0000${h.start}`)
      && !seen.has(h.repo + h.path + h.start) && seen.add(h.repo + h.path + h.start));
    if (defs.length) out.defs = { items: defs.slice(0, MORE_KEPT).map((h) => place(h, h.start)), n: Math.max(0, defs.length - MORE_KEPT) };
  }
  const defFiles = new Set((ambiguous?.candidates || []).map((c) => `${c.repo}\u0000${c.path}`));
  const kinds = [['tests', TEST_PATH], ['docs', DOC_PATH]];
  const taken = new Set();
  for (const [name, re] of kinds) {
    const hs = all.filter((h) => (h.type === 'text' || h.type === 'file') && re.test(h.path) && !defFiles.has(hitKey(h)) && !taken.has(hitKey(h)));
    for (const h of hs) taken.add(hitKey(h));
    if (!hs.length) continue;
    out[name] = { items: hs.slice(0, MORE_KEPT).map((h) => { const s = h.type === 'text' ? (h._line || snippetFromFile(h, h._toks || toks)) : null; return place(h, h.line || s?.line); }), n: Math.max(0, hs.length - MORE_KEPT) };
  }
  return Object.keys(out).length ? out : null;
}

function hasDirectHit(q, kind, defs, all, ambiguous) {
  if (defs.length || ambiguous) return true;
  if (all.some((h) => h.type === 'file' && h.tier <= 2)) return true;
  const quoted = /^(["'`]).+\1$/.test(q) && kind !== 'def' && kind !== 'refs';
  return quoted && all.some((h) => h.type === 'text');
}

// ---------- main entry ----------

/**
 * search(db, query, opts) -> {
 *   ok, error?, query, kind, scope, note, header, index:{views:[{repo,branch,path,freshness}]}, multiRepo,
 *   hits[] (one page), total, offset, limit, has_more, cursor, snapshotChanged,
 *   ambiguous: {name,count,candidates[]}|null, empty, fallback, transcriptsUnavailable
 * }
 * opts: {kind='any', scope='here', cwd, lang, path, limit=20, cursor, snippets=true, lessons=true, currentHead(view)->head}
 * `any` = definitions, then full-text/file/memory hits for files not already shown; transcripts only via kind 'transcript'.
 */
export function search(db, query, opts = {}) {
  const kind = opts.kind || 'any';
  const scopeName = opts.scope || 'here';
  const q = String(query ?? '').trim();
  const res = { ok: true, query: q, kind, scope: scopeName, hits: [], total: 0, offset: 0, has_more: false, cursor: null, ambiguous: null };
  if (!KINDS.includes(kind)) return { ...res, ok: false, error: `unknown kind ${kind}` };
  const filt = {};
  if (kind === 'transcript') {
    if (opts.session) { const e = sessionPrefixError(opts.session); if (e) return { ...res, ok: false, error: e }; filt.session = String(opts.session); }
    if (opts.since != null && opts.since !== '') {
      const t = typeof opts.since === 'number' ? opts.since : parseSinceArg(opts.since);
      if (t === null) return { ...res, ok: false, error: 'since takes an ISO timestamp or a duration such as 36h or 7d' };
      filt.since = t;
    }
    if (opts.cwdPrefix) filt.cwd = String(opts.cwdPrefix);
  }
  if (!q && !(kind === 'transcript' && (filt.session || filt.cwd))) return { ...res, ok: false, error: 'empty query' };
  const limit = Math.max(1, Math.min(MAX_LIMIT, Number(opts.limit) || DEFAULT_LIMIT));
  const sc = resolveScope(db, scopeName, opts);
  const snapshot = snapshotOf(sc.views);
  const qh = queryHashOf(q, kind, scopeName, opts);
  let offset = 0;
  if (opts.cursor) {
    const c = unb64(opts.cursor);
    if (!c || c.h !== qh || !Number.isInteger(c.o) || c.o < 0) return { ...res, ok: false, error: 'cursor does not match this query' };
    offset = c.o;
    res.snapshotChanged = c.s !== snapshot;
  }
  const ctx = {
    views: sc.views, viewIds: sc.views.map((v) => v.view_id), byId: memberOf(sc.views), current: sc.current,
    pf: pathFilter(opts, sc.current), lang: opts.lang || null, scopeName,
    git: Array.isArray(opts.git) && opts.git.length ? opts.git : ['git'], // the command (and leading arguments) of the one git search; tests replace it
  };
  res.note = sc.note;
  res.header = indexHeader(sc, opts);
  res.index = { views: sc.views.map((v) => ({ repo: v.repo_key, branch: v.branch, path: v.path, freshness: sc.borrowed && v === sc.current ? 'main-checkout-copy' : freshness(v, opts) })) };
  if (sc.borrowed) { res.fromMainCopy = true; res.mainCopyOf = sc.current.path; }
  res.multiRepo = new Set(sc.views.map((v) => v.repo_key)).size > 1;

  let all = [];
  let toks = [];
  if (kind === 'transcript') {
    const t = findTranscripts(db, q, ctx, MAX_RESULTS, filt);
    all = t.hits;
    res.transcriptsUnavailable = t.unavailable;
    res.transcriptsNeedUpgrade = !!t.needsUpgrade;
  } else {
    const wantDef = kind === 'def' || kind === 'any';
    const defs = wantDef ? findDefs(db, q, ctx) : [];
    if (wantDef) res.ambiguous = ambiguityOf(defs);
    all = defs;
    const covered = new Set(defs.map((d) => `${d.repo}\u0000${d.path}`));
    if (kind === 'refs') all = findRefs(db, q, ctx);
    if (kind === 'text' || kind === 'any') {
      const t = findText(db, q, ctx);
      toks = t.tokens;
      all = all.concat(t.hits.filter((h) => !covered.has(`${h.repo}\u0000${h.path}`)));
    }
    if (kind === 'file' || kind === 'any') {
      const seen = new Set(all.map((h) => `${h.repo}\u0000${h.path}`));
      all = all.concat(findFiles(db, q, ctx).filter((h) => !seen.has(`${h.repo}\u0000${h.path}`)));
    }
    if (kind === 'any' && words(q).length === 1) {
      const first = oneNameFirst(db, q, ctx, defs, all);
      if (first) {
        all = first;
        if (!defs.some((d) => d.tier === 0)) res.ambiguous = null;
      }
      if (res.ambiguous && defs.some((d) => d.tier === 0)) {
        // The ambiguity list replaces the hits, so a file called like the name is listed with it (unless it is one of the candidates shown;
        // one that declares the name too, but is not shown, counts as a file).
        const listed = new Set(res.ambiguous.candidates.map((c) => `${c.repo}\u0000${c.path}`));
        const files = namedFiles(db, q, ctx).filter((h) => !listed.has(hitKey(h))).slice(0, EXACT_FILES).map((h) => ({ repo: h.repo, path: h.path }));
        if (files.length) res.ambiguous.files = files;
      }
    }
    if (kind === 'memory' || kind === 'any') all = all.concat(findMemory(db, q, ctx));
    // Several words (opt-in: only the search command asks): look for the names inside them.
    //  - found nothing at all: the name search runs for every kind (0.36.21).
    //  - kind any, found something but no direct hit: the name search runs too and its results come first; of the text matches of the
    //    whole sentence only the first TEXT_AFTER_NAMES stay, the rest are counted (the notice says how to see them: --kind text).
    //    Plain words matching scattered text (README lines, comments) are not a direct hit; that is what buried the names before.
    if (opts.nameFallback && words(q).length > 1 && kind !== 'memory') {
      const direct = hasDirectHit(q, kind, defs, all, res.ambiguous);
      if (!all.length || (kind === 'any' && !direct)) {
        const nf = searchNames(db, q, kind, ctx);
        // Of the names' own text lines only NAME_TEXT_LINES stay (kind any): definitions and files are never cut, and the text lines that
        // stay are the first ones, which is where the right answer is when the names matched at all.
        let cut = 0;
        if (nf && kind === 'any') {
          let n = 0;
          nf.all = nf.all.filter((h) => h.type !== 'text' || (++n <= NAME_TEXT_LINES ? true : (cut++, false)));
        }
        if (nf && kind === 'any' && nf.plainOnly && nf.all.length) {
          all = weakCandidates(nf, all, toks);
          res.weak = true;
          res.ambiguous = null;
          res.nameFallback = { names: nf.names, found: true };
        } else if (nf && !all.length) { all = nf.all; res.ambiguous = nf.ambiguous; res.nameFallback = { names: nf.names, found: nf.all.length > 0, ...(cut ? { cut } : {}) }; }
        else if (nf && nf.all.length) {
          // A line holding every word of the query comes before the name results, but after a definition spelled exactly like a name.
          const lead = oneLineHits(all, toks);
          const isLead = new Set(lead.map(hitKey));
          const named = nf.all.filter((h) => h.type === 'def' || !isLead.has(hitKey(h)));
          const exact = lead.length && named[0]?.type === 'def' && named[0].tier === 0 ? 1 : 0;
          const have = new Set([...nf.all.map(hitKey), ...isLead]);
          const keep = all.filter((h) => h.type === 'text' && !have.has(hitKey(h))).slice(0, TEXT_AFTER_NAMES - lead.length);
          const shown = new Set([...have, ...keep.map(hitKey)]);
          res.nameFallback = { names: nf.names, found: true, hadFull: true, hidden: all.filter((h) => !shown.has(hitKey(h))).length, ...(lead.length ? { oneLine: lead.length } : {}), ...(cut ? { cut } : {}) };
          all = [...named.slice(0, exact), ...lead, ...named.slice(exact), ...keep];
          res.ambiguous = lead.length ? null : nf.ambiguous;
        }
      }
    }
    // A qualified name (A::b, a.b) nothing matches: the last part may exist alone. Search it and say so; the part has no separator, so this runs once.
    const part = lastPartOf(q);
    if (opts.nameFallback && !all.length && part.length > 2 && (kind === 'any' || kind === 'def' || kind === 'refs')) {
      const again = search(db, part, { ...opts, cursor: undefined });
      if (again.hits?.length) return { ...again, lastPart: part, note: [again.note, `nothing for ${q}; searched its last part, ${part}`].filter(Boolean).join('; ') };
    }
    // One name asked for with --kind refs and no reference indexed (a property key, a name only used through another object, a language
    // without reference data): the text search of the same name answers it, in one extra query. Only an empty reply changes.
    if (opts.nameFallback && kind === 'refs' && !all.length && words(q).length === 1) {
      const t = findText(db, q, ctx);
      if (t.hits.length) { toks = t.tokens; all = t.hits.slice(0, REFS_TEXT_FALLBACK); res.refsFallback = { shown: all.length, total: t.hits.length }; }
    }
  }
  all = all.slice(0, MAX_RESULTS);
  if (kind === 'any' && words(q).length === 1 && !offset) {
    const e = elsewhereOf(all, res.ambiguous, toks);
    if (e) res.elsewhere = e;
  }
  res.total = all.length;
  res.offset = offset;
  res.limit = limit;
  res.hits = all.slice(offset, offset + limit);
  res.has_more = offset + limit < all.length;
  res.cursor = res.has_more ? makeCursor(qh, offset + limit, snapshot) : null;
  res.queryHash = qh;
  res.snapshot = snapshot;
  res.empty = all.length === 0;
  if (res.empty) res.fallback = `no index matches; fall back to grep -rn "${q.replace(/"/g, '\\"')}" ${opts.fallbackPath || opts.path || '.'}`;
  // An empty answer under --path: when no indexed file of the views searched lies under the path (languages ignored), say that instead of
  // "no matches", which reads as "this name does not exist". Only on an empty answer, one indexed lookup, no file contents. Not for memory
  // anchors (they ignore the path) or transcripts.
  if (res.empty && ctx.pf.arg !== null && kind !== 'memory' && kind !== 'transcript' && ctx.viewIds.length && !anyFileUnder(db, ctx)) { res.noIndexedFileUnder = opts.fallbackPath || opts.path; res.fallback = res.fallback.replace(/^no index matches; /, ''); }
  // An empty definition or reference answer means nothing while symbols are off or still filling: say so (0.36.18 hid exactly this).
  // With hits the note comes only while the symbols are still filling (the answer may miss definitions not yet indexed); never otherwise.
  // The count is of the repositories this search covered, not of every repository in the store.
  if (kind === 'def' || kind === 'refs' || kind === 'any') { const n = symbolsNote(db, opts, !res.empty, [...new Set(sc.views.map((v) => v.repo_id))]); if (res.empty || n) res.symbolsNote = n; }

  // enrich the page only: lessons count (defs) and snippets (text), then drop internals
  // "also in N worktrees" counts every live view of the repo carrying the blob, in scope or not
  const alsoStmt = db.prepare(
    `SELECT COUNT(DISTINCT vf.view_id) AS n FROM view_file vf JOIN view v ON v.view_id = vf.view_id
      WHERE vf.content_id = ? AND v.repo_id = ? AND v.state = 'live'`);
  for (const h of res.hits) {
    if (h._content != null && h._repoId != null) {
      try { h.alsoIn = Math.max(h.alsoIn, Number(alsoStmt.get(h._content, h._repoId).n) - 1); } catch { /* keep in-scope count */ }
    }
    if (h.type === 'def' && opts.lessons !== false) {
      try { h.lessons = new Set(anchorsForPath(db, h.repo, h.path).map((a) => a.memory)).size; } catch { h.lessons = 0; }
    }
    if (h.type === 'text' && opts.snippets !== false) {
      const s = h._line || snippetFromFile(h, h._toks || toks);
      if (s) { h.line = s.line; h.snippet = s.text; }
    }
  }
  for (const h of all) { delete h._vf; delete h._content; delete h._repoId; delete h._toks; delete h._line; }
  return res;
}

/** One line on why an empty symbol answer may be wrong ('' when symbols are on and complete, or when the state cannot be read). Never throws. */
function symbolsNote(db, opts = {}, fillingOnly = false, repoIds = null) {
  try { const s = symbolsState(db, { dir: opts.grammarsDir, cfg: opts.grammarsCfg, repoIds: repoIds && repoIds.length ? repoIds : null }); return fillingOnly && s.state !== 'filling' ? '' : s.hint || ''; } catch { return ''; }
}

// ---------- output ----------

function loc(h, multiRepo) {
  return (multiRepo ? h.repo + ':' : '') + h.path;
}

function also(h) {
  return h.alsoIn ? ` [also in ${h.alsoIn} worktree${h.alsoIn === 1 ? '' : 's'}]` : '';
}

function branchTag(h) {
  return h.viewKind && h.viewKind !== 'main' && h.branch ? ` @${h.branch}` : '';
}

const shownSig = (s) => (s.length > SHOWN_SIG_CHARS ? s.slice(0, SHOWN_SIG_CHARS - 3) + '...' : s);
const shownSnippet = (s) => (s.length > SHOWN_SNIPPET_CHARS ? s.slice(0, SHOWN_SNIPPET_CHARS - 3) + '...' : s);

/** The "more:" line: places the reply does not list. `skip` holds repo/path (and line) keys already shown. */
function moreLine(e, multiRepo, skip, maxLen = Infinity) {
  const CAPS = { defs: MORE_DEFS, tests: MORE_TESTS, docs: MORE_DOCS };
  if (!e) return '';
  const at = (p) => (multiRepo ? p.repo + ':' : '') + p.path + (p.line ? ':' + p.line : '');
  const parts = [];
  for (const k of ['defs', 'tests', 'docs']) {
    const g = e[k];
    if (!g) continue;
    const items = g.items.filter((p) => !skip.has(`${p.repo}\u0000${p.path}\u0000${p.line || ''}`) && !skip.has(`${p.repo}\u0000${p.path}`));
    if (!items.length) continue;
    const cap = CAPS[k];
    const rest = items.length - cap + g.n;
    parts.push(`${k} ${items.slice(0, cap).map(at).join(', ')}${rest > 0 ? `, +${rest}` : ''}`);
  }
  // No room: leave out whole groups from the end until the line fits; the line is dropped when not even the first fits.
  while (parts.length && `more: ${parts.join('; ')}`.length > maxLen) parts.pop();
  return parts.length ? `more: ${parts.join('; ')}` : '';
}

export function hitLine(h, multiRepo = false) {
  switch (h.type) {
    case 'def':
      return `def ${h.qual} ${h.kind} ${loc(h, multiRepo)}:${h.start}-${h.end}${branchTag(h)}${h.sig ? ' sig: ' + shownSig(h.sig) : ''}${also(h)}${h.lessons ? ` [lessons: ${h.lessons}]` : ''}`;
    case 'refs': {
      const items = h.lines.map((l) => `L${l.line} ${l.kind}${l.in ? ' in ' + l.in : ''}`).join(', ');
      return `refs ${loc(h, multiRepo)}${branchTag(h)} (${h.count}, unresolved name matches): ${items}${h.count > h.lines.length ? ', ...' : ''}${also(h)}`;
    }
    case 'text':
      return `text ${loc(h, multiRepo)}${h.line ? ':' + h.line : ''}${branchTag(h)}${h.snippet ? ' ' + shownSnippet(h.snippet) : ''}${also(h)}`;
    case 'file':
      return `file ${loc(h, multiRepo)}${branchTag(h)}${also(h)}`;
    case 'memory':
      return `memory ${h.memory} -> ${multiRepo ? h.repo + ':' : ''}${h.path}${h.symbol ? ' ' + h.symbol : ''} [${h.status}]${h.origin === 'derived' ? ' (derived)' : ''}`;
    case 'transcript':
      return `${h.date} ${h.role} ${h.sessionShort}${h.branch ? ' ' + h.branch : ''}${h.pr ? ' PR#' + h.pr : ''}: ${h.snippet}`;
    default:
      return String(h.type);
  }
}

/** A candidate of a weak answer: where it is, no signature and a short snippet. */
function weakHit(h) {
  const snippet = h.snippet && h.snippet.length > WEAK_SNIPPET_CHARS ? h.snippet.slice(0, WEAK_SNIPPET_CHARS - 3) + '...' : h.snippet;
  return { ...h, sig: null, lessons: 0, alsoIn: 0, snippet };
}

/**
 * Text form of a search result within a budget (tokens x 2.4 chars, cut at a line; at least one hit when any exist).
 * Always ends with `has_more: no` or `has_more: yes cursor=<c>`; when the budget cuts the page the cursor points
 * at the first hit not shown.
 */
export function formatSearch(result, opts = {}) {
  const budget = Math.max(200, Math.floor((opts.budgetTokens || DEFAULT_BUDGET_TOKENS) * CHARS_PER_TOKEN));
  if (!result.ok) return { text: `error: ${result.error}\nhas_more: no`, shown: 0, has_more: false, cursor: null };
  const head = [result.header];
  if (result.note) head.push(`note: ${result.note}`);
  if (result.symbolsNote) head.push(result.symbolsNote);
  if (result.snapshotChanged) head.push('note: index changed since this cursor was issued; results may repeat or skip');
  if (result.transcriptsUnavailable) head.push(result.transcriptsNeedUpgrade ? 'note: transcript store needs upgrading (the next ingest does it)' : 'note: transcript store not built');
  const lines = [];
  let hits = result.hits;
  const nf = result.nameFallback;
  const nameList = nf ? nf.names.join(', ') : '';
  // The notice comes before every result: the ambiguity list too, for every kind and on every page.
  if (result.weak && !result.empty) lines.push(`no good match: only plain words of it match (${nameList}). Next: ${NEXT_STEP}, or grep. Closest:`);
  else if (nf && !result.empty) {
    const cutNote = nf.cut > 0 ? ` ${nf.cut} more text line${nf.cut === 1 ? '' : 's'} of the names not shown; one name with --kind text lists them.` : '';
    if (nf.hadFull) {
      const left = nf.hidden > 0 ? ` ${nf.hidden} more match${nf.hidden === 1 ? '' : 'es'} of the whole sentence not shown; see them with --kind text.` : '';
      lines.push(`${nf.oneLine ? 'lines with every word of it, then the names in it' : 'searched the names in it first'}: ${nameList}.${left}${cutNote} Send one name next time.`);
    } else lines.push(`the full search found nothing; searched the names in it instead: ${nameList}.${cutNote} Next time send one name (function, class, file or exact string).`);
  }
  if (result.refsFallback && !result.empty) lines.push(`no reference to ${result.query} is indexed; the text search of the name answered (${result.refsFallback.shown}${result.refsFallback.total > result.refsFallback.shown ? ` of ${result.refsFallback.total}` : ''} lines):`);
  if (result.ambiguous && result.offset === 0) {
    const a = result.ambiguous;
    const cut = a.count > a.candidates.length;
    lines.push(`ambiguous: ${a.count} definitions of ${a.name}${cut ? ` (${a.candidates.length} shown${a.fromNames ? `, ${a.count - a.candidates.length} more via the cursor` : ''})` : ''}`);
    for (const c of a.candidates) {
      lines.push(`  ${result.multiRepo ? c.repo + ':' : ''}${c.path}:${c.line} ${c.kind}${c.sig ? ' sig: ' + c.sig : ''}`);
    }
    for (const f of a.files || []) lines.push(`  file ${result.multiRepo ? f.repo + ':' : ''}${f.path}`);
    hits = [];
  }
  if (result.empty) lines.push(`${result.noIndexedFileUnder ? `no indexed file under --path ${result.noIndexedFileUnder}` : 'no matches'}${nf ? ` (the full search found nothing, and neither did the names in it: ${nameList}; ${NEXT_STEP})` : ''}. ${result.fallback}`);
  const tailFor = (shown) => {
    const more = result.has_more || shown < result.hits.length;
    const cursor = more ? (shown < result.hits.length ? makeCursor(result.queryHash, result.offset + shown, result.snapshot) : result.cursor) : null;
    return { more, cursor, line: more ? `has_more: yes cursor=${cursor}` : 'has_more: no' };
  };
  // Places the reply does not list (more definitions, test and doc files): one "more:" line, its room kept out of the hits' budget.
  const skip = new Set();
  if (result.ambiguous && result.offset === 0) {
    for (const c of result.ambiguous.candidates) skip.add(`${c.repo}\u0000${c.path}\u0000${c.line}`);
    for (const fl of result.ambiguous.files || []) skip.add(`${fl.repo}\u0000${fl.path}`);
  } else for (const h of hits) skip.add(`${h.repo}\u0000${h.path}`);
  const reserve = moreLine(result.elsewhere, result.multiRepo, skip).length;
  let used = head.join('\n').length + lines.join('\n').length + 80 + (reserve ? reserve + 1 : 0);
  let shown = 0;
  const body = [];
  for (const h of hits) {
    const l = hitLine(result.weak ? weakHit(h) : h, result.multiRepo);
    if (shown > 0 && used + l.length + 1 > budget) break;
    body.push(l);
    used += l.length + 1;
    shown++;
  }
  for (const h of hits.slice(0, shown)) skip.add(`${h.repo}\u0000${h.path}`);
  const ambiguousOnly = result.ambiguous && result.offset === 0;
  // The candidate list is cut at MAX_AMBIGUOUS: the rest of the page (and the hits after it) are one cursor away, at the first candidate not listed.
  const ambShown = ambiguousOnly ? result.ambiguous.candidates.length : 0;
  const ambMore = ambiguousOnly && (result.has_more || result.ambiguous.count > ambShown || (result.total ?? 0) > ambShown);
  const ambCursor = ambMore ? makeCursor(result.queryHash, result.offset + ambShown, result.snapshot) : null;
  const t = ambiguousOnly ? { more: ambMore, cursor: ambCursor, line: ambMore ? `has_more: yes cursor=${ambCursor}` : 'has_more: no' } : tailFor(shown);
  // The line goes in only where it fits: the reserve above is an estimate, so the room is measured on the finished reply (a newline joins it).
  const bare = [...head, ...lines, ...body, t.line].join('\n');
  const more = moreLine(result.elsewhere, result.multiRepo, skip, budget - bare.length - 1);
  const text = [...head, ...lines, ...body, ...(more ? [more] : []), t.line].join('\n');
  return { text, shown: ambiguousOnly ? 0 : shown, has_more: t.more, cursor: t.cursor };
}

// ---------- outline ----------

/**
 * Symbols of one file in the current view (`code-index.mjs outline <file> [--symbol <name>]`).
 * file may be absolute (under the view) or view-relative. opts: {cwd, symbol}.
 */
export function outline(db, file, opts = {}) {
  const views = allViews(db);
  const { view, borrowed } = currentView(db, views, opts.cwd);
  if (!view) return { ok: false, error: 'not inside an indexed view' };
  let rel = slash(file).replace(/^\.\//, '');
  // A borrowed answer is looked up by the path inside the folder's own checkout (the main copy holds the same relative paths).
  const root = slash((borrowed && checkoutRootOf(opts.cwd)) || view.path).replace(/\/+$/, '');
  if (rel.toLowerCase().startsWith(root.toLowerCase() + '/')) rel = rel.slice(root.length + 1);
  const vf = db.prepare('SELECT content_id FROM view_file WHERE view_id = ? AND path = ?').get(view.view_id, rel);
  if (!vf) return { ok: false, error: `${rel} is not indexed in ${view.repo_key}@${view.branch || 'detached'}` };
  const rows = db.prepare(
    `SELECT s.ord, s.parent_ord, s.qual, s.kind, s.sig, s.start_line, s.end_line, n.name
       FROM symbol s JOIN name n ON n.name_id = s.name_id WHERE s.content_id = ? ORDER BY s.start_line, s.ord`).all(vf.content_id);
  const depth = new Map();
  const symbols = rows.map((r) => {
    const d = r.parent_ord == null ? 0 : (depth.get(r.parent_ord) ?? 0) + 1;
    depth.set(r.ord, d);
    return { name: r.name, qual: r.qual, kind: r.kind, sig: r.sig ? String(r.sig).slice(0, SIG_CHARS) : null, start: r.start_line, end: r.end_line, depth: d };
  });
  const want = opts.symbol ? String(opts.symbol) : null;
  const picked = want
    ? symbols.filter((s) => s.name === want || s.qual === want || s.qual.endsWith('.' + want))
    : symbols;
  const out = { ok: true, repo: view.repo_key, branch: view.branch || null, view: view.path, path: rel, symbols: picked, header: `index: ${view.repo_key}@${view.branch || 'detached'} ${borrowed ? MAIN_COPY_NOTE : freshness(view, opts)}`, ...(borrowed ? { fromMainCopy: true, mainCopyOf: view.path } : {}) };
  // No symbols for a file the parser should cover: say whether symbols are off or still filling, so an empty outline is not read as "nothing in it".
  if (!rows.length) {
    try {
      const c = db.prepare('SELECT lang, parse FROM content WHERE content_id = ?').get(vf.content_id);
      if (c && c.lang && c.parse !== 'ok') out.symbolsNote = symbolsNote(db, opts, false, [view.repo_id]);
    } catch { /* no note */ }
  }
  return out;
}

export function formatOutline(o) {
  if (!o.ok) return `error: ${o.error}`;
  const lines = [o.header, `${o.path}`];
  for (const s of o.symbols) lines.push(`${'  '.repeat(s.depth)}${s.kind} ${s.name} ${s.start}-${s.end}${s.sig ? ' sig: ' + s.sig : ''}`);
  if (!o.symbols.length) lines.push('no symbols');
  if (o.symbolsNote) lines.push(o.symbolsNote);
  return lines.join('\n');
}
