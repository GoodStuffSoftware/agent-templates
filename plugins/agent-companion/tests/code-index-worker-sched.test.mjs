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
import { sqliteAvailable, openCodeDb, closeDb, takeLock, dropLock, setMeta, TOKENIZER_VERSION } from '../scripts/lib/code-index/db.mjs';
import { reindexView } from '../scripts/lib/code-index/indexer.mjs';
import { runJob, startWorker, claimPending, releasePending, pendingPath, PENDING_MAX_MS } from '../scripts/lib/code-index/index-worker.mjs';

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
  assert.match(r.stdout, /sweep: 0 view\(s\), 0 change\(s\), 0 missing view\(s\) dropped, 1 full pass\(es\) already queued or running/, r.stdout);
});
