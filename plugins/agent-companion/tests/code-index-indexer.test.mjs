// code-index indexer + worker: temp git repos, synthetic files, a fake parser.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, unlinkSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteAvailable, openCodeDb, closeDb, withWriteLock, LockBusyError, touchLock, lockHolder, takeLock, breakStale, dropLock, LOCK_STALE_MS, getMeta, setMeta, viewTokenizerStale, tokenizerStoreStale, tokenizerSweepDelay, retokBackingOff, settleTokenizerMark, TOKENIZER_VERSION } from '../scripts/lib/code-index/db.mjs';
import { sweepViews } from '../scripts/lib/code-index/sweep.mjs';
import { discoverRepos } from '../scripts/lib/code-index/repos.mjs';
import { reindexView, reindexPaths, reindexRoots, listedFirst, checkAnchors, gcOrphanContent, repoEntryGone } from '../scripts/lib/code-index/indexer.mjs';
import { storeFrontmatterAnchors, hash8 } from '../scripts/lib/code-index/anchors.mjs';
import { runJob, planWorker } from '../scripts/lib/code-index/index-worker.mjs';

const skip = !sqliteAvailable();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-idx-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, body) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };

function makeRepo(name, files, origin) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  for (const [rel, body] of Object.entries(files)) put(dir, rel, body);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

// Fake parser: every `function name(args)` line is a symbol; `name(` calls are xrefs.
let parseCalls = 0;
const fakeParser = {
  name: 'fake@1',
  parse({ text }) {
    parseCalls++;
    const symbols = []; const xrefs = [];
    text.split('\n').forEach((line, i) => {
      const m = /^function (\w+)\(([^)]*)\)/.exec(line);
      if (m) {
        const sig = `function ${m[1]}(${m[2]})`;
        symbols.push({ ord: symbols.length, parent_ord: null, name: m[1], qual: m[1], kind: 'function', sig,
          sig_hash: hash8(sig), body_hash: hash8(line), start_line: i + 1, end_line: i + 1 });
      }
      for (const c of line.matchAll(/(\w+)\(/g)) if (!/^function/.test(line)) xrefs.push({ line: i + 1, name: c[1], kind: 'call', in_ord: null });
    });
    return { parse: 'ok', symbols, xrefs };
  },
};

const open = () => openCodeDb({ path: join(root, 'code.db') });
const count = (db, sql, ...a) => Number(db.prepare(sql).get(...a).n);

test('first index, no-op reindex, changed file, deleted file', { skip }, async () => {
  const repo = makeRepo('proj', { 'a.js': 'function alpha(x) {}\nalpha(1);\n', 'b.js': 'function beta() {}\n', 'notes.txt': 'hello world\n' }, 'https://example.invalid/acme/proj.git');
  const db = open();
  try {
    let r = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'main');
    assert.equal(r.added, 3);
    assert.equal(count(db, 'SELECT count(*) AS n FROM view_file'), 3);
    assert.equal(count(db, 'SELECT count(*) AS n FROM symbol'), 2);
    assert.equal(count(db, "SELECT count(*) AS n FROM symbol_fts WHERE symbol_fts MATCH 'alpha'"), 1);
    assert.equal(count(db, "SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH 'hello'"), 1);
    assert.equal(db.prepare("SELECT key FROM repo").get().key, 'acme/proj');
    assert.equal(db.prepare("SELECT parse FROM content c JOIN view_file vf USING(content_id) WHERE vf.path='notes.txt'").get().parse, 'idents-only');

    parseCalls = 0;
    r = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r.unchanged, 3);
    assert.equal(r.added + r.changed + r.deleted, 0);
    assert.equal(parseCalls, 0, 'unchanged files are not parsed');

    put(repo, 'a.js', 'function alpha(x, y) {}\nfunction gamma() {}\n');
    r = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r.changed, 1);
    assert.equal(parseCalls, 1);
    assert.equal(count(db, "SELECT count(*) AS n FROM symbol_fts WHERE symbol_fts MATCH 'gamma'"), 1);

    unlinkSync(join(repo, 'b.js'));
    r = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r.deleted, 1);
    assert.equal(count(db, "SELECT count(*) AS n FROM view_file WHERE path='b.js'"), 0);
    assert.ok(gcOrphanContent(db) >= 1, 'orphaned content rows are collectable');
    assert.equal(count(db, "SELECT count(*) AS n FROM symbol_fts WHERE symbol_fts MATCH 'beta'"), 0);
  } finally { closeDb(db); }
});

test('reindexPaths: edit, delete and ignored path', { skip }, async () => {
  const repo = makeRepo('paths', { 'a.js': 'function one() {}\n', 'b.js': 'function two() {}\n', '.gitignore': 'skip.js\n' });
  const db = open();
  try {
    await reindexView(db, repo, { parser: fakeParser });
    put(repo, 'a.js', 'function one() {}\nfunction three() {}\n');
    put(repo, 'skip.js', 'function ignored() {}\n');
    unlinkSync(join(repo, 'b.js'));
    const r = await reindexPaths(db, repo, ['a.js', 'b.js', 'skip.js'], { parser: fakeParser });
    assert.equal(r.changed, 1);
    assert.equal(r.deleted, 1);
    assert.equal(count(db, "SELECT count(*) AS n FROM view_file WHERE path IN ('b.js','skip.js')"), 0);
    assert.equal(count(db, "SELECT count(*) AS n FROM symbol_fts WHERE symbol_fts MATCH 'three'"), 1);
  } finally { closeDb(db); }
});

test('clone detection by origin, identical content shared', { skip }, async () => {
  const files = { 'x.js': 'function shared() {}\n' };
  const a = makeRepo('orig-a', files, 'https://example.invalid/acme/same.git');
  const b = makeRepo('orig-b', files, 'https://example.invalid/acme/same.git');
  const db = open();
  try {
    const ra = await reindexView(db, a, { parser: fakeParser });
    const rb = await reindexView(db, b, { parser: fakeParser });
    assert.equal(ra.kind, 'main');
    assert.equal(rb.kind, 'clone');
    assert.notEqual(ra.repoKey, rb.repoKey);
    assert.equal(count(db, "SELECT count(*) AS n FROM content WHERE oid IN (SELECT oid FROM content) AND lang = 'javascript'") >= 1, true);
    const wt = join(root, 'orig-a-wt');
    git(a, 'worktree', 'add', '-q', '-b', 'feat', wt);
    const rw = await reindexView(db, wt, { parser: fakeParser });
    assert.equal(rw.kind, 'worktree');
    assert.equal(rw.repoKey, ra.repoKey);
    assert.equal(count(db, "SELECT count(*) AS n FROM content WHERE lang = 'javascript' AND oid = (SELECT oid FROM content c JOIN view_file vf USING(content_id) WHERE vf.path='x.js' LIMIT 1)"), 1);
  } finally { closeDb(db); }
});

