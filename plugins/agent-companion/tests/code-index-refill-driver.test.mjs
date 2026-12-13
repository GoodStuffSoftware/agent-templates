// Code index refill (0.36.19): when the background fill starts, how long it rests between batches, and how it chains. The queue ends every
// process a leased job started, so queued jobs run as slices started by a driver outside any lease. No network: grammar folders are written
// by the test; the one test with the real grammars runs only when they are present locally or AC_REAL_GRAMMARS=1 asks for it.
import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb } from '../scripts/lib/code-index/db.mjs';
import { grammarStatus, ensureGrammarsBackoff, tarballUrl } from '../scripts/lib/code-index/grammars.mjs';
import {
  refillWork, kickRefill, refillPause, REFILL_REST_FACTOR, VIEWS_GAP_MS, REFILL_CHAIN_MAX, drive, sliceEnv, sweepJobFiles, runJob,
  claimPending, pendingPath, pendingHolder, releasePending, startWorker, queueScript, planWorker, logPath, runSlice,
} from '../scripts/lib/code-index/index-worker.mjs';
import { reindexView, refillCounts } from '../scripts/lib/code-index/indexer.mjs';
import { search } from '../scripts/lib/code-index/search.mjs';
import { symbolsState } from '../scripts/lib/code-index/symbols-state.mjs';
import { fillUnfinished } from '../hooks/lib/code-index-hook.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const WORKER = join(HERE, '..', 'scripts', 'lib', 'code-index', 'index-worker.mjs');
const DEAD_PID = 999999999;

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, windowsHide: true, encoding: 'utf8' });
// A pins file with one tiny grammar, so a folder with two empty files counts as "installed" for the status check.
const cfg = () => ({
  schema: 1, registry: 'https://registry.npmjs.org',
  runtime: { package: 'web-tree-sitter', version: '0.0.0', integrity: 'sha512-x', files: ['web-tree-sitter.js', 'web-tree-sitter.wasm'], entry: 'web-tree-sitter.js', wasm: 'web-tree-sitter.wasm' },
  grammars: { go: { package: 'tree-sitter-go', version: '0.0.0', integrity: 'sha512-y', languages: { go: { wasm: 'tree-sitter-go.wasm', extensions: ['.go'] } } } },
});

/** A store with one Go file indexed as text only (no parser), no grammar folder. */
async function world() {
  const root = mkdtempSync(join(tmpdir(), 'ci-drv-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'main.go'), 'package demo\n\nfunc addNumbers(a, b int) int {\n\treturn a + b\n}\n');
  git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x');
  const w = { root, repo, dir: join(root, 'grammars'), db: join(root, 'code.db'), lock: join(root, 'lock.json'), cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }) };
  const db = openCodeDb({ path: w.db });
  try { await reindexView(db, repo, { parser: null }); } finally { closeDb(db); }
  return w;
}
const writeFetchState = (dir, st) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'fetch-state.json'), JSON.stringify(st)); };
// A tiny npm tarball builder, so a grammar folder can be installed by grammars.mjs itself (injected fetch, no network).
function header(name, size) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8'); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
const tgz = (entries) => { const parts = []; for (const e of entries) { const d = Buffer.from(e.data); parts.push(header(e.name, d.length), d, Buffer.alloc((512 - (d.length % 512)) % 512)); } parts.push(Buffer.alloc(1024)); return gzipSync(Buffer.concat(parts)); };
const RUNTIME_TAR = tgz([{ name: 'package/web-tree-sitter.js', data: 'export default 1;\n' }, { name: 'package/web-tree-sitter.wasm', data: 'rt' }]);
const GO_TAR = tgz([{ name: 'package/tree-sitter-go.wasm', data: 'go' }, { name: 'package/queries/tags.scm', data: '(function_declaration name: (identifier) @name) @definition.function' }]);
const integrityOf = (b) => 'sha512-' + createHash('sha512').update(b).digest('base64');
const readyCfg = () => ({ ...cfg(), runtime: { ...cfg().runtime, integrity: integrityOf(RUNTIME_TAR) }, grammars: { go: { ...cfg().grammars.go, integrity: integrityOf(GO_TAR) } } });
const installFake = async (w, c) => {
  const fetchImpl = async (url) => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => (url === tarballUrl(c.runtime) ? RUNTIME_TAR : GO_TAR) });
  return ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl, now: 1 });
};
const work = (w, c, extra = {}) => refillWork({ dbPath: w.db, grammars: { dir: w.dir, cfg: c }, ...extra });

