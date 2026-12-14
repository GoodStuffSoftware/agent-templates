// Code index search: a several-word search that finds nothing looks for the names inside the words (0.36.21).

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './helpers.mjs';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { sqliteAvailable, openCodeDb, closeDb, internName } from '../scripts/lib/code-index/db.mjs';
import { symbolFtsText, tokenString } from '../scripts/lib/code-index/tokens.mjs';
import { openSearchDb, search, formatSearch } from '../scripts/lib/code-index/search.mjs';
import { recogniseNames, isExactFileName } from '../scripts/lib/code-index/names.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';

// ---- the recogniser (pure) ----

const textsOf = (q) => recogniseNames(q).names.map((n) => n.text);

test('names: identifiers of every shape are recognised, plain English is not', () => {
  assert.deepEqual(textsOf('where is the function parseFooBar defined'), ['parseFooBar']);
  assert.deepEqual(textsOf('what does get_user_name do with MAX_LIMIT?'), ['get_user_name', 'MAX_LIMIT']);
  assert.deepEqual(textsOf('how does code-index handle Foo::bar and Foo#baz'), ['code-index', 'Foo::bar', 'Foo#baz']);
  assert.deepEqual(textsOf('open src/lib/thing.mjs and ./docs/GUIDE.md please'), ['src/lib/thing.mjs', 'docs/GUIDE.md']);
  assert.deepEqual(textsOf('see Widget.render in app.test.ts.'), ['Widget.render', 'app.test.ts']);
  assert.deepEqual(textsOf('where is the thing'), []);
});

test('names: versions, abbreviations, flags and numbers are not names', () => {
  assert.deepEqual(textsOf('use v1.2.3 e.g. 3.14 or i.e. --kind def'), []);
});

test('names: repeats are listed once and the list is capped', () => {
  assert.deepEqual(textsOf('parseFooBar then parseFooBar again'), ['parseFooBar']);
  const many = Array.from({ length: 12 }, (_, i) => `fooBar${String.fromCharCode(97 + i)}x`).join(' ');
  assert.equal(recogniseNames(many).names.length, 8);
});

test('names: plain words are candidates only past the stop words', () => {
  const p = recogniseNames('where does the resolver look for scope').plain;
  assert.deepEqual(p, ['resolver', 'scope']);
  // a capital that only opens the sentence is not a candidate
  assert.deepEqual(recogniseNames('Resolver of the scope').plain, ['scope']);
});

test('names: exact file name with or without extension, or as a path suffix', () => {
  assert.equal(isExactFileName('src/lib/foo-bar.mjs', 'foo-bar'), true);
  assert.equal(isExactFileName('src/lib/foo-bar.mjs', 'foo-bar.mjs'), true);
  assert.equal(isExactFileName('src/lib/foo-bar.mjs', 'lib/foo-bar'), true);
  assert.equal(isExactFileName('src/lib/foo-bar.mjs', 'lib/foo-bar.mjs'), true);
  assert.equal(isExactFileName('src/lib/foo-bar-baz.mjs', 'foo-bar'), false);
  assert.equal(isExactFileName('src/xlib/foo-bar.mjs', 'lib/foo-bar'), false);
});

// ---- search over a synthetic store ----

