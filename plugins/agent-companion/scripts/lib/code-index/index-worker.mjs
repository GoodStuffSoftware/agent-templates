// Code index worker (ADR 0011, plan 1.1 and 1.4): runs one index pass outside the session.
//
// A caller (CLI, hook kick) writes a job file and starts this file detached and hidden with startWorker(job). The worker
// takes the store's single-writer lock (<state>/code-index/lock.json; a held lock means "skip", a lock whose pid is dead or whose
// heartbeat is older than 15 minutes is broken; the holder refreshes the lock's timestamp as batches finish), drops to below-normal priority, runs the job through indexer.mjs and removes the lock.
// Large passes (kinds build and views) go through the machine resource queue when it is present (box:4, label code-index); small ones run directly.
//
// Job: { kind: 'view' | 'views' | 'paths' | 'build', root?, roots?, paths?, searchRoots?, excludes?, retry? }
//   view  -> reindexView(root);  views -> reindexView for each of roots (the sweep's full passes; the lock is taken and released per root);  paths -> reindexPaths(root, paths);  build -> reindexRoots(searchRoots)
// Queued kinds are single-flight through a pending marker taken before the spawn, so waiting in the queue counts as running. views has one
// marker; a build has one per root set, so a queued build of one repo does not turn away the first build of another.
// Every spawn sets windowsHide: true. Fail open: any failure is logged and the process exits 0.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, appendFileSync, statSync, openSync, writeSync, closeSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { constants as osConstants, setPriority } from 'node:os';
import { stateRootPath, opt } from '../../../hooks/lib/context.mjs';
import { codeIndexDir, openCodeDb, closeDb, sqliteAvailable, takeLock, dropLock, lockHolder, lockPath, touchLock, adoptLock, breakStale, viewTokenizerStale, LOCK_STALE_MS } from './db.mjs';
import { reindexView, reindexPaths, reindexRoots } from './indexer.mjs';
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
export async function loadParser() {
  try {
    const mod = await import('./parse.mjs');
    if (typeof mod.parseFile !== 'function') return null;
    // L6 contract: parseFile(text, {language, path}) -> Promise<{ language, parse, parser, symbols, refs, idents }>, never throws.
    return { name: 'parse.mjs', parse: ({ path, text, lang }) => mod.parseFile(text, { language: lang, path }) };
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
  const q = job.kind === 'build' || job.kind === 'views' ? queueScript(env) : null;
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
export const PENDING_KINDS = ['views', 'build'];
export const PENDING_MAX_MS = 4 * 3600 * 1000;
// `scope` narrows a marker to one piece of work (a build's root set); views has none.
export const pendingPath = (kind, scope = '') => join(codeIndexDir(), `pending-${kind}${scope ? `-${scope}` : ''}.json`);
/** The marker scope of a job: a build's root set (sorted, normalised, hashed: the same set gives the same marker); other kinds have none. */
export function pendingScope(job) {
  if (job?.kind !== 'build') return '';
  const roots = [...new Set((job.searchRoots || []).map((r) => String(r).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()))].sort();
  return createHash('sha1').update(roots.join('\n')).digest('hex').slice(0, 12);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/** The live pending marker at `path` ({ pid, at, token }), else null. A marker being written (empty, under 5 s old) counts as held. */
export function pendingHolder(path, now = Date.now()) {
  const raw = (() => { try { return readFileSync(path, 'utf8'); } catch { return null; } })();
  if (raw === null) return null;
  const m = readJson(path);
  if (!m) { try { return now - statSync(path).mtimeMs < 5000 ? { pid: 0, at: now, token: '' } : null; } catch { return null; } }
  if (!pidAlive(m.pid)) return null;
  return now - Number(m.at || 0) > PENDING_MAX_MS ? null : m;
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
      if (pendingHolder(path, now)) return null;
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
 * A views job does not look at the lock: it takes the lock per root, so a held lock only delays it.
 * Returns { started, reason, queued?, jobFile? }.
 */
export function startWorker(job, { env = process.env } = {}) {
  let pending = null;
  try {
    if (!sqliteAvailable()) return { started: false, reason: 'no-sqlite' };
    if (job.kind !== 'views' && lockHolder()) return { started: false, reason: 'locked' };
    if (PENDING_KINDS.includes(job.kind)) {
      pending = claimPending(job.kind, Date.now(), pendingScope(job));
      if (!pending) return { started: false, reason: 'pending' };
    }
    const jobFile = join(jobsDir(), `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(jobFile, JSON.stringify(pending ? { ...job, pending } : job));
    const plan = planWorker(jobFile, job, env);
    const child = spawn(plan.file, plan.args, { detached: true, windowsHide: true, stdio: 'ignore', env });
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
 * The sweep's whole-view passes: the lock is taken and released per root, never held across roots, so a first build, a catch-up or a
 * path reindex that is waiting for it gets in between. A root whose lock cannot be had within the wait is left for the next sweep.
 */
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

async function runViews(job, opts) {
  const lp = opts.lockPath || lockPath();
  let db;
  try {
    try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    db = openCodeDb(opts.dbPath ? { path: opts.dbPath } : {});
    const parser = opts.parser !== undefined ? opts.parser : await loadParser();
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
 * Run a job in this process under the store lock (the worker body; also callable directly by tests and the CLI).
 * opts.parser overrides the parse.mjs lookup. Returns { ran, reason?, results? }.
 */
export async function runJob(job, opts = {}) {
  if (!sqliteAvailable()) return { ran: false, reason: 'no-sqlite' };
  if (job.kind === 'views') return runViews(job, opts);
  if (!takeLock({ kind: job.kind }, opts.lockPath)) return { ran: false, reason: 'locked' };
  let db;
  try {
    try { setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
    db = openCodeDb(opts.dbPath ? { path: opts.dbPath } : {});
    adoptLock(db, opts.lockPath || lockPath()); // this process holds the lock: the indexer's own write locks join it
    const parser = opts.parser !== undefined ? opts.parser : await loadParser();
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

async function main(argv) {
  const i = argv.indexOf('--job');
  const jobFile = i >= 0 ? argv[i + 1] : '';
  const job = jobFile ? readJson(jobFile) : null;
  if (!job) { log('no job file'); return; }
  let r;
  try { r = await runJob(job); } finally { releasePending(job.pending); }
  const done = (r.results || []).reduce((n, x) => n + (x.files || 0), 0);
  log(`job ${job.kind}: ${r.ran ? `done, ${r.results.length} view(s), ${done} file(s)` : `skipped (${r.reason})`}`);
  try { unlinkSync(jobFile); } catch { /* gone */ }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), () => process.exit(0));
}
