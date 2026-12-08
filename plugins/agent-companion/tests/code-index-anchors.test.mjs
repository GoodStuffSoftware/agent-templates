import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sqliteAvailable, openCodeDb } from '../scripts/lib/code-index/db.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';

const A = await import('../scripts/lib/code-index/anchors.mjs');

// The real code.db schema (db.mjs openCodeDb, in memory), with a small fixture of repos, views and files.
function mkdb() {
  const db = openCodeDb({ path: ':memory:' });
  db.exec(`INSERT INTO repo(repo_id, common_dir, key, main_path, excluded, seen_at) VALUES (1,'/cd/widgets','acme/widgets','/w/widgets',0,1),(2,'/cd/old','acme/old','/w/old',1,1);
    INSERT INTO view(view_id, repo_id, path, kind, state) VALUES (1,1,'/w/widgets','main','live'),(2,1,'/w/widgets-wt','worktree','dropped'),(3,2,'/w/old','main','live');
    INSERT INTO content(content_id, oid, size, parse, indexed_at) VALUES (1,'o1',1,'ok',1);
    INSERT INTO view_file(view_id, path, content_id) VALUES (1,'src/users/service.ts',1),(1,'docs/setup.md',1),(2,'src/gone.ts',1),(3,'src/hidden.ts',1);`);
  return db;
}

const MEM = `---
name: synthetic lesson
anchors:
  - {repo: acme/widgets, path: src/users/service.ts, symbol: UserService.getUser, kind: method, sig_hash: sig-fixt, body_hash: body-fix, rev: rev-fixture01}
  - {repo: acme/widgets, path: docs/setup.md, kind: file}   # path-only
other: 1
---
Body mentions \`src/users/service.ts\` and src/gone.ts and docs/setup.md and src/hidden.ts and https://example.test/a/b.html.
`;

test('parseAnchors reads flow entries', () => {
  const a = A.parseAnchors(MEM);
  assert.equal(a.length, 2);
  assert.deepEqual(a[0], { repo: 'acme/widgets', path: 'src/users/service.ts', symbol: 'UserService.getUser', kind: 'method',
    sig_hash: 'sig-fixt', body_hash: 'body-fix', rev: 'rev-fixture01' });
  assert.equal(a[1].symbol, null);
  assert.equal(a[1].kind, 'file');
});

test('parseAnchors reads block entries, drops entries without path, none without frontmatter', () => {
  const t = `---\nanchors:\n  - repo: a/b\n    path: "x/y.js"\n    symbol: f\n  - repo: a/b\n---\nbody`;
  const a = A.parseAnchors(t);
  assert.equal(a.length, 1);
  assert.equal(a[0].path, 'x/y.js');
  assert.equal(a[0].kind, 'symbol');
  assert.deepEqual(A.parseAnchors('no frontmatter\nanchors:\n  - {path: a/b.c}'), []);
  assert.deepEqual(A.parseAnchors('---\nname: x\n---\n'), []);
});

test('readMemoryAnchors reads a file and tolerates a missing one', () => {
  const d = mkdtempSync(join(tmpdir(), 'ci-anch-'));
  try {
    const f = join(d, 'm.md');
    writeFileSync(f, MEM);
    assert.equal(A.readMemoryAnchors(f).length, 2);
    assert.deepEqual(A.readMemoryAnchors(join(d, 'nope.md')), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('hash8 collapses whitespace and is 8 hex', () => {
  assert.equal(A.hash8('a  b\n c'), A.hash8('a b c'));
  assert.match(A.hash8('x'), /^[0-9a-f]{8}$/);
});

test('extractPathMentions finds paths, skips urls and frontmatter', () => {
  const p = A.extractPathMentions(MEM);
  assert.ok(p.includes('src/users/service.ts'));
  assert.ok(p.includes('src/gone.ts'));
  assert.ok(!p.some((x) => x.includes('example.test')));
});

test('suggestDerivedAnchors: live views only, excluded repos out, frontmatter wins, writes nothing', { skip }, () => {
  const db = mkdb();
  db.exec(`INSERT INTO anchor VALUES ('m1',0,'frontmatter','acme/widgets','docs/setup.md',NULL,'file',NULL,NULL,NULL,'path-only','docs/setup.md',1)`);
  const before = db.prepare('SELECT count(*) AS n FROM anchor').get().n;
  const total = () => db.prepare('SELECT total_changes() AS n').get().n;
  const changesBefore = total();
  const rows = A.suggestDerivedAnchors(db, 'm1', MEM);
  // service.ts and setup.md are covered by the memory's own frontmatter anchors; gone.ts is dropped, hidden.ts excluded.
  assert.deepEqual(rows, []);
  const t2 = 'See src/users/service.ts and docs/setup.md here.';
  const r2 = A.suggestDerivedAnchors(db, 'm2', t2);
  assert.deepEqual(r2.map((r) => `${r.repo_key}:${r.path}`).sort(), ['acme/widgets:docs/setup.md', 'acme/widgets:src/users/service.ts']);
  assert.ok(r2.every((r) => r.origin === 'derived' && r.status === 'path-only' && r.kind === 'file'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM anchor').get().n, before);
  assert.equal(total(), changesBefore);
});

test('store functions keep origins apart and replace per memory', { skip }, () => {
  const db = mkdb();
  A.storeFrontmatterAnchors(db, 'm1', A.parseAnchors(MEM));
  const d = A.suggestDerivedAnchors(db, 'm1', 'src/users/service.ts', { frontmatter: [] });
  A.storeDerivedAnchors(db, 'm1', d);
  A.storeDerivedAnchors(db, 'm1', d); // idempotent
  const rows = db.prepare('SELECT origin, count(*) AS n FROM anchor GROUP BY origin ORDER BY origin').all();
  assert.deepEqual(rows.map((r) => [r.origin, r.n]), [['derived', 1], ['frontmatter', 2]]);
  A.storeFrontmatterAnchors(db, 'm1', []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM anchor WHERE origin='frontmatter'").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM anchor WHERE origin='derived'").get().n, 1);
});

test('anchorsForPath orders symbol anchors before path anchors, frontmatter before derived', { skip }, () => {
  const db = mkdb();
  A.storeFrontmatterAnchors(db, 'm1', A.parseAnchors(MEM));
  A.storeDerivedAnchors(db, 'm2', A.suggestDerivedAnchors(db, 'm2', 'src/users/service.ts'));
  const rows = A.anchorsForPath(db, 'acme/widgets', 'src/users/service.ts');
  assert.deepEqual(rows.map((r) => [r.memory, r.origin, r.symbol]), [['m1', 'frontmatter', 'UserService.getUser'], ['m2', 'derived', null]]);
});
