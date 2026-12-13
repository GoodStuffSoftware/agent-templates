// The first query in a new worktree waits a little for the folder's own view (0.36.20), and the job that makes it holds the store lock in short
// holds only. Covers: the wait finds the view in time / passes its limit / ends early when the job failed or the folder may not get a view / is
// never used by the Bash grep rewrite or a hook; and that the job parses outside the lock, stores content in several short holds, and leaves no
// half-filled view anyone can see. A temporary store and temporary git repos with a plain parser; no worker process is started (the job runs
// in-process; a pending marker held by this test stands in for the spawned worker).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb, lockHolder } from '../scripts/lib/code-index/db.mjs';
import { reindexView, gcOrphanContent } from '../scripts/lib/code-index/indexer.mjs';
import { runJob, claimPending, pendingPath, pendingScope, WTVIEW_CONTENT_CHUNK } from '../scripts/lib/code-index/index-worker.mjs';
import { viewNeed, MAIN_COPY_NOTE } from '../scripts/lib/code-index/new-views.mjs';
import { search } from '../scripts/lib/code-index/search.mjs';
import { normPath } from '../scripts/lib/code-index/repos.mjs';
import { waitForOwnView, awaitOwnView, newViewWaitMs, NEWVIEW_WAIT_MS } from '../scripts/code-index.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const CLI = fileURLToPath(new URL('../scripts/code-index.mjs', import.meta.url));
const HOOK = fileURLToPath(new URL('../hooks/code-store.mjs', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-nvw-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, body) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };
const plainParser = { name: 'plain@1', parse: () => ({ parse: 'ok', symbols: [], xrefs: [] }) };

const state = join(root, 'store');
const ci = join(state, 'state', 'code-index');
mkdirSync(ci, { recursive: true });
const dbPath = join(ci, 'code.db');
const lock = join(ci, 'lock.json');
process.env.AGENT_COMPANION_STATE_DIR = state;
process.env.CLAUDE_PLUGIN_OPTION_CODE_STORE = 'true';
const childEnv = (extra = {}) => ({ ...process.env, RESOURCE_QUEUE: '0', CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', ...extra });
/** The CLI as a child that does not block this process's timers (the in-process job runs meanwhile). */
const cliAsync = (args, cwd, extra = {}, input = '') => new Promise((resolve) => {
  const t0 = Date.now();
  const c = spawn(process.execPath, [CLI, ...args], { cwd, env: childEnv(extra), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  c.stdout.on('data', (d) => { stdout += d; });
  c.stderr.on('data', (d) => { stderr += d; });
  c.on('close', (status) => resolve({ status, stdout, stderr, ms: Date.now() - t0 }));
});

const main = join(root, 'demo');
mkdirSync(main, { recursive: true });
git(main, 'init', '-q', '-b', 'main');
put(main, 'src/keep.js', 'export function keeper() { return 2; }\n');
put(main, 'src/other.js', 'export function other() { return 3; }\n');
git(main, 'add', '-A'); git(main, 'commit', '-q', '-m', 'c1');

const open = () => openCodeDb({ path: dbPath });
const withDb = async (fn) => { const db = open(); try { return await fn(db); } finally { closeDb(db); } };
const viewRow = (db, p) => db.prepare("SELECT * FROM view WHERE path = ? AND state = 'live'").get(normPath(p));
const anyViewRow = (db, p) => db.prepare('SELECT * FROM view WHERE path = ?').get(normPath(p));
const resetStamps = () => rmSync(join(ci, 'stamps'), { recursive: true, force: true });
let indexed = false;
async function indexMain() {
  if (indexed) return;
  await withDb((db) => reindexView(db, main, { parser: plainParser }));
  indexed = true;
}
let n = 0;
const newWorktree = () => { const w = join(root, `wt-${n++}`); git(main, 'worktree', 'add', '-q', '-b', `w-${n}`, w); return w; };
const markerOf = (wt) => pendingPath('wtview', pendingScope({ kind: 'wtview', root: wt }));
/** Stand in for the spawned worker: this (live) process holds the folder's marker until released. */
const holdMarker = (wt) => { rmSync(markerOf(wt), { force: true }); const m = claimPending('wtview', Date.now(), pendingScope({ kind: 'wtview', root: wt })); assert.ok(m, 'marker taken'); return () => rmSync(markerOf(wt), { force: true }); };
const later = (ms, fn) => new Promise((resolve, reject) => { setTimeout(() => { Promise.resolve().then(fn).then(resolve, reject); }, ms); });

test('the wait limit: 6 s by default, an env override in whole milliseconds, 0 turns the wait off, nonsense falls back', () => {
  assert.equal(NEWVIEW_WAIT_MS, 6000);
  assert.equal(newViewWaitMs({}), 6000);
  assert.equal(newViewWaitMs({ CODE_INDEX_NEWVIEW_WAIT_MS: '2500' }), 2500);
  assert.equal(newViewWaitMs({ CODE_INDEX_NEWVIEW_WAIT_MS: '0' }), 0);
  assert.equal(newViewWaitMs({ CODE_INDEX_NEWVIEW_WAIT_MS: 'soon' }), 6000);
  assert.equal(newViewWaitMs({ CODE_INDEX_NEWVIEW_WAIT_MS: '-5' }), 6000);
  assert.equal(newViewWaitMs({ CODE_INDEX_NEWVIEW_WAIT_MS: '9999999' }), 60000);
});

test('wait: the view appears while the job runs: the wait ends at once with ok, well before the limit', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  const release = holdMarker(wt);
  try {
    const job = later(250, async () => { const r = await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock }); release(); return r; });
    const w = await waitForOwnView(wt, { limitMs: 8000, pollMs: 20 });
    assert.equal(w.ok, true, JSON.stringify(w));
    assert.equal(w.why, 'view');
    assert.ok(w.waitedMs >= 150 && w.waitedMs < 4000, `waited ${w.waitedMs} ms`);
    assert.equal((await job).results[0].ok, true);
    assert.equal(await withDb((db) => viewNeed(db, wt).state), 'has-view');
  } finally { release(); }
});

test('wait: the limit passes while the job is still running: not ok, why "limit", after about the limit and no longer', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  const release = holdMarker(wt);
  try {
    const w = await waitForOwnView(wt, { limitMs: 300, pollMs: 20 });
    assert.equal(w.ok, false);
    assert.equal(w.why, 'limit');
    assert.ok(w.waitedMs >= 300 && w.waitedMs < 2500, `waited ${w.waitedMs} ms`);
  } finally { release(); }
});

