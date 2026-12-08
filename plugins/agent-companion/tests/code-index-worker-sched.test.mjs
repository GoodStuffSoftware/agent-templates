// code-index views worker scheduling: single-flight while queued, the lock taken per root, a busy lock in the sweep, deferred views
// kept out of the change count, and one run through the real resource queue against a temporary queue ledger and a temporary store.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb, takeLock, dropLock, setMeta, TOKENIZER_VERSION, LOCK_WAIT_MS } from '../scripts/lib/code-index/db.mjs';
import { reindexView } from '../scripts/lib/code-index/indexer.mjs';
import { runJob, startWorker, claimPending, releasePending, pendingPath, pendingScope, PENDING_MAX_MS } from '../scripts/lib/code-index/index-worker.mjs';

const skip = !sqliteAvailable();
const CLI = fileURLToPath(new URL('../scripts/code-index.mjs', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-sched-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function makeRepo(name, files) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
const plainParser = { name: 'plain@1', parse: () => ({ parse: 'ok', symbols: [], xrefs: [] }) };
const wait = async (cond, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await new Promise((r) => { setTimeout(r, 50); }); } return false; };

/** A store of its own under <root>/<name>: { state, dbPath, lock, env } (the CLI child reads env.AGENT_COMPANION_STATE_DIR). */
function mkStore(name) {
  const state = join(root, name);
  const ci = join(state, 'state', 'code-index'); // stateDir() is <state>/state
  mkdirSync(ci, { recursive: true });
  const env = { ...process.env, AGENT_COMPANION_STATE_DIR: state, RESOURCE_QUEUE: '0' };
  return { state, dbPath: join(ci, 'code.db'), lock: join(ci, 'lock.json'), env };
}

test('single-flight: a worker that is queued but holds no lock still blocks the next kick; the run goes through a temporary resource queue and store', { skip }, async () => {
  const st = mkStore('queue-store');
  const ledger = join(root, 'queue-ledger'); const legacy = join(root, 'queue-legacy');
  mkdirSync(ledger, { recursive: true }); mkdirSync(legacy, { recursive: true });
  const repo = makeRepo('queued-repo', { 'a.txt': 'queued worker content\n' });
  const env = { ...process.env, AGENT_COMPANION_STATE_DIR: st.state, CI_BUDGET_DIR: ledger, CI_LOCAL_LOCK_DIR: legacy };
  delete env.RESOURCE_QUEUE; delete env.CI_LOCAL_LOCK;
  const prevState = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = st.state; // startWorker resolves the store (job files, marker) from this process
  try {
    const first = startWorker({ kind: 'views', roots: [repo] }, { env });
    assert.equal(first.started, true, JSON.stringify(first));
    assert.equal(first.queued, true, 'the resource queue is on');
    // The worker has not even started node yet: no store lock exists. The second kick must still be refused.
    const second = startWorker({ kind: 'views', roots: [repo] }, { env });
    assert.equal(second.started, false);
    assert.equal(second.reason, 'pending');
    assert.equal(await wait(() => !existsSync(first.jobFile) && !existsSync(pendingPath('views'))), true, 'the worker finished and released the marker');
    const db = openCodeDb({ path: st.dbPath });
    try { assert.equal(Number(db.prepare('SELECT count(*) AS n FROM view').get().n), 1, 'the queued worker indexed the view into the temporary store'); } finally { closeDb(db); }
    const ledgerText = readdirSync(ledger).map((n) => { try { return readFileSync(join(ledger, n), 'utf8'); } catch { return ''; } }).join('\n');
    assert.match(ledgerText, /code-index/, 'the job went through the queue (its label is in the temporary ledger)');
    const third = startWorker({ kind: 'views', roots: [] }, { env });
    assert.equal(third.started, true, 'with the marker gone a new worker starts');
    assert.equal(await wait(() => !existsSync(third.jobFile) && !existsSync(pendingPath('views'))), true);
  } finally {
    if (prevState === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prevState;
  }
});

test('pending marker: a live one refuses, one whose pid is gone or that is too old is stale', { skip }, () => {
  const prevState = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = mkStore('marker-store').state;
  try {
    const p = claimPending('views');
    assert.ok(p, 'first claim succeeds');
    assert.equal(claimPending('views'), null, 'a live marker refuses a second claim');
    writeFileSync(pendingPath('views'), JSON.stringify({ pid: 999999999, at: Date.now(), token: 'x' }));
    const q = claimPending('views');
    assert.ok(q, 'a marker whose pid is gone is stale');
    writeFileSync(pendingPath('views'), JSON.stringify({ pid: process.pid, at: Date.now() - PENDING_MAX_MS - 1000, token: 'y' }));
    const r = claimPending('views');
    assert.ok(r, 'a marker older than the cap is stale');
    releasePending(p); // not the current token: leaves the marker alone
    assert.equal(existsSync(pendingPath('views')), true);
    releasePending(r);
    assert.equal(existsSync(pendingPath('views')), false);
  } finally {
    if (prevState === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prevState;
  }
});

test('views worker: the index lock is released between roots', { skip }, async () => {
  const st = mkStore('perroot-store');
  const a = makeRepo('pr-a', { 'a.js': 'rootA marker\n' });
  const b = makeRepo('pr-b', { 'b.js': 'rootB marker\n' });
  let phase = 'start'; let heldDuringB = null; let sawFree = false;
  const parser = { name: 'probe@1', parse({ text }) {
    if (text.includes('rootB')) { phase = 'b'; heldDuringB = existsSync(st.lock); } else if (text.includes('rootA')) phase = 'a';
    return { parse: 'ok', symbols: [], xrefs: [] };
  } };
  const timer = setInterval(() => { if (phase === 'a' && !existsSync(st.lock)) sawFree = true; }, 5);
  let r;
  try { r = await runJob({ kind: 'views', roots: [a, b] }, { parser, dbPath: st.dbPath, lockPath: st.lock }); } finally { clearInterval(timer); }
  assert.equal(r.ran, true);
  assert.equal(r.results.every((x) => x.ok !== false), true, JSON.stringify(r.results));
  assert.equal(sawFree, true, 'the lock was free between the first root and the second: a waiting writer gets in');
  assert.equal(heldDuringB, true, 'the second root still runs under the lock');
  assert.equal(existsSync(st.lock), false, 'no lock left behind');
});

test('views worker: a view that something else already rebuilt is not tokenized a second time', { skip }, async () => {
  const st = mkStore('current-store');
  const repo = makeRepo('cur-repo', { 'a.js': 'current body\n' });
  let parses = 0;
  const counting = { name: 'count@1', parse: () => { parses++; return { parse: 'ok', symbols: [], xrefs: [] }; } };
  const db = openCodeDb({ path: st.dbPath });
  try { await reindexView(db, repo, { parser: counting }); } finally { closeDb(db); } // what a grep's freshen does
  const afterFirst = parses;
  assert.ok(afterFirst > 0);
  const run = () => runJob({ kind: 'views', roots: [repo] }, { parser: counting, dbPath: st.dbPath, lockPath: st.lock });
  const r1 = await run(); // the sweep's queued worker arrives later: the view is current
  assert.equal(r1.results[0].current, true, JSON.stringify(r1));
  assert.equal(parses, afterFirst, 'no second tokenize of a current view');
  // stale tokenizer: the pass runs
  const d2 = openCodeDb({ path: st.dbPath });
  try { d2.prepare("DELETE FROM meta WHERE key LIKE 'tokenizer.view.%'").run(); setMeta(d2, 'tokenizer', '0'); } finally { closeDb(d2); }
  const r2 = await run();
  assert.equal(r2.results[0].current, undefined, JSON.stringify(r2));
  assert.equal(r2.results[0].files, 1, 'a stale view still gets its whole-view pass');
  const afterStale = parses;
  assert.equal((await run()).results[0].current, true, 'and once rebuilt it is current again');
  // head moved: the pass runs
  writeFileSync(join(repo, 'a.js'), 'moved body\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'move');
  const r3 = await run();
  assert.equal(r3.results[0].current, undefined, JSON.stringify(r3));
  assert.ok(parses > afterStale, 'a moved head is still passed');
});

test('views worker: a root whose lock stays busy is left for the next sweep, the others still run', { skip }, async () => {
  const st = mkStore('busy-store');
  const a = makeRepo('bz-a', { 'a.js': 'busy root a\n' });
  assert.equal(takeLock({ kind: 'other' }, st.lock), true);
  let r;
  try { r = await runJob({ kind: 'views', roots: [a], lockWaitMs: 300 }, { parser: plainParser, dbPath: st.dbPath, lockPath: st.lock }); } finally { dropLock(st.lock); }
  assert.equal(r.ran, true);
  assert.equal(r.results[0].reason, 'locked');
  const r2 = await runJob({ kind: 'views', roots: [a] }, { parser: plainParser, dbPath: st.dbPath, lockPath: st.lock });
  assert.equal(r2.results[0].ok !== false, true, 'with the lock free the root is indexed');
});

test('sweep: a held lock leaves a vanished view for the next sweep and nothing throws', { skip }, async () => {
  const st = mkStore('sweepbusy-store');
  const repo = makeRepo('sb-repo', { 'a.txt': 'vanishing repo\n' });
  const db = openCodeDb({ path: st.dbPath });
  try { await reindexView(db, repo, { parser: plainParser }); } finally { closeDb(db); }
  rmSync(repo, { recursive: true, force: true });
  assert.equal(takeLock({ kind: 'other' }, st.lock), true);
  let busy;
  try { busy = spawnSync(process.execPath, [CLI, 'sweep'], { env: st.env, encoding: 'utf8', windowsHide: true, timeout: 60000 }); } finally { dropLock(st.lock); }
  assert.equal(busy.status, 0, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /^sweep: /m);
  assert.match(busy.stdout, /0 missing view\(s\) dropped/);
  const again = spawnSync(process.execPath, [CLI, 'sweep'], { env: st.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /1 missing view\(s\) dropped/);
});

test('sweep: a view handed to the worker is not counted as a change', { skip }, async () => {
  const st = mkStore('deferred-store');
  const repo = makeRepo('df-repo', { 'a.txt': 'first body\n', 'b.txt': 'other body\n' });
  const db = openCodeDb({ path: st.dbPath });
  try {
    await reindexView(db, repo, { parser: plainParser });
    db.prepare("DELETE FROM meta WHERE key LIKE 'tokenizer.view.%'").run();
    setMeta(db, 'tokenizer', '0'); // the upgrade state: this view is stale, so the sweep asks for a whole-view pass
    assert.ok(TOKENIZER_VERSION > 0);
  } finally { closeDb(db); }
  writeFileSync(join(repo, 'a.txt'), 'first body, edited so the size differs\n');
  // A live pending marker stands in for a worker that is already queued: the sweep spawns nothing.
  const prevState = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = st.state;
  let held;
  try { held = claimPending('views'); } finally { if (prevState === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prevState; }
  assert.ok(held);
  const r = spawnSync(process.execPath, [CLI, 'sweep'], { env: st.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /sweep: 0 view\(s\), 0 change\(s\), 0 missing view\(s\) dropped, 1 view\(s\) deferred to the background pass, 1 full pass\(es\) already queued or running/, r.stdout);
});

test('build marker is per root set: a queued build of one repo does not turn away the first build of another', { skip }, async () => {
  const st = mkStore('build-scope-store');
  const a = makeRepo('scope-a', { 'a.txt': 'scope a\n' });
  const b = makeRepo('scope-b', { 'b.txt': 'scope b\n' });
  const prevState = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = st.state;
  try {
    assert.equal(pendingScope({ kind: 'build', searchRoots: [a, b] }), pendingScope({ kind: 'build', searchRoots: [b, `${a}/`] }), 'the same root set, whatever its order or trailing slash');
    assert.notEqual(pendingScope({ kind: 'build', searchRoots: [a] }), pendingScope({ kind: 'build', searchRoots: [b] }));
    assert.equal(pendingScope({ kind: 'views', roots: [a] }), '', 'views keeps its one marker');
    const scopeA = pendingScope({ kind: 'build', searchRoots: [a] });
    const scopeB = pendingScope({ kind: 'build', searchRoots: [b] });
    const held = claimPending('build', Date.now(), scopeA); // build A: queued, no store lock yet
    assert.ok(held);
    const again = startWorker({ kind: 'build', searchRoots: [a] }, { env: st.env });
    assert.equal(again.started, false);
    assert.equal(again.reason, 'pending', 'the same build is single-flight');
    const other = startWorker({ kind: 'build', searchRoots: [b] }, { env: st.env });
    assert.equal(other.started, true, `build of repo B starts while A is queued: ${JSON.stringify(other)}`);
    assert.equal(await wait(() => !existsSync(other.jobFile) && !existsSync(pendingPath('build', scopeB))), true, 'the B build finished and released its own marker');
    assert.equal(existsSync(pendingPath('build', scopeA)), true, 'the A marker is untouched');
    releasePending(held);
  } finally {
    if (prevState === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prevState;
  }
});

test('sweep --landed on a busy lock is queued and the next normal sweep drops the views', { skip }, async () => {
  const st = mkStore('landed-replay-store');
  const base = join(root, 'landed-replay');
  const main = makeRepo('landed-replay/lr-main', { 'k.txt': 'keep\n' });
  const wt = join(base, 'lr-wt');
  git(main, 'worktree', 'add', '-q', '-b', 'feat/replay', wt);
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { env: st.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.match(run(['build', '--root', base, '--direct']).stdout, /build: 2 view\(s\)/);
  const worktreeViews = () => { const db = openCodeDb({ path: st.dbPath }); try { return Number(db.prepare("SELECT count(*) AS n FROM view WHERE branch = 'feat/replay' AND kind != 'main'").get().n); } finally { closeDb(db); } };
  assert.equal(worktreeViews(), 1);
  assert.equal(takeLock({ kind: 'other' }, st.lock), true);
  let busy;
  try { busy = run(['sweep', '--landed', 'feat/replay']); } finally { dropLock(st.lock); }
  assert.equal(busy.status, 0, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /queued and the next sweep drops them/, busy.stdout);
  assert.equal(worktreeViews(), 1, 'nothing dropped while the lock was held');
  const next = run(['sweep']);
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.match(next.stdout, /1 landed branch\(es\) replayed/, next.stdout);
  assert.equal(worktreeViews(), 0, 'the next sweep dropped the landed branch views');
  assert.equal(existsSync(join(st.state, 'state', 'code-index', 'landed-pending.json')), false, 'the replayed request is cleared');
});

test('sweep: a busy lock on the first vanished view does not make the sweep wait again for each of the others', { skip }, async () => {
  const st = mkStore('sweepwait-store');
  const repos = [1, 2, 3, 4].map((i) => makeRepo(`sw-repo-${i}`, { 'a.txt': `vanishing ${i}\n` }));
  const db = openCodeDb({ path: st.dbPath });
  try { for (const r of repos) await reindexView(db, r, { parser: plainParser }); } finally { closeDb(db); }
  for (const r of repos) rmSync(r, { recursive: true, force: true });
  assert.equal(takeLock({ kind: 'other' }, st.lock), true);
  let busy; const t0 = Date.now();
  try { busy = spawnSync(process.execPath, [CLI, 'sweep'], { env: st.env, encoding: 'utf8', windowsHide: true, timeout: 60000 }); } finally { dropLock(st.lock); }
  const took = Date.now() - t0;
  assert.equal(busy.status, 0, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /0 missing view\(s\) dropped.*index busy/, busy.stdout);
  assert.ok(took < 4 * LOCK_WAIT_MS, `a few lock waits (${LOCK_WAIT_MS} ms each), not one per view (4 views would take over ${4 * LOCK_WAIT_MS} ms): took ${took} ms`);
  assert.match(spawnSync(process.execPath, [CLI, 'sweep'], { env: st.env, encoding: 'utf8', windowsHide: true, timeout: 60000 }).stdout, /4 missing view\(s\) dropped/);
});
