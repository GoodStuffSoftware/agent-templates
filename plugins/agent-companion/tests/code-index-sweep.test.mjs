// code-index sweep.mjs: freshness sweep on temp git repos with a fake reindex callback.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, unlinkSync, renameSync, statSync, existsSync } from 'node:fs';
import { stateDir } from '../hooks/lib/context.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqliteAvailable, openCodeDb, closeDb, getMeta } from '../scripts/lib/code-index/db.mjs';
import { listViewFiles } from '../scripts/lib/code-index/repos.mjs';
import { sweepViews, removeLegacyCodeGraph } from '../scripts/lib/code-index/sweep.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-sweep-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, body) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;

function makeRepo() {
  const dir = join(root, `r${n++}`);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  put(dir, 'src/a.js', 'export const a = 1;\n');
  put(dir, 'src/deep/b.js', 'export const b = 2;\n');
  put(dir, 'top.js', 'top\n');
  put(dir, '.gitignore', '*.log\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** What the indexer would have stored for the view: a view row at the current HEAD plus one view_file row per file. */
function indexView(db, dir, kind = 'main') {
  let repo = db.prepare('SELECT repo_id FROM repo WHERE common_dir = ?').get(dir);
  if (!repo) {
    db.prepare("INSERT INTO repo(common_dir, key, main_path, seen_at) VALUES(?, ?, ?, 1)").run(dir, `k${n++}`, dir);
    repo = db.prepare('SELECT repo_id FROM repo WHERE common_dir = ?').get(dir);
  }
  const head = git(dir, 'rev-parse', 'HEAD');
  db.prepare('INSERT INTO view(repo_id, path, kind, head) VALUES(?, ?, ?, ?)').run(repo.repo_id, dir, kind, head);
  const v = db.prepare('SELECT view_id FROM view WHERE path = ?').get(dir).view_id;
  for (const f of listViewFiles(dir).files) {
    db.prepare('INSERT OR IGNORE INTO content(oid, size, parse, indexed_at) VALUES(?, ?, ?, 1)').run(f.oid, f.size, 'ok');
    const c = db.prepare('SELECT content_id FROM content WHERE oid = ?').get(f.oid).content_id;
    db.prepare('INSERT INTO view_file(view_id, path, content_id, mtime_ms, size) VALUES(?, ?, ?, ?, ?)').run(v, f.path, c, f.mtimeMs, f.size);
  }
  return v;
}

const recorder = () => { const calls = []; return { calls, reindex: async (c) => { calls.push(c); } }; };
const paths = (c) => c.changes.map((x) => `${x.status}:${x.path}`);

test('a pass over an untouched view reports nothing and calls no reindex', { skip }, async () => {
  const dir = makeRepo();
  const db = openCodeDb();
  try {
    const v = indexView(db, dir);
    const rec = recorder();
    const r1 = await sweepViews(db, { ...rec, viewId: v, mode: 'full' });
    assert.equal(r1.views[0].status, 'unchanged');
    assert.equal(rec.calls.length, 0);
    assert.equal(r1.views[0].cost.gitProcesses, 0, 'no git process when nothing changed');
    assert.equal(r1.views[0].cost.stats, 4, 'full mode stats every indexed file once');
    await sleep(2100); // let the racy window pass, then a second pass with a stored snapshot
    await sweepViews(db, { ...rec, viewId: v, mode: 'full', now: Date.now() });
    const r3 = await sweepViews(db, { ...rec, viewId: v, mode: 'quick', now: Date.now() });
    assert.equal(r3.views[0].status, 'unchanged');
    assert.equal(r3.views[0].cost.stats, 0, 'quick mode stats no file when no directory moved');
    assert.equal(r3.views[0].cost.dirs, 3, 'one lstat per indexed directory (root, src, src/deep)');
    assert.ok(getMeta(db, `sweep.dirs.${v}`));
  } finally { closeDb(db); }
});

test('modified, new, deleted and renamed files reach the reindex callback; ignored and binary files do not', { skip }, async () => {
  const dir = makeRepo();
  const db = openCodeDb();
  try {
    const v = indexView(db, dir);
    await sleep(2100);
    await sweepViews(db, { reindex: async () => {}, viewId: v, mode: 'full', now: Date.now() });
    put(dir, 'src/a.js', 'export const a = 22222;\n'); // modified (size differs)
    put(dir, 'src/new.js', 'export const n = 1;\n'); // new, in a moved directory
    put(dir, 'fresh/dir/c.js', 'export const c = 1;\n'); // new directory tree
    put(dir, 'src/debug.log', 'ignored\n'); // git-ignored
    writeFileSync(join(dir, 'src/blob.dat'), Buffer.from([1, 2, 0, 3])); // binary
    unlinkSync(join(dir, 'top.js')); // deleted
    renameSync(join(dir, 'src/deep/b.js'), join(dir, 'src/deep/b2.js')); // renamed
    const rec = recorder();
    const r = await sweepViews(db, { ...rec, viewId: v, mode: 'quick', now: Date.now() });
    assert.equal(rec.calls.length, 1);
    const got = paths(rec.calls[0]);
    assert.deepEqual(got, ['A:fresh/dir/c.js', 'A:src/deep/b2.js', 'D:src/deep/b.js', 'M:src/a.js', 'A:src/new.js', 'D:top.js'].sort((a, b) => (a.slice(2) < b.slice(2) ? -1 : 1)));
    assert.equal(r.changed, 6);
    assert.equal(rec.calls[0].full, false);
  } finally { closeDb(db); }
});

test('a callback that throws leaves the snapshot so the next pass retries', { skip }, async () => {
  const dir = makeRepo();
  const db = openCodeDb();
  try {
    const v = indexView(db, dir);
    put(dir, 'src/new.js', 'x\n');
    const bad = await sweepViews(db, { reindex: async () => { throw new Error('boom'); }, viewId: v, mode: 'full', now: Date.now() });
    assert.equal(bad.views[0].status, 'error');
    assert.equal(getMeta(db, `sweep.dirs.${v}`), null);
    const rec = recorder();
    await sweepViews(db, { ...rec, viewId: v, mode: 'full', now: Date.now() });
    assert.deepEqual(paths(rec.calls[0]), ['A:src/new.js']);
  } finally { closeDb(db); }
});

test('HEAD moved: the diff names the changed files; an unreachable old head asks for a full reindex', { skip }, async () => {
  const dir = makeRepo();
  const db = openCodeDb();
  try {
    const v = indexView(db, dir);
    put(dir, 'src/a.js', 'export const a = 3;\n');
    put(dir, 'added.js', 'y\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'two');
    const rec = recorder();
    await sweepViews(db, { ...rec, viewId: v, mode: 'quick', now: Date.now() });
    assert.equal(rec.calls[0].headMoved, true);
    assert.deepEqual(paths(rec.calls[0]), ['A:added.js', 'M:src/a.js']);
    db.prepare('UPDATE view SET head = ? WHERE view_id = ?').run('0'.repeat(40), v);
    const rec2 = recorder();
    await sweepViews(db, { ...rec2, viewId: v, mode: 'quick', now: Date.now() });
    assert.equal(rec2.calls[0].full, true);
  } finally { closeDb(db); }
});

test('a HEAD move that changes no indexed file records the new head: one sweep advances view.head, the next sees no head move', { skip }, async () => {
  const dir = makeRepo();
  const db = openCodeDb();
  try {
    const v = indexView(db, dir);
    const head0 = db.prepare('SELECT head FROM view WHERE view_id = ?').get(v).head;
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'no file changes');
    const head1 = git(dir, 'rev-parse', 'HEAD');
    assert.notEqual(head1, head0);
    const rec = recorder();
    const r1 = await sweepViews(db, { ...rec, viewId: v, mode: 'quick', now: Date.now() });
    assert.equal(r1.views[0].status, 'unchanged');
    assert.equal(r1.views[0].headMoved, true);
    assert.equal(rec.calls.length, 0, 'nothing to reindex');
    assert.equal(db.prepare('SELECT head FROM view WHERE view_id = ?').get(v).head, head1, 'the new head is recorded');
    const r2 = await sweepViews(db, { ...rec, viewId: v, mode: 'quick', now: Date.now() });
    assert.equal(r2.views[0].headMoved, false, 'the next pass sees no head move');
  } finally { closeDb(db); }
});

test('a worktree view is swept on its own; a removed view is reported missing; minIntervalMs skips', { skip }, async () => {
  const dir = makeRepo();
  const wt = join(root, `wt${n++}`);
  git(dir, 'worktree', 'add', '-q', '-b', 'feat', wt);
  const db = openCodeDb();
  try {
    const vMain = indexView(db, dir);
    const vWt = indexView(db, wt, 'worktree');
    db.prepare('DELETE FROM view WHERE view_id NOT IN (?, ?)').run(vMain, vWt); // earlier tests share this store
    put(wt, 'src/a.js', 'export const a = 99999;\n');
    const rec = recorder();
    const r = await sweepViews(db, { ...rec, mode: 'full', now: Date.now() });
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].view.view_id, vWt);
    assert.deepEqual(paths(rec.calls[0]), ['M:src/a.js']);
    assert.equal(r.views.find((x) => x.viewId === vMain).status, 'unchanged');
    const again = await sweepViews(db, { ...rec, mode: 'full', now: Date.now(), minIntervalMs: 3600000 });
    assert.ok(again.views.every((x) => x.status === 'skipped'));
    rmSync(wt, { recursive: true, force: true });
    const gone = await sweepViews(db, { ...rec, viewId: vWt, mode: 'full', now: Date.now() });
    assert.equal(gone.views[0].status, 'missing');
  } finally { closeDb(db); }
});