function seed(fx) {
  const db = openCodeDb({ attachTranscripts: true });
  const now = Date.now();
  const id = (r) => Number(r.lastInsertRowid);
  const ins = {
    repo: db.prepare('INSERT INTO repo(common_dir,key,main_path,main_branch,origin,stack,seen_at) VALUES(?,?,?,?,?,?,?)'),
    view: db.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at) VALUES(?,?,?,?,?,?)'),
    content: db.prepare('INSERT INTO content(oid,lang,size,parse,parser,indexed_at) VALUES(?,?,?,?,?,?)'),
    vf: db.prepare('INSERT INTO view_file(view_id,path,content_id,mtime_ms,size) VALUES(?,?,?,?,?)'),
    sym: db.prepare('INSERT INTO symbol(content_id,ord,parent_ord,name_id,qual,kind,sig,sig_hash,body_hash,start_line,end_line) VALUES(?,?,?,?,?,?,?,?,?,?,?)'),
    symFts: db.prepare('INSERT INTO symbol_fts(rowid,name,qual,sig) VALUES(?,?,?,?)'),
    cFts: db.prepare('INSERT INTO content_fts(rowid,idents) VALUES(?,?)'),
    xref: db.prepare('INSERT INTO xref(content_id,line,name_id,kind,in_ord) VALUES(?,?,?,?,?)'),
  };
  const dir = join(fx.dir, 'proj');
  mkdirSync(dir, { recursive: true });
  const repo = id(ins.repo.run(join(dir, '.git'), 'org/proj', dir, 'main', null, '[]', now));
  const view = id(ins.view.run(repo, dir, 'main', 'main', 'h1', now));
  let n = 0;
  const file = (rel, lang, src, syms = [], calls = []) => {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, src);
    const st = statSync(abs);
    const cid = id(ins.content.run(`oid-${n++}`, lang, src.length, 'ok', 'fake', now));
    ins.vf.run(view, rel, cid, Math.floor(st.mtimeMs), st.size);
    ins.cFts.run(cid, tokenString(src));
    syms.forEach(([name, kind, s, e, sig = `${kind} ${name}`], ord) => {
      const sid = id(ins.sym.run(cid, ord, null, internName(db, name), name, kind, sig, 'sh', 'bh', s, e));
      ins.symFts.run(sid, symbolFtsText(name), symbolFtsText(name), tokenString(sig));
    });
    calls.forEach(([name, line]) => ins.xref.run(cid, line, internName(db, name), 'call', null));
    return cid;
  };
  file('src/foo.js', 'javascript', 'export function parseFooBar(x) {\n  return x;\n}\nfunction resolveScope() {}\n',
    [['parseFooBar', 'function', 1, 3], ['resolveScope', 'function', 4, 4]]);
  file('src/use.js', 'javascript', 'import { parseFooBar } from "./foo.js";\nparseFooBar(1);\n', [], [['parseFooBar', 2]]);
  file('lib/grep-compat.js', 'javascript', '// compat layer\n', []);
  file('lib/other/grep-compat-extra.js', 'javascript', '// extra\n', []);
  file('docs/notes.md', 'markdown', 'The word parseFooBar appears in prose, and so does the thing.\n', []);
  file('py/mod.py', 'python', 'def parseFooBar():\n    pass\n', [['parseFooBar', 'function', 1, 2]]);
  file('src/tok.js', 'javascript', 'function tokenizer() {}\nfunction where() {}\n', [['tokenizer', 'function', 1, 1], ['where', 'function', 2, 2]]);
  for (let i = 0; i < 30; i++) file(`gen/part${i}.js`, 'javascript', `export const bulkItem${i} = 1; // genericName\n`, [[`genericName`, 'const', 1, 1]]);
  file('src/widget.js', 'javascript', 'export function planWidget() {}\nexport function noteIndex() {}\n', [['planWidget', 'function', 1, 1], ['noteIndex', 'function', 2, 2]]);
  for (let i = 0; i < 9; i++) file(`docs/ck${i}.md`, 'markdown', `Section ${i} uses cacheKey in prose.\n`, []);
  for (let i = 0; i < 6; i++) file(`notes/w${i}.md`, 'markdown', `Note ${i}: see the planning notes about the tokenizer and noteIndex.\n`, []);
  const longSig = `function wideName(${Array.from({ length: 30 }, (_, i) => `argument${i}`).join(', ')})`;
  for (let i = 0; i < 5; i++) file(`wide/w${i}.js`, 'javascript', `export function wideName() {}\n`, [['wideName', 'function', 1, 1, longSig]]);
  closeDb(db);
  return { dir };
}