test('wait: a job that failed, crashed or gave up ends the wait at once (no marker, or a marker whose process is gone)', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  // no job at all (it ended without a view, or never started)
  rmSync(markerOf(wt), { force: true });
  let w = await waitForOwnView(wt, { limitMs: 8000, pollMs: 20 });
  assert.deepEqual([w.ok, w.why], [false, 'job-ended']);
  assert.ok(w.waitedMs < 1500, `waited ${w.waitedMs} ms`);
  // a crashed job: the marker names a pid that is gone
  holdMarker(wt);
  const m = JSON.parse(readFileSync(markerOf(wt), 'utf8'));
  writeFileSync(markerOf(wt), JSON.stringify({ ...m, pid: 2_000_000_000 }));
  w = await waitForOwnView(wt, { limitMs: 8000, pollMs: 20 });
  assert.deepEqual([w.ok, w.why], [false, 'job-ended']);
  assert.ok(w.waitedMs < 1500, `waited ${w.waitedMs} ms`);
  // a job that gave up on the lock: the job returns locked, the marker goes, no view: the wait ends without waiting for the limit
  const release = holdMarker(wt);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'test' }));
  try {
    const job = later(100, async () => { const r = await runJob({ kind: 'wtview', root: wt, lockWaitMs: 100 }, { parser: plainParser, dbPath, lockPath: lock }); release(); return r; });
    w = await waitForOwnView(wt, { limitMs: 8000, pollMs: 20 });
    assert.equal((await job).results[0].reason, 'locked');
    assert.deepEqual([w.ok, w.why], [false, 'job-ended']);
    assert.ok(w.waitedMs < 3000, `waited ${w.waitedMs} ms`);
  } finally { rmSync(lock, { force: true }); release(); }
});