test('worker lock: second taker is refused, stale lock is broken, runJob indexes', { skip }, async () => {
  const lock = join(root, 'w.lock.json');
  assert.equal(takeLock({}, lock), true);
  assert.equal(takeLock({}, lock), false);
  assert.ok(lockHolder(Date.now(), lock));
  const blocked = await runJob({ kind: 'view', root }, { lockPath: lock, parser: null, dbPath: join(root, 'w.db') });
  assert.equal(blocked.ran, false);
  assert.equal(blocked.reason, 'locked');
  dropLock(lock);
  assert.equal(lockHolder(Date.now(), lock), null);
  writeFileSync(lock, JSON.stringify({ pid: 999999999, at: Date.now() }));
  assert.equal(takeLock({}, lock), true, 'dead pid lock is broken');
  dropLock(lock);

  const repo = makeRepo('wrk', { 'w.js': 'function work() {}\n' });
  const res = await runJob({ kind: 'view', root: repo }, { lockPath: lock, parser: fakeParser, dbPath: join(root, 'w.db') });
  assert.equal(res.ran, true);
  assert.equal(res.results[0].added, 1);
  assert.equal(lockHolder(Date.now(), lock), null, 'lock released after the job');
});

test('anchor staleness: fresh, changed, stale, moved, missing, path-only', { skip }, async () => {
  const repo = makeRepo('anch', {
    'src/svc.js': 'function getUser(id) {}\nfunction keep(a) {}\nfunction edited(a) {}\nfunction resig(a) {}\nfunction relocate(a) {}\nfunction vanish(a) {}\n',
    'docs/setup.md': 'setup\n',
  }, 'https://example.invalid/acme/anch.git');
  const db = open();
  try {
    await reindexView(db, repo, { parser: fakeParser });
    const h = (s) => hash8(s);
    const a = (symbol, sig, line, extra = {}) => ({ repo: 'acme/anch', path: 'src/svc.js', symbol, kind: 'function', sig_hash: h(sig), body_hash: h(line), ...extra });
    storeFrontmatterAnchors(db, 'mem1', [
      a('keep', 'function keep(a)', 'function keep(a) {}'),
      a('edited', 'function edited(a)', 'function edited(a) {} // old body'),
      a('resig', 'function resig(old)', 'function resig(old) {}'),
      a('relocate', 'function relocate(a)', 'function relocate(a) {}'),
      a('vanish', 'function vanish(a)', 'function vanish(a) {}'),
      { repo: 'acme/anch', path: 'docs/setup.md', kind: 'file' },
      { repo: 'acme/anch', path: 'docs/gone.md', kind: 'file' },
    ].map((x) => ({ symbol: null, ...x })));
    // Move one function to another file and delete another.
    put(repo, 'src/other.js', 'function relocate(a) {}\n');
    put(repo, 'src/svc.js', 'function keep(a) {}\nfunction edited(a) {}\nfunction resig(a) {}\n');
    await reindexView(db, repo, { parser: fakeParser });
    const st = Object.fromEntries(db.prepare('SELECT COALESCE(symbol, path) AS k, status, resolved_path FROM anchor').all().map((r) => [r.k, r]));
    assert.equal(st.keep.status, 'fresh');
    assert.equal(st.edited.status, 'changed');
    assert.equal(st.resig.status, 'stale');
    assert.equal(st.relocate.status, 'moved');
    assert.equal(st.relocate.resolved_path, 'src/other.js');
    assert.equal(st.vanish.status, 'missing');
    assert.equal(st['docs/setup.md'].status, 'path-only');
    assert.equal(st['docs/gone.md'].status, 'missing');
    const again = checkAnchors(db, { repoKey: 'acme/anch' });
    assert.equal(again.checked, 7);
  } finally { closeDb(db); }
});

// ---- 0.36.0 index concurrency fixes ----------------------------------------------------------------------------------

test('item 1: a file edited between the listing and the read is skipped and stays dirty', { skip }, async () => {
  const repo = makeRepo('stale-read', { 'a.js': 'function first() {}\n', 'b.js': 'function second() {}\n' });
  const db = open();
  try {
    // The parser runs between the listing and the read of the next file: it edits b.js while a.js is being parsed.
    const racing = { name: 'race@1', parse(arg) { if (arg.path === 'a.js') put(repo, 'b.js', 'function second() {}\nfunction sneaked() {}\n'); return fakeParser.parse(arg); } };
    let r = await reindexView(db, repo, { parser: racing });
    assert.equal(r.skipped >= 1, true, 'the changed file is counted as skipped');
    const stored = () => db.prepare('SELECT vf.path FROM view_file vf WHERE vf.view_id = ? ORDER BY vf.path').all(r.viewId).map((x) => x.path);
    assert.deepEqual(stored(), ['a.js'], 'no row stored for b.js under the stale listing');
    // The next pass lists the new text and stores it under its own OID.
    r = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r.added, 1);
    assert.deepEqual(stored(), ['a.js', 'b.js']);
    assert.equal(count(db, "SELECT count(*) AS n FROM symbol_fts WHERE symbol_fts MATCH 'sneaked'"), 1);
  } finally { closeDb(db); }
});

const DB_MJS = new URL('../scripts/lib/code-index/db.mjs', import.meta.url).href;
const lockFile = join(root, 'lock.json'); // openCodeDb({ path: <root>/code.db }) keeps its lock next to the db

test('item 2: a busy write lock throws LockBusyError from every library write path', { skip }, async () => {
  const dir = join(root, 'busy'); mkdirSync(dir, { recursive: true });
  const p = join(dir, 'busy.db');
  const a = openCodeDb({ path: p }); const b = openCodeDb({ path: p });
  try {
    withWriteLock(a, () => {
      assert.throws(() => withWriteLock(b, () => 1, { waitMs: 100 }), (e) => e instanceof LockBusyError && e.code === 'ELOCKBUSY');
      assert.throws(() => gcOrphanContent(b), LockBusyError, 'gc takes the same lock');
      assert.throws(() => checkAnchors(b), LockBusyError, 'anchor checks take it too');
      assert.throws(() => storeFrontmatterAnchors(b, 'm', [{ repo: 'x/y', path: 'a.js', symbol: null, kind: 'file' }]), LockBusyError, 'anchor writes take it too');
      assert.equal(withWriteLock(a, () => 'reentrant'), 'reentrant', 'the holder re-enters');
    });
    assert.equal(lockHolder(Date.now(), join(dir, 'lock.json')), null, 'released after the holder finished');
    assert.equal(withWriteLock(b, () => 'free', { waitMs: 100 }), 'free');
    // A throw inside releases the lock too.
    assert.throws(() => withWriteLock(a, () => { throw new Error('boom'); }), /boom/);
    assert.equal(withWriteLock(b, () => 'free again', { waitMs: 100 }), 'free again');
  } finally { closeDb(a); closeDb(b); }
});

test('item 2: the lock is held for the whole async reindex and released after', { skip }, async () => {
  const repo = makeRepo('held', { 'a.js': 'function held() {}\n' });
  const db = open();
  try {
    let during = null;
    const watching = { name: 'watch@1', parse(arg) { during = lockHolder(Date.now(), lockFile); return fakeParser.parse(arg); } };
    await reindexView(db, repo, { parser: watching });
    assert.equal(during?.pid, process.pid, 'this process held the lock while parsing');
    assert.equal(lockHolder(Date.now(), lockFile), null, 'released at the end');
  } finally { closeDb(db); }
});

