// Code index store core (ADR 0011): schema, migration, FTS5 contentless_delete, zstd text, transactions, read-only opens.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './helpers.mjs';
import { join } from 'node:path';
import {
  sqliteAvailable, zstdAvailable, SCHEMA_VERSION, openCodeDb, openTranscriptsDb, closeDb, transaction,
  getMeta, setMeta, internName, compressText, decompressText, codeDbPath,
} from '../scripts/lib/code-index/db.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';

function withStore(fn) {
  const fx = makeFixture();
  try { return fn(fx); } finally { fx.cleanup(); }
}

test('state path sits under the sandboxed state root', { skip }, () => withStore((fx) => {
  assert.ok(codeDbPath().startsWith(fx.stateDir));
}));

test('open creates the full schema and records versions', { skip }, () => withStore(() => {
  const db = openCodeDb();
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '%\\_fts\\_%' ESCAPE '\\'").all().map((r) => r.name);
    for (const t of ['meta', 'repo', 'view', 'content', 'view_file', 'name', 'symbol', 'xref', 'symbol_fts', 'content_fts', 'anchor']) {
      assert.ok(names.includes(t), 'missing ' + t);
    }
    assert.equal(getMeta(db, 'schema'), String(SCHEMA_VERSION));
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    const cols = db.prepare('PRAGMA table_info(anchor)').all().map((c) => c.name);
    assert.ok(cols.includes('origin'));
  } finally { closeDb(db); }
}));

test('reopen is idempotent and keeps data; newer schema is refused', { skip }, () => withStore(() => {
  let db = openCodeDb();
  setMeta(db, 'k', 'v');
  closeDb(db);
  db = openCodeDb();
  assert.equal(getMeta(db, 'k'), 'v');
  setMeta(db, 'schema', String(SCHEMA_VERSION + 1));
  closeDb(db);
  assert.throws(() => openCodeDb(), /newer than this plugin/);
}));

test('contentless_delete FTS: insert, match, delete by rowid', { skip }, () => withStore(() => {
  const db = openCodeDb();
  try {
    db.prepare('INSERT INTO symbol_fts(rowid, name, qual, sig) VALUES(?,?,?,?)').run(1, 'getusername get user name', 'svc', 'sig');
    db.prepare('INSERT INTO content_fts(rowid, idents) VALUES(?,?)').run(7, 'alpha beta');
    assert.equal(db.prepare("SELECT rowid FROM symbol_fts WHERE symbol_fts MATCH 'name:user'").get().rowid, 1);
    assert.equal(db.prepare("SELECT rowid FROM symbol_fts WHERE symbol_fts MATCH 'get*'").all().length, 1);
    db.prepare('DELETE FROM content_fts WHERE rowid=?').run(7);
    assert.equal(db.prepare("SELECT rowid FROM content_fts WHERE content_fts MATCH 'alpha'").all().length, 0);
  } finally { closeDb(db); }
}));

test('anchor key includes origin: frontmatter and derived rows coexist', { skip }, () => withStore(() => {
  const db = openCodeDb();
  try {
    const ins = db.prepare("INSERT INTO anchor(memory, idx, origin, path, status) VALUES('m.md', 0, ?, 'a/b.js', 'path-only')");
    ins.run('frontmatter');
    ins.run('derived');
    assert.throws(() => ins.run('derived'));
    assert.throws(() => db.prepare("INSERT INTO anchor(memory, idx, origin, status) VALUES('m.md', 1, 'bogus', 'fresh')").run());
  } finally { closeDb(db); }
}));

test('foreign keys cascade: dropping a view removes its files; content delete removes symbols', { skip }, () => withStore(() => {
  const db = openCodeDb();
  try {
    db.exec("INSERT INTO repo(repo_id, common_dir, key, main_path, seen_at) VALUES(1,'/r/.git','o/r','/r',1)");
    db.exec("INSERT INTO view(view_id, repo_id, path, kind) VALUES(1,1,'/r','main')");
    db.exec("INSERT INTO content(content_id, oid, size, parse, indexed_at) VALUES(1,'abc',3,'ok',1)");
    db.exec("INSERT INTO view_file(view_id, path, content_id) VALUES(1,'a.js',1)");
    const nid = internName(db, 'foo');
    assert.equal(internName(db, 'foo'), nid);
    db.prepare("INSERT INTO symbol(content_id, ord, name_id, qual, kind, sig_hash, body_hash, start_line, end_line) VALUES(1,0,?,'foo','function','s','b',1,2)").run(nid);
    db.exec('DELETE FROM view WHERE view_id=1');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM view_file').get().n, 0);
    db.exec('DELETE FROM content WHERE content_id=1');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM symbol').get().n, 0);
  } finally { closeDb(db); }
}));

test('transaction commits, rolls back on throw, nests', { skip }, () => withStore(() => {
  const db = openCodeDb();
  try {
    transaction(db, () => { setMeta(db, 'a', '1'); transaction(db, () => setMeta(db, 'b', '2')); });
    assert.equal(getMeta(db, 'b'), '2');
    assert.throws(() => transaction(db, () => { setMeta(db, 'c', '3'); throw new Error('boom'); }), /boom/);
    assert.equal(getMeta(db, 'c'), null);
    assert.equal(transaction(db, () => 42), 42);
  } finally { closeDb(db); }
}));

test('read-only open: fails when missing, reads after build, rejects writes', { skip }, () => withStore(() => {
  assert.throws(() => openCodeDb({ readOnly: true }), /not built/);
  closeDb(openCodeDb());
  const ro = openCodeDb({ readOnly: true });
  try {
    assert.equal(getMeta(ro, 'schema'), String(SCHEMA_VERSION));
    assert.throws(() => setMeta(ro, 'x', 'y'));
  } finally { closeDb(ro); }
}));

test('transcripts store: schema, attach as tr, compressed text round trip', { skip }, () => withStore(() => {
  closeDb(openTranscriptsDb());
  const db = openCodeDb({ attachTranscripts: true });
  try {
    const z = compressText('hello wörld '.repeat(50));
    db.prepare("INSERT INTO tr.session(session_id, kind, source) VALUES('s1','main','x.jsonl')").run();
    db.prepare("INSERT INTO tr.entry(entry_id, session_id, uuid, ts, role, chars, text_z) VALUES(1,'s1','u1',1,'user',10,?)").run(z);
    db.prepare('INSERT INTO tr.entry_fts(rowid, text) VALUES(1, ?)').run('hello world');
    assert.equal(db.prepare("SELECT rowid FROM tr.entry_fts WHERE entry_fts MATCH 'hello'").get().rowid, 1);
    const back = db.prepare('SELECT text_z FROM tr.entry WHERE entry_id=1').get().text_z;
    assert.equal(decompressText(back), 'hello wörld '.repeat(50));
    assert.throws(() => db.prepare("INSERT INTO tr.entry(session_id, ts, role, chars, text_z) VALUES('s1',1,'bogus',1,x'00')").run());
  } finally { closeDb(db); }
}));

test('compressText round trips and shrinks repetitive text', () => {
  const s = 'abc '.repeat(500);
  const z = compressText(s);
  assert.ok(z.length < s.length / 4);
  assert.equal(decompressText(z), s);
  assert.equal(decompressText(compressText('')), '');
  if (zstdAvailable()) assert.equal(z[0], 1);
});
