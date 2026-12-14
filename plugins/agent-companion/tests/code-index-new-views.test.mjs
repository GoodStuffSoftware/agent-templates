// A new worktree of an indexed repository gets its own view by itself (0.36.20): what an answer says until then, the one single-folder job,
// its limits (one job per pause, a crashed or old marker does not hold the folder), and that nothing answers from another folder's view.
// Everything runs on a temporary store and temporary git repos with a plain parser (no grammars needed); no worker process is started
// (the job is run in-process, the starter is injected or given a fake spawn).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb, lockHolder } from '../scripts/lib/code-index/db.mjs';
import { reindexView } from '../scripts/lib/code-index/indexer.mjs';
import { runJob, startWorker, claimPending, pendingPath, pendingScope, WTVIEW_PENDING_MAX_MS } from '../scripts/lib/code-index/index-worker.mjs';
import { checkoutRootOf, viewNeed, MAIN_COPY_NOTE } from '../scripts/lib/code-index/new-views.mjs';
import { search, formatSearch, outline, formatOutline } from '../scripts/lib/code-index/search.mjs';
import { sweepViews } from '../scripts/lib/code-index/sweep.mjs';
import { normPath } from '../scripts/lib/code-index/repos.mjs';
import { kickNewView, freshen, NEWVIEW_PAUSE_MS } from '../scripts/code-index.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const CLI = fileURLToPath(new URL('../scripts/code-index.mjs', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-nv-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, body) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };
const plainParser = { name: 'plain@1', parse: () => ({ parse: 'ok', symbols: [], xrefs: [] }) };

// One store of its own for the whole file (the CLI children read the same state dir).
const state = join(root, 'store');
const ci = join(state, 'state', 'code-index');
mkdirSync(ci, { recursive: true });
const dbPath = join(ci, 'code.db');
const lock = join(ci, 'lock.json');
process.env.AGENT_COMPANION_STATE_DIR = state;
process.env.CLAUDE_PLUGIN_OPTION_CODE_STORE = 'true';
const childEnv = { ...process.env, RESOURCE_QUEUE: '0', CLAUDE_PLUGIN_OPTION_CODE_STORE: 'false' }; // CLI children never start a worker
const cli = (args, cwd) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: childEnv, windowsHide: true, encoding: 'utf8' });

// The repo: main is on a newer commit than the worktrees were cut from (the usual case: a worker is cut from a release branch while the main
// checkout sits elsewhere), so an answer from the main copy differs from what the worktree holds.
const main = join(root, 'demo');
mkdirSync(main, { recursive: true });
git(main, 'init', '-q', '-b', 'main');
put(main, '.gitignore', '.claude/\n');
put(main, 'src/a.js', 'export function betaOnly() { return 1; }\n');
put(main, 'src/keep.js', 'export function keeper() { return 2; }\n');
git(main, 'add', '-A'); git(main, 'commit', '-q', '-m', 'c1');
const wtOut = join(root, 'wt-out');          // a worktree outside the main checkout
const wtIn = join(main, '.claude', 'wt-in'); // a worktree inside it
git(main, 'worktree', 'add', '-q', '-b', 'w-out', wtOut);
git(main, 'worktree', 'add', '-q', '-b', 'w-in', wtIn);
put(main, 'src/a.js', 'export function alphaOnly() { return 1; }\n');
git(main, 'add', '-A'); git(main, 'commit', '-q', '-m', 'c2');

const open = () => openCodeDb({ path: dbPath });
const withDb = async (fn) => { const db = open(); try { return await fn(db); } finally { closeDb(db); } };
const viewRow = (db, p) => db.prepare("SELECT * FROM view WHERE path = ? AND state = 'live'").get(normPath(p));
const stamps = () => join(ci, 'stamps');
const resetStamps = () => rmSync(stamps(), { recursive: true, force: true });
let indexed = false;
async function indexMain() {
  if (indexed) return;
  await withDb((db) => reindexView(db, main, { parser: plainParser }));
  indexed = true;
}
const fakeStart = () => { const calls = []; return { calls, start: (job) => { calls.push(job); return { started: true, reason: 'started' }; } }; };