test('item 2: two processes writing at once are serialised', { skip }, async () => {
  const dir = join(root, 'two'); mkdirSync(dir, { recursive: true });
  const p = join(dir, 'two.db');
  closeDb(openCodeDb({ path: p }));
  const code = `
    import { writeFileSync } from 'node:fs';
    const { openCodeDb, withWriteLock } = await import(process.env.DBMJS);
    const db = openCodeDb({ path: process.env.DB });
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const ev = [];
    withWriteLock(db, () => { ev.push(Date.now()); sleep(500); ev.push(Date.now()); }, { waitMs: 30000 });
    writeFileSync(process.env.OUT, JSON.stringify(ev));
    db.close();`;
  const run = (name) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, DBMJS: DB_MJS, DB: p, OUT: join(dir, name) } });
    let err = ''; c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (rc) => (rc === 0 ? resolve() : reject(new Error(`child ${name} exit ${rc}: ${err.slice(0, 400)}`))));
  });
  await Promise.all([run('a.json'), run('b.json')]);
  const [x, y] = ['a.json', 'b.json'].map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))).sort((m, n) => m[0] - n[0]);
  assert.equal(x[1] - x[0] >= 450, true, 'each writer held the lock for its full critical section');
  assert.equal(y[0] >= x[1], true, `the second writer entered (${y[0]}) only after the first left (${x[1]})`);
});

test('item 2: a content row that appears or vanishes between the decision and the write transaction is handled', { skip }, async () => {
  const body = 'function raced() {}\n';
  const repo = makeRepo('content-race', { 'a.js': body, 'b.js': 'function other() {}\n', 'c.js': 'function third() {}\n' });
  const oidB = git(repo, 'hash-object', 'b.js');
  const db = open();
  const other = openCodeDb({ path: join(root, 'code.db') }); // a second connection: the other writer
  try {
    // b.js is not stored when the pass decides to parse it; the "other writer" adds its row while c.js (after b.js in the batch) is parsed.
    const racing = { name: 'race@1', parse(arg) {
      if (arg.path === 'c.js') other.prepare("INSERT INTO content(oid, lang, size, parse, parser, indexed_at) VALUES (?, 'javascript', 20, 'ok', 'other@1', 1)").run(oidB);
      return fakeParser.parse(arg);
    } };
    const r = await reindexView(db, repo, { parser: racing });
    assert.equal(r.ok, true);
    assert.equal(r.added, 3, 'no UNIQUE(oid) failure: ON CONFLICT(oid) DO NOTHING picks the existing row');
    assert.equal(count(db, 'SELECT count(*) AS n FROM content WHERE oid = ?', oidB), 1);
    const vf = db.prepare("SELECT c.oid FROM view_file vf JOIN content c USING(content_id) WHERE vf.view_id = ? AND vf.path = 'b.js'").get(r.viewId);
    assert.equal(vf.oid, oidB);
  } finally { closeDb(other); closeDb(db); }
});

test('item 2: a content row that gc removes between the decision and the write leaves the file dirty', { skip }, async () => {
  const repo = makeRepo('content-gc', { 'a.js': 'function gone() {}\n', 'b.js': 'function kept() {}\n' });
  const oidA = git(repo, 'hash-object', 'a.js');
  const db = open();
  const other = openCodeDb({ path: join(root, 'code.db') });
  try {
    const r1 = await reindexView(db, repo, { parser: fakeParser });
    db.prepare('DELETE FROM view_file WHERE view_id = ?').run(r1.viewId); // both content rows are now orphans the next pass will find stored
    put(repo, 'c.js', 'function fresh() {}\n');
    const gcing = { name: 'gc@1', parse(arg) { if (arg.path === 'c.js') other.prepare('DELETE FROM content WHERE oid = ?').run(oidA); return fakeParser.parse(arg); } };
    const r2 = await reindexView(db, repo, { parser: gcing });
    assert.equal(r2.skipped >= 1, true);
    const paths = db.prepare('SELECT path FROM view_file WHERE view_id = ? ORDER BY path').all(r1.viewId).map((x) => x.path);
    assert.deepEqual(paths, ['b.js', 'c.js'], 'a.js is not written against a content id that no longer exists');
    const r3 = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r3.added, 1, 'the next pass stores a.js');
  } finally { closeDb(other); closeDb(db); }
});

test('item 4: the rename lookup runs once per view, however many anchors point at moved files', { skip }, async () => {
  const repo = makeRepo('ren', { 'old1.js': 'function one() {}\n', 'old2.js': 'function two() {}\n', 'old3.js': 'function three() {}\n' }, 'https://example.invalid/acme/ren.git');
  git(repo, 'mv', 'old1.js', 'new1.js'); git(repo, 'mv', 'old2.js', 'new2.js'); git(repo, 'mv', 'old3.js', 'new3.js');
  git(repo, 'commit', '-q', '-m', 'rename');
  const db = open();
  const trace = join(root, 'git-trace.txt');
  try {
    await reindexView(db, repo, { parser: fakeParser, anchors: false });
    storeFrontmatterAnchors(db, 'mem-ren', [
      { repo: 'acme/ren', path: 'old1.js', symbol: null, kind: 'file' },
      { repo: 'acme/ren', path: 'old2.js', symbol: null, kind: 'file' },
      { repo: 'acme/ren', path: 'old3.js', symbol: 'three', kind: 'function' },
      { repo: 'acme/ren', path: 'never.js', symbol: null, kind: 'file' },
    ]);
    writeFileSync(trace, '');
    process.env.GIT_TRACE = trace;
    let tally;
    try { tally = checkAnchors(db, { repoKey: 'acme/ren' }); } finally { delete process.env.GIT_TRACE; }
    assert.equal(tally.moved, 3, 'every renamed path resolves');
    assert.equal(tally.missing, 1);
    const logs = readFileSync(trace, 'utf8').split(/\r?\n/).filter((l) => /\bgit\b.* log\b/.test(l) && /diff-filter=R/.test(l));
    assert.equal(logs.length, 1, `one git log for the view, saw ${logs.length}`);
  } finally { delete process.env.GIT_TRACE; closeDb(db); }
});

test('item 8: a store built by an older tokenizer is rebuilt by the next whole-view pass, and a sweep asks for it', { skip }, async () => {
  const repo = makeRepo('retok', { 'a.js': 'function tokenA() {}\nconst camelCaseThing = 1;\n', 'b.txt': 'plain words here\n' });
  mkdirSync(join(root, 'retok-db'), { recursive: true }); // its own store: the shared one holds views from other tests that are not yet rebuilt
  const db = openCodeDb({ path: join(root, 'retok-db', 'code.db') });
  try {
    const r1 = await reindexView(db, repo, { parser: fakeParser });
    const hits = (q) => count(db, 'SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH ?', q);
    assert.equal(hits('plain'), 1);
    assert.equal(getMeta(db, 'tokenizer'), String(TOKENIZER_VERSION));
    // Pretend the rows were written by tokenizer 0: no content tokens, no marks.
    const del = db.prepare('DELETE FROM content_fts WHERE rowid = ?'); del.setReadBigInts(true);
    for (const r of db.prepare('SELECT content_id FROM view_file WHERE view_id = ?').all(r1.viewId)) del.run(r.content_id);
    db.prepare("DELETE FROM meta WHERE key LIKE 'tokenizer.view.%'").run();
    setMeta(db, 'tokenizer', '0');
    assert.equal(hits('plain'), 0);
    assert.equal(viewTokenizerStale(db, r1.viewId), true);
    // The sweep sees nothing changed on disk but reports the view as needing a whole pass (the CLI kicks the worker for it).
    const sw = await sweepViews(db, { viewId: r1.viewId, mode: 'full', now: Date.now() });
    assert.equal(sw.views[0].full, true, 'a stale tokenizer asks for a full pass');
    // The whole-view pass rebuilds the token rows from the files and marks the view, then the store, current.
    parseCalls = 0;
    const r2 = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r2.unchanged >= 2, true);
    assert.equal(parseCalls, 0, 'only the token rows are rebuilt, nothing is re-parsed');
    assert.equal(hits('plain'), 1);
    assert.equal(hits('tokena'), 1);
    assert.equal(viewTokenizerStale(db, r1.viewId), false);
    assert.equal(getMeta(db, 'tokenizer'), String(TOKENIZER_VERSION));
    const sw2 = await sweepViews(db, { viewId: r1.viewId, mode: 'full', now: Date.now() });
    assert.equal(!!sw2.views[0].full, false, 'no repeat request once rebuilt');
  } finally { closeDb(db); }
});

