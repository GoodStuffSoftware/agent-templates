// code-index indexer + worker: temp git repos, synthetic files, a fake parser.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteAvailable, openCodeDb, closeDb } from '../scripts/lib/code-index/db.mjs';
import { reindexView, reindexPaths, checkAnchors, gcOrphanContent } from '../scripts/lib/code-index/indexer.mjs';
import { storeFrontmatterAnchors, hash8 } from '../scripts/lib/code-index/anchors.mjs';
import { runJob, takeLock, dropLock, lockHolder } from '../scripts/lib/code-index/index-worker.mjs';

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