// ---- 1. the start check ----

test('refill start check: parser missing and files waiting -> the worker starts to fetch it, once per back-off window, never with downloads switched off', { skip }, async () => {
  const w = await world(); const c = cfg();
  try {
    assert.deepEqual(work(w, c, { noNet: false }), { pending: 0, fetchDue: true }, 'no parser and a file waiting: the fetch is due');
    assert.equal(work(w, c, { noNet: true }).fetchDue, false, 'downloads switched off: no worker for a download that cannot happen');
    // backoff: a failed try set a later retry
    writeFetchState(w.dir, { failures: 1, lastAttempt: Date.now(), nextAt: Date.now() + 600000, lastOk: 0, errors: { runtime: 'x' } });
    assert.equal(work(w, c, { noNet: false }).fetchDue, false, 'inside the back-off window nothing starts');
    assert.equal(work(w, c, { noNet: false, now: Date.now() + 700000 }).fetchDue, true, 'after the window it is due again');
    // an empty store never starts a worker
    const empty = join(w.root, 'empty.db'); closeDb(openCodeDb({ path: empty }));
    assert.deepEqual(refillWork({ dbPath: empty, noNet: false, grammars: { dir: join(w.root, 'g2'), cfg: c } }), { pending: 0, fetchDue: false });
  } finally { w.cleanup(); }
});

test('refill start check: kickRefill starts one driver (marker names it), a second kick is refused while it lives, nothing to do starts nothing', { skip }, async () => {
  const w = await world(); const c = cfg();
  const state = mkdtempSync(join(tmpdir(), 'ci-drv-state-'));
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  const spawned = [];
  const fake = (file, args, o) => { spawned.push({ file, args, o }); return { pid: process.pid, on() {}, unref() {} }; };
  try {
    const env = { ...process.env, RESOURCE_QUEUE: undefined, CI_LOCAL_LOCK: undefined, AGENT_COMPANION_GRAMMAR_FETCH_NO_NET: undefined };
    delete env.RESOURCE_QUEUE; delete env.CI_LOCAL_LOCK; delete env.AGENT_COMPANION_GRAMMAR_FETCH_NO_NET;
    const base = { dbPath: w.db, grammars: { dir: w.dir, cfg: c }, noNet: false, env, spawn: fake };
    // the store is the test's: startWorker's job files and markers use the state folder, the check reads dbPath
    const a = kickRefill(base);
    assert.equal(a.started, true, JSON.stringify(a));
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes('--drive'), `a queued job starts the driver, not the queue wrapper: ${spawned[0].args.join(' ')}`);
    assert.equal(spawned[0].o.windowsHide, true);
    assert.equal(spawned[0].o.detached, true);
    const m = JSON.parse(readFileSync(pendingPath('refill'), 'utf8'));
    assert.equal(m.pid, process.pid, 'the marker names the spawned process');
    const b = kickRefill(base);
    assert.deepEqual([b.started, b.reason], [false, 'pending']);
    assert.equal(spawned.length, 1);
    releasePending({ path: pendingPath('refill'), token: m.token });
    // no queue present: the worker itself is spawned
    const noQ = startWorker({ kind: 'refill' }, { env: { ...env, RESOURCE_QUEUE: '0' }, spawn: fake });
    assert.equal(noQ.started, true); assert.equal(noQ.queued, false);
    assert.ok(!spawned[1].args.includes('--drive'));
    assert.ok(spawned[1].args.includes('--job'));
  } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev;
    w.cleanup(); rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  }
});

// ---- 2. the pause ----