function withStore(fn) {
  const fx = makeFixture();
  try {
    const s = seed(fx);
    const db = openSearchDb();
    try { return fn({ db, ...s }); } finally { closeDb(db); }
  } finally { fx.cleanup(); }
}

const nf = (s, q, o = {}) => search(s.db, q, { cwd: s.dir, nameFallback: true, ...o });

test('fallback: a sentence around an indexed name finds the definition and says what was searched', { skip }, () => withStore((s) => {
  const q = 'where is the function resolveScope defined';
  const plain = search(s.db, q, { cwd: s.dir });
  assert.equal(plain.empty, true, 'the sentence alone finds nothing');
  assert.equal(plain.nameFallback, undefined);
  const r = nf(s, q);
  assert.equal(r.empty, false);
  assert.deepEqual(r.nameFallback, { names: ['resolveScope'], found: true });
  assert.equal(r.hits[0].type, 'def');
  assert.equal(r.hits[0].path, 'src/foo.js');
  const text = formatSearch(r).text;
  assert.match(text, /the full search found nothing; searched the names in it instead: resolveScope/);
  assert.match(text, /def resolveScope function src\/foo\.js:4-4/);
}));

test('fallback: off unless the caller asks (every other caller keeps the empty answer)', { skip }, () => withStore((s) => {
  const r = search(s.db, 'where is the function parseFooBar defined', { cwd: s.dir, nameFallback: false });
  assert.equal(r.empty, true);
  assert.equal(r.nameFallback, undefined);
  assert.match(formatSearch(r).text, /no matches\. no index matches; fall back to grep/);
}));

test('fallback: one name or a several-word search that hits is not touched by the option', { skip }, () => withStore((s) => {
  let hit = 0;
  for (const q of ['parseFooBar', 'parseFooBar prose', 'resolveScope']) {
    for (const kind of ['any', 'def', 'refs', 'text', 'file']) {
      const a = search(s.db, q, { cwd: s.dir, kind });
      const b = search(s.db, q, { cwd: s.dir, kind, nameFallback: true });
      if (a.empty) continue; // only an answer that has hits today must stay as it is
      if (q === 'parseFooBar prose' && kind === 'any') continue; // scattered text, no direct hit: the names come first (tests below)
      hit++;
      assert.deepEqual(b, a, `${q} / ${kind}`);
    }
  }
  assert.ok(hit >= 8);
}));

test('fallback: no name in the sentence, or names that find nothing, stay no matches and say so', { skip }, () => withStore((s) => {
  const none = nf(s, 'where is the thing defined');
  assert.equal(none.empty, true);
  assert.equal(none.nameFallback, undefined);
  assert.match(formatSearch(none).text, /^no matches\. /m);
  const miss = nf(s, 'where is the function doesNotExistAnywhere defined');
  assert.equal(miss.empty, true);
  assert.deepEqual(miss.nameFallback, { names: ['doesNotExistAnywhere'], found: false });
  assert.match(formatSearch(miss).text, /no matches \(the full search found nothing, and neither did the names in it: doesNotExistAnywhere; search for one name \(function, class, file or exact string\)\)\. no index matches; fall back to grep/);
}));

test('fallback: file names come first, with or without extension and as a path', { skip }, () => withStore((s) => {
  for (const q of ['open the file grep-compat for me', 'open the file grep-compat.js for me', 'open the file lib/grep-compat for me']) {
    const r = nf(s, q);
    assert.equal(r.hits[0].type, 'file', q);
    assert.equal(r.hits[0].path, 'lib/grep-compat.js', q);
  }
  // the longer name only contains the words: it is not an exact file hit and comes later
  const r = nf(s, 'open the file grep-compat for me');
  assert.ok(r.hits.findIndex((h) => h.path === 'lib/other/grep-compat-extra.js') > 0);
}));