test('upgrade pass: a view that reindexView skips (excluded, .git deleted) does not hold the store tokenizer at 0', { skip }, async () => {
  const good = makeRepo('up-good', { 'a.js': 'function upA() {}\n' });
  const excl = makeRepo('up-excl', { 'b.js': 'function upB() {}\n' });
  const gone = makeRepo('up-nogit', { 'c.js': 'function upC() {}\n' });
  mkdirSync(join(root, 'up-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'up-db', 'code.db') });
  try {
    const rg = await reindexView(db, good, { parser: fakeParser });
    const re = await reindexView(db, excl, { parser: fakeParser });
    const rn = await reindexView(db, gone, { parser: fakeParser });
    // Now the upgrade state: every mark gone, the store at tokenizer 0; one repo became an engine checkout, one lost its .git.
    db.prepare("DELETE FROM meta WHERE key LIKE 'tokenizer.view.%'").run();
    setMeta(db, 'tokenizer', '0');
    put(excl, 'Engine/Build/Build.version', '{}\n');
    rmSync(join(gone, '.git'), { recursive: true, force: true });
    const swBefore = await sweepViews(db, { mode: 'full', now: Date.now() });
    assert.equal(swBefore.views.find((v) => v.viewId === re.viewId).full, true, 'a stale view asks for a full pass');
    const a = await reindexView(db, good, { parser: fakeParser });
    assert.equal(a.ok !== false, true);
    assert.equal(getMeta(db, 'tokenizer'), '0', 'two views are still unmarked');
    const e = await reindexView(db, excl, { parser: fakeParser });
    assert.match(e.reason, /^excluded:/);
    assert.equal(getMeta(db, 'tokenizer'), '0', 'the .git-less view is still unmarked');
    const n = await reindexView(db, gone, { parser: fakeParser });
    assert.equal(n.reason, 'not-a-repo');
    assert.equal(count(db, 'SELECT count(*) AS n FROM view WHERE view_id = ?', rn.viewId), 0, 'the view without .git is retired');
    assert.equal(getMeta(db, 'tokenizer'), String(TOKENIZER_VERSION), 'every remaining view is marked: the store is current');
    assert.equal(viewTokenizerStale(db, re.viewId), false);
    const swAfter = await sweepViews(db, { mode: 'full', now: Date.now() });
    for (const v of swAfter.views) assert.equal(!!v.full, false, `no whole-view request for view ${v.viewId}`);
    assert.equal(rg.ok !== false, true);
  } finally { closeDb(db); }
});

test('upgrade pass: the sweep\'s whole-view passes are a worker job that goes through the resource queue, runs every root and survives a bad one', { skip }, async () => {
  const a = makeRepo('vw-a', { 'a.js': 'function vwA() {}\n' });
  const b = makeRepo('vw-b', { 'b.js': 'function vwB() {}\n' });
  const dir = join(root, 'vw-db'); mkdirSync(dir, { recursive: true });
  const plan = planWorker('job.json', { kind: 'views', roots: [a, b] }, { ...process.env, RESOURCE_QUEUE: undefined, CI_LOCAL_LOCK: undefined });
  assert.equal(plan.queued, true, 'a views job is queued like a build');
  assert.ok(plan.args.includes('code-index') && plan.args.includes('box:4'), plan.args.join(' '));
  assert.equal(planWorker('job.json', { kind: 'views', roots: [a] }, { ...process.env, RESOURCE_QUEUE: '0' }).queued, false, 'RESOURCE_QUEUE=0 runs it directly');
  assert.equal(planWorker('job.json', { kind: 'paths', root: a, paths: [] }, process.env).queued, false);
  const r = await runJob({ kind: 'views', roots: [a, join(root, 'vw-missing'), b] }, { parser: fakeParser, dbPath: join(dir, 'code.db'), lockPath: join(dir, 'lock.json') });
  assert.equal(r.ran, true);
  assert.equal(r.results.length, 3);
  assert.equal(r.results[0].ok !== false && r.results[2].ok !== false, true, 'the roots around the bad one are indexed');
  assert.equal(r.results[1].reason, 'not-a-repo');
  const db = openCodeDb({ path: join(dir, 'code.db') });
  try { assert.equal(count(db, 'SELECT count(*) AS n FROM view'), 2); } finally { closeDb(db); }
});

test('N1: breaking a stale lock leaves no stray file; a lock that changed since it was read is restored, not deleted', { skip }, () => {
  const dir = join(root, 'n1'); mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'lock.json');
  const strays = () => readdirSync(dir).filter((n) => n !== 'lock.json');
  writeFileSync(lock, JSON.stringify({ pid: 999999999, at: Date.now() }));
  assert.equal(takeLock({}, lock), true, 'dead holder broken');
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, process.pid);
  assert.deepEqual(strays(), []);
  // Another process replaced the lock after this one read the stale contents: the fresh lock must survive.
  const fresh = JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'other' });
  writeFileSync(lock, fresh);
  breakStale(lock, JSON.stringify({ pid: 999999999, at: 1 }));
  assert.equal(readFileSync(lock, 'utf8'), fresh, 'fresh lock restored');
  assert.deepEqual(strays(), []);
  breakStale(lock, fresh); // same contents: it is the lock that was read, so it goes
  assert.equal(existsSync(lock), false);
  assert.deepEqual(strays(), []);
});

test('item 3: a lock is broken when its pid is dead or its heartbeat is older than 15 minutes; a live fresh one is not', { skip }, () => {
  const lock = join(root, 'hb.lock.json');
  const live = process.pid;
  writeFileSync(lock, JSON.stringify({ pid: live, at: Date.now() - 60 * 1000 }));
  assert.ok(lockHolder(Date.now(), lock), 'live pid, fresh heartbeat: held');
  assert.equal(takeLock({}, lock), false);
  writeFileSync(lock, JSON.stringify({ pid: live, at: Date.now() - (LOCK_STALE_MS - 60 * 1000) }));
  assert.ok(lockHolder(Date.now(), lock), 'live pid, 14-minute-old heartbeat: still held');
  writeFileSync(lock, JSON.stringify({ pid: live, at: Date.now() - (LOCK_STALE_MS + 60 * 1000) }));
  assert.equal(lockHolder(Date.now(), lock), null, 'live pid, heartbeat past 15 minutes (hung holder or recycled pid): not a holder');
  assert.equal(takeLock({}, lock), true, 'and it is broken');
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, live);
  dropLock(lock);
  writeFileSync(lock, JSON.stringify({ pid: 999999999, at: Date.now() }));
  assert.equal(lockHolder(Date.now(), lock), null, 'dead pid, fresh heartbeat: not a holder');
  assert.equal(takeLock({}, lock), true, 'dead pid is broken');
  dropLock(lock);
});

