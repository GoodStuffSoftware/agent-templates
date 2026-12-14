#!/usr/bin/env node
// code-index.mjs: the cross-project code index CLI (ADR 0011, plan 1.6). Library: scripts/lib/code-index/*.
//
//   search "<q>" [--kind K] [--scope S] [--lang L] [--path P] [--budget N] [--limit N] [--cursor C] [--json]
//   search "<q>" --kind transcript [--session ID|PREFIX] [--since 36h|ISO] [--cwd PATH]     stats --json (transcript store probe)
//   outline <file> [--symbol NAME] [--json]
//   (--path and an outline file that name a folder or file of another checkout search that checkout, as --cwd would; --cwd wins)
//   grep <grep args> --orig <base64 of the original command>   (rewrite target; any doubt execs the original)
//   status | plan [--json] | build [--background] [--root P]... | catchup [--cwd P] | view [--root P] | sweep [--landed BRANCH] | gc
//   grammars [--fetch] [--json]      refill [--direct] [--minutes N]      (the parser and the symbols of files indexed without them)
//   ingest --session ID | --backfill      purge --transcripts
//   anchor <memory.md> --repo KEY --path P [--symbol S]      anchors check | anchors suggest <memory.md>...
//   stats [--since 7d] | migrate
//
// Query path: HEAD check, dirty list, quick sweep (at most once per 60 s); up to 200 changed files are re-parsed inline,
// more gives `index: partial` and a background catch-up. Heavy work goes through index-worker (resource queue box:4).
// Every spawn sets windowsHide: true. Fail open: a failing query prints one error line.

import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, statSync, renameSync, unlinkSync, writeSync, openSync, closeSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { opt, appendLog, claudeDir } from '../hooks/lib/context.mjs';
import { isMain } from './lib/is-main.mjs';
import { parseSince, readLogRows, nearestRank } from './lib/stats-helpers.mjs';
import { unreadNote } from './lib/read-lines.mjs';
import { sqliteAvailable, openCodeDb, closeDb, codeDbPath, codeIndexDir, transcriptsDbPath, openTranscriptsDb, getMeta, withWriteLock, lockHolder, viewTokenizerStale, settleTokenizerMark, LockBusyError } from './lib/code-index/db.mjs';
import { openSearchDb, search, formatSearch, outline, formatOutline } from './lib/code-index/search.mjs';
import { reindexPaths, checkAnchors, gcOrphanContent, repoEntryGone } from './lib/code-index/indexer.mjs';
import { sweepViews, removeLegacyCodeGraph } from './lib/code-index/sweep.mjs';
import { startWorker, runJob, planWorker, queueScript, loadParser, kickRefill, pendingHolder, pendingPath, pendingScope, WTVIEW_PENDING_MAX_MS } from './lib/code-index/index-worker.mjs';
import { ensureGrammarsBackoff } from './lib/code-index/grammars.mjs';
import { symbolsState } from './lib/code-index/symbols-state.mjs';
import { runGrepCommand, dbIndex, runOriginal } from './lib/code-index/grep-compat.mjs';
import { normPath, hashId, readHead, discoverRepos, listViews, git } from './lib/code-index/repos.mjs';
import { checkoutRootOf, viewNeed } from './lib/code-index/new-views.mjs';
import { textFallback, incompleteState, canFallBack, pathInside, fallbackReply, fallbackJson } from './lib/code-index/text-fallback.mjs';
import { resolvePathTarget, otherCheckoutNote } from './lib/code-index/path-target.mjs';
import { debounce, isThrowawayCopy } from '../hooks/lib/code-index-hook.mjs';
import { parseAnchors, readMemoryAnchors, suggestDerivedAnchors, storeFrontmatterAnchors, hash8 } from './lib/code-index/anchors.mjs';
import { ingestMany, linkUnlinkedSessions, purgeTranscripts, pruneOlderThan, transcriptStats } from './lib/code-index/transcripts.mjs';

const SELF = fileURLToPath(import.meta.url);
export const INLINE_CAP = 200;
export const SWEEP_MIN_MS = 60 * 1000;
const out = (s) => process.stdout.write(`${s}\n`);
const csv = (s) => String(s || '').split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);

// ---------- args ----------
export function parseArgs(argv) {
  const flags = {}; const pos = [];
  const multi = new Set(['root']);
  const bool = new Set(['json', 'background', 'backfill', 'transcripts', 'direct', 'fetch']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (bool.has(k)) flags[k] = true;
      else if (multi.has(k)) (flags[k] ||= []).push(argv[++i]);
      else flags[k] = argv[++i];
    } else pos.push(a);
  }
  return { flags, pos };
}

// ---------- telemetry ----------
/** A short key for one command, shared by the hook's rewrite row and the CLI's rows of that command. */
const cmdKey = (cmd) => hashId(String(cmd)).slice(0, 10);

function row(action, fields) {
  try {
    const sid = process.env.CLAUDE_CODE_SESSION_ID || '';
    appendLog('code-index.jsonl', { ts: new Date().toISOString(), session: sid, session_id: sid, feature: 'code_index', action, ...fields });
  } catch { /* fail open */ }
}

/**
 * The worker that ran this command, from the `--agent-id` flag the Bash hook put on it (0.36.20), else null. The environment of a command
 * carries the session id only, so there is nothing to read there; null means the lead, or a call the hook did not tag: never a guess.
 */
export function agentOf(value) {
  const v = String(value ?? '');
  return /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
}

/**
 * What a query row says about where the answer came from (0.36.20), so a later count can tell how often a worker got the main checkout's copy.
 *   agent    the worker's id, or null (the lead or unknown)
 *   folder   a short hash of the checkout the command ran in (never the path)
 *   from     'own' the folder's own view, 'main-copy' the main checkout's copy (the answer said so), 'none' nothing answered
 *   kick     what asking for the folder's own view came to: 'started', or the reason nothing started ('pending', 'paused', ...); null when not asked
 *   wait_ms  how long the command waited for the new view (0 when it did not wait: wait off, nothing on the way), wait_why the end of the wait
 * `answer` is the search or outline result (its fromMainCopy flag decides `from`), `fr` the freshen() result, `kick0` fr.kick from before the wait.
 */
export function provenance({ agent, cwd, fr, kick0, answer }) {
  const root = checkoutRootOf(cwd) || cwd;
  const kick = kick0 || fr?.kick || null;
  const from = !answer || answer.ok === false ? 'none' : answer.fromMainCopy ? 'main-copy' : 'own';
  return {
    agent: agentOf(agent), folder: hashId(normPath(root)), from,
    kick: kick ? (kick.started ? 'started' : String(kick.reason || 'none')) : null,
    wait_ms: fr?.wait ? Math.round(fr.wait.waitedMs) : 0, ...(fr?.wait ? { wait_why: fr.wait.why } : {}),
  };
}

// ---------- dirty list ----------
const dirtyFile = (view) => join(codeIndexDir(), 'dirty', `${hashId(normPath(view.path))}.jsonl`);
function parseDirty(text, set) {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line); const p = typeof o === 'string' ? o : o.path; if (p) set.add(String(p).replace(/\\/g, '/')); } catch { set.add(line.trim().replace(/\\/g, '/')); }
  }
}
const STALE_WORK_MS = 5 * 60 * 1000;
/**
 * Take the dirty list: the file is renamed to a private work file first, so a path the hook appends meanwhile lands in a new file
 * and is never cleared with the ones handled here. Work files a crashed run left (older than 5 min) are taken too.
 * Returns { paths, done(ok) }: done(true) drops what was taken, done(false) puts it back for the next run.
 */