test('fallback: definitions of the exact name come before text hits', { skip }, () => withStore((s) => {
  const r = nf(s, 'tell me about parseFooBar please');
  const firstText = r.hits.findIndex((h) => h.type === 'text');
  const lastDef = r.hits.map((h) => h.type).lastIndexOf('def');
  assert.ok(lastDef >= 0 && (firstText < 0 || lastDef < firstText));
}));

test('fallback: --kind, --lang and --path are respected', { skip }, () => withStore((s) => {
  const q = 'who uses the function parseFooBar here';
  assert.ok(nf(s, q, { kind: 'refs' }).hits.every((h) => h.type === 'refs'));
  assert.equal(nf(s, q, { kind: 'refs' }).hits[0].path, 'src/use.js');
  assert.ok(nf(s, q, { kind: 'def' }).hits.every((h) => h.type === 'def'));
  const py = nf(s, q, { kind: 'def', lang: 'python' });
  assert.deepEqual(py.hits.map((h) => h.path), ['py/mod.py']);
  const underDocs = nf(s, q, { path: 'docs' });
  assert.ok(underDocs.hits.length > 0 && underDocs.hits.every((h) => h.path.startsWith('docs/')));
  assert.equal(nf(s, q, { kind: 'file' }).empty, true, 'no file is named like it');
  assert.equal(nf(s, q, { kind: 'memory' }).nameFallback, undefined, 'memory search keeps the plain answer');
}));

test('fallback: page 2 works through the cursor and the budget cut keeps the cursor', { skip }, () => withStore((s) => {
  const q = 'which file defines the genericName constant';
  const p1 = nf(s, q, { limit: 10, kind: 'def' });
  assert.equal(p1.hits.length, 10);
  assert.equal(p1.has_more, true);
  const p2 = nf(s, q, { limit: 10, kind: 'def', cursor: p1.cursor });
  assert.equal(p2.ok, true);
  assert.equal(p2.offset, 10);
  assert.equal(p2.hits.length, 10);
  const seen = new Set([...p1.hits, ...p2.hits].map((h) => h.path));
  assert.equal(seen.size, 20);
  // a cursor of another sentence is refused
  assert.equal(nf(s, 'something else about genericName', { limit: 10, kind: 'def', cursor: p1.cursor }).ok, false);
  const f = formatSearch(p1, { budgetTokens: 200 });
  assert.match(f.text, /has_more: yes cursor=/);
}));

test('fallback: a plain lowercase word counts only as an exact definition, and never a stop word', { skip }, () => withStore((s) => {
  const r = nf(s, 'how does the resolveScope thing decide');
  assert.deepEqual(r.nameFallback.names, ['resolveScope']);
  const plain = nf(s, 'where does the parseFooBar resolver look');
  assert.deepEqual(plain.nameFallback.names, ['parseFooBar'], 'a shaped name wins, plain words are not added');
  // a sentence with no shaped name: the plain word that is an indexed definition name is used, others are not
  const lower = nf(s, 'where is tokenizer used in the thing');
  assert.deepEqual(lower.nameFallback.names, ['tokenizer']);
  assert.ok(lower.hits.every((h) => h.type === 'def'));
  // "where" is an indexed definition here, but a stop word is never searched
  const noise = nf(s, 'where is the thing');
  assert.equal(noise.nameFallback, undefined);
  // plain words are not used for text or file kinds
  assert.equal(nf(s, 'where is tokenizer used in the thing', { kind: 'text' }).nameFallback, undefined);
}));

// ---- capitals, punctuation, quotes, kinds, budget ----

test('names: sentence-start capitals and ALL CAPS words are plain words, never names', () => {
  for (const q of ['Where does it live', 'Does Which Where happen', 'the API returns JSON and a TODO', 'Resolver handles scope']) assert.deepEqual(textsOf(q), [], q);
  assert.deepEqual(recogniseNames('Where does the API return JSON').plain, ['API', 'return', 'JSON']);
  assert.deepEqual(recogniseNames('Resolver handles scope').plain, ['handles', 'scope'], 'the capital that opens a sentence is dropped');
  assert.deepEqual(textsOf('Where is parseFooBar'), ['parseFooBar']);
});