test('item 3: progress refreshes the lock heartbeat (touchLock and the per-batch touch in the indexer)', { skip }, async () => {
  const repo = makeRepo('heartbeat', { 'a.js': 'function beat() {}\n' });
  const db = open();
  try {
    const at = () => JSON.parse(readFileSync(lockFile, 'utf8')).at;
    const old = Date.now() - 10 * 60 * 1000;
    withWriteLock(db, () => {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: old, kind: 'write' }));
      touchLock(db);
      assert.equal(at() > old + 5 * 60 * 1000, true, 'touchLock stamps a fresh time');
    });
    let seen = null;
    const aging = { name: 'age@1', parse(arg) { writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: old, kind: 'view' })); return fakeParser.parse(arg); } };
    await reindexView(db, repo, { parser: aging, onProgress: () => { seen = at(); } });
    assert.equal(seen !== null && seen > old + 5 * 60 * 1000, true, 'the batch finished and refreshed the heartbeat before reporting progress');
  } finally { closeDb(db); }
});

test('SF3: a build over unchanged views refreshes the lock heartbeat after each view', { skip }, async () => {
  const base = join(root, 'beat-root');
  for (const n of ['one', 'two', 'three']) {
    const d = join(base, n); mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main'); put(d, 'a.js', `function ${n}Fn() {}\n`); git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'init');
  }
  const db = openCodeDb({ path: join(root, 'beat.db') });
  const lock = join(root, 'lock.json');
  try {
    await reindexRoots(db, [base], { parser: fakeParser }); // first pass indexes everything
    const old = Date.now() - 10 * 60 * 1000;
    const seen = [];
    await reindexRoots(db, [base], { parser: fakeParser, onView: () => {
      seen.push(JSON.parse(readFileSync(lock, 'utf8')).at);
      writeFileSync(lock, JSON.stringify({ pid: process.pid, at: old, kind: 'build' })); // age it: the next view must refresh it
    } });
    assert.equal(seen.length, 3);
    assert.ok(seen.every((at) => at > old + 5 * 60 * 1000), `heartbeat per view: ${seen.join(',')}`);
  } finally { closeDb(db); }
});

