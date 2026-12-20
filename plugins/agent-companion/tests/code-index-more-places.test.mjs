// Code index: a one-name answer says where more definitions, test files and doc files are ("more:" line and the elsewhere field).

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './helpers.mjs';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { sqliteAvailable, openCodeDb, closeDb, internName } from '../scripts/lib/code-index/db.mjs';
import { symbolFtsText, tokenString } from '../scripts/lib/code-index/tokens.mjs';
import { openSearchDb, search, formatSearch } from '../scripts/lib/code-index/search.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';

// One repo: `defs` definitions of `name` (pkg/mN.py) and, when `text` is set, files with a line that mentions the name.
function store(fx, { name, defs, text = [] }) {
  const root = join(fx.dir, 'repo');
  const w = openCodeDb();
  const rid = Number(w.prepare('INSERT INTO repo(common_dir,key,main_path,main_branch,stack,seen_at) VALUES(?,?,?,?,?,?)').run(join(root, '.git'), 'org/repo', root, 'main', '[]', 1).lastInsertRowid);
  const vid = Number(w.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at) VALUES(?,?,?,?,?,?)').run(rid, root, 'main', 'main', 'h', 1).lastInsertRowid);
  const file = (rel, lang, src) => {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, src);
    const cid = Number(w.prepare('INSERT INTO content(oid,lang,size,parse,indexed_at) VALUES(?,?,?,?,?)').run('oid-' + rel, lang, src.length, 'ok', 1).lastInsertRowid);
    w.prepare('INSERT INTO view_file(view_id,path,content_id) VALUES(?,?,?)').run(vid, rel, cid);
    w.prepare('INSERT INTO content_fts(rowid,idents) VALUES(?,?)').run(cid, tokenString(src));
    return cid;
  };
  for (let i = 0; i < defs; i++) {
    const cid = file(`pkg/m${i}.py`, 'python', `def ${name}(event):\n    return event\n`);
    const sid = Number(w.prepare('INSERT INTO symbol(content_id,ord,name_id,qual,kind,sig,sig_hash,body_hash,start_line,end_line) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(cid, 0, internName(w, name), name, 'function', `def ${name}(event)`, 's', 'b', 1, 2).lastInsertRowid);
    w.prepare('INSERT INTO symbol_fts(rowid,name,qual,sig) VALUES(?,?,?,?)').run(sid, symbolFtsText(name), symbolFtsText(name), '');
  }
  for (const [rel, line] of text) file(rel, rel.endsWith('.md') ? 'markdown' : 'python', `# notes\n\n${line}\n`);
  closeDb(w);
  return root;
}

test('an ambiguous name lists the definitions it cuts and where its test and doc matches are', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = store(fx, { name: 'dupHandler', defs: 9, text: [['tests/test_dup.py', 'assert dupHandler(1) == 1'], ['docs/guide.md', 'Call dupHandler first.']] });
    const db = openSearchDb();
    try {
      const r = search(db, 'dupHandler', { kind: 'any', cwd: dir });
      assert.equal(r.ambiguous.count, 9);
      assert.equal(r.ambiguous.candidates.length, 5);
      assert.equal(r.elsewhere.defs.items.length, 4, 'the four definitions the list cuts');
      assert.equal(r.elsewhere.defs.n, 0);
      assert.deepEqual(r.elsewhere.tests.items.map((p) => `${p.path}:${p.line}`), ['tests/test_dup.py:3']);
      assert.deepEqual(r.elsewhere.docs.items.map((p) => `${p.path}:${p.line}`), ['docs/guide.md:3']);
      const listed = new Set(r.ambiguous.candidates.map((c) => c.path));
      assert.ok(r.elsewhere.defs.items.every((p) => !listed.has(p.path)), 'no candidate repeated');
      const text = formatSearch(r).text;
      const more = text.split('\n').find((l) => l.startsWith('more: '));
      assert.ok(more, text);
      assert.match(more, /defs (pkg\/m\d\.py:1(, |;))+/);
      assert.match(more, /tests tests\/test_dup\.py:3/);
      assert.match(more, /docs docs\/guide\.md:3/);
      assert.equal(JSON.parse(JSON.stringify(r)).elsewhere.docs.items[0].path, 'docs/guide.md');
      // the old reply had none of these places
      assert.ok(!/test_dup|guide\.md/.test(text.split('\n').filter((l) => !l.startsWith('more: ')).join('\n')));
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('more definitions than the line lists are counted', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = store(fx, { name: 'manyHandler', defs: 14 });
    const db = openSearchDb();
    try {
      const r = search(db, 'manyHandler', { kind: 'any', cwd: dir });
      assert.equal(r.elsewhere.defs.items.length, 8);
      assert.equal(r.elsewhere.defs.n, 1);
      assert.match(formatSearch(r).text, /more: defs [^\n]*, \+3\n/);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('a test or doc match the reply already lists is not repeated; other kinds and several words get no more: line', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = store(fx, { name: 'soloThing', defs: 1, text: [['tests/test_solo.py', 'soloThing(2)']] });
    const db = openSearchDb();
    try {
      const r = search(db, 'soloThing', { kind: 'any', cwd: dir });
      assert.equal(r.ambiguous, null);
      assert.ok(r.hits.some((h) => h.path === 'tests/test_solo.py'));
      const text = formatSearch(r).text;
      assert.match(text, /text tests\/test_solo\.py:3/);
      assert.doesNotMatch(text, /^more: /m);
      assert.equal(search(db, 'soloThing', { kind: 'def', cwd: dir }).elsewhere, undefined);
      assert.equal(search(db, 'soloThing test_solo', { kind: 'any', cwd: dir }).elsewhere, undefined);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('a tight budget never lets the more: line push the reply over it', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = store(fx, { name: 'tightHandler', defs: 14, text: [['tests/test_tight.py', 'assert tightHandler(1) == 1'], ['docs/guide.md', 'Call tightHandler first.']] });
    const db = openSearchDb();
    try {
      const r = search(db, 'tightHandler', { kind: 'any', cwd: dir });
      let withLine = 0;
      let without = 0;
      for (let tokens = 60; tokens <= 300; tokens += 2) {
        const budget = Math.max(200, Math.floor(tokens * 2.4));
        const text = formatSearch(r, { budgetTokens: tokens }).text;
        const rest = text.split('\n').filter((l) => !l.startsWith('more: ')).join('\n');
        if (/^more: /m.test(text)) withLine++; else without++;
        // the candidate list is never cut, so the reply can pass a tiny budget by itself; the more: line must not be what does it
        if (rest.length <= budget) assert.ok(text.length <= budget, `${tokens} tokens: ${text.length} chars past ${budget}`);
      }
      assert.ok(withLine > 0 && without > 0, 'the line is there when there is room and left out when there is none');
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});