test('names: a path or name followed by sentence punctuation, quotes and backticks', () => {
  assert.deepEqual(textsOf('what is in src/foo.mjs?'), ['src/foo.mjs']);
  assert.deepEqual(textsOf('is it in src/foo.mjs.'), ['src/foo.mjs']);
  assert.deepEqual(textsOf('see (lib/grep-compat.js), then more'), ['lib/grep-compat.js']);
  assert.deepEqual(textsOf('is `parseFooBar` or \'resolveScope\' or "get_user_name" used?'), ['parseFooBar', 'resolveScope', 'get_user_name']);
  assert.deepEqual(textsOf('what does parseFooBar() do'), ['parseFooBar']);
  assert.deepEqual(textsOf('find the definition of `parseFooBar`.'), ['parseFooBar']);
  assert.deepEqual(textsOf('is "resolveScope". used'), ['resolveScope']);
  assert.deepEqual(textsOf('(see lib/grep-compat.js).'), ['lib/grep-compat.js']);
});

test('fallback: an explicit --kind text, file or refs sentence searches in that kind only', { skip }, () => withStore((s) => {
  const t = nf(s, 'where is the word parseFooBar mentioned', { kind: 'text' });
  assert.ok(t.hits.length > 0 && t.hits.every((h) => h.type === 'text'));
  const f = nf(s, 'is there a file named grep-compat anywhere', { kind: 'file' });
  assert.equal(f.hits[0].path, 'lib/grep-compat.js');
  assert.ok(f.hits.every((h) => h.type === 'file'));
  const r = nf(s, 'who calls parseFooBar in this code', { kind: 'refs' });
  assert.ok(r.hits.length > 0 && r.hits.every((h) => h.type === 'refs'));
  const asked = formatSearch(r).text;
  assert.match(asked, /send one name/);
}));

test('fallback: a path with a question mark after it is found, first', { skip }, () => withStore((s) => {
  const r = nf(s, 'what does the code in lib/grep-compat.js do?');
  assert.deepEqual(r.nameFallback.names, ['lib/grep-compat.js']);
  assert.equal(r.hits[0].path, 'lib/grep-compat.js');
  assert.equal(r.hits[0].type, 'file');
}));

test('fallback: a camel-case product name does not put a look-alike file before the real definition', { skip }, () => withStore((s) => {
  const r = nf(s, 'how does the TypeScript tokenizer relate to resolveScope');
  assert.deepEqual(r.nameFallback.names, ['TypeScript', 'resolveScope']);
  assert.equal(r.hits[0].type, 'def');
  assert.equal(r.hits[0].name, 'resolveScope');
}));

test('fallback: one noisy name cannot push another name off the first page (text hits alternate)', { skip }, () => withStore((s) => {
  const r = nf(s, 'is genericName related to the prose parseFooBar', { kind: 'text', limit: 8 });
  assert.deepEqual(r.nameFallback.names, ['genericName', 'parseFooBar']);
  assert.ok(r.hits.some((h) => h.path === 'docs/notes.md'), 'the one prose hit of parseFooBar is on page 1');
}));

test('fallback: a sentence with ten names stays inside the budget and the time of a normal search', { skip }, () => withStore((s) => {
  const ten = 'compare parseFooBar resolveScope genericName bulkItem1 bulkItem2 tokenizer foo-bar get_x_y lib/grep-compat.js src/use.js with each other';
  const t0 = Date.now();
  const r = nf(s, ten);
  assert.ok(Date.now() - t0 < 10000);
  assert.equal(r.nameFallback.names.length, 8, 'at most eight names');
  const f = formatSearch(r, { budgetTokens: 300 });
  assert.ok(f.text.length < 300 * 6, `answer is cut to the budget (${f.text.length} chars)`);
  assert.match(f.text, /has_more: (yes|no)/);
}));