test('wait: a folder that may never get a view (excluded repository, not indexed, not a checkout) ends the wait at once', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  const release = holdMarker(wt);
  try {
    await withDb((db) => db.prepare('UPDATE repo SET excluded = 1').run());
    let w = await waitForOwnView(wt, { limitMs: 8000, pollMs: 20 });
    assert.deepEqual([w.ok, w.why], [false, 'no-view-expected:excluded']);
    assert.ok(w.waitedMs < 1500);
    await withDb((db) => db.prepare('UPDATE repo SET excluded = 0').run());
    const other = join(root, 'other-repo'); mkdirSync(other, { recursive: true }); git(other, 'init', '-q', '-b', 'main');
    w = await waitForOwnView(other, { limitMs: 8000, pollMs: 20 });
    assert.equal(w.why, 'no-view-expected:not-indexed');
    w = await waitForOwnView(root, { limitMs: 8000, pollMs: 20 });
    assert.equal(w.why, 'no-view-expected:not-a-checkout');
  } finally { release(); await withDb((db) => db.prepare('UPDATE repo SET excluded = 0').run()); }
});

test('awaitOwnView: waits only when a job is on the way, then answers from the folder\'s own view; no job (throwaway, off, paused with none running) or limit 0 is not waited for', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  const fresh = (view) => ({ view, partial: false, changed: 0, why: '', borrowed: true, own: wt });
  // not waited for: no job on the way
  for (const k of [{ started: false, reason: 'throwaway' }, { started: false, reason: 'off' }, { started: false, reason: 'excluded' }, { started: false, reason: 'not-indexed' }]) {
    const t0 = Date.now();
    const fr = await awaitOwnView({ ...fresh({}), kick: k }, wt, { limitMs: 8000 });
    assert.equal(fr.wait, undefined, k.reason);
    assert.ok(Date.now() - t0 < 500, `${k.reason}: no wait`);
  }
  assert.equal((await awaitOwnView({ ...fresh({}), kick: { started: true } }, wt, { limitMs: 0 })).wait, undefined, 'limit 0 = off');
  // paused with no job running: one look, no wait
  const p = await awaitOwnView({ ...fresh({}), kick: { started: false, reason: 'paused' } }, wt, { limitMs: 8000, pollMs: 20 });
  assert.equal(p.wait.why, 'job-ended');
  assert.ok(p.wait.waitedMs < 1500);
  // a started job: waited for, then freshened from the own view
  const release = holdMarker(wt);
  try {
    const job = later(200, async () => { await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock }); release(); });
    let calls = 0;
    const fr = await awaitOwnView({ ...fresh({}), kick: { started: true, reason: 'started' } }, wt, { limitMs: 8000, pollMs: 20, freshenFn: async () => { calls++; return { view: { own: true }, borrowed: false, partial: false }; } });
    await job;
    assert.equal(calls, 1);
    assert.equal(fr.wait.ok, true);
    assert.equal(fr.borrowed, false);
    assert.deepEqual(fr.view, { own: true });
  } finally { release(); }
});

test('the CLI search: the first query in a new worktree waits for the job and answers from the folder\'s own view; an outline too', { skip }, async () => {
  await indexMain(); resetStamps();
  const wt = newWorktree();
  put(wt, 'src/only-here.js', 'export function onlyInThisWorktree() { return 7; }\n');
  git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'w1');
  const release = holdMarker(wt);
  try {
    const job = later(500, async () => { await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock }); release(); });
    const r = await cliAsync(['search', 'onlyInThisWorktree', '--kind', 'text'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '15000' });
    await job;
    assert.match(r.stdout.split('\n')[0], /fresh|stale/, r.stdout + r.stderr);
    assert.ok(!r.stdout.includes(MAIN_COPY_NOTE), r.stdout);
    assert.ok(r.stdout.includes('only-here.js'), 'found in the folder\'s own file, which the main copy does not have');
    assert.ok(r.ms >= 400, `it waited for the job (${r.ms} ms)`);
  } finally { release(); }
  // the view is there now: the next query does not wait at all, and an outline answers from it
  const o = await cliAsync(['outline', 'src/only-here.js', '--json'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '15000' });
  const oj = JSON.parse(o.stdout);
  assert.equal(oj.ok, true);
  assert.equal(oj.fromMainCopy, undefined);
});