export function takeDirty(view) {
  const f = dirtyFile(view);
  const mine = `${f}.${process.pid}.work`;
  const works = [];
  try { renameSync(f, mine); works.push(mine); } catch (e) { if (e && e.code !== 'ENOENT') throw e; }
  try {
    const base = basename(f);
    for (const n of readdirSync(join(f, '..'))) {
      if (!n.startsWith(`${base}.`) || !n.endsWith('.work') || join(f, '..', n) === mine) continue;
      const p = join(f, '..', n);
      try { if (Date.now() - statSync(p).mtimeMs > STALE_WORK_MS) { const w = `${p}.${process.pid}`; renameSync(p, w); works.push(w); } } catch { /* another run took it */ }
    }
  } catch { /* no directory yet */ }
  const set = new Set();
  for (const w of works) { try { parseDirty(readFileSync(w, 'utf8'), set); } catch { /* unreadable: nothing to take */ } }
  return {
    paths: [...set],
    done(ok) {
      for (const w of works) { try { unlinkSync(w); } catch { /* gone */ } }
      if (!ok && set.size) { try { appendFileSync(f, [...set].map((p) => `${p}\n`).join('')); } catch { /* the sweep still finds the edit */ } }
    },
  };
}

// ---------- views ----------
function viewsOf(db) {
  return db.prepare("SELECT v.*, r.key AS repo_key FROM view v JOIN repo r ON r.repo_id = v.repo_id WHERE v.state = 'live'").all();
}
/** Every write to the view table goes through the single-writer lock. A busy lock throws LockBusyError: grep falls back to the real grep. */
const writeView = (db, fn) => withWriteLock(db, fn, { kind: 'view' });
/** A sweep-side write that may meet a held lock: true when it ran, false when the lock was busy (the next sweep retries). Other errors still throw. */
const tryWriteView = (db, fn) => { try { writeView(db, fn); return true; } catch (e) { if (e instanceof LockBusyError) return false; throw e; } };
function viewContaining(views, cwd) {
  const c = normPath(cwd || process.cwd());
  let best = null;
  for (const v of views) {
    const p = normPath(v.path);
    if ((c === p || c.startsWith(`${p}/`)) && (!best || p.length > normPath(best.path).length)) best = v;
  }
  return best;
}

/** How long a folder is left alone after its own-view job was asked for (a failed job is asked for again after this). */
export const NEWVIEW_PAUSE_MS = 3 * 60 * 1000;

/**
 * Ask for the own view of a new worktree: ONE single-folder `wtview` job, for a checkout of an indexed repository that has no view yet.
 * `ro` is a read-only handle. Nothing starts for a throwaway copy, an excluded or not indexed repository, a folder that has its view, or code_store off.
 * `paused` (default) leaves the folder alone for NEWVIEW_PAUSE_MS after the last ask (a hook that already took the pause passes false).
 * Returns { started, reason }. Never throws.
 */
export function kickNewView(ro, cwd, { paused = true, now = Date.now(), start = startWorker } = {}) {
  try {
    if (opt('code_store', false) !== true) return { started: false, reason: 'off' };
    const root = checkoutRootOf(cwd);
    if (!root) return { started: false, reason: 'not-a-checkout' };
    if (isThrowawayCopy(root)) return { started: false, reason: 'throwaway' };
    const need = viewNeed(ro, root);
    if (need.state !== 'needs-view') return { started: false, reason: need.state };
    if (paused && !debounce('newview', hashId(normPath(root)), NEWVIEW_PAUSE_MS, now)) return { started: false, reason: 'paused' };
    return start({ kind: 'wtview', root, excludes: String(opt('code_store_excludes', '')) });
  } catch (e) { return { started: false, reason: `failed:${String(e?.message || e).slice(0, 80)}` }; }
}

/** How long the first query in a new worktree waits for the folder's own view before it answers from the main copy (labelled), milliseconds. */
export const NEWVIEW_WAIT_MS = 4000; // a search has the text fallback for the rest (see lib/code-index/text-fallback.mjs), so a longer wait buys little
/** `outline` has no text fallback, so it keeps the longer wait. */
export const OUTLINE_WAIT_MS = 6000;
const NEWVIEW_POLL_MS = 100;
/** The wait limit: env CODE_INDEX_NEWVIEW_WAIT_MS (whole milliseconds, 0 = never wait, at most 60000) or the default. */
export function newViewWaitMs(env = process.env, dflt = NEWVIEW_WAIT_MS) {
  const raw = env.CODE_INDEX_NEWVIEW_WAIT_MS;
  if (raw === undefined || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 60_000) : dflt;
}

/**
 * Wait, inside this process, for the own view of the checkout at `root`. Only a query command calls it (search, outline), never the Bash grep
 * rewrite or a hook. It polls the store read-only every pollMs (one query and one marker read, no process) and ends at the first of:
 * the view exists (ok); the repository will not get one (excluded, not indexed, not a checkout); the single-folder job is no longer running
 * (finished without a view, failed, crashed or gave up on the lock); limitMs passed. Returns { ok, why, waitedMs }.
 */
export async function waitForOwnView(root, { limitMs = newViewWaitMs(), pollMs = NEWVIEW_POLL_MS, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) } = {}) {
  const t0 = now();
  const done = (ok, why) => ({ ok, why, waitedMs: now() - t0 });
  let ro = null;
  try {
    ro = openSearchDb({ transcripts: false });
    const marker = pendingPath('wtview', pendingScope({ kind: 'wtview', root }));
    for (;;) {
      let need = viewNeed(ro, root);
      if (need.state === 'has-view') return done(true, 'view');
      if (need.state !== 'needs-view') return done(false, `no-view-expected:${need.state}`);
      if (!pendingHolder(marker, now(), WTVIEW_PENDING_MAX_MS)) {
        // the job may have ended between the two reads above: look once more before calling it a failure
        need = viewNeed(ro, root);
        return need.state === 'has-view' ? done(true, 'view') : done(false, 'job-ended');
      }
      const left = limitMs - (now() - t0);
      if (left <= 0) return done(false, 'limit');
      await sleep(Math.min(pollMs, left));
    }
  } catch { return done(false, 'error'); } finally { closeDb(ro); }
}

/**
 * After freshen() answered `borrowed` (a new worktree with no view of its own): wait for the job that freshen started (or found running), up to the
 * limit, and freshen again so the answer comes from the folder's own view. Nothing to wait for (no job on the way, wait switched off): fr unchanged.
 * The result carries `wait` ({ ok, why, waitedMs }) when it waited.
 */
export async function awaitOwnView(fr, cwd, { limitMs = newViewWaitMs(), pollMs, freshenFn = freshen } = {}) {
  const k = fr.kick;
  const onTheWay = !!k && (k.started === true || k.reason === 'pending' || k.reason === 'paused');
  if (!onTheWay || !fr.own || !(limitMs > 0)) return fr;
  const w = await waitForOwnView(fr.own, { limitMs, ...(pollMs ? { pollMs } : {}) });
  if (!w.ok) { fr.wait = w; return fr; }
  const again = await freshenFn(cwd);
  again.wait = w;
  return again;
}

/**
 * Bring the view containing cwd up to date: dirty list, HEAD move, quick sweep (at most once per 60 s).
 * Returns { view, partial, changed, why, borrowed, kick?, own? }. Never throws. borrowed: cwd is a checkout (a new worktree) with no view of its own yet;
 * `view` is then the main checkout's copy, its own view is asked for in the background (kickNewView; `kick` is its answer, `own` the checkout's root),
 * and nothing is freshened here.
 */