test('fallback: an absolute path inside the checkout finds the file', { skip }, () => withStore((s) => {
  const r = nf(s, `what is in ${s.dir.replace(/\\/g, '/')}/lib/grep-compat.js please`);
  assert.equal(r.hits[0].path, 'lib/grep-compat.js');
}));

test('fallback: prose such as and/or does not hide an indexed plain word', { skip }, () => withStore((s) => {
  const r = nf(s, 'where does the tokenizer handle and/or stuff');
  assert.deepEqual(r.nameFallback.names, ['tokenizer'], 'and/or is prose, not a path');
  assert.ok(r.hits.some((h) => h.type === 'def' && h.name === 'tokenizer'));
}));

// ---- no plain-word guesses next to a shaped name; the notice comes first ----

test('fallback: a shaped name that finds nothing is never replaced by plain words from the sentence', { skip }, () => withStore((s) => {
  for (const q of ['what calls missingThing in tokenizer land', 'where is the function that resolves the scope, noSuchName, defined', 'is tokenizer used by lookup_missing_thing here']) {
    for (const kind of [undefined, 'def', 'refs']) {
      const r = nf(s, q, kind ? { kind } : {});
      assert.equal(r.empty, true, `${q} ${kind}`);
      assert.equal(r.nameFallback.found, false);
      assert.ok(r.nameFallback.names.every((n) => n !== 'tokenizer' && n !== 'scope'), r.nameFallback.names.join());
    }
  }
  assert.match(formatSearch(nf(s, 'what calls missingThing in tokenizer land')).text, /neither did the names in it: missingThing;/);
  // without any shaped name the plain word still works
  assert.deepEqual(nf(s, 'where is tokenizer used in the thing').nameFallback.names, ['tokenizer']);
}));

test('fallback: the notice comes before the ambiguity list and the hits, for every kind and on page 2', { skip }, () => withStore((s) => {
  const notice = /^the full search found nothing; searched the names in it instead: genericName\./m;
  for (const kind of [undefined, 'def']) {
    const r = nf(s, 'which file defines the genericName constant', kind ? { kind } : {});
    assert.ok(r.ambiguous, 'ambiguous');
    const lines = formatSearch(r).text.split('\n');
    const n = lines.findIndex((l) => notice.test(l));
    const a = lines.findIndex((l) => l.startsWith('ambiguous:'));
    assert.ok(n >= 0 && a > n, `${kind}: notice ${n} before ambiguous ${a}`);
  }
  const p1 = nf(s, 'which file defines the genericName constant', { limit: 10, kind: 'def' });
  const p2 = nf(s, 'which file defines the genericName constant', { limit: 10, kind: 'def', cursor: p1.cursor });
  const lines = formatSearch(p2).text.split('\n');
  const n = lines.findIndex((l) => notice.test(l));
  const firstHit = lines.findIndex((l) => /^def /.test(l) || /\.js:/.test(l));
  assert.ok(n >= 1 && (firstHit < 0 || n < firstHit), 'notice on page 2 before the hits');
  for (const kind of ['text', 'file', 'refs']) {
    const t = formatSearch(nf(s, 'what about the parseFooBar thing', { kind })).text.split('\n');
    const i = t.findIndex((l) => notice.test(l) || /^the full search found nothing/.test(l));
    if (i >= 0) assert.equal(i, 1, `${kind}: notice right after the index line`);
  }
}));

// ---- names first (0.36.21): no direct hit means the name search runs even when plain words matched text ----