test('viewNeed names what a folder is: has a view, needs one, not indexed, not a checkout; excluded repos never need one', { skip }, async () => {
  await indexMain();
  await withDb((db) => {
    assert.equal(viewNeed(db, main).state, 'has-view');
    assert.equal(viewNeed(db, join(main, 'src')).state, 'has-view', 'a subfolder resolves to its checkout');
    assert.equal(viewNeed(db, wtOut).state, 'needs-view');
    assert.equal(viewNeed(db, join(wtOut, 'src')).state, 'needs-view');
    assert.equal(viewNeed(db, wtIn).state, 'needs-view', 'a worktree inside the main checkout is its own checkout');
    assert.equal(checkoutRootOf(join(wtIn, 'src')), wtIn);
    assert.equal(viewNeed(db, root).state, 'not-a-checkout');
    const other = join(root, 'other-repo'); mkdirSync(other, { recursive: true }); git(other, 'init', '-q', '-b', 'main');
    assert.equal(viewNeed(db, other).state, 'not-indexed');
    db.prepare('UPDATE repo SET excluded = 1').run();
    try { assert.equal(viewNeed(db, wtOut).state, 'excluded'); } finally { db.prepare('UPDATE repo SET excluded = 0').run(); }
  });
});

test('an answer for a new worktree says it comes from the main checkout copy, in the text and in --json, never "fresh"', { skip }, async () => {
  await indexMain();
  await withDb((db) => {
    for (const wt of [wtOut, wtIn]) {
      const r = search(db, 'alphaOnly', { kind: 'text', cwd: wt });
      assert.equal(r.fromMainCopy, true, wt);
      assert.equal(normPath(r.mainCopyOf), normPath(main));
      assert.ok(r.header.includes(MAIN_COPY_NOTE), r.header);
      assert.doesNotMatch(r.header, /fresh/);
      assert.equal(r.index.views[0].freshness, 'main-checkout-copy');
      assert.ok(r.hits.length > 0, 'the main copy still answers, labelled');
      const text = formatSearch(r).text;
      assert.ok(text.split('\n')[0].includes(MAIN_COPY_NOTE), text);
      const o = outline(db, 'src/keep.js', { cwd: wt });
      assert.equal(o.ok, true);
      assert.equal(o.fromMainCopy, true);
      assert.ok(o.header.includes(MAIN_COPY_NOTE) && !/fresh/.test(o.header), o.header);
      assert.ok(formatOutline(o).includes(MAIN_COPY_NOTE));
    }
    // The main checkout itself is not labelled.
    const m = search(db, 'alphaOnly', { kind: 'text', cwd: main });
    assert.equal(m.fromMainCopy, undefined);
    assert.doesNotMatch(m.header, /main checkout's copy/);
  });
});

test('a folder answered from the main copy lists that view once for scope all, repo and stack, in the header and in index.views', { skip }, async () => {
  await indexMain();
  await withDb((db) => {
    const key = db.prepare('SELECT key FROM repo').get().key;
    for (const scope of ['all', `repo:${key}`]) {
      const r = search(db, 'alphaOnly', { kind: 'text', cwd: wtOut, scope });
      assert.equal(r.fromMainCopy, true, scope);
      assert.equal(r.index.views.length, 1, `${scope}: ${JSON.stringify(r.index.views)}`);
      assert.doesNotMatch(r.header, /2 views/, r.header);
      assert.ok(r.header.includes(MAIN_COPY_NOTE), r.header);
    }
  });
});

test('without a live main view nothing is borrowed: the header never names the main checkout for another checkout\'s copy', { skip }, async () => {
  await indexMain();
  const wtX = join(root, 'wt-x');
  git(main, 'worktree', 'add', '-q', '-b', 'w-x', wtX);
  await withDb((db) => {
    const mp = normPath(main);
    db.prepare("UPDATE view SET kind = 'clone' WHERE path = ?").run(mp);
    try {
      const r = search(db, 'alphaOnly', { kind: 'text', cwd: wtX });
      assert.notEqual(r.fromMainCopy, true);
      assert.ok(!r.header.includes(MAIN_COPY_NOTE), r.header);
    } finally { db.prepare("UPDATE view SET kind = 'main' WHERE path = ?").run(mp); }
  });
});

test('the CLI says it too: search text and --json, and outline, from a new worktree', { skip }, async () => {
  await indexMain();
  const t = cli(['search', 'alphaOnly', '--kind', 'text'], wtOut);
  assert.match(t.stdout.split('\n')[0], /^index: (this folder is not indexed|the index of this folder is still being built); this is a text search of its files instead/, t.stdout + t.stderr);
  assert.ok(!t.stdout.includes(MAIN_COPY_NOTE), 'a text search of the folder, not the main copy');
  const j = JSON.parse(cli(['search', 'alphaOnly', '--kind', 'text', '--json'], wtIn).stdout);
  assert.equal(j.fromMainCopy, true);
  assert.equal(j.index.views[0].freshness, 'main-checkout-copy');
  const o = JSON.parse(cli(['outline', 'src/keep.js', '--json'], wtOut).stdout);
  assert.equal(o.fromMainCopy, true);
  assert.ok(o.header.includes(MAIN_COPY_NOTE));
});

test('the Bash grep rewrite never answers from another folder\'s view: a new worktree gets the real grep', { skip }, async (t) => {
  await indexMain();
  const cmd = 'grep -rnw alphaOnly src';
  const b64 = Buffer.from(cmd, 'utf8').toString('base64');
  const realIn = (cwd) => spawnSync('bash', ['-c', cmd], { cwd, windowsHide: true, encoding: 'utf8' });
  const probe = realIn(wtOut);
  if (probe.error) return t.skip('no real grep on this machine');
  assert.equal(probe.stdout, '', 'the worktree holds betaOnly, not alphaOnly: the real grep finds nothing');
  for (const wt of [wtOut, wtIn]) {
    const mine = cli(['grep', '-rnw', 'alphaOnly', 'src', '--orig', b64], wt);
    assert.equal(mine.stdout, '', `${wt}: no line from the main copy`);
    assert.equal(mine.status, 1, 'the real grep exit status (no match), not an index answer');
  }
  // The main checkout still takes the index path and finds its own file.
  const inMain = cli(['grep', '-rnw', 'alphaOnly', 'src', '--orig', b64], main);
  assert.match(inMain.stdout, /src[\\/]a\.js:1:/);
});

test('kickNewView: ONE single-folder wtview job per pause for a checkout of an indexed repository; never a build', { skip }, async () => {
  await indexMain(); resetStamps();
  const f = fakeStart();
  await withDb((db) => {
    const t0 = Date.now();
    const a = kickNewView(db, wtOut, { start: f.start, now: t0 });
    assert.equal(a.started, true);
    for (let i = 1; i <= 5; i++) assert.deepEqual(kickNewView(db, wtOut, { start: f.start, now: t0 + i * 1000 }), { started: false, reason: 'paused' });
    assert.equal(f.calls.length, 1, 'repeated searches, edits and hook calls start one job');
    assert.equal(f.calls[0].kind, 'wtview');
    assert.equal(normPath(f.calls[0].root), normPath(wtOut));
    // Another folder is not held by this one's pause.
    assert.equal(kickNewView(db, wtIn, { start: f.start, now: t0 + 2000 }).started, true);
    assert.equal(f.calls.length, 2);
    // A subfolder resolves to the same checkout, so the same pause.
    assert.equal(kickNewView(db, join(wtOut, 'src'), { start: f.start, now: t0 + 3000 }).reason, 'paused');
  });
});

test('kickNewView: a failed or refused job is tried again after the pause, not before; the hook-side path (paused:false) is left to the single-flight marker', { skip }, async () => {
  await indexMain(); resetStamps();
  let n = 0; const calls = [];
  const start = (job) => { calls.push(job); n++; return n === 1 ? { started: false, reason: 'failed:boom' } : { started: true, reason: 'started' }; };
  await withDb((db) => {
    const t0 = Date.now();
    assert.equal(kickNewView(db, wtOut, { start, now: t0 }).reason, 'failed:boom');
    assert.equal(kickNewView(db, wtOut, { start, now: t0 + NEWVIEW_PAUSE_MS - 1000 }).reason, 'paused');
    assert.equal(kickNewView(db, wtOut, { start, now: t0 + NEWVIEW_PAUSE_MS + 1000 }).started, true, 'asked again after the pause');
    assert.equal(calls.length, 2);
    assert.equal(kickNewView(db, wtOut, { start, paused: false }).started, true, 'the `view` command takes no pause of its own');
  });
});

test('kickNewView starts nothing for a throwaway copy, an excluded or not indexed repository, a folder with a view, or code_store off', { skip }, async () => {
  await indexMain(); resetStamps();
  const f = fakeStart();
  await withDb((db) => {
    assert.equal(kickNewView(db, main, { start: f.start }).reason, 'has-view');
    const other = join(root, 'other-repo');
    assert.equal(kickNewView(db, other, { start: f.start }).reason, 'not-indexed');
    assert.equal(kickNewView(db, root, { start: f.start }).reason, 'not-a-checkout');
    db.prepare('UPDATE repo SET excluded = 1').run();
    try { assert.equal(kickNewView(db, wtOut, { start: f.start }).reason, 'excluded'); } finally { db.prepare('UPDATE repo SET excluded = 0').run(); }
    process.env.CLAUDE_PLUGIN_OPTION_CODE_STORE = 'false';
    try { assert.equal(kickNewView(db, wtOut, { start: f.start }).reason, 'off'); } finally { process.env.CLAUDE_PLUGIN_OPTION_CODE_STORE = 'true'; }
    assert.equal(kickNewView(db, wtOut, { start: () => { throw new Error('x'); } }).started, false, 'never throws');
  });
  // A throwaway review copy (a folder under the temp dir with an ac-review- segment) is left alone.
  const review = join(realpathSync(tmpdir()), `ac-review-nv-${process.pid}`, 'wt');
  mkdirSync(join(review, '..'), { recursive: true });
  try {
    git(main, 'worktree', 'add', '-q', '-b', `rev-${process.pid}`, review);
    await withDb((db) => assert.equal(kickNewView(db, review, { start: f.start }).reason, 'throwaway'));
  } finally {
    try { git(main, 'worktree', 'remove', '--force', review); } catch { /* gone */ }
    rmSync(join(review, '..'), { recursive: true, force: true });
  }
  assert.equal(f.calls.length, 0);
});

test('freshen: a new worktree is answered from the main copy (borrowed) and its job is asked for once; nothing is freshened from the main view', { skip }, async () => {
  await indexMain(); resetStamps();
  const f = fakeStart();
  for (const wt of [wtOut, wtIn, wtOut, wtOut]) {
    const fr = await freshen(wt, { start: f.start });
    assert.equal(fr.borrowed, true);
    assert.equal(fr.changed, 0);
    assert.equal(fr.partial, false);
  }
  assert.equal(f.calls.length, 2, 'one job per folder, however many searches');
  const fm = await freshen(main, { start: f.start });
  assert.equal(fm.borrowed, false);
  assert.equal(f.calls.length, 2);
});

test('the pending marker: one job per folder at a time, several folders do not block each other, a crashed or old marker does not hold a folder', { skip }, async () => {
  const marker = (r) => pendingPath('wtview', pendingScope({ kind: 'wtview', root: r }));
  rmSync(marker(wtOut), { force: true }); rmSync(marker(wtIn), { force: true });
  const spawns = [];
  const fakeSpawn = (file, args) => { spawns.push(args); return { pid: process.pid, on() {}, unref() {} }; };
  const env = { ...process.env, RESOURCE_QUEUE: '0' };
  const a = startWorker({ kind: 'wtview', root: wtOut }, { env, spawn: fakeSpawn });
  assert.equal(a.started, true, JSON.stringify(a));
  assert.equal(a.queued, false, 'a single-folder job does not go through the queue');
  assert.deepEqual(startWorker({ kind: 'wtview', root: wtOut }, { env, spawn: fakeSpawn }), { started: false, reason: 'pending' });
  assert.equal(startWorker({ kind: 'wtview', root: wtIn }, { env, spawn: fakeSpawn }).started, true, 'another worktree is not blocked');
  // A job that crashed: its marker names a pid that is gone.
  const m = JSON.parse(readFileSync(marker(wtOut), 'utf8'));
  writeFileSync(marker(wtOut), JSON.stringify({ ...m, pid: 2_000_000_000 }));
  assert.equal(startWorker({ kind: 'wtview', root: wtOut }, { env, spawn: fakeSpawn }).started, true, 'a dead owner does not block the folder');
  // A live pid (a recycled one) with an old marker: held for minutes, not for hours.
  const m2 = JSON.parse(readFileSync(marker(wtOut), 'utf8'));
  writeFileSync(marker(wtOut), JSON.stringify({ ...m2, pid: process.pid, at: Date.now() - WTVIEW_PENDING_MAX_MS - 60_000 }));
  assert.equal(claimPending('wtview', Date.now(), pendingScope({ kind: 'wtview', root: wtOut })) !== null, true, 'a marker older than 10 minutes is stale');
  rmSync(marker(wtOut), { force: true }); rmSync(marker(wtIn), { force: true });
  assert.ok(spawns.length >= 3);
});

test('the job of a new worktree does not run in that worktree (on Windows a process whose cwd is a folder keeps it from being deleted)', { skip }, () => {
  const marker = (r) => pendingPath('wtview', pendingScope({ kind: 'wtview', root: r }));
  rmSync(marker(wtOut), { force: true });
  const opts = [];
  const fakeSpawn = (file, args, o) => { opts.push(o); return { pid: process.pid, on() {}, unref() {} }; };
  assert.equal(startWorker({ kind: 'wtview', root: wtOut }, { env: { ...process.env, RESOURCE_QUEUE: '0' }, spawn: fakeSpawn }).started, true);
  rmSync(marker(wtOut), { force: true });
  assert.equal(opts.length, 1);
  assert.ok(opts[0].cwd, 'the job is given a working folder of its own');
  assert.notEqual(normPath(opts[0].cwd), normPath(wtOut));
  assert.ok(existsSync(opts[0].cwd));
});

test('the wtview job gives the worktree its own view with the lock held for the store writes only; the answer is then its own, fresh, and from its own files', { skip }, async () => {
  await indexMain();
  for (const wt of [wtOut, wtIn]) {
    assert.equal(await withDb((db) => viewRow(db, wt)), undefined);
    const r = await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock });
    assert.equal(r.ran, true, JSON.stringify(r));
    assert.equal(r.results[0].ok, true, JSON.stringify(r.results));
    assert.equal(typeof r.lockMs, 'number');
    assert.equal(lockHolder(Date.now(), lock), null, 'no lock left behind');
    await withDb((db) => {
      assert.ok(viewRow(db, wt), 'the view exists');
      const own = search(db, 'betaOnly', { kind: 'text', cwd: wt });
      assert.equal(own.fromMainCopy, undefined);
      assert.match(own.header, /fresh|stale/);
      assert.ok(own.hits.length > 0, 'finds what the worktree holds');
      assert.equal(search(db, 'alphaOnly', { kind: 'text', cwd: wt }).hits.length, 0, 'not what only the main checkout holds');
      assert.equal(outline(db, 'src/keep.js', { cwd: wt }).fromMainCopy, undefined);
    });
    // Asked again: nothing to do.
    const again = await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock });
    assert.equal(again.results[0].current, true);
  }
});

