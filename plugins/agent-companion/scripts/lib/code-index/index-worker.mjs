// Code index worker (ADR 0011, plan 1.1 and 1.4): runs one index pass outside the session.
//
// A caller (CLI, hook kick) writes a job file and starts this file detached and hidden with startWorker(job). The worker
// takes the store's single-writer lock (<state>/code-index/lock.json; a held lock means "skip", a lock whose pid is dead or whose
// heartbeat is older than 15 minutes is broken; the holder refreshes the lock's timestamp as batches finish), drops to below-normal priority, runs the job through indexer.mjs and removes the lock.
// Large passes (kinds build and views) go through the machine resource queue when it is present (box:4, label code-index); small ones run directly.
//
// Job: { kind: 'view' | 'wtview' | 'views' | 'paths' | 'build' | 'refill', root?, roots?, paths?, searchRoots?, excludes?, retry?, budgetMs?, chain? }
//   refill -> gives files stored without symbols their symbols (grammars.mjs installs the parser first); see runRefill
//   wtview -> a new worktree's own view: the listing is made before the store lock, which is then waited for (runWtView); one marker per folder
//   view  -> reindexView(root);  views -> reindexView for each of roots (the sweep's full passes; the lock is taken and released per root);  paths -> reindexPaths(root, paths);  build -> reindexRoots(searchRoots)
// Queued kinds are single-flight through a pending marker taken before the spawn, so waiting in the queue counts as running. views has one
// marker; a build has one per root set, so a queued build of one repo does not turn away the first build of another.
// Every spawn sets windowsHide: true. Fail open: any failure is logged and the process exits 0.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync, appendFileSync, statSync, openSync, writeSync, closeSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { constants as osConstants, setPriority } from 'node:os';
import { stateRootPath, opt } from '../../../hooks/lib/context.mjs';
import { codeIndexDir, openCodeDb, closeDb, sqliteAvailable, takeLock, dropLock, lockHolder, lockPath, touchLock, adoptLock, breakStale, viewTokenizerStale, LOCK_STALE_MS } from './db.mjs';
import { reindexView, prepareViewListing, startBuildingView, PassStopped, filesMissingContent, prepareContentJobs, storePreparedContent, reindexPaths, reindexRoots, refillPrepare, refillWrite, refillNeedsWrite, refillCounts, isStaleRow, REFILL_BATCH } from './indexer.mjs';
import { ensureGrammarsBackoff, grammarStatus, noNet, writeParseFailures } from './grammars.mjs';
import { removeLegacyCodeGraph } from './sweep.mjs';
import { normPath, readHead } from './repos.mjs';

const SELF = fileURLToPath(import.meta.url);
export const QUEUE_BOX_UNITS = 4;

// The single-writer lock lives in db.mjs (the indexer, gc and anchor writes take it themselves); re-exported for callers and tests.
export { takeLock, dropLock, lockHolder, lockPath, LOCK_STALE_MS };
export const logPath = () => join(codeIndexDir(), 'build.log');
const jobsDir = () => { const d = join(codeIndexDir(), 'jobs'); try { mkdirSync(d, { recursive: true }); } catch { /* fail open */ } return d; };

function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } }

function log(line) {
  try { appendFileSync(logPath(), `${new Date().toISOString()} ${line}\n`); } catch { /* best effort */ }
}

/** Load the parser from parse.mjs when it exists and works; null (identifiers only) otherwise. */
export async function loadParser({ dir } = {}) {
  try {
    const mod = await import('./parse.mjs');
    if (typeof mod.parseFile !== 'function') return null;
    // L6 contract: parseFile(text, {language, path}) -> Promise<{ language, parse, parser, symbols, refs, idents }>, never throws.
    return { name: 'parse.mjs', parse: ({ path, text, lang }) => mod.parseFile(text, { language: lang, path, ...(dir ? { dir } : {}) }) };
  } catch { return null; }
}

/** The resource-queue launcher, or null when absent (or disabled by RESOURCE_QUEUE=0 / CI_LOCAL_LOCK=0). */
export function queueScript(env = process.env) {
  if (env.RESOURCE_QUEUE === '0' || env.CI_LOCAL_LOCK === '0') return null;
  try {
    const launcher = join(stateRootPath(), 'bin', 'resource-queue.mjs');
    if (existsSync(launcher)) return launcher;
  } catch { /* fall through */ }
  const sibling = join(dirname(SELF), '..', '..', 'resource-queue.mjs');
  return existsSync(sibling) ? sibling : null;
}

/** What to spawn for a job file: through the queue for a build or the sweep's whole-view passes when it is present, else node directly. */
export function planWorker(jobFile, job, env = process.env) {
  const direct = [SELF, '--job', jobFile];
  const q = job.kind === 'build' || job.kind === 'views' || job.kind === 'refill' ? queueScript(env) : null;
  if (q) {
    return { queued: true, file: process.execPath, args: [q, 'run', '--resource', `box:${QUEUE_BOX_UNITS}`, '--label', 'code-index', '--', process.execPath, ...direct] };
  }
  return { queued: false, file: process.execPath, args: direct };
}