test('names first: scattered text is not a direct hit, the names come first and the notice is true', { skip }, () => withStore((s) => {
  const q3 = 'parseFooBar appears in prose';
  const before = search(s.db, q3, { cwd: s.dir });
  assert.ok(before.hits.length && before.hits.every((h) => h.type === 'text' || h.type === 'file'), 'today: text only');
  const r = nf(s, q3);
  assert.equal(r.hits[0].type, 'def');
  assert.equal(r.hits[0].name, 'parseFooBar');
  assert.equal(r.nameFallback.found, true);
  assert.equal(r.nameFallback.hadFull, true);
  const out = formatSearch(r).text;
  // the one line holding every word is a direct line match now, so the notice says that
  assert.match(out, /^lines with every word of it, then the names in it: parseFooBar\./m);
  assert.doesNotMatch(out, /found nothing/);
  const none = nf(s, 'see the planning notes about the thing');
  assert.equal(none.nameFallback, undefined, 'no name in the sentence: the text matches stand alone');
}));

test('names first: of the whole sentence only three text lines stay, the rest is counted with the way to see it', { skip }, () => withStore((s) => {
  // a shaped name (noteIndex): with only the plain word tokenizer the reply would be the short "no good match" one
  const q = 'see the planning notes about the tokenizer and noteIndex';
  const before = search(s.db, q, { cwd: s.dir });
  assert.equal(before.total, 6, 'six note files hold every word');
  const r = nf(s, q);
  assert.equal(r.hits[0].type, 'def');
  assert.equal(r.hits[0].name, 'noteIndex');
  // every note holds all the words on one line: three of them lead (the limit), then one text line of the name itself; two files stay hidden
  assert.equal(r.hits.filter((h) => h.type === 'text').length, 4);
  assert.equal(r.nameFallback.oneLine, 3);
  assert.equal(r.nameFallback.hidden, 2);
  const out = formatSearch(r).text;
  assert.match(out, /2 more matches of the whole sentence not shown; see them with --kind text/);
  assert.ok(out.length < formatSearch(before).text.length + 400, 'not longer than the text-only answer by more than the name result');
  // the way out works: --kind text gives the six lines and no name search
  const all = nf(s, q, { kind: 'text' });
  assert.equal(all.total, 6);
  assert.equal(all.nameFallback, undefined);
}));

test('names first: a definition, a file name or a quoted phrase is a direct hit and nothing changes', { skip }, () => withStore((s) => {
  const asIs = (q, o = {}) => { const a = search(s.db, q, { cwd: s.dir, ...o }); const b = nf(s, q, o); assert.ok(!a.empty, q); assert.deepEqual(b, a, q); };
  asIs('resolve Scope');
  asIs('"parseFooBar appears in prose"');
  // the same words unquoted are not direct: the names come first
  const b = nf(s, 'parseFooBar appears in prose');
  assert.equal(b.nameFallback.hadFull, true);
}));

test('names first: the options keep their meaning (--kind, --path, --lang) and one name is untouched', { skip }, () => withStore((s) => {
  const q = 'parseFooBar appears in prose';
  for (const kind of ['text', 'file', 'refs', 'def']) {
    const a = search(s.db, q, { cwd: s.dir, kind });
    const b = nf(s, q, { kind });
    if (!a.empty) assert.deepEqual(b, a, `kind ${kind}: only kind any changes`);
  }
  const p = nf(s, q, { path: 'py' });
  assert.ok(p.hits.every((h) => h.path.startsWith('py/') || h.type === 'text' || h.type === 'def'));
  assert.ok(p.hits.filter((h) => h.type === 'def').every((h) => h.path.startsWith('py/')));
  for (const one of ['parseFooBar', 'planWidget', 'resolveScope']) {
    const a = search(s.db, one, { cwd: s.dir });
    assert.deepEqual(nf(s, one), a, one);
    assert.equal(formatSearch(nf(s, one)).text, formatSearch(a).text, one);
  }
}));

// ---- the names' own text lines are cut (kind any), and an empty one-name --kind refs answer falls back to the text search ----