test('the CLI search: when the limit passes the answer is the labelled main-copy one, after about the limit', { skip }, async () => {
  await indexMain(); resetStamps();
  const wt = newWorktree();
  const release = holdMarker(wt); // a job that never finishes
  try {
    const slow = await cliAsync(['search', 'keeper', '--kind', 'text'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '1200' });
    assert.ok(slow.stdout.split('\n')[0].includes(MAIN_COPY_NOTE), slow.stdout + slow.stderr);
    assert.ok(slow.ms >= 1200, `waited the limit (${slow.ms} ms)`);
    // with the wait off the same query answers at once, labelled
    const off = await cliAsync(['search', 'keeper', '--kind', 'text'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '0' });
    assert.ok(off.stdout.split('\n')[0].includes(MAIN_COPY_NOTE));
    assert.ok(off.ms < slow.ms, `off ${off.ms} ms against ${slow.ms} ms`);
    // a job that is not running (no marker): no wait either, whatever the limit
    release();
    resetStamps();
    const dead = await cliAsync(['search', 'keeper', '--kind', 'text'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '30000', CLAUDE_PLUGIN_OPTION_CODE_STORE: 'false' });
    assert.ok(dead.stdout.split('\n')[0].includes(MAIN_COPY_NOTE));
    assert.ok(dead.ms < 15000, `no job on the way: no wait (${dead.ms} ms)`);
  } finally { release(); }
});

test('the wait is never used by the Bash grep rewrite or a hook: the grep returns the real grep at once, whatever the limit', { skip }, async () => {
  await indexMain(); resetStamps();
  const wt = newWorktree();
  const release = holdMarker(wt);
  try {
    const cmd = 'grep -rnw keeper src';
    const b64 = Buffer.from(cmd, 'utf8').toString('base64');
    const quick = await cliAsync(['search', 'keeper', '--kind', 'text'], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '2500' });
    assert.ok(quick.ms >= 2500, 'a search does wait (control)');
    resetStamps();
    const g = await cliAsync(['grep', '-rnw', 'keeper', 'src', '--orig', b64], wt, { CODE_INDEX_NEWVIEW_WAIT_MS: '20000' });
    assert.ok(g.ms < 15000, `grep did not wait the 20 s limit (${g.ms} ms)`);
    assert.ok(g.ms < quick.ms + 8000);
  } finally { release(); }
  // no hook and no rewrite path imports the wait
  for (const f of [HOOK, join(fileURLToPath(new URL('../hooks/lib/code-index-hook.mjs', import.meta.url)))]) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /waitForOwnView|awaitOwnView/, f);
  }
  const src = readFileSync(CLI, 'utf8');
  const grepFn = src.slice(src.indexOf('async function cmdGrep'), src.indexOf('async function cmdBuild'));
  assert.doesNotMatch(grepFn, /awaitOwnView|waitForOwnView/);
  const catchupFn = src.slice(src.indexOf('async function cmdCatchup'), src.indexOf('async function cmdSweep'));
  assert.doesNotMatch(catchupFn, /awaitOwnView|waitForOwnView/);
});

test('the job parses outside the lock and stores content in several short holds; no view exists, visible or not, until the last one', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  const total = WTVIEW_CONTENT_CHUNK * 2 + 7;
  for (let i = 0; i < total; i++) put(wt, `gen/f${i}.js`, `export function generated${i}() { return ${i}; }\n`);
  git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'many');
  const seen = [];
  const parser = { name: 'plain@1', parse: () => {
    const db = open();
    try { seen.push({ lockHeld: !!lockHolder(Date.now(), lock), anyView: !!anyViewRow(db, wt) }); } finally { closeDb(db); }
    return { parse: 'ok', symbols: [], xrefs: [] };
  } };
  const r = await runJob({ kind: 'wtview', root: wt }, { parser, dbPath, lockPath: lock });
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.results[0].ok, true, JSON.stringify(r.results));
  assert.equal(r.prefilled, total, 'every new file was stored before the view was made');
  assert.equal(seen.length, total, 'each new file parsed once');
  assert.ok(seen.every((s) => s.lockHeld === false), 'no parse ran with the lock held');
  assert.ok(seen.every((s) => s.anyView === false), 'no view row (visible or not) existed while content was being stored');
  assert.ok(r.lockHolds >= Math.ceil(total / WTVIEW_CONTENT_CHUNK) + 1, `holds: ${r.lockHolds}`);
  assert.equal(lockHolder(Date.now(), lock), null);
  await withDb((db) => {
    assert.ok(viewRow(db, wt));
    const own = search(db, 'generated41', { kind: 'text', cwd: wt });
    assert.ok(own.hits.length > 0 && own.fromMainCopy === undefined);
  });
});