export async function freshen(cwd, { force = false, cap = INLINE_CAP, start } = {}) {
  const res = { view: null, partial: false, changed: 0, why: '', borrowed: false };
  let ro;
  try {
    ro = openSearchDb({ transcripts: false });
    const views = viewsOf(ro);
    const view = viewContaining(views, cwd);
    const own = checkoutRootOf(cwd);
    if (own && !(view && normPath(own) === normPath(view.path))) {
      const need = viewNeed(ro, own);
      if (need.state === 'needs-view' || (view && need.state !== 'has-view')) {
        res.kick = kickNewView(ro, own, start ? { start } : {});
        res.own = own;
        res.view = view; res.borrowed = true; res.why = 'no view of its own yet';
        return res;
      }
    }
    if (!view) return res;
    res.view = view;
    const head = readHead(view.path);
    const moved = !!(head && view.head && head !== view.head);
    const due = force || !view.swept_at || Date.now() - view.swept_at >= SWEEP_MIN_MS;
    const dirtyPending = existsSync(dirtyFile(view));
    if (!dirtyPending && !moved && !due) return res;
    // A background build holds the write lock for minutes: do not wait for it (the 3 s lock wait would hit every grep);
    // report partial at once so the caller runs the real command. Dirty paths stay queued for the next freshen.
    if (!force) { const h = lockHolder(); if (h && h.pid !== process.pid) { res.partial = true; res.why = 'index writer busy'; return res; } }
    closeDb(ro); ro = null;
    const taken = dirtyPending ? takeDirty(view) : { paths: [], done() {} };
    const dirty = taken.paths;
    let handled = false;
    try {
    const db = openCodeDb({ busyTimeoutMs: 300 });
    try {
      const parser = await loadParser();
      let kick = false;
      if (dirty.length) {
        if (dirty.length > cap) { res.partial = true; kick = true; res.why = 'dirty over cap'; }
        else {
          const r = await reindexPaths(db, view.path, dirty, { parser });
          res.changed += (r.added || 0) + (r.changed || 0) + (r.deleted || 0);
          if (r.ok === false || r.errors > 0 || r.skipped > 0) { res.partial = true; res.why = `dirty paths not all indexed${r.reason ? `: ${r.reason}` : ''}`; } else handled = true;
        }
      }
      const reindex = async ({ root, head: h, changes, full, partial }) => {
        if (full || partial || changes.length > cap) { res.partial = true; kick = true; res.why = full ? 'head moved, no diff' : 'changes over cap'; throw new Error('over-cap'); }
        if (changes.length) { const r = await reindexPaths(db, root, changes.map((c) => c.path), { parser }); res.changed += (r.added || 0) + (r.changed || 0) + (r.deleted || 0); }
        writeView(db, () => db.prepare('UPDATE view SET head = ?, synced_at = ? WHERE view_id = ?').run(h || view.head, Date.now(), view.view_id));
      };
      // A HEAD move is caught up at once, whatever the last sweep's age.
      const sw = await sweepViews(db, { viewId: view.view_id, mode: 'quick', minIntervalMs: force || moved ? 0 : SWEEP_MIN_MS, reindex, userDirs: undefined });
      for (const v of sw.views) if (v.status === 'error' || v.status === 'missing') { res.partial = true; res.why = res.why || `sweep ${v.status}${v.error ? `: ${String(v.error).slice(0, 40)}` : ''}`; }
      if (kick) startWorker({ kind: 'view', root: view.path, excludes: String(opt('code_store_excludes', '')) });
    } finally { closeDb(db); }
    } finally { taken.done(handled); }
  } catch (e) { res.partial = true; res.why = String(e?.message || e).slice(0, 80); } finally { closeDb(ro); }
  return res;
}

// ---------- query commands ----------
/**
 * Git Bash turns a first word that starts with `/` into a path under its install folder before this program sees it (`/api/users` arrives as
 * `C:/Program Files/Git/api/users`). Undo that for the first word, so the search is for what was typed. Only in an MSYS shell (MSYSTEM set) and
 * only when the word begins with the install folder (EXEPATH, which Git Bash sets).
 */
export function unrewriteMsysQuery(pos, env = process.env) {
  const first = String(pos[0] ?? '');
  if (!env.MSYSTEM || !first) return pos;
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const base = norm(env.EXEPATH);
  if (!base) return pos;
  const w = norm(first);
  if (w.length <= base.length || w.slice(0, base.length).toLowerCase() !== base.toLowerCase() || w[base.length] !== '/') return pos;
  return [w.slice(base.length), ...pos.slice(1)];
}

async function cmdSearch({ flags, pos: posIn }) {
  const t0 = Date.now();
  const pos = unrewriteMsysQuery(posIn);
  // For --kind transcript, --cwd is a filter on the session's working directory, not the place the search runs from.
  const trKind = flags.kind === 'transcript';
  let cwd = (!trKind && flags.cwd) || process.cwd();
  // The transcript store is off by default: say so in one line instead of searching (and finding nothing).
  if (trKind && opt('transcript_store', false) !== true) {
    const line = 'transcript store is off (setting transcript_store), so --kind transcript is not searched';
    out(flags.json ? JSON.stringify({ ok: true, kind: 'transcript', hits: [], total: 0, has_more: false, empty: true, transcriptStore: 'off', note: line }) : line);
    row('query', { agent: agentOf(flags['agent-id']), kind: 'transcript', scope: 'all', hits: 0, ambiguous: false, empty: true, outcome: 'off', has_more: false, out_chars: line.length, ms: Date.now() - t0, source: process.env.CODE_INDEX_SOURCE || 'cli' });
    return 0;
  }
  if (!sqliteAvailable() || !existsSync(codeDbPath())) {
    // No index at all: search the folder's own files; if that cannot be done (not a checkout, git missing or failing) the old message stays.
    const root = checkoutRootOf(cwd); const rel = pathInside(root, flags.path);
    const tf = root && rel !== null && canFallBack({ kind: flags.kind, scope: flags.scope, cursor: flags.cursor, query: pos.join(' ') }) ? textFallback(pos.join(' '), root, { path: rel }) : null;
    out(tf?.ok ? (flags.json ? JSON.stringify({ ok: true, index: 'none', textSearch: fallbackJson('no-index', tf) }) : fallbackReply('no-index', tf, { langIgnored: !!flags.lang }))
      : 'index: none\nerror: code index not built (run: code-index.mjs build); use grep instead\nhas_more: no');
    return 0;
  }
  // `--path` naming a folder or file of another checkout searches that checkout (as `--cwd` would), limited to the path; an explicit --cwd wins.
  let pathArg = flags.path; let otherNote = ''; let scopeArg = flags.scope; let rewritten = false;
  if (!trKind && !flags.cwd && flags.path) {
    const tgt = resolvePathTarget(flags.path, cwd);
    if (tgt.kind === 'error') {
      out(flags.json ? JSON.stringify({ ok: false, error: tgt.error }) : formatSearch({ ok: false, error: tgt.error }).text);
      row('query', { agent: agentOf(flags['agent-id']), kind: flags.kind || 'any', scope: flags.scope || 'here', hits: 0, ambiguous: false, empty: false, outcome: 'error', has_more: false, ms: Date.now() - t0, source: process.env.CODE_INDEX_SOURCE || 'cli' });
      return 0;
    }
    if (tgt.kind === 'other') { cwd = tgt.root; pathArg = tgt.path; otherNote = otherCheckoutNote(tgt.root); scopeArg = 'here'; } // that checkout only, whatever --scope says
    else if (tgt.path !== undefined) { pathArg = tgt.path; rewritten = true; } // this checkout, spelled as a shell would (`.`, `..`, `~/x`, `/c/x`)
  }
  let fr = await freshen(cwd);
  const kick0 = fr.kick;
  // The first query in a new worktree waits a little for the folder's own view and answers from it (freshen has started the job).
  if (fr.borrowed && !trKind && (!scopeArg || scopeArg === 'here')) fr = await awaitOwnView(fr, cwd);
  const db = openSearchDb({});
  try {
    const budget = Number(flags.budget) > 0 ? Number(flags.budget) : Number(opt('code_index_budget_tokens', 1500)) || 1500;
    const trFiltered = trKind && !!(flags.session || flags.since || flags.cwd);
    const result = search(db, pos.join(' '), { kind: flags.kind, scope: scopeArg || (trFiltered ? 'all' : undefined), cwd, session: trKind ? flags.session : undefined, since: trKind ? flags.since : undefined, cwdPrefix: trKind ? flags.cwd : undefined, lang: flags.lang, path: pathArg, fallbackPath: otherNote || rewritten ? flags.path : undefined, limit: flags.limit, cursor: flags.cursor, nameFallback: true, currentHead: (v) => readHead(v.path) });
    if (fr.partial && result.header) result.header = result.header.replace(/ (fresh|stale\(.*\))$/, ' partial');
    if (otherNote && result.header) result.header += otherNote;
    let text = '';
    const q = pos.join(' ').trim();
    // The index cannot answer for this folder (no copy of its own, one still being built, or a partial one that found nothing): search its files
    // instead and say so in one line. The other copy's hits are not shown then, they are another checkout's lines.
    const state = !trKind && result.ok !== false ? incompleteState(fr, result) : '';
    const root = checkoutRootOf(cwd); const rel = pathInside(root, pathArg);
    let tf = state && root && rel !== null && canFallBack({ kind: result.kind, scope: scopeArg, cursor: flags.cursor, query: q }) ? textFallback(q, root, { path: rel }) : null;
    // A qualified name that found only the hits of its last part: if the text search finds nothing either, that reply stands as it is.
    if (tf?.ok && result.lastPart && !tf.hits.length) tf = null;
    if (tf?.ok) {
      // hits stay empty: another checkout's hits next to textSearch would mislead a caller that reads only hits; empty says whether the text search found something.
      if (flags.json) { Object.assign(result, { hits: [], total: 0, has_more: false, cursor: null, empty: !tf.hits.length, textSearch: fallbackJson(state, tf) }); text = JSON.stringify(result); }
      else text = fallbackReply(state, tf, { langIgnored: !!flags.lang });
    } else if (!q && !trKind && pathArg && result.error === 'empty query') {
      // No name, but one file: its outline (the same answer as `outline <file>`; a folder or an unindexed file keeps the "empty query" error).
      const o = outline(db, pathArg, { cwd, currentHead: (v) => readHead(v.path) });
      if (o.ok !== false) { if (fr.partial && o.header) o.header = o.header.replace(/ (fresh|stale\(.*\))$/, ' partial'); text = flags.json ? JSON.stringify(o) : formatOutline(o); }
    }
    if (!text) text = flags.json ? JSON.stringify(result) : formatSearch(result, { budgetTokens: budget }).text;
    out(text);
    row('query', { ...provenance({ agent: flags['agent-id'], cwd, fr, kick0, answer: tf?.ok ? null : result }), kind: result.kind, scope: result.scope, hits: result.total ?? result.hits.length, ambiguous: !!result.ambiguous, empty: !!result.empty, outcome: result.ok === false ? 'error' : result.empty ? 'empty' : result.ambiguous ? 'ambiguous' : 'answered', has_more: !!result.has_more, ...(result.nameFallback ? { name_fallback: result.nameFallback.found ? 'answered' : 'empty', names: result.nameFallback.names.length } : {}), out_chars: text.length, budget, ms: Date.now() - t0, source: process.env.CODE_INDEX_SOURCE || 'cli' });
  } finally { closeDb(db); }
  return 0;
}