test('the wtview job waits for a busy lock, then runs; with the lock never freed it gives up without a view and without holding anything', { skip }, async () => {
  const wt = join(root, 'wt-late');
  git(main, 'worktree', 'add', '-q', '-b', 'w-late', wt);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'test' }));
  try {
    const r = await runJob({ kind: 'wtview', root: wt, lockWaitMs: 200 }, { parser: plainParser, dbPath, lockPath: lock });
    assert.equal(r.ran, true);
    assert.equal(r.results[0].reason, 'locked');
    assert.equal(await withDb((db) => viewRow(db, wt)), undefined);
  } finally { rmSync(lock, { force: true }); }
  const ok = await runJob({ kind: 'wtview', root: wt, lockWaitMs: 200 }, { parser: plainParser, dbPath, lockPath: lock });
  assert.equal(ok.results[0].ok, true, JSON.stringify(ok));
});

test('a worktree that is gone is still dropped: the view the job made is reported missing by the sweep once the folder is removed', { skip }, async () => {
  const wt = join(root, 'wt-gone');
  git(main, 'worktree', 'add', '-q', '-b', 'w-gone', wt);
  await runJob({ kind: 'wtview', root: wt }, { parser: plainParser, dbPath, lockPath: lock });
  const id = await withDb((db) => viewRow(db, wt).view_id);
  git(main, 'worktree', 'remove', '--force', wt);
  const gone = await withDb((db) => sweepViews(db, { reindex: async () => {}, viewId: id, mode: 'full', now: Date.now() }));
  assert.equal(gone.views[0].status, 'missing');
});

test('a few worktrees at once: each job takes its own marker and its own short lock turn, and a search elsewhere is answered while they run', { skip }, async () => {
  await indexMain();
  const wts = [];
  for (let i = 0; i < 3; i++) { const w = join(root, `wt-burst-${i}`); git(main, 'worktree', 'add', '-q', '-b', `w-burst-${i}`, w); wts.push(w); }
  const jobs = wts.map((w) => runJob({ kind: 'wtview', root: w }, { parser: plainParser, dbPath, lockPath: lock }));
  const elsewhere = await withDb((db) => search(db, 'keeper', { kind: 'text', cwd: main }));
  assert.ok(elsewhere.hits.length > 0, 'a search in another folder is answered while the jobs run');
  const rs = await Promise.all(jobs);
  assert.deepEqual(rs.map((r) => r.results[0].ok), [true, true, true], JSON.stringify(rs));
  await withDb((db) => { for (const w of wts) assert.ok(viewRow(db, w), w); });
  assert.equal(existsSync(lock), false);
});