test('worktrees made together do not parse the same file twice, and several of them still end with a complete view each', { skip }, async () => {
  await indexMain();
  const wts = [newWorktree(), newWorktree(), newWorktree()];
  const files = WTVIEW_CONTENT_CHUNK * 3;
  for (const wt of wts) {
    for (let i = 0; i < files; i++) put(wt, `shared/s${i}.js`, `export function shared${i}() { return ${i}; }\n`); // the same text in each: one content row each
    git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'shared');
  }
  let parses = 0;
  const parser = { name: 'plain@1', parse: () => { parses++; return { parse: 'ok', symbols: [], xrefs: [] }; } };
  const rs = await Promise.all(wts.map((w) => runJob({ kind: 'wtview', root: w }, { parser, dbPath, lockPath: lock })));
  assert.deepEqual(rs.map((r) => r.results[0].ok), [true, true, true], JSON.stringify(rs));
  assert.ok(parses < files * 3, `parsed ${parses} for ${files * 3} files that hold ${files} different texts`);
  await withDb((db) => {
    for (const w of wts) {
      assert.ok(viewRow(db, w), w);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM view_file vf JOIN view v ON v.view_id = vf.view_id WHERE v.path = ?').get(normPath(w)).c >= files, true);
    }
  });
});

test('a view being built is invisible until its last transaction; a pass that never finished is not live, is redone by the next job, and gc removes it after a day', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  const states = [];
  const parser = { name: 'plain@1', parse: () => {
    const db = open();
    try { const v = anyViewRow(db, wt); states.push({ state: v?.state, need: viewNeed(db, wt).state, ans: search(db, 'keeper', { kind: 'text', cwd: wt }).fromMainCopy === true }); } finally { closeDb(db); }
    return { parse: 'ok', symbols: [], xrefs: [] };
  } };
  put(wt, 'src/fresh-file.js', 'export function freshFileFn() { return 1; }\n');
  git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'f');
  // content stored beforehand, so the pass below parses nothing itself: build the view directly with building:true and a parse hook for the new file
  const db0 = open();
  try { await reindexView(db0, wt, { parser, building: true }); } finally { closeDb(db0); }
  assert.ok(states.length > 0);
  assert.ok(states.every((s) => s.state === 'building' && s.need === 'needs-view' && s.ans === true), JSON.stringify(states));
  await withDb((db) => assert.equal(anyViewRow(db, wt).state, 'live', 'live after the last transaction'));
  // a pass that died after making the view: still building, still invisible
  await withDb((db) => db.prepare("UPDATE view SET state = 'building' WHERE path = ?").run(normPath(wt)));
  await withDb((db) => { assert.equal(viewNeed(db, wt).state, 'needs-view'); assert.equal(search(db, 'keeper', { kind: 'text', cwd: wt }).fromMainCopy, true); });
  // gc keeps a recent one and removes an old one (with its file rows)
  await withDb((db) => { gcOrphanContent(db); assert.ok(anyViewRow(db, wt), 'recent: kept'); });
  await withDb((db) => db.prepare('UPDATE view SET synced_at = ? WHERE path = ?').run(Date.now() - 2 * 86400000, normPath(wt)));
  await withDb((db) => { gcOrphanContent(db); assert.equal(anyViewRow(db, wt), undefined, 'old: removed'); });
  // the next job makes the view
  const r = await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock });
  assert.equal(r.results[0].ok, true, JSON.stringify(r));
  await withDb((db) => assert.ok(viewRow(db, wt)));
  // a leftover building row is completed by the next job, not skipped
  const wt2 = newWorktree();
  const db1 = open();
  try { await reindexView(db1, wt2, { parser: plainParser, building: true }); db1.prepare("UPDATE view SET state = 'building' WHERE path = ?").run(normPath(wt2)); } finally { closeDb(db1); }
  const r2 = await runJob({ kind: 'wtview', root: wt2 }, { parser: plainParser, dbPath, lockPath: lock });
  assert.equal(r2.results[0].ok, true, JSON.stringify(r2));
  await withDb((db) => assert.ok(viewRow(db, wt2), 'completed'));
});