async function cmdOutline({ flags, pos }) {
  let cwd = flags.cwd || process.cwd();
  if (!sqliteAvailable() || !existsSync(codeDbPath())) { out('error: code index not built'); return 0; }
  const t0 = Date.now();
  // A file of another checkout is looked up in that checkout (as `--cwd` would); an explicit --cwd wins.
  let file = pos[0] || ''; let otherNote = '';
  if (!flags.cwd && file) {
    const tgt = resolvePathTarget(file, cwd, 'file');
    if (tgt.kind === 'error') {
      out(flags.json ? JSON.stringify({ ok: false, error: tgt.error }) : formatOutline({ ok: false, error: tgt.error }));
      row('outline', { agent: agentOf(flags['agent-id']), outcome: 'error', out_chars: tgt.error.length, ms: Date.now() - t0 });
      return 0;
    }
    if (tgt.kind === 'other') { cwd = tgt.root; file = tgt.path; otherNote = otherCheckoutNote(tgt.root, 'file'); }
    else if (tgt.path !== undefined) file = tgt.path;
  }
  let fr = await freshen(cwd);
  const kick0 = fr.kick;
  if (fr.borrowed) fr = await awaitOwnView(fr, cwd, { limitMs: newViewWaitMs(process.env, OUTLINE_WAIT_MS) });
  const db = openSearchDb({ transcripts: false });
  try {
    const o = outline(db, file, { cwd, symbol: flags.symbol, currentHead: (v) => readHead(v.path) });
    if (fr.partial && o.header) o.header = o.header.replace(/ (fresh|stale\(.*\))$/, ' partial');
    if (otherNote && o.header) o.header += otherNote;
    const text = flags.json ? JSON.stringify(o) : formatOutline(o);
    out(text);
    // its own action, not a 'query' row: the search counts in the ledger and the stats stay what they were
    row('outline', { ...provenance({ agent: flags['agent-id'], cwd, fr, kick0, answer: o }), outcome: o.ok === false ? 'error' : o.symbols?.length ? 'answered' : 'empty', out_chars: text.length, ms: Date.now() - t0 });
  } finally { closeDb(db); }
  return 0;
}

function execOriginalAt(orig, cwd, reason, t0 = Date.now(), who = {}) {
  // cmd joins this row to the hook's rewrite row of the same command (a short hash, never the command text)
  row('fallback-exec', { ...who, reason, source: 'rewrite', cmd: cmdKey(orig), ms: Date.now() - t0 });
  // Git Bash (never System32's WSL bash.exe); with none, the command's own words run directly. Never a cmd.exe shell.
  const res = runOriginal(orig, { cwd });
  if (res.error) { writeSync(2, `code-index: cannot run the original command: ${String(res.error.message || res.error).slice(0, 120)}\n`); return 127; }
  if (res.stdout?.length) writeSync(1, res.stdout);
  if (res.stderr?.length) writeSync(2, res.stderr);
  return res.status ?? 1;
}

async function cmdGrep(argv) {
  const i = argv.indexOf('--orig');
  const args = i >= 0 ? argv.slice(0, i) : argv;
  const orig = i >= 0 && argv[i + 1] ? Buffer.from(argv[i + 1], 'base64').toString('utf8') : `grep ${args.map((a) => (/^[\w./=:@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ')}`;
  const cwd = process.cwd();
  const t0 = Date.now();
  const ai = argv.indexOf('--agent-id');
  const agent = agentOf(ai >= 0 ? argv[ai + 1] : null);
  // who asked and where the answer came from; `from` is 'none' for a fallback (the real command answered, not the index)
  let who = { agent, folder: hashId(normPath(checkoutRootOf(cwd) || cwd)), from: 'none' };
  const execOriginal = (o, c, reason) => execOriginalAt(o, c, reason, t0, who);
  try {
    if (!sqliteAvailable() || !existsSync(codeDbPath())) return execOriginal(orig, cwd, 'no index');
    const fr = await freshen(cwd);
    // A folder with no view of its own never answers from another checkout's copy: the real grep runs (the folder's files may differ).
    if (fr.borrowed) { who = { ...who, kick: fr.kick ? (fr.kick.started ? 'started' : String(fr.kick.reason || 'none')) : null }; return execOriginal(orig, cwd, 'no view of its own yet'); }
    if (!fr.view) return execOriginal(orig, cwd, 'not in an indexed view');
    if (fr.partial) return execOriginal(orig, cwd, 'index partial');
    const db = openSearchDb({ transcripts: false });
    let r;
    try {
      // A view tokenized by an older tokenizer lacks token forms the lookup relies on: its candidate lists can miss real matches.
      // The decision is per view: one view that is stuck does not switch the rewrite off in the views that are already rebuilt.
      if (viewTokenizerStale(db, fr.view.view_id)) r = { handled: false, reason: 'index built by an older tokenizer', code: 'tokenizer-old' };
      else r = runGrepCommand(orig, { root: fr.view.path, cwd, index: dbIndex(db, fr.view.view_id), extra: [] });
    } finally { closeDb(db); }
    if (!r || !r.handled) return execOriginal(orig, cwd, r?.code ? `pass:${r.code}` : `not handled: ${r?.reason || 'unknown'}`.slice(0, 120));
    if (r.output?.length) writeSync(1, r.output);
    row('query', { ...who, from: 'own', kind: 'grep', scope: 'here', hits: r.matches.length, empty: !r.matches.length, outcome: r.matches.length ? 'answered' : 'empty', out_chars: r.output ? r.output.length : 0, ms: Date.now() - t0, source: 'rewrite', cmd: cmdKey(orig) });
    return r.exitCode;
  } catch (e) { return execOriginal(orig, cwd, 'error'); }
}

