// Code index search: a constant behind many text hits, and a file called like an ambiguous name. Made-up repositories only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './helpers.mjs';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, statSync, existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { sqliteAvailable, openCodeDb, closeDb, internName } from '../scripts/lib/code-index/db.mjs';
import { symbolFtsText, tokenString } from '../scripts/lib/code-index/tokens.mjs';
import { openSearchDb, search, formatSearch } from '../scripts/lib/code-index/search.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const gitOk = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const skipGit = skip || (gitOk ? false : 'git not available');

/** One repository: files [[path, lang, source, symbols?]]; `unindexed` files are written to the folder but not stored. The folder is a git repository when `git`. */
function seed(fx, { files, unindexed = [], git = true }) {
  const db = openCodeDb({ attachTranscripts: true });
  const now = Date.now();
  const id = (r) => Number(r.lastInsertRowid);
  const dir = join(fx.dir, 'proj');
  mkdirSync(dir, { recursive: true });
  const repo = id(db.prepare('INSERT INTO repo(common_dir,key,main_path,main_branch,origin,stack,seen_at) VALUES(?,?,?,?,?,?,?)').run(join(dir, '.git'), 'acme/proj', dir, 'main', null, '[]', now));
  const view = id(db.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at) VALUES(?,?,?,?,?,?)').run(repo, dir, 'main', 'main', 'h1', now));
  const put = (rel, src) => { const abs = join(dir, rel); mkdirSync(join(abs, '..'), { recursive: true }); writeFileSync(abs, src); return statSync(abs); };
  let n = 0;
  for (const [rel, lang, src, syms = []] of files) {
    const st = put(rel, src);
    const cid = id(db.prepare('INSERT INTO content(oid,lang,size,parse,parser,indexed_at) VALUES(?,?,?,?,?,?)').run(`oid-${n++}`, lang, src.length, 'ok', 'fake', now));
    db.prepare('INSERT INTO view_file(view_id,path,content_id,mtime_ms,size) VALUES(?,?,?,?,?)').run(view, rel, cid, Math.floor(st.mtimeMs), st.size);
    db.prepare('INSERT INTO content_fts(rowid,idents) VALUES(?,?)').run(cid, tokenString(src));
    syms.forEach(([name, kind, s, e], ord) => {
      const sig = `${kind} ${name}`;
      const sid = id(db.prepare('INSERT INTO symbol(content_id,ord,parent_ord,name_id,qual,kind,sig,sig_hash,body_hash,start_line,end_line) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(cid, ord, null, internName(db, name), name, kind, sig, 'sh', 'bh', s, e));
      db.prepare('INSERT INTO symbol_fts(rowid,name,qual,sig) VALUES(?,?,?,?)').run(sid, symbolFtsText(name), symbolFtsText(name), tokenString(sig));
    });
  }
  for (const [rel, src] of unindexed) put(rel, src);
  closeDb(db);
  if (git) spawnSync('git', ['init', '-q', dir], { windowsHide: true });
  return { dir };
}

function withStore(spec, fn) {
  const fx = makeFixture();
  try {
    const s = seed(fx, spec);
    const db = openSearchDb();
    try { return fn({ db, fx, ...s }); } finally { closeDb(db); }
  } finally { fx.cleanup(); }
}

const find = (s, q, o = {}) => search(s.db, q, { cwd: s.dir, nameFallback: true, ...o });

// A git that only counts its calls: exit 1 is "no lines".
function fakeGit(fx) {
  const script = join(fx.dir, 'fake-git.mjs');
  const log = join(fx.dir, 'fake-git.log');
  writeFileSync(script, "import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], 'call\\n');\nprocess.exit(1);\n");
  return { git: [process.execPath, script, log], calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0) };
}

// 45 short files all holding the lower-case word, and the file that declares the constant: long path, many other words, so it ranks behind them all.
const FILLER = Array.from({ length: 45 }, (_, i) => [`src/m${i}.js`, 'javascript', `const limit = ${i};\nexport function m${i}() { return limit; }\n`]);
const OTHER_WORDS = Array.from({ length: 80 }, (_, i) => `w${i}`).join(' ');
const DECLARING = ['test/helpers/deep/quota-check.test.js', 'javascript', `// ${OTHER_WORDS}\nconst LIMIT = 3;\n`];

test('a constant behind more than 40 text hits: its declaring line comes first', { skip: skipGit }, () => withStore({ files: [...FILLER, DECLARING] }, (s) => {
  const r = find(s, 'LIMIT');
  assert.equal(r.hits[0].path, 'test/helpers/deep/quota-check.test.js');
  assert.equal(r.hits[0].line, 2);
  assert.match(r.hits[0].snippet, /const LIMIT = 3/);
  assert.match(formatSearch(r).text, /text test\/helpers\/deep\/quota-check\.test\.js:2 const LIMIT/);
}));

test('the same name in lower case in another file is not taken for the constant', { skip: skipGit }, () => withStore({
  files: [...FILLER, DECLARING, ['src/low.js', 'javascript', 'const LIMITS = 1;\nconst limit = 2;\n']],
}, (s) => {
  const r = find(s, 'LIMIT');
  assert.equal(r.hits[0].path, 'test/helpers/deep/quota-check.test.js');
  assert.notEqual(r.hits[0].path, 'src/low.js');
  // only lower case declares: nothing is moved to the front by the git grep
  const none = withStore({ files: [...FILLER, ['test/helpers/deep/lower.test.js', 'javascript', `// ${OTHER_WORDS}\nconst limit = 3;\n`]] }, (t) => find(t, 'LIMIT').hits[0].path);
  assert.ok(none !== 'test/helpers/deep/lower.test.js');
}));

test('git missing or failing: the reply is the one without the extra search', { skip }, () => withStore({ files: [...FILLER, DECLARING] }, (s) => {
  const plain = find(s, 'LIMIT', { git: ['no-such-git-binary-xyz'] });
  assert.ok(plain.hits.length > 0);
  assert.notEqual(plain.hits[0].path, 'test/helpers/deep/quota-check.test.js');
  const folder = withStore({ files: [...FILLER, DECLARING], git: false }, (t) => find(t, 'LIMIT').hits[0].path);
  assert.notEqual(folder, 'test/helpers/deep/quota-check.test.js'); // a folder that is no git repository: git fails, same reply
}));

test('no extra search when an exact definition exists, nor when 40 hits or fewer were read', { skip }, () => withStore({
  files: [...FILLER, DECLARING, ['src/def.js', 'javascript', 'export function LIMIT() {}\n', [['LIMIT', 'function', 1, 1]]]],
}, (s) => {
  const g = fakeGit(s.fx);
  const r = find(s, 'LIMIT', { git: g.git });
  assert.equal(r.hits[0].type, 'def');
  assert.equal(g.calls(), 0);
  // few hits: nothing beyond the 40 read
  const few = withStore({ files: [FILLER[0], FILLER[1], DECLARING] }, (t) => { const f = fakeGit(t.fx); find(t, 'LIMIT', { git: f.git }); return f.calls(); });
  assert.equal(few, 0);
}));

test('one git search for a constant behind many hits', { skip }, () => withStore({
  files: [...FILLER, DECLARING],
}, (s) => {
  const g = fakeGit(s.fx);
  find(s, 'LIMIT', { git: g.git });
  assert.equal(g.calls(), 1);
}));

test('a file the index does not hold, and a file outside --path, do not appear', { skip: skipGit }, () => withStore({
  files: [...FILLER, DECLARING],
  unindexed: [['src/new-file.js', 'const LIMIT = 9;\n']],
}, (s) => {
  const r = find(s, 'LIMIT');
  assert.ok(!r.hits.some((h) => h.path === 'src/new-file.js'));
  assert.equal(r.hits[0].path, 'test/helpers/deep/quota-check.test.js');
  const under = find(s, 'LIMIT', { path: 'src' });
  assert.ok(!under.hits.some((h) => h.path.startsWith('test/')));
  assert.ok(!under.hits.some((h) => h.path === 'src/new-file.js'));
}));

// ---- ambiguous name that is also a file ----

const CLIENT_FILES = [
  ['src/a.ts', 'typescript', 'export function client() {}\n', [['client', 'function', 1, 1]]],
  ['src/b.ts', 'typescript', 'export function client() {}\n', [['client', 'function', 1, 1]]],
];
const HTTP_CLIENT = ['src/http/client.ts', 'typescript', 'export class Http {}\n', [['Http', 'class', 1, 1]]];

test('ambiguous name that is also a file name: the files named like it are listed with the block, text and json', { skip }, () => withStore({ files: [...CLIENT_FILES, HTTP_CLIENT], git: false }, (s) => {
  const r = find(s, 'client');
  assert.ok(r.ambiguous);
  assert.deepEqual(r.ambiguous.files, [{ repo: 'acme/proj', path: 'src/http/client.ts' }]);
  const text = formatSearch(r).text.split('\n');
  const i = text.findIndex((l) => l.startsWith('ambiguous:'));
  assert.equal(text[i + 1].trim().startsWith('src/a.ts:1'), true);
  assert.ok(text.includes('  file src/http/client.ts'));
  assert.ok(JSON.parse(JSON.stringify(r)).ambiguous.files.some((f) => f.path === 'src/http/client.ts'));
}));

test('ambiguous name with no file of that name: the answer is the same as before', { skip }, () => withStore({ files: CLIENT_FILES, git: false }, (s) => {
  const r = find(s, 'client');
  assert.ok(r.ambiguous);
  assert.ok(!('files' in r.ambiguous));
  assert.ok(!formatSearch(r).text.split('\n').some((l) => l.startsWith('  file ')));
}));

test('ambiguous name: at most three files named like it', { skip }, () => withStore({
  files: [...CLIENT_FILES, ...['a', 'b', 'c', 'd'].map((d) => [`pkg/${d}/client.ts`, 'typescript', 'export const x = 1;\n'])], git: false,
}, (s) => {
  const r = find(s, 'client');
  assert.equal(r.ambiguous.files.length, 3);
}));

test('ambiguous name: a file named like it that declares it too, beyond the candidates shown, is listed once', { skip }, () => withStore({
  files: [...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((d) => [`src/${d}/mod.ts`, 'typescript', 'export function client() {}\n', [['client', 'function', 1, 1]]]),
    ['zz/deep/path/for/the/file/client.ts', 'typescript', 'export function client() {}\n', [['client', 'function', 1, 1]]]], git: false,
}, (s) => {
  const r = find(s, 'client');
  assert.ok(r.ambiguous);
  const where = 'zz/deep/path/for/the/file/client.ts';
  const n = r.ambiguous.candidates.filter((c) => c.path === where).length + (r.ambiguous.files || []).filter((f) => f.path === where).length;
  assert.equal(n, 1);
  assert.equal(formatSearch(r).text.split('\n').filter((l) => l.includes(where)).length, 1);
}));