test('names: of the names own text lines four stay, definitions are never cut, and the notice counts the rest', { skip }, () => withStore((s) => {
  const r = nf(s, 'where is cacheKey used in the thing');
  assert.equal(r.nameFallback.found, true);
  assert.equal(r.hits.filter((h) => h.type === 'text').length, 4);
  assert.equal(r.nameFallback.cut, 5);
  const out = formatSearch(r).text;
  assert.match(out, /5 more text lines of the names not shown; one name with --kind text lists them\./);
  // a name with definitions keeps them: genericName has thirty
  const d = nf(s, 'what is genericName doing in the thing');
  assert.ok(d.hits.filter((h) => h.type === 'def').length >= 20);
  // kind text is not cut: it is what the notice sends to
  const t = nf(s, 'where is cacheKey used', { kind: 'text' });
  assert.ok(t.total >= 9);
  assert.equal(t.nameFallback?.cut, undefined);
}));

test('refs fallback: one name with no reference indexed answers from the text search and says so', { skip }, () => withStore((s) => {
  const plain = search(s.db, 'cacheKey', { cwd: s.dir, kind: 'refs' });
  assert.equal(plain.empty, true, 'today: empty');
  const r = nf(s, 'cacheKey', { kind: 'refs' });
  assert.equal(r.empty, false);
  assert.ok(r.hits.every((h) => h.type === 'text'));
  assert.equal(r.hits.length, 8, 'at most eight lines');
  assert.deepEqual(r.refsFallback, { shown: 8, total: 9 });
  const out = formatSearch(r).text.split('\n');
  assert.match(out[1], /^no reference to cacheKey is indexed; the text search of the name answered \(8 of 9 lines\):$/);
  assert.match(out[2], /^text docs\/ck\d\.md:1 /);
}));

test('refs fallback: only an empty one-name refs reply changes', { skip }, () => withStore((s) => {
  // references found: byte for byte the same
  const a = search(s.db, 'parseFooBar', { cwd: s.dir, kind: 'refs' });
  assert.equal(a.empty, false);
  const b = nf(s, 'parseFooBar', { kind: 'refs' });
  assert.equal(b.refsFallback, undefined);
  assert.equal(formatSearch(b).text, formatSearch(a).text);
  // nothing in the text either: the same empty answer
  const e = search(s.db, 'nowhereToBeFound', { cwd: s.dir, kind: 'refs' });
  const f = nf(s, 'nowhereToBeFound', { kind: 'refs' });
  assert.equal(f.refsFallback, undefined);
  assert.equal(formatSearch(f).text, formatSearch(e).text);
  // other kinds and the option off: untouched
  assert.equal(search(s.db, 'cacheKey', { cwd: s.dir, kind: 'refs', nameFallback: false }).empty, true);
  for (const kind of ['def', 'file']) {
    const x = search(s.db, 'cacheKey', { cwd: s.dir, kind });
    assert.equal(nf(s, 'cacheKey', { kind }).refsFallback, undefined);
    assert.equal(formatSearch(nf(s, 'cacheKey', { kind })).text, formatSearch(x).text, kind);
  }
}));

// ---- length limits of a sentence reply ----

test('lengths: an ambiguous name in a sentence lists three candidates with signatures of at most 70 characters, and says how many more', { skip }, () => withStore((s) => {
  const r = nf(s, 'where is wideName used in the thing');
  assert.equal(r.ambiguous.count, 5);
  assert.equal(r.ambiguous.candidates.length, 3);
  assert.ok(r.ambiguous.candidates.every((c) => c.sig.length <= 70));
  const out = formatSearch(r).text.split('\n');
  assert.ok(out.some((l) => /^ambiguous: 5 definitions of wideName \(3 shown, 2 more via the cursor\)$/.test(l)));
  assert.equal(out.filter((l) => /^ {2}wide\/w\d\.js:1 function sig: /.test(l)).length, 3);
  assert.ok(out.every((l) => l.length < 230));
  assert.match(out.at(-1), /^has_more: yes cursor=/);
  // the same name asked alone keeps five candidates and the full signature
  const one = search(s.db, 'wideName', { cwd: s.dir });
  assert.equal(one.ambiguous.candidates.length, 5);
  assert.ok(one.ambiguous.candidates[0].sig.length > 70);
}));