// ---------- upkeep commands ----------
const searchRoots = (flags) => (flags.root && flags.root.length ? flags.root : csv(opt('code_store_roots', ''))).map((r) => resolve(r));

async function cmdBuild({ flags }) {
  const roots = searchRoots(flags);
  const cwdRoot = roots.length ? roots : [process.cwd()];
  const job = { kind: 'build', searchRoots: cwdRoot, excludes: String(opt('code_store_excludes', '')) };
  if (flags.background) { const r = startWorker(job); out(`build ${r.started ? 'started in the background' : `not started (${r.reason})`}${r.queued ? ' (queued)' : ''}`); row('index', { kind: 'build', outcome: r.started ? 'kicked' : r.reason }); return 0; }
  const t0 = Date.now();
  let r;
  if (queueScript() && !flags.direct) {
    const dir = join(codeIndexDir(), 'jobs'); mkdirSync(dir, { recursive: true });
    const jf = join(dir, `${Date.now()}-fg.json`); writeFileSync(jf, JSON.stringify(job));
    const plan = planWorker(jf, job);
    const sp = spawnSync(plan.file, plan.args, { windowsHide: true, stdio: 'ignore' });
    out(`build ${sp.status === 0 ? 'finished' : `exited ${sp.status}`} through the resource queue; see build.log`);
    row('index', { kind: 'build', ms: Date.now() - t0, outcome: sp.status === 0 ? 'ok' : `exit ${sp.status}` });
    return 0;
  }
  r = await runJob(job);
  if (!r.ran) { out(`build skipped (${r.reason})`); row('index', { kind: 'build', outcome: r.reason }); return 0; }
  const files = r.results.reduce((n, x) => n + (x.files || 0), 0);
  out(`build: ${r.results.length} view(s), ${files} file(s) in ${Date.now() - t0} ms`);
  row('index', { kind: 'build', files, ms: Date.now() - t0, outcome: 'ok' });
  return 0;
}

// view [--root P]: ask for the own view of one new worktree (ONE single-folder job). The edit hook calls it, detached; what to do is decided here, from the store.
async function cmdView({ flags }) {
  const t0 = Date.now();
  if (!sqliteAvailable() || !existsSync(codeDbPath())) { out('view: no index'); return 0; }
  const ro = openSearchDb({ transcripts: false });
  let k;
  try { k = kickNewView(ro, flags.root || process.cwd(), { paused: false }); } finally { closeDb(ro); }
  out(`view: ${k.started ? 'started in the background' : `not started (${k.reason})`}`);
  row('index', { kind: 'view', ms: Date.now() - t0, outcome: k.started ? 'kicked' : k.reason });
  return 0;
}

async function cmdCatchup({ flags }) {
  const t0 = Date.now();
  if (!sqliteAvailable() || !existsSync(codeDbPath())) { out('catchup: no index'); return 0; }
  const fr = await freshen(flags.cwd || process.cwd(), { force: true });
  if (fr.borrowed) { out('catchup: this folder has no view of its own yet; it is being built in the background'); row('index', { kind: 'catchup', files: 0, ms: Date.now() - t0, outcome: 'own-view-pending' }); return 0; }
  out(fr.view ? `catchup: ${fr.view.repo_key}@${fr.view.branch || 'detached'} ${fr.partial ? `partial (${fr.why}); background pass started` : `${fr.changed} file(s) updated`}` : 'catchup: not inside an indexed view');
  row('index', { kind: 'catchup', files: fr.changed, ms: Date.now() - t0, outcome: fr.partial ? 'partial' : 'ok' });
  return 0;
}