test('refill pause: the batch (work + pause) lasts REFILL_REST_FACTOR times the lock hold, never less than the plain gap', () => {
  assert.equal(REFILL_REST_FACTOR, 4);
  // active = parse + wait + write of the batch; the pause makes active + pause = 4 x the hold
  assert.equal(refillPause(1000, 1300), 2700, 'active 1300 (parse 300 + hold 1000): pause 2700 so the batch is 4000 = 4 x 1000');
  assert.equal(refillPause(1000, 5000), VIEWS_GAP_MS, 'a long parse already rested the lock: the plain gap only');
  assert.equal(refillPause(0, 0), VIEWS_GAP_MS);
  assert.equal(refillPause(200, 250, 50), 550, 'the gap is a parameter');
  for (const [h, a] of [[400, 700], [900, 1000], [60, 70]]) {
    const total = a + refillPause(h, a);
    assert.ok(h / total <= 0.25 + 1e-9 || refillPause(h, a) === VIEWS_GAP_MS, `lock share ${h}/${total}`);
  }
});

// ---- 3. the chain ----

test('driver: refill slices follow each other while there is progress, and end at once when there is none', async () => {
  const seen = [];
  const mk = (results) => async (j) => { seen.push(j); return results.shift() ?? null; };
  const r1 = await drive({ kind: 'refill' }, { runSlice: mk([{ ran: true, remaining: 5, progress: 3 }, { ran: true, remaining: 2, progress: 3 }, { ran: true, remaining: 0, progress: 2 }]) });
  assert.deepEqual([r1.slices, r1.refills], [3, 3]);
  assert.deepEqual(seen.map((j) => j.chain), [0, 1, 2]);
  seen.length = 0;
  const r2 = await drive({ kind: 'refill' }, { runSlice: mk([{ ran: true, remaining: 5, progress: 0 }]) });
  assert.equal(r2.slices, 1, 'no progress: stop (the next kick tries again)');
  const r3 = await drive({ kind: 'refill' }, { runSlice: mk([null]) });
  assert.equal(r3.slices, 1, 'a slice that left no result (stopped by pid): the driver ends');
  const r4 = await drive({ kind: 'refill' }, { chainMax: 2, runSlice: async () => ({ ran: true, remaining: 9, progress: 1 }) });
  assert.equal(r4.slices, 2, 'a chain limit');
  const r5 = await drive({ kind: 'refill' }, { maxMs: -1, runSlice: async () => ({ ran: true, remaining: 9, progress: 1 }) });
  assert.equal(r5.slices, 0, 'a time limit');
  assert.ok(REFILL_CHAIN_MAX > 1);
});

test('driver: a build slice is followed by a refill phase that holds its own marker; the build marker ends with the build slice', { skip }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'ci-drv-state-'));
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    const pending = claimPending('build', Date.now(), 'abc');
    const markerDuring = [];
    const run = async (j) => {
      markerDuring.push({ kind: j.kind, build: existsSync(pendingPath('build', 'abc')), refill: existsSync(pendingPath('refill')) });
      return j.kind === 'build' ? { ran: true, remaining: 0, progress: 0 } : { ran: true, remaining: 0, progress: 4 };
    };
    const r = await drive({ kind: 'build', searchRoots: ['x'], pending }, { runSlice: run, work: () => ({ pending: 4, fetchDue: false }) });
    assert.deepEqual(markerDuring, [{ kind: 'build', build: true, refill: false }, { kind: 'refill', build: false, refill: true }]);
    assert.deepEqual([r.slices, r.refills], [2, 1]);
    assert.equal(existsSync(pendingPath('refill')), false, 'the refill marker is gone at the end');
    // nothing to fill after the build: the driver ends after one slice
    const p2 = claimPending('build', Date.now(), 'abc');
    const r2 = await drive({ kind: 'build', searchRoots: ['x'], pending: p2 }, { runSlice: run, work: () => ({ pending: 0, fetchDue: false }) });
    assert.equal(r2.slices, 1);
    // another driver is filling: this one leaves it to that one
    const other = claimPending('refill');
    const p3 = claimPending('build', Date.now(), 'abc');
    const r3 = await drive({ kind: 'build', searchRoots: ['x'], pending: p3 }, { runSlice: run, work: () => ({ pending: 4, fetchDue: false }) });
    assert.equal(r3.slices, 1);
    assert.equal(existsSync(pendingPath('refill')), true, 'the other driver\'s marker is not touched');
    releasePending(other);
  } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev;
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('slice environment: what a lease puts into its job does not reach the next slice', () => {
  const lease = 'C:\\lease\\ac-lease-abc';
  const e = sliceEnv({ AC_RESOURCE_LEASE: 'abc', AC_RESOURCE_BOX: '4', AC_TEST_WORKERS: '2', AC_LEASE_TMP: lease, TEMP: lease, tmp: lease, TMPDIR: '/elsewhere', PATH: 'p', KEEP: '1' });
  assert.deepEqual(Object.keys(e).sort(), ['KEEP', 'PATH', 'TMPDIR'].sort());
  // the names are the queue's own
  assert.equal(readFileSync(join(HERE, '..', 'scripts', 'ci-budget.mjs'), 'utf8').includes("REENTRY_ENV = 'AC_RESOURCE_LEASE'"), true);
  assert.equal(readFileSync(join(HERE, '..', 'scripts', 'ci-budget.mjs'), 'utf8').includes("BOX_ENV = 'AC_RESOURCE_BOX'"), true);
});