// ---- single-flight for queued kinds --------------------------------------------------------------------------------
// A worker waiting in the resource queue holds no store lock, so the lock alone cannot stop a second kick from queuing another waiter
// for the same work. startWorker therefore takes a pending marker (<state>/code-index/pending-<kind>[-<scope>].json: { pid, at, token }) with an
// exclusive create BEFORE it spawns, so two callers cannot both pass. It names the spawner first and the spawned process (the queue
// wrapper, which lives from queue entry to job end, or the worker itself) once the spawn returns. The worker removes it on exit (only
// when the token is still its own); a marker whose pid is gone, or that is older than PENDING_MAX_MS (a recycled pid), is stale.
export const PENDING_KINDS = ['views', 'build', 'refill', 'wtview'];
export const PENDING_MAX_MS = 4 * 3600 * 1000;
// A single-folder pass is over in seconds: a marker older than this belongs to a worker that died (or a recycled pid), so the folder is not held for hours.
export const WTVIEW_PENDING_MAX_MS = 10 * 60 * 1000;
const pendingMaxFor = (kind) => (kind === 'wtview' ? WTVIEW_PENDING_MAX_MS : PENDING_MAX_MS);
// `scope` narrows a marker to one piece of work (a build's root set); views has none.
export const pendingPath = (kind, scope = '') => join(codeIndexDir(), `pending-${kind}${scope ? `-${scope}` : ''}.json`);
/** The marker scope of a job: a build's root set (sorted, normalised, hashed: the same set gives the same marker); other kinds have none. */
export function pendingScope(job) {
  if (job?.kind === 'wtview') return createHash('sha1').update(String(job.root || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()).digest('hex').slice(0, 12);
  if (job?.kind !== 'build') return '';
  const roots = [...new Set((job.searchRoots || []).map((r) => String(r).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()))].sort();
  return createHash('sha1').update(roots.join('\n')).digest('hex').slice(0, 12);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/** The live pending marker at `path` ({ pid, at, token }), else null. A marker being written (empty, under 5 s old) counts as held. */
export function pendingHolder(path, now = Date.now(), maxMs = PENDING_MAX_MS) {
  const raw = (() => { try { return readFileSync(path, 'utf8'); } catch { return null; } })();
  if (raw === null) return null;
  const m = readJson(path);
  if (!m) { try { return now - statSync(path).mtimeMs < 5000 ? { pid: 0, at: now, token: '' } : null; } catch { return null; } }
  if (!pidAlive(m.pid)) return null;
  return now - Number(m.at || 0) > maxMs ? null : m;
}

/**
 * A job that ends releases its marker; one that is found still there with a dead process (or past its age limit) was killed, not finished or failed
 * (a failure logs its own line). One line, so a lost job and a failed one can be told apart in build.log. A marker that is only being written is no job.
 */
function logLostJob(kind, raw, now) {
  let m = null;
  try { m = raw ? JSON.parse(raw) : null; } catch { /* half-written */ }
  if (!m || !Number.isInteger(m.pid) || m.pid <= 0) return;
  const age = Math.max(0, Math.round((now - Number(m.at || now)) / 1000));
  log(`${m.kind || kind} job was lost: ${pidAlive(m.pid) ? `it ran past its time limit (${age} s)` : `its process ${m.pid} is gone`}; it did not finish and left no result, the next ask starts it again`);
}

/** Take the pending marker for a kind (O_EXCL). Returns { path, token } or null when a live marker exists. */
export function claimPending(kind, now = Date.now(), scope = '') {
  const path = pendingPath(kind, scope);
  const token = `${process.pid}-${now}-${Math.random().toString(36).slice(2, 8)}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: now, token, kind })); } finally { closeSync(fd); }
      return { path, token };
    } catch (e) {
      if (e?.code !== 'EEXIST') return null;
      // Read the marker BEFORE judging it and hand that read to breakStale: it breaks the file only while it still holds those bytes, so a
      // live marker another claimer created in between is put back, never deleted.
      const seen = (() => { try { return readFileSync(path, 'utf8'); } catch { return null; } })();
      if (pendingHolder(path, now, pendingMaxFor(kind))) return null;
      logLostJob(kind, seen, now);
      breakStale(path, seen);
    }
  }
  return null;
}

/** Point the marker at the spawned process (only while it is still this claim). */
function bindPending(p, pid) {
  const m = readJson(p.path);
  if (!m || m.token !== p.token || !Number.isInteger(pid) || pid <= 0) return;
  const tmp = `${p.path}.${process.pid}.tmp`;
  try { writeFileSync(tmp, JSON.stringify({ ...m, pid })); renameSync(tmp, p.path); } catch { try { unlinkSync(tmp); } catch { /* gone */ } }
}

/** Remove the marker when it is still the one claimed with this token. */
export function releasePending(p) {
  if (!p || !p.path) return;
  const m = readJson(p.path);
  if (m && m.token === p.token) { try { unlinkSync(p.path); } catch { /* gone */ } }
}

/**
 * Start a worker detached and hidden and return at once. Single-flight: when the lock is held nothing starts (build, view, paths),
 * and a queued kind (views, build) also refuses while an earlier worker of that kind (for a build: of the same root set) is still queued or running ('pending').
 * A views or refill job does not look at the lock: it takes the lock per root or per batch, so a held lock only delays it.
 * Returns { started, reason, queued?, jobFile? }.
 */
export function startWorker(job, { env = process.env, spawn: spawnImpl = spawn } = {}) {
  let pending = null;
  try {
    if (!sqliteAvailable()) return { started: false, reason: 'no-sqlite' };
    if (job.kind !== 'views' && job.kind !== 'refill' && job.kind !== 'wtview' && lockHolder()) return { started: false, reason: 'locked' };
    if (PENDING_KINDS.includes(job.kind)) {
      pending = claimPending(job.kind, Date.now(), pendingScope(job));
      if (!pending) return { started: false, reason: 'pending' };
    }
    const jobFile = join(jobsDir(), `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(jobFile, JSON.stringify(pending ? { ...job, pending } : job));
    const plan = planWorker(jobFile, job, env);
    // A queued job is never started from inside another queued job (the queue ends everything a job started when it ends): what is spawned
    // here is the driver, which lives outside any lease and runs each queued slice in turn (see drive).
    const child = spawnImpl(plan.file, plan.queued ? [SELF, '--drive', jobFile] : plan.args, { detached: true, windowsHide: true, stdio: 'ignore', env, ...(job.kind === 'wtview' ? { cwd: jobsDir() } : {}) });
    child.on('error', () => { releasePending(pending); });
    child.unref();
    if (pending) { if (child.pid) bindPending(pending, child.pid); else releasePending(pending); }
    return { started: true, reason: 'started', queued: plan.queued, jobFile };
  } catch (e) {
    releasePending(pending);
    return { started: false, reason: `failed:${String(e?.message || e).slice(0, 120)}` };
  }
}

/** Seconds a views worker waits for the store lock before leaving a root to the next sweep, and the pause that lets a waiting writer in between roots. */
export const VIEWS_LOCK_WAIT_MS = 60_000;
export const VIEWS_GAP_MS = 150;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * True when the live view at `root` needs no whole-view pass any more: its token rows are current and its stored head is the repo's HEAD.
 * Those are the two reasons the sweep asks for a full pass (a stale tokenizer; a head move with no usable diff). A root with no view row
 * (a first build) or an unreadable HEAD is not current: the pass runs.
 */
export function viewIsCurrent(db, root) {
  try {
    const row = db.prepare("SELECT view_id, head FROM view WHERE path = ? AND state = 'live'").get(normPath(root));
    if (!row || viewTokenizerStale(db, row.view_id)) return false;
    const head = readHead(root);
    return !!head && head === row.head;
  } catch { return false; }
}

/**
 * The sweep's whole-view passes: the lock is taken and released per root, never held across roots, so a first build, a catch-up or a
 * path reindex that is waiting for it gets in between. A root whose lock cannot be had within the wait is left for the next sweep.
 */
async function runViews(job, opts) {
  const lp = opts.lockPath || lockPath();
  let db;
  try {
    try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    db = openCodeDb(opts.dbPath ? { path: opts.dbPath } : {});
    const parser = opts.parser !== undefined ? opts.parser : await loadParser({ dir: opts.grammars?.dir });
    const firstProjects = job.firstProjects || String(opt('code_index_projects', '')).split(/[,;\s]+/).filter(Boolean);
    const o = { parser, excludes: job.excludes || '', retry: !!job.retry, firstProjects, onProgress: () => touchLock(db) };
    const wait = Number(job.lockWaitMs ?? opts.lockWaitMs ?? VIEWS_LOCK_WAIT_MS);
    const gap = Number(job.gapMs ?? opts.gapMs ?? VIEWS_GAP_MS);
    const results = [];
    const roots = job.roots || [];
    for (let i = 0; i < roots.length; i++) {
      const r = roots[i];
      if (i > 0 && gap > 0) await sleep(gap);
      const deadline = Date.now() + wait;
      let held = takeLock({ kind: 'views' }, lp);
      while (!held && Date.now() < deadline) { await sleep(100); held = takeLock({ kind: 'views' }, lp); }
      if (!held) { log(`views: ${r} left for the next sweep (index lock busy)`); results.push({ ok: false, reason: 'locked' }); continue; }
      const undo = adoptLock(db, lp); // this process holds the lock for this root: the indexer's own write locks join it
      try {
        // Judged under the lock: a grep's freshen (a single-view worker) or an earlier pass may have rebuilt this view while this job waited.
        if (!job.force && !job.retry && viewIsCurrent(db, r)) { log(`views: ${r} is already current, pass skipped`); results.push({ ok: true, current: true }); continue; }
        results.push(await reindexView(db, r, o));
      }
      catch (e) { log(`views: ${r} failed: ${String(e?.message || e).slice(0, 120)}`); results.push({ ok: false, reason: 'failed' }); }
      finally { undo(); dropLock(lp); }
    }
    return { ran: true, results };
  } catch (e) {
    log(`job views failed: ${String(e?.message || e).slice(0, 200)}`);
    return { ran: false, reason: `failed:${String(e?.message || e).slice(0, 120)}` };
  } finally { closeDb(db); }
}

/**
 * Fetch the tree-sitter runtime and grammars that are missing. This is the one place the build path installs them: the worker runs it, so
 * no hook waits on a download. At most one fetch at a time across processes, and after a failure (offline, bad hash) the next try waits
 * 10 minutes, doubling to a 6 hour cap (grammars.mjs). A caller that supplies its own parser (tests) skips it; opts.grammars passes
 * options through to ensureGrammarsBackoff, opts.grammars === false switches it off.
 */
export async function grammarStep(opts = {}) {
  if (opts.parser !== undefined || opts.grammars === false) return null;
  try {
    const r = await ensureGrammarsBackoff(opts.grammars || {});
    if (r.ran) {
      const fails = Object.entries(r.failed).map(([k, v]) => `${k}: ${String(v).slice(0, 80)}`).join('; ');
      log(`grammars: ${r.reason}${r.installed.length ? `, installed ${r.installed.join(',')}` : ''}${fails ? `, failed (${fails}); next try ${r.nextAt ? new Date(r.nextAt).toISOString() : 'soon'}` : ''}`);
    }
    return r;
  } catch { return null; }
}

// Rows a refill can take: files without symbols, plus rows read again because their language's queries changed (indexer.mjs isStaleRow).
const workOf = (c) => c.pending + c.reread;
// Languages the refill works. .vue is listed ready by grammarStatus only with the TypeScript grammar too, but a plain JavaScript .vue file parses with
// the JavaScript grammar alone, so the refill takes .vue files then as well (a lang="ts" block waits, as an environment fault, until TypeScript is there).
export const workLanguages = (st) => (st.languages.includes('javascript') && !st.languages.includes('vue') ? [...st.languages, 'vue'] : [...st.languages]);

/** Rows of symbol work a refill could take right now (0 when no grammar is installed). Read-only; never throws. */
export function refillPending(opts = {}) {
  return refillWork(opts).pending;
}

/**
 * What a refill worker could do now: { pending: rows it can parse with the installed grammars, fetchDue: a grammar is missing, files wait for it,
 * the download is allowed (no backoff running, not switched off) }. Read-only, no network; never throws. error: true when the store could not be read.
 */
export function refillWork(opts = {}) {
  let db;
  const none = { pending: 0, fetchDue: false, error: true }; // error: the store or the status could not be read, so this says nothing about the work
  try {
    const st = grammarStatus({ cfg: opts.grammars?.cfg, dir: opts.grammars?.dir });
    db = openCodeDb({ readOnly: true, ...(opts.dbPath ? { path: opts.dbPath } : {}) });
    const c = refillCounts(db, workLanguages(st));
    const allowed = !st.complete && (opts.now ?? Date.now()) >= st.state.nextAt && (opts.noNet !== undefined ? !opts.noNet : !noNet());
    return { pending: workOf(c), fetchDue: c.waiting > 0 && allowed };
  } catch { return none; } finally { closeDb(db); }
}

/**
 * Start the refill worker when there is work for it: rows to parse now, or files stored text-only because the parser was never installed (the
 * worker fetches it first, once per backoff window). Single-flight (a pending marker), so every caller may ask.
 */
export function kickRefill(opts = {}) {
  try {
    const w = refillWork(opts);
    if (!w.pending && !w.fetchDue) {
      // Nothing left to fill: an old "unfinished" note must not make every session start run a process for nothing. A store that could not be read says nothing.
      if (!w.error) fillState(false);
      return { started: false, reason: 'nothing-to-fill' };
    }
    return startWorker({ kind: 'refill' }, opts);
  } catch (e) { return { started: false, reason: `failed:${String(e?.message || e).slice(0, 80)}` }; }
}

export const REFILL_BUDGET_MS = 5 * 60 * 1000;   // one refill job; the next one is chained while there is progress
export const REFILL_CHAIN_MAX = 40;              // at most this many chained jobs from one kick (about 3 hours of work)
export const REFILL_LOCK_WAIT_MS = 60_000;
// The store lock is held at most about a quarter of the time: one batch (its parse, its write and the pause after it) lasts at least this many times the hold.
export const REFILL_REST_FACTOR = 4;
/** Pause after a batch: the plain gap at least, and long enough that parse + write + pause is REFILL_REST_FACTOR times the hold (the parse, with the lock free, counts toward it). activeMs = parse + wait + write of this batch. */
export function refillPause(heldMs, activeMs, gapMs = VIEWS_GAP_MS) { return Math.max(gapMs, Math.round(REFILL_REST_FACTOR * heldMs - activeMs)); }
// Proof seam: AGENT_COMPANION_REFILL_BUDGET_MS shortens one job so the chained jobs can be watched without a store of 10,000 files.
const budgetFromEnv = (env = process.env) => { const n = Number(env.AGENT_COMPANION_REFILL_BUDGET_MS); return Number.isFinite(n) && n > 0 ? n : undefined; };

/**
 * Give files stored without symbols their symbols, in batches. The store lock is taken per batch (REFILL_BATCH rows) for the write only, never during parsing
 * and never held across batches, so a build or catch-up gets in between. Stops at job.budgetMs. Returns { ran, results: [{ files, ...}], remaining, progress }.
 * Per content row, not per view: a file shared by many worktrees is parsed once.
 */
async function runRefill(job, opts) {
  const lp = opts.lockPath || lockPath();
  let db;
  try {
    try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    const parser = opts.parser !== undefined ? opts.parser : await loadParser({ dir: opts.grammars?.dir });
    const st = grammarStatus({ cfg: opts.grammars?.cfg, dir: opts.grammars?.dir });
    if (!parser || !st.languages.length) return { ran: true, results: [], remaining: 0, progress: 0, reason: 'no-grammars' };
    db = openCodeDb(opts.dbPath ? { path: opts.dbPath } : {});
    const budget = Number(job.budgetMs ?? opts.budgetMs ?? budgetFromEnv() ?? REFILL_BUDGET_MS);
    const limit = Number(job.batch ?? opts.batch ?? REFILL_BATCH);
    const wait = Number(opts.lockWaitMs ?? REFILL_LOCK_WAIT_MS);
    const t0 = Date.now();
    const tot = { files: 0, failed: 0, retry: 0, symbols: 0, batches: 0, lockMs: 0, lockMaxMs: 0 };
    // Languages still being worked in this slice: one whose parser does not load is dropped (its reason is recorded for the status line) and its files wait.
    let languages = workLanguages(st);
    const blocked = {};
    const filled = new Set();
    const cursors = new Map(); // a row visited and left waiting is not met again in this slice, so a slice always ends
    let remaining = workOf(refillCounts(db, languages));
    let activeFrom = t0; // when the current batch started working (the last pause ended)
    let lockBusy = false;
    let orphans = 0; // rows met in this slice that no live view holds (file changed, moved, deleted, drive away): no slice can fill them until the file is back
    let rereadOrphans = 0; // the same for rows that wait to be read again (they have symbols; the status line does not count them)
    while (remaining > 0 && Date.now() - t0 < budget) {
      // A slice whose driver was stopped (by pid) stops too: a new driver starts the next one, and two fills never run side by side.
      if (job.driverPid && !pidAlive(job.driverPid)) { log('refill: its driver is gone, stopping'); break; }
      // Parse first with no lock (the slow part), then take the store lock only for the one short write transaction.
      const prep = await refillPrepare(db, { parser, languages, limit, cursors });
      for (const [lang, why] of Object.entries(prep.blocked)) {
        blocked[lang] = why;
        languages = languages.filter((l) => l !== lang);
        log(`refill: the parser for ${lang} does not load (${why}); its files wait, work on it stops for this slice`);
      }
      if (!prep.picked) break;
      for (const j of prep.jobs) if (j.kind === 'none') { if (isStaleRow(j.c)) rereadOrphans++; else orphans++; }
      if (refillNeedsWrite(prep.jobs)) {
        const deadline = Date.now() + wait;
        let held = takeLock({ kind: 'refill' }, lp);
        while (!held && Date.now() < deadline) { await sleep(100); held = takeLock({ kind: 'refill' }, lp); }
        if (!held) { log('refill: index lock busy, stopping until the next kick'); lockBusy = true; break; }
        const undo = adoptLock(db, lp);
        const lockT0 = Date.now();
        let r; let heldMs = 0;
        try { r = refillWrite(db, prep.jobs); }
        finally { undo(); dropLock(lp); const h = Date.now() - lockT0; tot.lockMs += h; tot.lockMaxMs = Math.max(tot.lockMaxMs, h); heldMs = h; }
        tot.files += r.filled; tot.failed += r.failed; tot.retry += r.retry; tot.symbols += r.symbols; tot.batches++;
        for (const j of prep.jobs) if (j.kind === 'ok') filled.add(j.c.lang);
        remaining = workOf(refillCounts(db, languages));
        // Rest in proportion to the hold, so the lock is taken about a quarter of the time at most (parse time already counts as rest).
        const pause = refillPause(heldMs, Date.now() - activeFrom, opts.gapMs ?? VIEWS_GAP_MS);
        await sleep(pause);
        activeFrom = Date.now();
      } else remaining = workOf(refillCounts(db, languages));
    }
    try { writeParseFailures(opts.grammars?.dir, { set: blocked, clear: [...filled].filter((l) => !blocked[l]) }); } catch { /* best effort */ }
    // What still waits after this slice, blocked languages included: the driver keeps its note while there is any. `progress` is what the driver
    // chains on: files filled or marked tried (a file that only counts one more time-limit slice, or only waits, is no progress).
    // `remaining` is what a restart can still improve: rows no live view holds are left out (they are `orphans`), so they never keep the note.
    const nowCounts = refillCounts(db, workLanguages(st));
    const pendingNow = nowCounts.pending;
    const waiting = Math.max(0, workOf(nowCounts) - orphans - rereadOrphans);
    return { ran: true, results: [{ files: tot.files, failed: tot.failed, symbols: tot.symbols, batches: tot.batches, lockMs: tot.lockMs, lockMaxMs: tot.lockMaxMs, ms: Date.now() - t0, retry: tot.retry, blocked: Object.keys(blocked), lockBusy }], remaining: waiting, orphans: Math.min(orphans, pendingNow), progress: tot.files + tot.failed };
  } catch (e) {
    log(`job refill failed: ${String(e?.message || e).slice(0, 200)}`);
    return { ran: false, reason: `failed:${String(e?.message || e).slice(0, 120)}` };
  } finally { closeDb(db); }
}

/**
 * Run a job in this process under the store lock (the worker body; also callable directly by tests and the CLI).
 * opts.parser overrides the parse.mjs lookup. Returns { ran, reason?, results? }.
 */
export async function runJob(job, opts = {}) {
  if (!sqliteAvailable()) return { ran: false, reason: 'no-sqlite' };
  // Grammars first for the passes that parse many files (a build, whole-view passes, a refill); after the job for the small ones (an edit's
  // catch-up must not wait for a download). Either way no download runs while this process holds the store lock.
  const fetchFirst = job.kind === 'build' || job.kind === 'views' || job.kind === 'refill';
  let fetched = fetchFirst ? await grammarStep(opts) : null;
  const finish = async (r) => {
    if (!fetchFirst) fetched = await grammarStep(opts);
    if (r && fetched && fetched.installed && fetched.installed.length) r.grammarsInstalled = fetched.installed;
    return r;
  };
  if (job.kind === 'refill') return runRefill(job, opts);
  if (job.kind === 'views') return finish(await runViews(job, opts));
  if (job.kind === 'wtview') return runWtView(job, opts); // no grammar step: a worktree's files are almost all content the repo's main view already holds
  // The lock is released before the small jobs' download starts (finish runs after the body below, never inside it).
  return finish(await runLocked(job, opts));
}

/** Milliseconds a new worktree's job waits for the store lock before it gives up (the next edit or search of that folder asks again after the pause). */
export const WTVIEW_LOCK_WAIT_MS = 30_000;
/** Files parsed (outside the lock), then stored under one short lock hold, in the content pass. */
export const WTVIEW_CONTENT_CHUNK = 20;
/** Files written per transaction in the view pass, which lets go of the lock between two of them once it has held it for WTVIEW_HOLD_MS. */
export const WTVIEW_VIEW_BATCH = 20;
/** The job lets go of the lock between two batches once it has held it this long, so no hold grows with the number of files. */
export const WTVIEW_HOLD_MS = 1000;
/** Time the whole job may run; past it the job stops cleanly and the next ask carries on from where it stopped. */
export const WTVIEW_BUDGET_MS = 8 * 60 * 1000;
/** Pause between two lock holds, so a waiting writer (a hook's catch-up, a sweep) gets in. */
const WTVIEW_GAP_MS = 25;

/**
 * A new worktree's own view, as ONE single-folder job; the store lock is held in short holds only, whatever the number of files.
 *  1. No lock: git, the file listing, the binary probes (prepareViewListing), and the parser.
 *  2. One short hold makes the view row with state 'building' (startBuildingView): no search, sweep or hook reads it, so a half-filled folder never
 *     answers as complete.
 *  3. Content pass: the files whose content the store does not hold yet (a worktree many commits behind has hundreds or thousands) are parsed WITHOUT
 *     the lock, a chunk at a time; each chunk is stored under its own short hold together with its file rows in the building view, so the content is
 *     in use from the moment it exists and neither this version's gc nor an older version's can remove it while the job runs.
 *  4. View pass: reindexView (building) writes the file rows left, WTVIEW_VIEW_BATCH files per transaction, and lets go of the lock between batches
 *     once a hold passed WTVIEW_HOLD_MS. Its last transaction makes the view live.
 * A job that has to stop (the lock stayed busy for the wait, or the job's time ran out) leaves the building view and what it holds in place and returns
 * { ok: false, reason: 'locked' | 'budget' }: the next ask makes the same job again, which finds the stored content and file rows and carries on.
 * Returns { ran, results, reason?, lockMs, lockTotalMs, lockHolds, prefilled }: lockMs is the longest single hold, lockTotalMs the sum.
 */
async function runWtView(job, opts) {
  const lp = opts.lockPath || lockPath();
  let db;
  const wait = Number(job.lockWaitMs ?? opts.lockWaitMs ?? WTVIEW_LOCK_WAIT_MS);
  const holdMs = Number(opts.holdMs ?? WTVIEW_HOLD_MS);
  const jobEnd = Date.now() + Number(job.budgetMs ?? opts.budgetMs ?? WTVIEW_BUDGET_MS);
  const holds = [];
  let heldAt = 0; // 0: this job does not hold the lock
  const take = async () => {
    const deadline = Date.now() + wait;
    let held = takeLock({ kind: 'wtview' }, lp);
    while (!held && Date.now() < deadline) { await sleep(50); held = takeLock({ kind: 'wtview' }, lp); }
    if (held) heldAt = Date.now();
    return held;
  };
  const drop = () => { if (!heldAt) return; dropLock(lp); holds.push(Date.now() - heldAt); heldAt = 0; };
  const underLock = async (fn) => {
    if (!(await take())) return { busy: true };
    const undo = adoptLock(db, lp);
    try { return { value: await fn() }; } finally { undo(); drop(); }
  };
  /** Between two batches of the view pass: let go of the lock when the hold is long, wait for it again, stop when the job's time is up. */
  const yieldLock = async () => {
    if (Date.now() > jobEnd) throw new PassStopped('budget');
    if (Date.now() - heldAt < holdMs) return;
    drop();
    await sleep(WTVIEW_GAP_MS);
    if (!(await take())) throw new PassStopped('locked');
  };
  const holdStats = () => ({ lockMs: holds.length ? Math.max(...holds) : 0, lockTotalMs: holds.reduce((a, b) => a + b, 0), lockHolds: holds.length });
  let prefilled = 0;
  const stopped = (reason) => {
    const hs = holdStats();
    log(`wtview: ${job.root} stopped (${reason === 'locked' ? 'index lock busy' : reason}); the next ask carries on; ${prefilled} content row(s) stored, lock held ${hs.lockTotalMs} ms in ${hs.lockHolds} hold(s), longest ${hs.lockMs} ms`);
    return { ran: true, results: [{ ok: false, reason }], ...hs, prefilled };
  };
  try {
    try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    db = openCodeDb(opts.dbPath ? { path: opts.dbPath } : {});
    const rootKey = normPath(job.root);
    const hasView = () => !!db.prepare("SELECT 1 FROM view WHERE path = ? AND state = 'live'").get(rootKey);
    if (hasView()) { log(`wtview: ${job.root} already has a view`); return { ran: true, results: [{ ok: true, current: true }] }; }
    const prepared = prepareViewListing(db, job.root, { excludes: job.excludes || '' });
    const parser = opts.parser !== undefined ? opts.parser : await loadParser({ dir: opts.grammars?.dir });
    const firstProjects = job.firstProjects || String(opt('code_index_projects', '')).split(/[,;\s]+/).filter(Boolean);
    const passOpts = { parser, excludes: job.excludes || '', retry: false, firstProjects, prepared, building: true, batch: WTVIEW_VIEW_BATCH, onProgress: () => touchLock(db), yieldLock };

    // The view row, in one short hold. No listing (the repo is not in the store yet, or the folder may not get a view): the pass below decides alone.
    let viewId = null;
    if (prepared && !prepared.listing.excluded) {
      const r1 = await underLock(() => (hasView() ? 'live' : startBuildingView(db, prepared)));
      if (r1.busy) return stopped('locked');
      if (r1.value === 'live') { log(`wtview: ${job.root} already has a view`); return { ran: true, results: [{ ok: true, current: true }] }; }
      viewId = r1.value;
    }

    // The content the store lacks, parsed outside the lock, stored with its file rows in the building view.
    if (viewId !== null) {
      const todo = filesMissingContent(db, prepared.listing.files);
      if (todo.length) {
        const byOid = new Map();
        for (const f of prepared.listing.files) { const a = byOid.get(f.oid); if (a) a.push(f); else byOid.set(f.oid, [f]); }
        // Worktrees made together share most of this list: each starts at its own place in it and looks again, chunk by chunk, at what the store
        // holds by then, so the same file is not parsed by every one of them.
        const at = parseInt(createHash('sha1').update(rootKey).digest('hex').slice(0, 6), 16) % todo.length;
        const order = todo.slice(at).concat(todo.slice(0, at));
        for (let i = 0; i < order.length; i += WTVIEW_CONTENT_CHUNK) {
          if (Date.now() > jobEnd) return stopped('budget');
          const need = filesMissingContent(db, order.slice(i, i + WTVIEW_CONTENT_CHUNK));
          if (!need.length) continue;
          const jobs = await prepareContentJobs(job.root, need, parser);
          const files = jobs.flatMap((j) => byOid.get(j.oid) || []);
          const r = await underLock(() => storePreparedContent(db, jobs, { view: { viewId, files } }));
          if (r.busy) return stopped('locked');
          prefilled += r.value;
          await sleep(WTVIEW_GAP_MS);
        }
      }
    }

    // The view pass: the file rows left, then the last transaction makes the view live.
    let r3;
    try {
      r3 = await underLock(async () => {
        // Judged under the lock: an earlier pass may have made this view while this job waited.
        if (hasView()) { log(`wtview: ${job.root} already has a view`); return { ok: true, current: true }; }
        return reindexView(db, job.root, passOpts);
      });
    } catch (e) { if (e instanceof PassStopped) return stopped(e.reason); throw e; }
    if (r3.busy) return stopped('locked');
    const r = r3.value;
    const hs = holdStats();
    if (!r.current) log(`wtview: ${job.root} ${r.ok ? `done, ${r.files} file(s), ${r.added} added` : `not indexed (${r.reason})`}; lock held ${hs.lockTotalMs} ms in ${hs.lockHolds} hold(s), longest ${hs.lockMs} ms; ${prefilled} content row(s) stored before the view pass`);
    return { ran: true, results: [r], ...hs, prefilled };
  } catch (e) {
    log(`wtview: ${job.root} failed: ${String(e?.message || e).slice(0, 120)}`);
    return { ran: false, reason: `failed:${String(e?.message || e).slice(0, 120)}` };
  } finally { drop(); closeDb(db); }
}

async function runLocked(job, opts) {
  if (!takeLock({ kind: job.kind }, opts.lockPath)) return { ran: false, reason: 'locked' };
  let db;
  try {
    try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    db = openCodeDb(opts.dbPath ? { path: opts.dbPath } : {});
    adoptLock(db, opts.lockPath || lockPath()); // this process holds the lock: the indexer's own write locks join it
    const parser = opts.parser !== undefined ? opts.parser : await loadParser({ dir: opts.grammars?.dir });
    const firstProjects = job.firstProjects || String(opt('code_index_projects', '')).split(/[,;\s]+/).filter(Boolean);
    const o = { parser, excludes: job.excludes || '', retry: !!job.retry, firstProjects, onProgress: () => touchLock(db) };
    let results;
    if (job.kind === 'paths') results = [await reindexPaths(db, job.root, job.paths || [], o)];
    else if (job.kind === 'build') { removeLegacyCodeGraph(db); results = await reindexRoots(db, job.searchRoots || [], o); }
    else results = [await reindexView(db, job.root, o)];
    return { ran: true, results };
  } catch (e) {
    log(`job ${job.kind} failed: ${String(e?.message || e).slice(0, 200)}`);
    return { ran: false, reason: `failed:${String(e?.message || e).slice(0, 120)}` };
  } finally {
    closeDb(db);
    dropLock(opts.lockPath);
  }
}

// ---- the driver: queued jobs run as slices, started from outside any lease ----------------------------------------------
// The queue ends every process a leased job started when the job ends (docs/resource-queue.md, "Reaping a lease's children"), so a job must
// never start the next job itself: the next wrapper would be stopped with its lease and marker left behind. startWorker therefore starts a
// DRIVER for a queued job: a small hidden process outside every lease. The driver runs one slice (the job, through the queue wrapper), waits
// for the wrapper to exit (lease released, nothing left behind), reads the slice's result file and starts the next slice. A build or views
// slice is followed by refill slices while there is something to fill; a refill continues while it makes progress, up to REFILL_CHAIN_MAX
// slices and DRIVER_MAX_MS. The driver holds the pending marker (its own pid); a stopped driver leaves a marker the next start clears.
export const DRIVER_MAX_MS = PENDING_MAX_MS - 15 * 60 * 1000; // under the marker's age limit, so a marker never goes stale under a live driver
// What a lease puts into the environment of its job (AC_RESOURCE_LEASE: "nested in a lease, no lease of its own"); a slice must not inherit it.
const LEASE_ENV = ['AC_RESOURCE_LEASE', 'AC_RESOURCE_BOX', 'AC_TEST_WORKERS', 'AC_LEASE_TMP'];
export function sliceEnv(env = process.env) {
  const e = { ...env };
  const tmp = env.AC_LEASE_TMP;
  for (const k of LEASE_ENV) delete e[k];
  if (tmp) for (const k of Object.keys(e)) if (/^(temp|tmp|tmpdir)$/i.test(k) && e[k] === tmp) delete e[k]; // the lease's temp folder goes with it
  return e;
}

// A refill slice lasts at most its budget (5 minutes) plus the time it waits in the resource queue. The driver gives up on one that is still running
// this long after its budget: it stops waiting and leaves the note, so the next start carries on. It never ends a process: the slice (a child of the
// queue wrapper) is not its to stop, and it stops itself at its next batch once its driver is gone (driverPid). Builds and whole-view passes have no limit.
export const REFILL_GIVE_UP_GRACE_MS = 30 * 60 * 1000;

/** Run one slice: write its job file, run the (queue wrapped) worker as a child, wait for it, return its result file (or null when it left none or it ran far past its limit). */
export function runSlice(sliceJob, { env = process.env, spawn: spawnImpl = spawn, giveUpMs } = {}) {
  const id = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const file = join(jobsDir(), `${id}.json`);
  const resultFile = join(jobsDir(), `${id}.result.json`);
  const cleanup = () => { for (const f of [file, resultFile]) { try { unlinkSync(f); } catch { /* gone */ } } };
  try { writeFileSync(file, JSON.stringify({ ...sliceJob, slice: true, resultFile })); } catch { return Promise.resolve(null); }
  const clean = sliceEnv(env);
  const plan = planWorker(file, sliceJob, clean);
  return new Promise((done) => {
    let c;
    try { c = spawnImpl(plan.file, plan.args, { windowsHide: true, stdio: 'ignore', env: clean }); } catch { done(null); return; }
    const limit = giveUpMs ?? (sliceJob.kind === 'refill' ? Number(sliceJob.budgetMs ?? budgetFromEnv(env) ?? REFILL_BUDGET_MS) + REFILL_GIVE_UP_GRACE_MS : 0);
    const timer = limit > 0 ? setTimeout(() => { log(`refill: a slice ran ${Math.round(limit / 60000)} min without ending; the driver stops waiting for it`); try { c.unref?.(); } catch { /* ignore */ } done(null); }, limit) : null;
    c.on('error', () => { clearTimeout(timer); done(null); });
    c.on('exit', () => { clearTimeout(timer); done(readJson(resultFile)); });
  }).finally(cleanup);
}

/**
 * The driver body. job = the job startWorker was given (with its pending marker). opts.runSlice(job) -> Promise<result|null> and opts.work() (what
 * refillWork returns) are seams for tests. Returns { slices, refills }.
 */
export async function drive(job, opts = {}) {
  const run = opts.runSlice || ((j) => runSlice({ ...j, driverPid: process.pid }, { env: opts.env }));
  const work = opts.work || (() => refillWork(opts));
  const t0 = Date.now();
  const out = { slices: 0, refills: 0 };
  let refillMarker = null;
  const live = () => Date.now() - t0 < (opts.maxMs ?? DRIVER_MAX_MS);
  try {
    let r = null;
    if (job.kind !== 'refill') {
      const { pending, ...plain } = job;
      out.slices++;
      try { r = await run(plain); } finally { releasePending(pending); } // the build's marker ends with its slice; the refill phase takes its own
      if (!(r && r.ran && (job.kind === 'build' || job.kind === 'views' || r.grammarsInstalled))) return out;
      const w = work();
      if (!w.pending && !w.fetchDue) { if (!w.error) fillState(false); return out; }
      refillMarker = claimPending('refill');
      if (!refillMarker) return out; // another driver is filling
    }
    for (let n = job.chain || 0; n < (opts.chainMax ?? REFILL_CHAIN_MAX) && live(); n++) {
      out.slices++; out.refills++;
      r = await run({ kind: 'refill', chain: n });
      if (!(r && r.ran && r.remaining > 0 && r.progress > 0)) break;
    }
    // The note is for the NEXT start: keep it while files still wait, whatever stopped this driver (a limit, no progress, a busy lock, a language that
    // does not load, a slice that left no result or ran too long). Clear it only when nothing is left. A slice that did not run (the job failed) says nothing.
    if (out.refills && !(r && !r.ran)) fillState(!r || r.remaining > 0, r && r.ran ? r.orphans : 0);
    return out;
  } finally {
    releasePending(refillMarker);
    if (job.kind === 'refill') releasePending(job.pending);
  }
}

/** The note the session-start hook reads (hooks/lib/code-index-hook.mjs fillUnfinished): a fill stopped with files still waiting. Removed when nothing is left (here, and by kickRefill). */
// `orphans` (rows no live view holds, from the last complete pass) are kept in the note even when nothing is unfinished: the status line (symbols-state.mjs)
// leaves them out of "filling", so it does not report work that no slice can do.
function fillState(unfinished, orphans = 0) {
  const f = join(codeIndexDir(), 'fill-state.json');
  try {
    if (unfinished || orphans > 0) writeFileSync(f, JSON.stringify({ unfinished: !!unfinished, orphans: Number(orphans) || 0, at: Date.now() }));
    else unlinkSync(f);
  } catch { /* none to clear, or fail open */ }
}

/** Remove job and result files no worker can still use: not named by a live marker or a live driver (files that name neither: older than ten minutes). */
export function sweepJobFiles(now = Date.now()) {
  let names = [];
  try { names = readdirSync(jobsDir()); } catch { return 0; }
  let n = 0;
  for (const f of names) {
    const p = join(jobsDir(), f);
    try {
      const j = f.endsWith('.result.json') ? null : readJson(p);
      // A file that names a worker (its marker, its driver) is judged by that worker at once; any other file by its age.
      if (!(j?.pending?.path || j?.driverPid) && now - statSync(p).mtimeMs < 10 * 60 * 1000) continue;
      if (j === null && now - statSync(p).mtimeMs < 10 * 60 * 1000) continue;
      if (j?.pending?.path && pendingHolder(j.pending.path, now)?.token === j.pending.token) continue; // its worker is queued or running
      if (j?.driverPid && pidAlive(j.driverPid)) continue;
      unlinkSync(p); n++;
    } catch { /* leave it */ }
  }
  return n;
}

async function mainDrive(jobFile) {
  const job = jobFile ? readJson(jobFile) : null;
  if (!job) { log('no job file'); return; }
  const t0 = Date.now();
  sweepJobFiles(); // files a stopped worker left behind
  let r = { slices: 0, refills: 0 };
  try { r = await drive(job); } catch (e) { log(`driver failed: ${String(e?.message || e).slice(0, 160)}`); } finally { releasePending(job.pending); }
  log(`driver ${job.kind}: ${r.slices} slice(s), ${r.refills} refill slice(s), ${Date.now() - t0} ms`);
  try { unlinkSync(jobFile); } catch { /* gone */ }
  sweepJobFiles();
}

function logResult(job, r, done) {
  if (job.kind === 'refill') log(`job refill: ${r.ran ? `${r.reason || 'done'}, ${r.results.map((x) => `${x.files} file(s) filled, ${x.failed} left without symbols, ${x.symbols} symbol(s), ${x.batches} batch(es), ${x.ms} ms, store lock held ${x.lockMs} ms in total (longest ${x.lockMaxMs} ms)`).join('')}${r.remaining ? `; ${r.remaining} still waiting` : ''}` : `skipped (${r.reason})`}`);
  else log(`job ${job.kind}: ${r.ran ? `done, ${r.results.length} view(s), ${done} file(s)` : `skipped (${r.reason})`}`);
}

export async function main(argv, opts = {}) { // opts: a test seam, handed to runJob (parser, store, lock paths)
  const d = argv.indexOf('--drive');
  if (d >= 0) return mainDrive(argv[d + 1] || '');
  const i = argv.indexOf('--job');
  const jobFile = i >= 0 ? argv[i + 1] : '';
  const job = jobFile ? readJson(jobFile) : null;
  if (!job) { log('no job file'); return; }
  let r;
  try { r = await runJob(job, opts); } finally { releasePending(job.pending); }
  if (job.slice) {
    // A slice of a driver: report to the driver through the result file; the driver decides what comes next.
    const mark = (r.results || []).reduce((n, x) => n + (x.files || 0), 0);
    logResult(job, r, mark);
    try { if (job.resultFile) writeFileSync(job.resultFile, JSON.stringify({ ran: !!r.ran, remaining: r.remaining || 0, orphans: r.orphans || 0, progress: r.progress || 0, grammarsInstalled: r.grammarsInstalled || null })); } catch { /* the driver sees none: it stops */ }
    return;
  }
  logResult(job, r, (r.results || []).reduce((n, x) => n + (x.files || 0), 0));
  try { unlinkSync(jobFile); } catch { /* gone */ }
  // Next work, after this worker's marker is gone: a refill continues while it makes progress (capped chain); a build or a fresh grammar
  // install asks for one. Both go through the single-flight marker, so concurrent workers start at most one.
  try {
    if (job.kind === 'refill') {
      if (r.ran && r.remaining > 0 && r.progress > 0 && (job.chain || 0) < REFILL_CHAIN_MAX) startWorker({ kind: 'refill', chain: (job.chain || 0) + 1 });
    } else if (r.ran && (job.kind === 'build' || job.kind === 'views' || r.grammarsInstalled)) kickRefill();
  } catch { /* fail open */ }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), () => process.exit(0));
}