// A `sweep --landed` that meets a busy lock is kept in <state>/code-index/landed-pending.json ([{ branch, at }]); the next normal sweep replays it.
const LANDED_KEEP_MS = 3 * 24 * 3600 * 1000;
const landedFile = () => join(codeIndexDir(), 'landed-pending.json');
function readLanded(now = Date.now()) {
  try { const l = JSON.parse(readFileSync(landedFile(), 'utf8')); return Array.isArray(l) ? l.filter((e) => e && typeof e.branch === 'string' && now - Number(e.at || 0) < LANDED_KEEP_MS) : []; } catch { return []; }
}
function writeLanded(list) {
  const f = landedFile();
  try {
    if (!list.length) { try { unlinkSync(f); } catch { /* gone */ } return true; }
    mkdirSync(codeIndexDir(), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(list.slice(-50))); renameSync(tmp, f); return true;
  } catch { return false; } // best effort
}
// The queue's read-modify-write runs under a small exclusive lock file (create-exclusive, stale after 10 s), so two busy --landed sweeps
// cannot each read the old list and lose the other's entry. Returns false when the lock was not had within ~2 s (the caller reports "could not be queued").
function updateLanded(fn) {
  const lock = `${landedFile()}.lock`;
  try { mkdirSync(codeIndexDir(), { recursive: true }); } catch { return false; }
  const until = Date.now() + 2000;
  let held = false;
  while (!held && Date.now() < until) {
    try { closeSync(openSync(lock, 'wx')); held = true; } catch {
      try { if (Date.now() - statSync(lock).mtimeMs > 10000) unlinkSync(lock); } catch { /* raced */ }
      if (!held) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  if (!held) return false;
  try { return writeLanded(fn(readLanded())); } finally { try { unlinkSync(lock); } catch { /* gone */ } }
}
const queueLanded = (branch) => updateLanded((l) => [...l.filter((e) => e.branch !== branch), { branch, at: Date.now() }]);
/** Drop the worktree and branch views of `branch` and the content only they used. Returns { ran, rows, n }; ran is false when the lock was busy. */
function dropLandedViews(db, branch, tryFn = (fn) => tryWriteView(db, fn)) {
  let rows = []; let n = 0;
  const ran = tryFn(() => {
    rows = db.prepare("SELECT view_id, path, kind FROM view WHERE branch = ? AND kind != 'main'").all(branch);
    for (const v of rows) db.prepare('DELETE FROM view WHERE view_id = ?').run(v.view_id);
    n = gcOrphanContent(db); // re-entrant: the same lock hold
    settleTokenizerMark(db); // the dropped views may have been the last stale ones
  });
  return { ran, rows, n };
}

async function cmdSweep({ flags }) {
  if (!sqliteAvailable() || !existsSync(codeDbPath())) { out('sweep: no index'); return 0; }
  const db = openCodeDb({ busyTimeoutMs: 1000 });
  try {
    if (flags.landed) {
      const { ran, rows, n } = dropLandedViews(db, flags.landed);
      if (!ran) {
        const kept = queueLanded(flags.landed);
        out(`sweep: the index is being written by another process; ${kept ? `views of ${flags.landed} are queued and the next sweep drops them` : `views of ${flags.landed} could not be queued and stay until they vanish or a later --landed run`}`);
        row('sweep', { views_dropped: 0, landed: hashId(flags.landed), busy: 1 });
        return 0;
      }
      updateLanded((l) => l.filter((e) => e.branch !== flags.landed));
      out(`sweep: dropped ${rows.length} view(s) of ${flags.landed}; ${n} orphan content row(s) removed`);
      row('sweep', { views_dropped: rows.length, landed: hashId(flags.landed) });
      return 0;
    }
    removeLegacyCodeGraph(db);
    const parser = await loadParser();
    const dropped = []; let changed = 0;
    // The first busy lock ends this sweep's writes: each further attempt would wait the full lock wait again. What was skipped is asked for
    // again by the next sweep (a vanished view is still gone then; a landed request stays queued). Nothing here throws out of the sweep.
    let lockBusy = false;
    const tryOnce = (fn) => { if (lockBusy) return false; const ok = tryWriteView(db, fn); if (!ok) lockBusy = true; return ok; };
    // Replay the landed requests an earlier busy lock left queued.
    let replayed = 0;
    const queued = readLanded();
    const replayedBranches = new Set();
    for (const e of queued) {
      if (!dropLandedViews(db, e.branch, tryOnce).ran) break;
      replayed++; replayedBranches.add(e.branch);
    }
    if (replayedBranches.size) updateLanded((l) => l.filter((e) => !replayedBranches.has(e.branch)));
    // A view is missing when its folder is gone, or the folder is there but empty of its .git entry (a removed worktree whose folder stayed).
    for (const v of viewsOf(db)) if ((!existsSync(v.path) || repoEntryGone(v.path)) && tryOnce(() => db.prepare('DELETE FROM view WHERE view_id = ?').run(v.view_id))) dropped.push(v.path);
    if (dropped.length) tryOnce(() => settleTokenizerMark(db)); // the dropped views may have been the last stale ones
    // A whole-view pass (a stale tokenizer after an upgrade, a head move with no diff) is heavy: it goes to one queued, below-normal worker
    // (job kind 'views', single-flight through a pending marker, the store lock taken per root), never a normal-priority loop in this process. The throw leaves the view's
    // sweep stamp and snapshot untouched, so a pass that did not run is asked for again by the next sweep.
    const fullRoots = [];
    const r = await sweepViews(db, { mode: 'full', reindex: async ({ view, root, head, changes, full }) => {
      if (full) { fullRoots.push(root); throw new Error('deferred'); }
      await reindexPaths(db, root, changes.map((c) => c.path), { parser });
      writeView(db, () => db.prepare('UPDATE view SET head = ?, synced_at = ? WHERE view_id = ?').run(head || view.head, Date.now(), view.view_id));
    } });
    // Deferred views are not changes: their paths were not indexed here, the worker does the whole pass. Count them apart.
    const isDeferred = (v) => v.status === 'error' && v.error === 'deferred';
    const deferred = r.views.filter(isDeferred).length;
    changed = r.views.filter((v) => v.status !== 'error').reduce((n, v) => n + v.changes.length, 0);
    let fullNote = '';
    if (fullRoots.length) {
      const w = startWorker({ kind: 'views', roots: fullRoots, excludes: String(opt('code_store_excludes', '')) });
      fullNote = `, ${fullRoots.length} full pass(es) ${w.started ? `started in the background${w.queued ? ' (queued)' : ''}` : w.reason === 'pending' ? 'already queued or running' : `not started (${w.reason})`}`;
    }
    // "0 view(s)" with every view deferred must not read as "nothing swept": say how many went to the worker, and that a busy lock cut writes short.
    const notes = `${deferred ? `, ${deferred} view(s) deferred to the background pass` : ''}${replayed ? `, ${replayed} landed branch(es) replayed` : ''}${lockBusy ? ', index busy: some writes left for the next sweep' : ''}`;
    // Files that were stored without symbols (an older build, or a grammar that arrived later): one single-flight background refill for the whole store.
    const fill = kickRefill();
    if (fill.started) fullNote += ', symbol refill started in the background';
    out(`sweep: ${r.views.length - deferred} view(s), ${changed} change(s), ${dropped.length} missing view(s) dropped${notes}${fullNote}`);
    row('sweep', { views_dropped: dropped.length, views: r.views.length - deferred, changes: changed, full_passes: fullRoots.length, deferred, ...(replayed ? { landed_replayed: replayed } : {}), ...(lockBusy ? { busy: 1 } : {}) });
  } finally { closeDb(db); }
  return 0;
}

// The parser (tree-sitter runtime and grammars) and the symbol refill. Both normally run by themselves from the build and the sweep; these are for looking and for a manual push.
async function cmdGrammars({ flags }) {
  if (flags.fetch) {
    const r = await ensureGrammarsBackoff({ force: true });
    out(r.reason === 'complete' ? 'grammars: all installed' : `grammars: ${r.reason}${r.installed.length ? `, installed ${r.installed.join(', ')}` : ''}${Object.keys(r.failed).length ? `; failed: ${Object.entries(r.failed).map(([k, v]) => `${k} (${String(v).slice(0, 80)})`).join(', ')}` : ''}`);
  }
  if (!sqliteAvailable() || !existsSync(codeDbPath())) { if (!flags.fetch) out('grammars: no index yet; the first build installs them'); return 0; }
  const db = openSearchDb({ transcripts: false });
  try {
    const st = symbolsState(db);
    out(flags.json ? JSON.stringify(st) : st.text);
  } finally { closeDb(db); }
  return 0;
}

async function cmdRefill({ flags }) {
  if (!sqliteAvailable() || !existsSync(codeDbPath())) { out('refill: no index'); return 0; }
  if (flags.direct) {
    const t0 = Date.now();
    const r = await runJob({ kind: 'refill', budgetMs: Number(flags.minutes) > 0 ? Number(flags.minutes) * 60000 : undefined });
    if (!r.ran) { out(`refill skipped (${r.reason})`); return 0; }
    const x = r.results[0] || {};
    out(`refill: ${r.reason || 'done'}, ${x.files || 0} file(s) filled, ${x.failed || 0} left text-only, ${x.symbols || 0} symbol(s) in ${Date.now() - t0} ms, store lock held ${x.lockMs || 0} ms in total (longest ${x.lockMaxMs || 0} ms); ${r.remaining || 0} still to go`);
    return 0;
  }
  const r = kickRefill();
  out(`refill ${r.started ? 'started in the background' : `not started (${r.reason})`}${r.queued ? ' (queued)' : ''}`);
  return 0;
}

async function cmdGc() {
  if (!sqliteAvailable() || !existsSync(codeDbPath())) { out('gc: no index'); return 0; }
  const t0 = Date.now();
  const db = openCodeDb({ busyTimeoutMs: 2000, attachTranscripts: true });
  try {
    const n = gcOrphanContent(db);
    const ic = db.prepare('PRAGMA integrity_check').get();
    const keep = Number(opt('transcript_store_keep_days', 0)) || 0;
    const pr = keep ? pruneOlderThan(db, keep, { schema: 'tr' }) : { sessions: 0 };
    const anchors = checkAnchors(db);
    writeFileSync(join(codeIndexDir(), 'gc.json'), JSON.stringify({ at: Date.now() }));
    out(`gc: ${n} orphan content row(s), integrity ${Object.values(ic)[0]}, ${pr.sessions} session(s) pruned, ${anchors.checked} anchor(s) checked`);
    row('index', { kind: 'gc', ms: Date.now() - t0, outcome: 'ok' });
  } finally { closeDb(db); }
  return 0;
}

// ---------- transcripts ----------
function transcriptFiles(sessionId) {
  const root = join(claudeDir(), 'projects');
  const files = [];
  let projects = [];
  try { projects = readdirSync(root); } catch { return files; }
  for (const p of projects) {
    const d = join(root, p);
    let names = [];
    try { names = readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (n.endsWith('.jsonl')) { if (!sessionId || n === `${sessionId}.jsonl`) files.push(join(d, n)); }
      else if (!sessionId || n === sessionId) {
        try { for (const s of readdirSync(join(d, n, 'subagents'))) if (s.endsWith('.jsonl')) files.push(join(d, n, 'subagents', s)); } catch { /* none */ }
      }
    }
  }
  files.sort((a, b) => { try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; } });
  return files;
}

async function cmdIngest({ flags }) {
  if (!flags.session && !flags.backfill) { out('ingest: give --session <id> or --backfill'); return 1; }
  const t0 = Date.now();
  const files = transcriptFiles(flags.backfill ? '' : flags.session);
  const db = openCodeDb({ attachTranscripts: true, busyTimeoutMs: 2000 });
  try {
    const t = ingestMany(db, files, { schema: 'tr' });
    linkUnlinkedSessions(db, viewsOf(db), { schema: 'tr' });
    out(`ingest: ${t.files} file(s), ${t.entries} entr(ies), ${t.unchanged} unchanged, ${t.errors} error(s)`);
    row('index', { kind: 'ingest', files: t.files, bytes: t.bytes, ms: Date.now() - t0, outcome: t.errors ? 'errors' : 'ok' });
  } finally { closeDb(db); }
  return 0;
}

async function cmdPurge({ flags }) {
  if (!flags.transcripts) { out('purge: only --transcripts is supported'); return 1; }
  const db = openCodeDb({ attachTranscripts: true });
  try { const r = purgeTranscripts(db, { schema: 'tr' }); out(`purge: ${r.sessions} session(s), ${r.entries} entr(ies) dropped`); } finally { closeDb(db); }
  return 0;
}

// ---------- status, plan, stats, migrate ----------
function ago(ms) { if (!ms) return 'never'; const s = Math.round((Date.now() - ms) / 1000); return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; }

function cmdStatus({ flags }) {
  if (!sqliteAvailable()) { out('code index: node:sqlite is not available'); return 0; }
  if (!existsSync(codeDbPath())) { out('code index: not built'); return 0; }
  const db = openSearchDb({ transcripts: false });
  try {
    const rows = db.prepare(`SELECT v.*, r.key AS repo_key, (SELECT COUNT(*) FROM view_file f WHERE f.view_id = v.view_id) AS files FROM view v JOIN repo r ON r.repo_id = v.repo_id
      WHERE v.state = 'live' ORDER BY r.key, v.kind, v.path`).all();
    const lines = rows.map((v) => {
      const head = readHead(v.path);
      const fresh = !v.synced_at ? 'stale(not synced)' : head && v.head && head !== v.head ? 'stale(head moved)' : 'fresh';
      return { repo: v.repo_key, branch: v.branch || 'detached', kind: v.kind, files: Number(v.files), freshness: fresh, synced: ago(v.synced_at), swept: ago(v.swept_at), path: v.path };
    });
    if (flags.json) { out(JSON.stringify(lines)); return 0; }
    // "Brought up to date" is the newest of: a full pass (meta last_index_at), a smaller update or catch-up (view.synced_at) and a sweep that
    // compared the disk with the index (view.swept_at). The full pass alone looks stale while smaller updates keep the index current.
    const fullPass = Number(getMeta(db, 'last_index_at')) || 0;
    const upToDate = Math.max(fullPass, ...rows.map((v) => Number(v.synced_at) || 0), ...rows.map((v) => Number(v.swept_at) || 0));
    out(`code index: ${lines.length} view(s), ${upToDate ? `brought up to date ${ago(upToDate)}` : 'not brought up to date yet'}, last full pass ${ago(fullPass)}`);
    try { out(symbolsState(db).text); } catch { /* a status line must not fail the command */ }
    for (const l of lines) out(`${l.repo}@${l.branch} ${l.kind} ${l.files} files ${l.freshness} synced ${l.synced} swept ${l.swept}`);
  } finally { closeDb(db); }
  return 0;
}

function cmdPlan({ flags }) {
  const roots = searchRoots(flags);
  const plan = []; let files = 0; const oids = new Set();
  for (const repo of discoverRepos(roots.length ? roots : [process.cwd()])) {
    const vs = listViews(repo).filter((v) => !v.prunable);
    for (const v of (vs.length ? vs : [{ path: repo }])) {
      const o = git(v.path, ['ls-files', '-s']) || '';
      let n = 0;
      for (const l of o.split('\n')) { const m = /^\d+ ([0-9a-f]{40,64}) /.exec(l); if (m) { n++; oids.add(m[1]); } }
      files += n; plan.push({ path: v.path, files: n });
    }
  }
  const r = { views: plan.length, files, unique_blobs: oids.size, detail: plan };
  if (flags.json) out(JSON.stringify(r)); else out(`plan: ${r.views} view(s), ${r.files} tracked file(s), ${r.unique_blobs} unique blob(s)`);
  return 0;
}

/** stats --json: a cheap probe of the transcript store for other tools. Reads counts and metadata from transcripts.db only; never opens a transcript file. */
function cmdStatsProbe() {
  if (opt('transcript_store', false) !== true) { out(JSON.stringify({ enabled: false })); return 0; }
  const r = { enabled: true, sessions: 0, rows: 0, oldest: null, newest: null, sizeBytes: 0, lastIndexedAt: null };
  const iso = (n) => (n == null ? null : new Date(Number(n)).toISOString());
  try {
    for (const suffix of ['', '-wal']) { try { r.sizeBytes += statSync(transcriptsDbPath() + suffix).size; } catch { /* absent */ } }
    if (sqliteAvailable() && existsSync(transcriptsDbPath())) {
      const db = openTranscriptsDb({ readOnly: true });
      try {
        r.rows = Number(db.prepare('SELECT COUNT(*) AS n FROM entry').get().n);
        const s = db.prepare('SELECT COUNT(*) AS n, MIN(started_at) AS lo, MAX(COALESCE(ended_at, started_at)) AS hi, MAX(source_mtime) AS idx FROM session').get();
        r.sessions = Number(s.n); r.oldest = iso(s.lo); r.newest = iso(s.hi); r.lastIndexedAt = iso(s.idx);
      } finally { closeDb(db); }
    }
  } catch (e) { r.error = String(e?.message || e).slice(0, 80); }
  out(JSON.stringify(r));
  return 0;
}

function cmdStats({ flags }) {
  if (flags.json) return cmdStatsProbe();
  const since = flags.since ? parseSince(flags.since) : null;
  if (flags.since && since === null) { out('stats: --since takes a window like 7d'); return 1; }
  const unreadLogs = [];
  const rows = readLogRows('code-index.jsonl', since ? Date.now() - since : 0, unreadLogs);
  const by = {};
  for (const r of rows) (by[r.action] ||= []).push(r);
  out(`code index telemetry${flags.since ? ` (last ${flags.since})` : ''}: ${rows.length} row(s)`);
  for (const [a, rs] of Object.entries(by)) out(`  ${a}: ${rs.length}`);
  if (unreadNote(unreadLogs)) out(`  ${unreadNote(unreadLogs)}`);
  const q = (by.query || []).filter((r) => r.ms != null).map((r) => r.ms).sort((a, b) => a - b);
  if (q.length) out(`  query ms p50 ${nearestRank(q, 0.5)} p95 ${nearestRank(q, 0.95)}; empty ${(by.query || []).filter((r) => r.empty).length}`);
  const nfq = (by.query || []).filter((r) => r.name_fallback);
  if (nfq.length) out(`  name fallback (several words, searched by the names in them): ${nfq.length} (${nfq.filter((r) => r.name_fallback === 'answered').length} answered)`);
  if (by['fallback-exec']) {
    const reasons = {}; for (const r of by['fallback-exec']) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
    out(`  fallbacks: ${Object.entries(reasons).map(([k, v]) => `${k} x${v}`).join('; ')}`);
  }
  if (sqliteAvailable() && existsSync(codeDbPath())) {
    const db = openSearchDb({});
    try {
      const c = (sql) => Number(db.prepare(sql).get().n);
      out(`  store: ${c('SELECT COUNT(*) AS n FROM view WHERE state = \'live\'')} view(s), ${c('SELECT COUNT(*) AS n FROM content')} content row(s), ${c('SELECT COUNT(*) AS n FROM symbol')} symbol(s), ${c('SELECT COUNT(*) AS n FROM anchor')} anchor(s)`);
      let size = 0; try { size = statSync(codeDbPath()).size; } catch { /* none */ }
      out(`  code.db ${(size / 1048576).toFixed(1)} MB`);
      try { const t = transcriptStats(db, { schema: 'tr' }); out(`  transcripts: ${t.sessions} session(s), ${t.entries} entr(ies), ${(t.stored_bytes / 1048576).toFixed(1)} MB stored`); } catch { /* not attached */ }
    } finally { closeDb(db); }
  }
  return 0;
}

function cmdMigrate() {
  const projects = String(opt('code_graph_projects', '')).trim();
  const excludes = String(opt('code_graph_excludes', '')).trim();
  const graph = String(opt('code_graph', 'off'));
  out('# Operator config derived from the code_graph* options (printed only; nothing is written)');
  out('code_store=on');
  out('code_store_roots=<your dev root>');
  out('transcript_store=on');
  out('code_index=on');
  out(`code_index_projects=${projects}`);
  if (excludes) out(`code_store_excludes=${excludes}`);
  out('lesson_recall=on');
  out('holdout_features += code_index, lesson_recall');
  if (graph === 'off' && !projects) out('# code_graph was off and listed no projects: pick the projects for code_index_projects yourself');
  return 0;
}

// ---------- anchors ----------
function anchorLine(a) {
  const f = [['repo', a.repo], ['path', a.path], ['symbol', a.symbol], ['kind', a.kind], ['sig_hash', a.sig_hash], ['body_hash', a.body_hash], ['rev', a.rev]].filter(([, v]) => v);
  return `  - {${f.map(([k, v]) => `${k}: ${v}`).join(', ')}}`;
}
function addAnchorToFile(file, line) {
  const text = readFileSync(file, 'utf8');
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const m = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---)/.exec(text);
  if (!m) return `---${nl}anchors:${nl}${line}${nl}---${nl}${text}`;
  const body = m[2];
  const next = /^anchors:\s*$/m.test(body) ? body.replace(/^anchors:\s*$/m, `anchors:${nl}${line}`) : `${body}${nl}anchors:${nl}${line}`;
  return text.slice(0, m.index) + m[1] + next + m[3] + text.slice(m.index + m[0].length);
}