// ---- 4. a marker or a file of a process that is gone ----

test('a marker that names a dead process is cleared by the next start; job files of stopped workers are swept, live ones stay', { skip }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'ci-drv-state-'));
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    mkdirSync(join(state, 'state', 'code-index'), { recursive: true });
    const p = pendingPath('refill');
    writeFileSync(p, JSON.stringify({ pid: DEAD_PID, at: Date.now(), token: 'old', kind: 'refill' }));
    assert.equal(pendingHolder(p), null, 'a dead pid is not pending');
    const c = claimPending('refill');
    assert.ok(c, 'the next start takes the marker over');
    assert.notEqual(JSON.parse(readFileSync(p, 'utf8')).token, 'old');
    releasePending(c);
    // job files
    const jobs = join(state, 'state', 'code-index', 'jobs');
    mkdirSync(jobs, { recursive: true });
    const old = (name, body) => { const f = join(jobs, name); writeFileSync(f, body); const t = new Date(Date.now() - 3600 * 1000); utimesSync(f, t, t); return f; };
    const stale = old('1-1-a.json', JSON.stringify({ kind: 'refill', pending: { path: p, token: 'old' } }));
    const staleSlice = old('2-1-b.json', JSON.stringify({ kind: 'refill', slice: true, driverPid: DEAD_PID }));
    const staleResult = old('2-1-b.result.json', '{}');
    const liveSlice = old('3-1-c.json', JSON.stringify({ kind: 'refill', slice: true, driverPid: process.pid }));
    const fresh = join(jobs, '4-1-d.json'); writeFileSync(fresh, JSON.stringify({ kind: 'refill' }));
    const mine = claimPending('refill');
    const queued = old('5-1-e.json', JSON.stringify({ kind: 'refill', pending: mine }));
    assert.equal(sweepJobFiles(), 3);
    for (const f of [stale, staleSlice, staleResult]) assert.equal(existsSync(f), false, f);
    for (const f of [liveSlice, fresh, queued]) assert.equal(existsSync(f), true, f);
    releasePending(mine);
  } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev;
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('two starts at the same moment over a dead marker start one driver', { skip }, () => {
  const state = mkdtempSync(join(tmpdir(), 'ci-drv-state-'));
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    mkdirSync(join(state, 'state', 'code-index'), { recursive: true });
    writeFileSync(pendingPath('refill'), JSON.stringify({ pid: DEAD_PID, at: Date.now(), token: 'old', kind: 'refill' }));
    const spawned = [];
    const fake = (file, args, o) => { spawned.push({ file, args, o }); return { pid: process.pid, on() {}, unref() {} }; };
    const a = startWorker({ kind: 'refill' }, { spawn: fake });
    const b = startWorker({ kind: 'refill' }, { spawn: fake });
    assert.deepEqual([a.started, b.started, b.reason], [true, false, 'pending']);
    assert.equal(spawned.length, 1);
    releasePending({ path: pendingPath('refill'), token: JSON.parse(readFileSync(pendingPath('refill'), 'utf8')).token });
  } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev;
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('refill slice: stops at the next batch when its driver is gone, so a stopped driver never leaves two fills side by side', { skip }, async () => {
  const w = await world(); const c = cfg();
  try {
    const parsed = [];
    const parser = { name: 'fake', parse: async ({ path }) => { parsed.push(path); return { parse: 'ok', lang: 'go', symbols: [], refs: [] }; } };
    // a status with a ready language: the grammar files are the test's own layout, so use the module's status seam when it can say "ready"
    const c2 = readyCfg(); const inst = await installFake(w, c2);
    assert.equal(inst.reason, 'fetched', JSON.stringify(inst));
    const r = await runJob({ kind: 'refill', driverPid: DEAD_PID }, { dbPath: w.db, lockPath: w.lock, parser, gapMs: 0, grammars: { dir: w.dir, cfg: c2 } });
    assert.equal(r.results[0].files, 0);
    assert.equal(parsed.length, 0);
  } finally { w.cleanup(); }
});

// ---- 5. the real route, one process each: driver -> slice -> end ----

test('driver, real processes: with no grammars and no download the driver runs its slice, ends by itself and leaves no marker, job file or lock', { skip }, async () => {
  const w = await world();
  const state = join(w.root, 'state');
  try {
    const jobs = join(state, 'state', 'code-index', 'jobs');
    mkdirSync(jobs, { recursive: true });
    const marker = join(state, 'state', 'code-index', 'pending-refill.json');
    const jobFile = join(jobs, '1-1-job.json');
    const pending = { path: marker, token: 't1' };
    writeFileSync(marker, JSON.stringify({ pid: process.pid, at: Date.now(), token: 't1', kind: 'refill' }));
    writeFileSync(jobFile, JSON.stringify({ kind: 'refill', pending }));
    const env = { ...process.env, AGENT_COMPANION_STATE_DIR: state, AGENT_COMPANION_HOME_OVERRIDE: join(w.root, 'home'), AGENT_COMPANION_GRAMMAR_FETCH_NO_NET: '1', RESOURCE_QUEUE: '0',
      AC_RESOURCE_LEASE: 'inherited-from-a-finished-job' };
    const r = spawnSync(process.execPath, [WORKER, '--drive', jobFile], { env, windowsHide: true, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(existsSync(marker), false, 'the marker is released');
    assert.deepEqual(readdirSync(jobs), [], 'no job or result file is left');
    assert.equal(existsSync(join(state, 'state', 'code-index', 'lock.json')), false);
    const log = readFileSync(join(state, 'state', 'code-index', 'build.log'), 'utf8');
    assert.match(log, /driver refill: 1 slice\(s\)/);
  } finally { w.cleanup(); }
});

// ---- 6. the real grammars (local or on request) ----

const realDir = (() => {
  const dir = process.env.AC_REAL_GRAMMARS_DIR || join(homedir(), '.claude', 'agent-companion', 'state', 'state', 'code-index', 'grammars');
  try { return existsSync(dir) && grammarStatus({ dir }).complete ? dir : null; } catch { return null; }
})();
const wantReal = process.env.AC_REAL_GRAMMARS === '1';
const realSkip = skip || (realDir || wantReal ? false : 'real grammars not installed here (set AC_REAL_GRAMMARS_DIR to an installed folder, or AC_REAL_GRAMMARS=1 to download them)');
if (realSkip) console.log(`# skipped: real grammars test: ${realSkip}`);

test('real grammars: a text-only store gets definitions, and a search finds them', { skip: realSkip, timeout: 600000 }, async () => {
  const w = await world();
  try {
    let dir = realDir;
    if (!dir) {
      dir = join(w.root, 'real-grammars');
      const r = await ensureGrammarsBackoff({ dir, now: Date.now() });
      assert.ok(grammarStatus({ dir }).complete, `download failed: ${JSON.stringify(r.failed)}`);
    }
    const before = (() => { const db = openCodeDb({ path: w.db }); try { return refillCounts(db, grammarStatus({ dir }).languages).pending; } finally { closeDb(db); } })();
    assert.ok(before >= 1);
    const r = await runJob({ kind: 'refill' }, { dbPath: w.db, lockPath: w.lock, gapMs: 0, grammars: { dir } });
    assert.equal(r.ran, true, JSON.stringify(r));
    assert.equal(r.remaining, 0);
    const db = openCodeDb({ path: w.db });
    try {
      const def = search(db, 'addNumbers', { kind: 'def', scope: 'all' });
      assert.equal(def.hits.length, 1);
      assert.equal(def.hits[0].path, 'main.go');
    } finally { closeDb(db); }
  } finally { w.cleanup(); }
});

// ---- 7. the fill note and the slice limit (0.36.19 review) ----

const withState = async (fn) => {
  const state = mkdtempSync(join(tmpdir(), 'ci-drv-state-'));
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try { return await fn(join(state, 'state', 'code-index', 'fill-state.json')); } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev;
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  }
};

test('fill note: it stays after a slice that stopped with files waiting (no progress, lock busy, no result) and goes when nothing is left', { skip }, async () => {
  await withState(async (note) => {
    const run = (r) => drive({ kind: 'refill' }, { runSlice: async () => r });
    await run({ ran: true, remaining: 5, progress: 0 });
    assert.equal(existsSync(note), true, 'no progress (lock busy, language blocked) with files waiting: the next start carries on');
    rmSync(note);
    await run(null);
    assert.equal(existsSync(note), true, 'a slice that left no result (killed, crashed): the next start carries on');
    await run({ ran: true, remaining: 0, progress: 3 });
    assert.equal(existsSync(note), false, 'nothing left: the note is cleared');
    // a build slice with no refill phase needed clears an old note too
    writeFileSync(note, JSON.stringify({ unfinished: true, at: 1 }));
    await drive({ kind: 'build', searchRoots: ['x'] }, { runSlice: async () => ({ ran: true, remaining: 0, progress: 0 }), work: () => ({ pending: 0, fetchDue: false }) });
    assert.equal(existsSync(note), false);
  });
});

test('fill note: a start with nothing to fill clears the note, so no session start runs a process for nothing; a store that cannot be read keeps it', { skip }, async () => {
  const w = await world(); const c = cfg();
  await withState(async (note) => {
    try {
      mkdirSync(join(note, '..'), { recursive: true });
      writeFileSync(note, JSON.stringify({ unfinished: true, at: 1 }));
      const k = kickRefill({ dbPath: w.db, grammars: { dir: w.dir, cfg: c }, noNet: true });
      assert.deepEqual([k.started, k.reason], [false, 'nothing-to-fill']);
      assert.equal(existsSync(note), false);
      writeFileSync(note, JSON.stringify({ unfinished: true, at: 1 }));
      const k2 = kickRefill({ dbPath: join(w.root, 'missing', 'x.db'), grammars: { dir: w.dir, cfg: c } });
      assert.equal(k2.started, false);
      assert.equal(existsSync(note), true, 'an unreadable store says nothing about the work: the note stays');
    } finally { w.cleanup(); }
  });
});

test('slice limit: the driver gives up on a refill slice that runs far past its own limit, never ends a process, and leaves the note', { skip }, async () => {
  await withState(async (note) => {
    const { EventEmitter } = await import('node:events');
    const kids = [];
    const hang = () => { const c = new EventEmitter(); c.pid = 4242; c.kill = () => { c.killed = true; }; c.unref = () => {}; kids.push(c); return c; };
    const t0 = Date.now();
    const r = await runSlice({ kind: 'refill', chain: 0 }, { spawn: hang, giveUpMs: 40 });
    assert.equal(r, null);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(kids[0].killed, undefined, 'a process is never ended');
    // through the driver: the note stays
    const d = await drive({ kind: 'refill' }, { runSlice: (j) => runSlice(j, { spawn: hang, giveUpMs: 40 }) });
    assert.equal(d.slices, 1);
    assert.equal(existsSync(note), true);
    assert.deepEqual(kids.filter((k) => k.killed), []);
    // a slice that ends in time still returns its result
    const finishing = () => { const c = new EventEmitter(); c.unref = () => {}; setTimeout(() => c.emit('exit', 0), 5); return c; };
    assert.equal(await runSlice({ kind: 'refill' }, { spawn: finishing, giveUpMs: 5000 }), null, 'no result file: null');
  });
});

// ---- 8. rows no live view holds do not keep the fill note (0.36.19) ----

const okParser = { name: 'fake', parse: async () => ({ parse: 'ok', lang: 'go', symbols: [], refs: [] }) };
const sliceOpts = (w, c) => ({ dbPath: w.db, lockPath: w.lock, parser: okParser, gapMs: 0, grammars: { dir: w.dir, cfg: c } });
const readNote = (note) => { try { return JSON.parse(readFileSync(note, 'utf8')); } catch { return null; } };

for (const how of ['deleted', 'changed']) {
  test(`fill note: a row whose file was ${how} since it was indexed is no work for a restart; it is filled when the exact file is back`, { skip }, async () => {
    const w = await world(); const c = readyCfg();
    await withState(async (note) => {
      try {
        assert.equal((await installFake(w, c)).reason, 'fetched');
        const file = join(w.repo, 'main.go');
        const before = readFileSync(file, 'utf8');
        const mtimeS = (Math.floor(statSync(file).mtimeMs) + 0.5) / 1000;
        if (how === 'deleted') rmSync(file); else { writeFileSync(file, before + '// edited\n'); utimesSync(file, new Date(), new Date(Date.now() + 5000)); }
        const run = (j) => runJob(j, sliceOpts(w, c));
        const d = await drive({ kind: 'refill' }, { runSlice: (j) => run({ ...j }) });
        assert.equal(d.refills, 1);
        const n = readNote(note);
        assert.equal(n && n.unfinished, false, 'nothing a restart can do: not unfinished');
        assert.equal(fillUnfinished(), false, 'the session-start check starts no process');
        let db = openCodeDb({ path: w.db });
        try {
          assert.equal(refillCounts(db, ['go']).pending, 1, 'the row still waits; it is not stamped tried');
          assert.equal(db.prepare("SELECT COUNT(*) AS n FROM content WHERE parser LIKE 'tried:%'").get().n, 0);
          assert.notEqual(symbolsState(db, { dir: w.dir, cfg: c }).state, 'filling', 'the status line does not report it as work in progress');
        } finally { closeDb(db); }
        // the exact file is back: the next slice fills it, and the note goes
        writeFileSync(file, before); utimesSync(file, mtimeS, mtimeS);
        const r = await run({ kind: 'refill' });
        assert.equal(r.results[0].files, 1);
        await drive({ kind: 'refill' }, { runSlice: (j) => run({ ...j }) });
        assert.equal(existsSync(note), false);
      } finally { w.cleanup(); }
    });
  });
}

test('fill note: a killed driver, a busy lock or a slice that left no result still gets its restart even when other rows are held by no view', { skip }, async () => {
  await withState(async (note) => {
    const run = (r) => drive({ kind: 'refill' }, { runSlice: async () => r });
    await run(null);
    assert.equal(readNote(note).unfinished, true, 'no result (killed): restart');
    assert.equal(fillUnfinished(), true);
    await run({ ran: true, remaining: 2, orphans: 3, progress: 0 });
    assert.equal(readNote(note).unfinished, true, 'rows a slice can fill remain next to the orphans');
    await run({ ran: true, remaining: 0, orphans: 3, progress: 1 });
    assert.equal(readNote(note).unfinished, false);
    assert.equal(fillUnfinished(), false);
  });
});
