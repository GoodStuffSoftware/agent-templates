// Code index worker (ADR 0011, plan 1.1 and 1.4): runs one index pass outside the session.
//
// A caller (CLI, hook kick) writes a job file and starts this file detached and hidden with startWorker(job). The worker
// takes the store's single-writer lock (<state>/code-index/lock.json; a held lock means "skip", a lock whose pid is dead or whose
// heartbeat is older than 15 minutes is broken; the holder refreshes the lock's timestamp as batches finish), drops to below-normal priority, runs the job through indexer.mjs and removes the lock.
// Large passes (kinds build and views) go through the machine resource queue when it is present (box:4, label code-index); small ones run directly.
//
// Job: { kind: 'view' | 'views' | 'paths' | 'build', root?, roots?, paths?, searchRoots?, excludes?, retry? }
//   view  -> reindexView(root);  views -> reindexView for each of roots (the sweep's full passes);  paths -> reindexPaths(root, paths);  build -> reindexRoots(searchRoots)
// Every spawn sets windowsHide: true. Fail open: any failure is logged and the process exits 0.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants as osConstants, setPriority } from 'node:os';
import { stateRootPath, opt } from '../../../hooks/lib/context.mjs';
import { codeIndexDir, openCodeDb, closeDb, sqliteAvailable, takeLock, dropLock, lockHolder, lockPath, touchLock, adoptLock, LOCK_STALE_MS } from './db.mjs';
import { reindexView, reindexPaths, reindexRoots } from './indexer.mjs';
import { removeLegacyCodeGraph } from './sweep.mjs';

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

/**
 * Start a worker detached and hidden and return at once. Single-flight: when the lock is held nothing starts.
 * Returns { started, reason, queued?, jobFile? }.
 */
export function startWorker(job, { env = process.env } = {}) {
  try {
    if (!sqliteAvailable()) return { started: false, reason: 'no-sqlite' };
    if (lockHolder()) return { started: false, reason: 'locked' };
    const jobFile = join(jobsDir(), `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(jobFile, JSON.stringify(job));
    const plan = planWorker(jobFile, job, env);
    const child = spawn(plan.file, plan.args, { detached: true, windowsHide: true, stdio: 'ignore', env });
    child.on('error', () => {});
    child.unref();
    return { started: true, reason: 'started', queued: plan.queued, jobFile };
  } catch (e) {
    return { started: false, reason: `failed:${String(e?.message || e).slice(0, 120)}` };
  }
}

/**
 * Run a job in this process under the store lock (the worker body; also callable directly by tests and the CLI).
 * opts.parser overrides the parse.mjs lookup. Returns { ran, reason?, results? }.
 */
export async function runJob(job, opts = {}) {
  if (!sqliteAvailable()) return { ran: false, reason: 'no-sqlite' };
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
    else if (job.kind === 'views') { results = []; for (const r of job.roots || []) { try { results.push(await reindexView(db, r, o)); } catch (e) { log(`views: ${r} failed: ${String(e?.message || e).slice(0, 120)}`); results.push({ ok: false, reason: 'failed' }); } touchLock(db); } }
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
  const r = await runJob(job);
  const done = (r.results || []).reduce((n, x) => n + (x.files || 0), 0);
  log(`job ${job.kind}: ${r.ran ? `done, ${r.results.length} view(s), ${done} file(s)` : `skipped (${r.reason})`}`);
  try { unlinkSync(jobFile); } catch { /* gone */ }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), () => process.exit(0));
}