function cmdAnchor({ flags, pos }) {
  const file = pos[0];
  if (!file || !flags.repo || !flags.path) { out('anchor: usage: anchor <memory.md> --repo <key> --path <p> [--symbol <s>]'); return 1; }
  const db = openCodeDb({ busyTimeoutMs: 2000 });
  try {
    const v = db.prepare(`SELECT v.view_id, v.path, v.head FROM view v JOIN repo r ON r.repo_id = v.repo_id WHERE r.key = ? AND v.state = 'live' ORDER BY (v.kind = 'main') DESC LIMIT 1`).get(flags.repo);
    if (!v) { out(`anchor: no indexed repo ${flags.repo}`); return 1; }
    const a = { repo: flags.repo, path: String(flags.path).replace(/\\/g, '/'), rev: String(v.head || '').slice(0, 12) };
    if (flags.symbol) {
      const s = db.prepare(`SELECT s.qual, s.kind, s.sig_hash, s.body_hash FROM view_file vf JOIN symbol s ON s.content_id = vf.content_id
        WHERE vf.view_id = ? AND vf.path = ? AND s.qual = ? LIMIT 1`).get(v.view_id, a.path, flags.symbol);
      if (!s) { out(`anchor: symbol ${flags.symbol} is not indexed in ${a.path}`); return 1; }
      Object.assign(a, { symbol: s.qual, kind: s.kind, sig_hash: s.sig_hash, body_hash: s.body_hash });
    } else a.kind = 'file';
    writeFileSync(file, addAnchorToFile(file, anchorLine(a)));
    const memory = normPath(file);
    storeFrontmatterAnchors(db, memory, readMemoryAnchors(file));
    const t = checkAnchors(db, { repoKey: flags.repo });
    out(`anchor: added to ${basename(file)}; ${t.checked} anchor(s) checked`);
    row('anchor', { memory: hashId(memory), old: null, new: a.symbol ? 'fresh' : 'path-only' });
  } finally { closeDb(db); }
  return 0;
}