test('build ordering: repos named in firstProjects are indexed before the rest, both groups in discovery order', { skip }, async () => {
  const base = join(root, 'order-root');
  const mk = (name) => { const d = join(base, name); mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main'); put(d, 'a.js', `function ${name.replace(/\W/g, '')}() {}\n`); git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'init'); return d; };
  for (const n of ['alpha-app', 'bravo-lib', 'charlie-tool', 'Delta-Site']) mk(n);
  const db = openCodeDb({ path: join(root, 'order.db') });
  const leaf = (r) => r.root.split(/[\\/]/).pop();
  try {
    const seen = [];
    await reindexRoots(db, [base], { parser: fakeParser, firstProjects: ['delta', 'charlie'], onView: (r) => seen.push(leaf(r)) });
    assert.equal(seen.length, 4);
    assert.deepEqual(seen.slice(0, 2).sort(), ['Delta-Site', 'charlie-tool'], 'listed repos first');
    assert.deepEqual(seen.slice(2).sort(), ['alpha-app', 'bravo-lib'], 'then the rest');
    const rest = [];
    await reindexRoots(db, [base], { parser: fakeParser, onView: (r) => rest.push(leaf(r)) });
    const unordered = listedFirst(discoverRepos([base]), []).map((p) => p.split(/[\\/]/).pop());
    assert.deepEqual(rest, unordered, 'no list: discovery order unchanged');
    assert.deepEqual(listedFirst(['/x/a', '/x/b'], undefined), ['/x/a', '/x/b']);
    assert.deepEqual(listedFirst(['/x/a', '/x/zed'], ['ZE']), ['/x/zed', '/x/a'], 'prefix match is case-insensitive');
  } finally { closeDb(db); }
});

test('item 1 (blocker): byte-identical files in one view, in one batch and across batches, store one content row and one file row per path', { skip }, async () => {
  const same = 'function twin() {}\ntwin();\n';
  const files = { 'other.js': 'function solo() {}\n' };
  for (const n of ['a', 'b', 'c', 'd']) files[`dup/${n}.js`] = same;
  const repo = makeRepo('dups', files);
  const db = open();
  try {
    const r = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.errors, 0);
    assert.equal(count(db, 'SELECT count(*) AS n FROM view_file WHERE view_id = ?', r.viewId), 5);
    const oid = git(repo, 'hash-object', 'dup/a.js');
    assert.equal(count(db, 'SELECT count(*) AS n FROM content WHERE oid = ?', oid), 1);
    assert.equal(count(db, 'SELECT count(DISTINCT content_id) AS n FROM view_file WHERE view_id = ? AND path LIKE ?', r.viewId, 'dup/%'), 1);
    // A second view (worktree) of the same repo shares the row too.
    const wt = join(root, 'dups-wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'dupfeat', wt);
    const rw = await reindexView(db, wt, { parser: fakeParser });
    assert.equal(rw.ok, true, JSON.stringify(rw));
    assert.equal(count(db, 'SELECT count(*) AS n FROM view_file WHERE view_id = ?', rw.viewId), 5);
    assert.equal(count(db, 'SELECT count(*) AS n FROM content WHERE oid = ?', oid), 1);
  } finally { closeDb(db); }

  // Across batches: more than BATCH (100) distinct files, duplicates on both sides of the batch boundary.
  const many = {};
  for (let i = 0; i < 130; i++) many[`f${String(i).padStart(3, '0')}.js`] = `function f${i}() {}\n`;
  many['f000-copy.js'] = many['f000.js'];
  many['zz-copy.js'] = many['f000.js'];
  const repo2 = makeRepo('dups-batches', many);
  const db2 = openCodeDb({ path: join(root, 'dups2.db') });
  try {
    const r2 = await reindexView(db2, repo2, { parser: fakeParser });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(count(db2, 'SELECT count(*) AS n FROM view_file WHERE view_id = ?', r2.viewId), 132);
    const oid2 = git(repo2, 'hash-object', 'f000.js');
    assert.equal(count(db2, 'SELECT count(*) AS n FROM content WHERE oid = ?', oid2), 1);
    assert.equal(count(db2, 'SELECT count(*) AS n FROM content'), 130);
  } finally { closeDb(db2); }
});

test('gc: after the contentless FTS deletes, later plain run() calls on the connection still work (lastInsertRowid beyond 2^53)', { skip }, async () => {
  const repo = makeRepo('gc-big', { 'keep.js': 'function keepOne() {}\n' });
  const wt = join(root, 'gc-big-wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'gcfeat', wt);
  for (let i = 0; i < 40; i++) put(wt, `w${i}.js`, `function wt${i}(a, b) {}\nwt${i}(1);\nfunction extra${i}() {}\n`);
  git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'wt files');
  const db = openCodeDb({ path: join(root, 'gc-big.db') });
  try {
    await reindexView(db, repo, { parser: fakeParser });
    const rw = await reindexView(db, wt, { parser: fakeParser });
    assert.equal(rw.ok, true, JSON.stringify(rw));
    db.prepare('DELETE FROM view WHERE view_id = ?').run(rw.viewId);
    const n = gcOrphanContent(db);
    assert.equal(n, 40, 'the worktree-only content rows are removed');
    assert.equal(count(db, "SELECT count(*) AS n FROM symbol_fts WHERE symbol_fts MATCH 'wt1'"), 0);
    // Plain statements after the gc must not throw on the stale last-insert rowid.
    assert.doesNotThrow(() => db.prepare("UPDATE meta SET value = value WHERE key = 'schema'").run());
    assert.doesNotThrow(() => setMeta(db, 'after_gc', '1'));
    assert.equal(getMeta(db, 'after_gc'), '1');
  } finally { closeDb(db); }
});

// ---- 0.36.0 tokenizer state: derived store mark, convergence, backoff, transient git failures ----------------------

const CLI = join(import.meta.dirname, '..', 'scripts', 'code-index.mjs');
const staleAll = (db) => { db.prepare("DELETE FROM meta WHERE key LIKE 'tokenizer.view.%'").run(); setMeta(db, 'tokenizer', '0'); };

for (const mode of ['vanished', 'landed']) {
  test(`tokenizer state: a sweep (${mode}) that drops the last unmarked view leaves the store current`, { skip }, async () => {
    const a = makeRepo(`ts-${mode}-a`, { 'a.js': 'function tsA() {}\n' });
    const w = makeRepo(`ts-${mode}-w`, { 'w.js': 'function tsW() {}\n' });
    const stateRoot = join(root, `ts-${mode}-state`);
    const dbPath = join(stateRoot, 'state', 'code-index', 'code.db');
    mkdirSync(join(stateRoot, 'state', 'code-index'), { recursive: true });
    const db = openCodeDb({ path: dbPath });
    let rw;
    try {
      const ra = await reindexView(db, a, { parser: fakeParser });
      rw = await reindexView(db, w, { parser: fakeParser });
      staleAll(db);
      setMeta(db, `tokenizer.view.${ra.viewId}`, String(TOKENIZER_VERSION)); // A is rebuilt; W is the last unmarked view
      db.prepare("UPDATE view SET kind = 'worktree', branch = 'feat/ts' WHERE view_id = ?").run(rw.viewId);
      assert.equal(tokenizerStoreStale(db), true);
    } finally { closeDb(db); }
    if (mode === 'vanished') rmSync(w, { recursive: true, force: true });
    const args = mode === 'landed' ? ['sweep', '--landed', 'feat/ts'] : ['sweep'];
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: a, env: { ...process.env, AGENT_COMPANION_STATE_DIR: stateRoot, RESOURCE_QUEUE: '0' }, windowsHide: true, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const db2 = openCodeDb({ path: dbPath });
    try {
      assert.equal(count(db2, 'SELECT count(*) AS n FROM view WHERE view_id = ?', rw.viewId), 0, 'W is dropped');
      assert.equal(tokenizerStoreStale(db2), false);
      assert.equal(getMeta(db2, 'tokenizer'), String(TOKENIZER_VERSION), 'the store mark is settled by the sweep');
    } finally { closeDb(db2); }
  });
}

test('tokenizer state: a file the re-tokenizing pass cannot read does not block convergence, and its old token rows are dropped', { skip }, async () => {
  const files = {};
  for (let i = 0; i < 104; i++) files[`f${String(i).padStart(3, '0')}.txt`] = `line one of file ${i}\n`;
  const repo = makeRepo('ts-unreadable', files);
  mkdirSync(join(root, 'ts-unreadable-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'ts-unreadable-db', 'code.db') });
  try {
    const r1 = await reindexView(db, repo, { parser: fakeParser });
    staleAll(db);
    // The last file changes between the first and the second batch of the pass: the pass skips it (the path an unreadable file takes).
    const target = 'f103.txt';
    const oidOf = git(repo, 'rev-parse', `HEAD:${target}`);
    const r2 = await reindexView(db, repo, { parser: fakeParser, onProgress: ({ done }) => { if (done === 100) writeFileSync(join(repo, target), 'changed under the pass, longer now\n'); } });
    assert.equal(r2.retokDropped, 1, 'the skipped file is dropped from the view');
    assert.equal(viewTokenizerStale(db, r1.viewId), false, 'the view is marked current');
    assert.equal(getMeta(db, 'tokenizer'), String(TOKENIZER_VERSION), 'the store is current');
    assert.equal(count(db, 'SELECT count(*) AS n FROM view_file WHERE view_id = ? AND path = ?', r1.viewId, target), 0);
    assert.equal(count(db, 'SELECT count(*) AS n FROM content WHERE oid = ?', oidOf), 0, 'its old-tokenizer content and token rows are gone');
    const sw = await sweepViews(db, { viewId: r1.viewId, mode: 'full', now: Date.now() });
    assert.equal(!!sw.views[0].full, false, 'no further whole-view request');
  } finally { closeDb(db); }
});

test('tokenizer state: a view whose whole-view pass keeps throwing backs off, growing to the 6 h cap, and a success clears it', { skip }, async () => {
  const repo = makeRepo('ts-throw', { 'a.js': 'function tsT() {}\n' });
  mkdirSync(join(root, 'ts-throw-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'ts-throw-db', 'code.db') });
  const boom = { get excludes() { throw new Error('boom'); } };
  const fullAt = async (viewId, ms) => !!(await sweepViews(db, { viewId, mode: 'full', now: Date.now() + ms })).views[0].full;
  try {
    const r1 = await reindexView(db, repo, { parser: fakeParser });
    staleAll(db);
    assert.equal(await fullAt(r1.viewId, 0), true, 'asked for before any failure');
    await assert.rejects(() => reindexView(db, repo, boom), /boom/);
    assert.equal(await fullAt(r1.viewId, 60_000), false, 'one failure: backing off');
    assert.equal(await fullAt(r1.viewId, 21 * 60_000), true, 'retried after 20 minutes');
    assert.equal(tokenizerSweepDelay(db), 20 * 60_000, 'the session-start debounce follows the view delay');
    await assert.rejects(() => reindexView(db, repo, boom), /boom/);
    assert.equal(await fullAt(r1.viewId, 30 * 60_000), false, 'two failures: 40 minutes');
    for (let i = 0; i < 8; i++) await assert.rejects(() => reindexView(db, repo, boom), /boom/);
    assert.equal(tokenizerSweepDelay(db), 6 * 3600_000, 'capped at 6 h');
    assert.equal(await fullAt(r1.viewId, 5 * 3600_000), false);
    assert.equal(await fullAt(r1.viewId, 7 * 3600_000), true);
    await reindexView(db, repo, { parser: fakeParser });
    assert.equal(viewTokenizerStale(db, r1.viewId), false);
    assert.equal(getMeta(db, `tokenizer.fail.${r1.viewId}`), null, 'a success clears the count');
  } finally { closeDb(db); }
});

test('tokenizer state: a failed git listing (not-a-repo) does not mark the view or freeze old token rows in as current', { skip }, async () => {
  const repo = makeRepo('ts-notrepo', { 'a.txt': 'plain words here\n' });
  mkdirSync(join(root, 'ts-notrepo-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'ts-notrepo-db', 'code.db') });
  const hits = () => count(db, 'SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH ?', 'plain');
  try {
    const r1 = await reindexView(db, repo, { parser: fakeParser });
    staleAll(db);
    const del = db.prepare('DELETE FROM content_fts WHERE rowid = ?'); del.setReadBigInts(true);
    for (const r of db.prepare('SELECT content_id FROM view_file').all()) del.run(r.content_id); // the rows an older tokenizer wrote lack the token forms
    const idx = join(repo, '.git', 'index');
    const good = readFileSync(idx);
    writeFileSync(idx, 'not an index');
    const bad = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(bad.reason, 'excluded:not-a-repo');
    assert.equal(viewTokenizerStale(db, r1.viewId), true, 'a transient failure does not mark the view');
    assert.equal(getMeta(db, 'tokenizer'), '0');
    writeFileSync(idx, good);
    await reindexView(db, repo, { parser: fakeParser });
    assert.equal(viewTokenizerStale(db, r1.viewId), false);
    assert.equal(hits(), 1, 'the rows were rebuilt with the current tokenizer, not trusted from before');
  } finally { closeDb(db); }
});

test('tokenizer state: only ENOENT on .git retires a view; an unparsable .git file keeps it', { skip }, async () => {
  const repo = makeRepo('ts-gitfile', { 'a.js': 'function tsG() {}\n' });
  mkdirSync(join(root, 'ts-gitfile-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'ts-gitfile-db', 'code.db') });
  const views = () => count(db, 'SELECT count(*) AS n FROM view');
  try {
    await reindexView(db, repo, { parser: fakeParser });
    assert.equal(views(), 1);
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    writeFileSync(join(repo, '.git'), 'garbage, no gitdir line\n'); // lstat works, the content cannot be parsed
    const r = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(r.reason, 'not-a-repo');
    assert.equal(views(), 1, 'the view stays');
    unlinkSync(join(repo, '.git')); // now .git is really gone: ENOENT
    await reindexView(db, repo, { parser: fakeParser });
    assert.equal(views(), 0, 'ENOENT retires the view');
  } finally { closeDb(db); }
});

test('repoEntryGone: only ENOENT on the folder\'s .git entry counts; a checkout, a worktree (.git file) and any other lstat error do not', { skip }, () => {
  const repo = makeRepo('gone-helper', { 'a.js': 'function goneHelper() {}\n' });
  assert.equal(repoEntryGone(repo), false, 'a normal checkout (.git folder)');
  const wt = join(root, 'gone-helper-wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'gone-helper-b', wt);
  assert.equal(readFileSync(join(wt, '.git'), 'utf8').startsWith('gitdir:'), true);
  assert.equal(repoEntryGone(wt), false, 'a worktree (.git file)');
  const empty = join(root, 'gone-helper-empty');
  mkdirSync(empty, { recursive: true });
  assert.equal(repoEntryGone(empty), true, 'an existing folder with no .git entry');
  const fail = (code) => () => { throw Object.assign(new Error(code), { code }); };
  for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EIO', 'ENOTDIR']) assert.equal(repoEntryGone(repo, fail(code)), false, `${code} keeps the view`);
  assert.equal(repoEntryGone(repo, fail('ENOENT')), true);
});

// ---- 0.36.0: a view is marked re-tokenized only when every content row it references is on the current tokenizer ----

test('tokenizer rows: a file added during a re-tokenizing pass does not reuse an old-tokenizer content row from a view not yet rebuilt', { skip }, async () => {
  const a = makeRepo('tr-a', { 'a.txt': 'alpha words only\n' });
  const b = makeRepo('tr-b', { 'b.txt': 'plain words here\n' });
  mkdirSync(join(root, 'tr-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'tr-db', 'code.db') });
  const hits = () => count(db, 'SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH ?', 'plain');
  try {
    const ra = await reindexView(db, a, { parser: fakeParser });
    const rb = await reindexView(db, b, { parser: fakeParser });
    staleAll(db);
    const del = db.prepare('DELETE FROM content_fts WHERE rowid = ?'); del.setReadBigInts(true);
    for (const r of db.prepare('SELECT content_id FROM content').all()) del.run(r.content_id); // what an older tokenizer left: no current token forms
    assert.equal(hits(), 0);
    put(a, 'copy.txt', 'plain words here\n'); // same text as b.txt: the same content row, still owned by B, which is not rebuilt yet
    git(a, 'add', '-A'); git(a, 'commit', '-q', '-m', 'copy');
    const r = await reindexView(db, a, { parser: fakeParser });
    assert.equal(r.added, 1);
    assert.equal(viewTokenizerStale(db, ra.viewId), false, 'A is marked current');
    assert.equal(viewTokenizerStale(db, rb.viewId), true, 'B is still waiting');
    assert.equal(hits(), 1, 'the row A now references was rebuilt by the A pass, not trusted from the old tokenizer');
  } finally { closeDb(db); }
});

test('tokenizer rows: a changed file the re-tokenizing pass cannot write leaves the view, so the old row it pointed at is not trusted', { skip }, async () => {
  const files = {};
  for (let i = 0; i < 104; i++) files[`f${String(i).padStart(3, '0')}.txt`] = `line one of file ${i}\n`;
  const repo = makeRepo('tr-changed', files);
  mkdirSync(join(root, 'tr-changed-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'tr-changed-db', 'code.db') });
  try {
    const r1 = await reindexView(db, repo, { parser: fakeParser });
    staleAll(db);
    const target = 'f103.txt';
    put(repo, target, 'edited before the pass\n'); // a changed file (new oid), not an unchanged retok file
    const r2 = await reindexView(db, repo, { parser: fakeParser, onProgress: ({ done }) => { if (done === 100) writeFileSync(join(repo, target), 'edited again under the pass, longer now\n'); } });
    assert.equal(r2.retokDropped, 1, 'the file the pass could not write is dropped from the view');
    assert.equal(count(db, 'SELECT count(*) AS n FROM view_file WHERE view_id = ? AND path = ?', r1.viewId, target), 0);
    assert.equal(viewTokenizerStale(db, r1.viewId), false);
  } finally { closeDb(db); }
});

// ---- 0.36.0 data-correctness leg (review 4 findings 3 to 6) ----------------------------------------------------

const stripTokens = (db) => { const del = db.prepare('DELETE FROM content_fts WHERE rowid = ?'); del.setReadBigInts(true); for (const r of db.prepare('SELECT content_id FROM content').all()) del.run(r.content_id); };

test('tokenizer state: a failed git listing (not-a-repo) in a re-tokenizing pass counts for the per-view backoff', { skip }, async () => {
  const repo = makeRepo('dc-notrepo', { 'a.txt': 'plain words here\n' });
  mkdirSync(join(root, 'dc-notrepo-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'dc-notrepo-db', 'code.db') });
  try {
    const r1 = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(retokBackingOff(db, r1.viewId), false);
    staleAll(db);
    const idx = join(repo, '.git', 'index');
    const good = readFileSync(idx);
    writeFileSync(idx, 'not an index');
    const bad = await reindexView(db, repo, { parser: fakeParser });
    assert.equal(bad.reason, 'excluded:not-a-repo');
    assert.equal(retokBackingOff(db, r1.viewId), true, 'the failed listing is counted, so the sweep does not re-list every 10 minutes');
    assert.ok(Number(tokenizerSweepDelay(db)) > 10 * 60 * 1000 - 1);
    writeFileSync(idx, good);
    await reindexView(db, repo, { parser: fakeParser });
    assert.equal(retokBackingOff(db, r1.viewId), false, 'a good pass clears it');
  } finally { closeDb(db); }
});

test('tokenizer state: a view that is only temporarily missing keeps the store mark unset until its rows are gone', { skip }, async () => {
  const a = makeRepo('dc-miss-a', { 'a.txt': 'alpha words only\n' });
  const b = makeRepo('dc-miss-b', { 'b.txt': 'plain words here\n' });
  mkdirSync(join(root, 'dc-miss-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'dc-miss-db', 'code.db') });
  try {
    const ra = await reindexView(db, a, { parser: fakeParser });
    await reindexView(db, b, { parser: fakeParser });
    staleAll(db);
    stripTokens(db);
    renameSync(a, `${a}-away`); // an unplugged drive or a renamed path
    await reindexView(db, b, { parser: fakeParser });
    assert.notEqual(getMeta(db, 'tokenizer'), String(TOKENIZER_VERSION), 'the store is not marked current while A still has old-tokenizer rows');
    renameSync(`${a}-away`, a);
    assert.equal(viewTokenizerStale(db, ra.viewId), true, 'A is stale again when it comes back, so a pass is requested for it');
    // Once its rows are really gone the mark settles.
    db.prepare('DELETE FROM view WHERE view_id = ?').run(ra.viewId);
    assert.equal(settleTokenizerMark(db), true);
    assert.equal(getMeta(db, 'tokenizer'), String(TOKENIZER_VERSION));
    assert.equal(count(db, 'SELECT count(*) AS n FROM content WHERE content_id NOT IN (SELECT content_id FROM view_file)'), 0, 'content rows of the dropped view went with the mark');
    await reindexView(db, a, { parser: fakeParser }); // the same text comes back as a new view: its rows are built now, not reused old
    assert.equal(count(db, 'SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH ?', 'alpha'), 1);
  } finally { closeDb(db); }
});

test('tokenizer rows: a write after a view is marked current (reindexPaths) does not reuse an old-tokenizer row from a view not rebuilt yet', { skip }, async () => {
  const a = makeRepo('dc-later-a', { 'a.txt': 'alpha words only\n' });
  const b = makeRepo('dc-later-b', { 'b.txt': 'plain words here\n' });
  mkdirSync(join(root, 'dc-later-db'), { recursive: true });
  const db = openCodeDb({ path: join(root, 'dc-later-db', 'code.db') });
  const hits = () => count(db, 'SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH ?', 'plain');
  try {
    const ra = await reindexView(db, a, { parser: fakeParser });
    const rb = await reindexView(db, b, { parser: fakeParser });
    staleAll(db);
    stripTokens(db);
    await reindexView(db, a, { parser: fakeParser }); // A is current; B still has the old rows
    assert.equal(viewTokenizerStale(db, ra.viewId), false);
    assert.equal(viewTokenizerStale(db, rb.viewId), true);
    put(a, 'copy.txt', 'plain words here\n'); // the same text as b.txt: B's row, still from the old tokenizer
    const r = await reindexPaths(db, a, ['copy.txt'], { parser: fakeParser });
    assert.equal(r.added, 1);
    assert.equal(hits(), 1, 'the row A now references was rebuilt by the write, not trusted from the old tokenizer');
  } finally { closeDb(db); }
});

test('tokenizer state: the orphan-content purge runs once, when the mark is set, not on every call while a missing view holds it', { skip }, async () => {
  const a = makeRepo('dc-purge-a', { 'a.txt': 'alpha words only\n' });
  const b = makeRepo('dc-purge-b', { 'b.txt': 'plain words here\n' });
  mkdirSync(join(root, 'dc-purge-db'), { recursive: true });
  const real = openCodeDb({ path: join(root, 'dc-purge-db', 'code.db') });
  let purges = 0;
  const db = new Proxy(real, { get(t, k) {
    if (k === 'prepare') return (sql) => { if (/SELECT content_id FROM content WHERE content_id NOT IN/.test(sql)) purges++; return t.prepare(sql); };
    const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
  } });
  try {
    const ra = await reindexView(db, a, { parser: fakeParser });
    await reindexView(db, b, { parser: fakeParser });
    staleAll(real);
    stripTokens(real);
    renameSync(a, `${a}-away`);
    await reindexView(db, b, { parser: fakeParser });
    for (let i = 0; i < 3; i++) settleTokenizerMark(db);
    assert.equal(purges, 0, 'no purge while the missing view keeps the mark unset');
    real.prepare('DELETE FROM view WHERE view_id = ?').run(ra.viewId);
    settleTokenizerMark(db);
    for (let i = 0; i < 3; i++) settleTokenizerMark(db);
    assert.equal(purges, 1, 'one purge, at the moment the mark is set');
  } finally { closeDb(real); }
});

test('tokenizer rows: a batch that rolls back does not count its rows as rebuilt for a later pass', { skip }, async () => {
  const a = makeRepo('dc-rb-a', { 'a.txt': 'plain words here\n' });
  const b = makeRepo('dc-rb-b', { 'b.txt': 'plain words here\n' }); // the same content row as a.txt
  mkdirSync(join(root, 'dc-rb-db'), { recursive: true });
  const real = openCodeDb({ path: join(root, 'dc-rb-db', 'code.db') });
  let armed = false;
  const db = new Proxy(real, { get(t, k) {
    if (k === 'prepare') return (sql) => { if (armed && /^INSERT INTO content\(oid/.test(sql)) throw new Error('boom'); return t.prepare(sql); };
    const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
  } });
  const hits = () => count(real, 'SELECT count(*) AS n FROM content_fts WHERE content_fts MATCH ?', 'plain');
  try {
    await reindexView(db, a, { parser: fakeParser });
    const rb = await reindexView(db, b, { parser: fakeParser });
    staleAll(real);
    stripTokens(real);
    put(a, 'z.txt', 'a new file whose write throws\n');
    armed = true;
    await assert.rejects(() => reindexView(db, a, { parser: fakeParser }), /boom/); // a.txt's rows were rewritten in the batch, then it rolled back
    armed = false;
    assert.equal(hits(), 0, 'the rolled-back batch left the old rows');
    await reindexView(db, b, { parser: fakeParser });
    assert.equal(viewTokenizerStale(real, rb.viewId), false);
    assert.equal(hits(), 1, 'B rebuilt the shared row itself: the rolled-back batch was not remembered as done');
  } finally { closeDb(real); }
});