const NONE = { codeGraphShips: false }; // the release that deletes scripts/code-graph.mjs

test('H5: while scripts/code-graph.mjs ships, the old state/code-graph directory is left alone (the trial still uses it)', { skip }, () => {
  const old = join(stateDir(), 'code-graph');
  mkdirSync(join(old, 'k1'), { recursive: true });
  const db = openCodeDb();
  try {
    db.prepare("DELETE FROM meta WHERE key = 'legacy.code-graph.removed'").run();
    removeLegacyCodeGraph(db);
    assert.equal(existsSync(old), true, 'directory kept');
    assert.equal(getMeta(db, 'legacy.code-graph.removed'), null, 'no marker written');
  } finally { rmSync(old, { recursive: true, force: true }); closeDb(db); }
});

test('H5: the first build or sweep command after upgrade deletes the old state/code-graph directory once, quietly', { skip }, async () => {
  const old = join(stateDir(), 'code-graph');
  mkdirSync(join(old, 'k1', 'out'), { recursive: true });
  writeFileSync(join(old, 'k1', 'out', 'graph.json'), '{}');
  const db = openCodeDb();
  try {
    db.prepare("DELETE FROM meta WHERE key = 'legacy.code-graph.removed'").run();
    // N4: sweepViews is what the grep path runs; it never deletes the directory.
    await sweepViews(db, { mode: 'full', now: Date.now(), viewId: -1 });
    assert.equal(existsSync(old), true, 'sweepViews leaves the old directory alone');
    removeLegacyCodeGraph(db, NONE);
    assert.equal(existsSync(old), false, 'old directory removed');
    assert.ok(getMeta(db, 'legacy.code-graph.removed'), 'marker written');
    // Once: a directory that reappears after the marker is left alone.
    mkdirSync(old, { recursive: true });
    removeLegacyCodeGraph(db, NONE);
    assert.equal(existsSync(old), true, 'not deleted a second time');
    rmSync(old, { recursive: true, force: true });
  } finally { closeDb(db); }
});

test('H5: a read-only store never makes the cleanup throw', { skip }, async () => {
  const old = join(stateDir(), 'code-graph');
  mkdirSync(old, { recursive: true });
  const db = openCodeDb({ readOnly: true });
  try {
    assert.doesNotThrow(() => removeLegacyCodeGraph(db, NONE));
    const r = await sweepViews(db, { mode: 'full', now: Date.now(), viewId: -1 });
    assert.deepEqual(r.views, []);
  } finally { rmSync(old, { recursive: true, force: true }); closeDb(db); }
});

test('directory mtime moves when an entry is added or removed (the property the quick pass relies on)', async () => {
  const d = join(root, `mt${n++}`);
  mkdirSync(d);
  const m0 = statSync(d).mtimeMs;
  await sleep(30);
  writeFileSync(join(d, 'f'), 'x');
  const m1 = statSync(d).mtimeMs;
  await sleep(30);
  unlinkSync(join(d, 'f'));
  const m2 = statSync(d).mtimeMs;
  if (m1 === m0 && m2 === m1) return; // timestamp granularity too coarse on this filesystem: sweep's racy window covers it
  assert.ok(m1 > m0, 'add moves the directory mtime');
  assert.ok(m2 > m1, 'remove moves the directory mtime');
});