function cmdAnchors({ pos }) {
  const sub = pos[0];
  if (!existsSync(codeDbPath())) { out('anchors: no index'); return 0; }
  const db = openCodeDb({ busyTimeoutMs: 2000 });
  try {
    if (sub === 'check') {
      const before = new Map(db.prepare('SELECT memory, origin, idx, status FROM anchor').all().map((r) => [`${r.memory}|${r.origin}|${r.idx}`, r.status]));
      const t = checkAnchors(db);
      for (const r of db.prepare('SELECT memory, origin, idx, status FROM anchor').all()) {
        const old = before.get(`${r.memory}|${r.origin}|${r.idx}`);
        if (old !== r.status) row('anchor', { memory: hashId(r.memory), old, new: r.status });
      }
      out(`anchors: ${t.checked} checked: ${t.fresh} fresh, ${t.changed} changed, ${t.stale} stale, ${t.moved} moved, ${t.missing} missing, ${t.pathOnly} path-only`);
    } else if (sub === 'suggest') {
      const files = pos.slice(1);
      if (!files.length) { out('anchors suggest: name one or more memory files'); return 1; }
      for (const f of files) {
        let text = ''; try { text = readFileSync(f, 'utf8'); } catch { out(`${f}: unreadable`); continue; }
        const rows = suggestDerivedAnchors(db, normPath(f), text, { frontmatter: parseAnchors(text) });
        out(`${basename(f)}: ${rows.length} suggested`);
        for (const r of rows) out(`  ${r.repo_key}:${r.path}`);
      }
    } else { out('anchors: use check or suggest'); return 1; }
  } finally { closeDb(db); }
  return 0;
}

// ---------- main ----------
export async function main(argv) {
  const [cmd, ...rest] = argv;
  const a = cmd === 'grep' ? null : parseArgs(rest);
  try {
    switch (cmd) {
      case 'search': return await cmdSearch(a);
      case 'outline': return await cmdOutline(a);
      case 'grep': return await cmdGrep(rest);
      case 'status': return cmdStatus(a);
      case 'plan': return cmdPlan(a);
      case 'build': return await cmdBuild(a);
      case 'catchup': return await cmdCatchup(a);
      case 'view': return await cmdView(a);
      case 'sweep': return await cmdSweep(a);
      case 'gc': return await cmdGc();
      case 'grammars': return await cmdGrammars(a);
      case 'refill': return await cmdRefill(a);
      case 'ingest': return await cmdIngest(a);
      case 'purge': return await cmdPurge(a);
      case 'anchor': return cmdAnchor(a);
      case 'anchors': return cmdAnchors(a);
      case 'stats': return cmdStats(a);
      case 'migrate': return cmdMigrate();
      default:
        out('usage: code-index.mjs search|outline|grep|status|plan|build|catchup|view|sweep|gc|grammars|refill|ingest|purge|anchor|anchors|stats|migrate');
        return cmd ? 1 : 0;
    }
  } catch (e) {
    out(`error: ${String(e?.message || e).slice(0, 200)}`);
    return 0; // fail open
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, () => { process.exitCode = 0; });
