// Code index search: ranking of one-name and several-word searches (0.36.21). Made-up repositories only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './helpers.mjs';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { sqliteAvailable, openCodeDb, closeDb, internName } from '../scripts/lib/code-index/db.mjs';
import { symbolFtsText, tokenString } from '../scripts/lib/code-index/tokens.mjs';
import { openSearchDb, search, formatSearch, resolveScope } from '../scripts/lib/code-index/search.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';

/**
 * A store with one view per repository. `repos` is [{ key, files: [[path, lang, source, symbols?]] }], a symbol being
 * [name, kind, startLine, endLine]. Returns the folder of the first repository (the working directory of the searches).
 */
function seed(fx, repos) {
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
  };
  let n = 0;
  const dirs = repos.map(({ key, files }) => {
    const dir = join(fx.dir, key.replace('/', '-'));
    mkdirSync(dir, { recursive: true });
    const repo = id(ins.repo.run(join(dir, '.git'), key, dir, 'main', null, '[]', now));
    const view = id(ins.view.run(repo, dir, 'main', 'main', 'h1', now));
    for (const [rel, lang, src, syms = []] of files) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, src);
      const st = statSync(abs);
      const cid = id(ins.content.run(`oid-${n++}`, lang, src.length, 'ok', 'fake', now));
      ins.vf.run(view, rel, cid, Math.floor(st.mtimeMs), st.size);
      ins.cFts.run(cid, tokenString(src));
      syms.forEach(([name, kind, s, e], ord) => {
        const sig = `${kind} ${name}`;
        const sid = id(ins.sym.run(cid, ord, null, internName(db, name), name, kind, sig, 'sh', 'bh', s, e));
        ins.symFts.run(sid, symbolFtsText(name), symbolFtsText(name), tokenString(sig));
      });
    }
    return dir;
  });
  closeDb(db);
  return { dir: dirs[0] };
}

function withStore(repos, fn) {
  const fx = makeFixture();
  try {
    const s = seed(fx, repos);
    const db = openSearchDb();
    try { return fn({ db, ...s }); } finally { closeDb(db); }
  } finally { fx.cleanup(); }
}

const find = (s, q, o = {}) => search(s.db, q, { cwd: s.dir, nameFallback: true, ...o });
const paths = (r) => r.hits.map((h) => h.path);
const NEXT_STEP = /search for one name \(function, class, file or exact string\)/;

// ---- one name ----

const NAMED = [
  ['src/quota.js', 'javascript', 'export function parseQuota(x) {\n  return x;\n}\n', [['parseQuota', 'function', 1, 3]]],
  ['lib/parse-quota.js', 'javascript', '// reads a quota\nmodule.exports = {};\n'],
  ['docs/notes.md', 'markdown', 'Call parseQuota before the limit check.\n'],
];

test('one name: a definition spelled exactly like it comes before the file that is named like it', { skip }, () => withStore([{ key: 'acme/proj', files: NAMED }], (s) => {
  const r = find(s, 'parseQuota');
  assert.equal(r.hits[0].type, 'def');
  assert.equal(r.hits[0].path, 'src/quota.js');
  assert.equal(r.hits[1].path, 'lib/parse-quota.js', 'the file named like the name is second, before the plain text hit');
  assert.ok(paths(r).indexOf('docs/notes.md') > 1);
}));

test('one name: the same reply with and without the sentence option when the exact definition is found', { skip }, () => withStore([{ key: 'acme/proj', files: NAMED }], (s) => {
  const a = search(s.db, 'parseQuota', { cwd: s.dir });
  const b = find(s, 'parseQuota');
  assert.deepEqual(b, a);
  assert.equal(formatSearch(b).text, formatSearch(a).text);
}));

const GIZMOS = [
  ['src/Gizmo.ts', 'typescript', 'export default {};\n'],
  ['src/Gizmo.test.ts', 'typescript', 'import Gizmo from "./Gizmo";\n'],
  ['src/use-a.ts', 'typescript', 'import Gizmo from "./Gizmo";\n'],
  ['src/Lonely.test.ts', 'typescript', 'it("Lonely works");\n'],
  ...[1, 2, 3, 4].map((i) => [`pkg${i}/Gizmo.ts`, 'typescript', 'export default {};\n']),
];

test('one name: files called like it come first, at most three, a test file only when no other file has the name', { skip }, () => withStore([{ key: 'acme/proj', files: GIZMOS }], (s) => {
  const r = find(s, 'Gizmo');
  const lead = paths(r).slice(0, 3);
  assert.ok(lead.every((p) => /(^|\/)Gizmo\.ts$/.test(p)), `three files called Gizmo.ts lead: ${lead}`);
  assert.ok(!paths(r).slice(0, 3).includes('src/Gizmo.test.ts'), 'Gizmo.test.ts is not among them');
  const test = paths(r).indexOf('src/Gizmo.test.ts');
  assert.ok(test === -1 || test > paths(r).indexOf('src/Gizmo.ts'), 'Gizmo.test.ts is never before Gizmo.ts');
  // a name only a test file carries still finds it
  assert.equal(paths(find(s, 'Lonely'))[0], 'src/Lonely.test.ts');
}));

test('one name: a table created in one file and altered in later ones answers with the CREATE line', { skip }, () => withStore([{
  key: 'acme/proj',
  files: [
    ['db/0001_init.sql', 'sql', 'create table orders (\n  id int\n);\n'],
    ['db/0002_more.sql', 'sql', 'alter table orders add column note text;\n'],
    ['db/0003_more.sql', 'sql', '-- orders again\nalter table orders add column kind text;\n'],
    ['docs/orders.txt', 'text', 'orders are stored in the orders table\n'],
  ],
}], (s) => {
  const r = find(s, 'orders');
  assert.equal(r.hits[0].path, 'db/0001_init.sql');
  assert.equal(r.hits[0].line, 1);
  assert.match(r.hits[0].snippet, /^create table orders/);
  assert.equal(r.ambiguous, null);
  // a qualified spelling and a name nothing creates
  assert.equal(find(s, 'public.orders').hits[0].path, 'db/0001_init.sql');
}));

test('one name: with several creating files the newest migration comes first, at most two', { skip }, () => withStore([{
  key: 'acme/proj',
  files: [1, 2, 3].map((i) => [`db/000${i}_view.sql`, 'sql', `create or replace view totals as select ${i};\n`]),
}], (s) => {
  const r = find(s, 'totals');
  assert.deepEqual(paths(r).slice(0, 2), ['db/0003_view.sql', 'db/0002_view.sql']);
}));

test('one name: a constant the parser records no definition for shows its declaring line first', { skip }, () => withStore([{
  key: 'acme/proj',
  files: [
    ...Array.from({ length: 8 }, (_, i) => [`src/use${i}.js`, 'javascript', `if (n > MAX_RETRIES) stop(); // MAX_RETRIES ${i}\nretry(MAX_RETRIES);\n`]),
    ['src/config.js', 'javascript', '// limits\nexport const MAX_RETRIES = 3;\n'],
  ],
}], (s) => {
  const r = find(s, 'MAX_RETRIES');
  assert.equal(r.hits[0].path, 'src/config.js');
  assert.equal(r.hits[0].line, 2);
  assert.match(r.hits[0].snippet, /^export const MAX_RETRIES = 3/);
}));

test('one name: a qualified name nothing matches searches its last part and says so; without the option nothing changes', { skip }, () => withStore([{
  key: 'acme/proj',
  files: [['src/spin.js', 'javascript', 'function spinUp() {}\nfunction spin() {}\n', [['spinUp', 'function', 1, 1], ['spin', 'function', 2, 2]]]],
}], (s) => {
  const r = find(s, 'Gizmo.spin');
  assert.equal(r.empty, false);
  assert.equal(r.hits[0].name, 'spin');
  assert.match(r.note, /nothing for Gizmo\.spin; searched its last part, spin/);
  assert.match(formatSearch(r).text, /searched its last part, spin/);
  assert.equal(search(s.db, 'Gizmo.spin', { cwd: s.dir }).empty, true, 'only the search command asks for this');
  assert.equal(find(s, 'Gizmo.nothing').empty, true, 'a last part that does not exist stays empty');
  assert.equal(find(s, 'Gizmo.ab').empty, true, 'a last part of two letters is not tried');
}));

test('one name: a file name that is not indexed and a version number are not qualified names; a real a.b still is', { skip }, () => withStore([{
  key: 'acme/proj',
  files: [['src/spin.js', 'javascript', 'function spinUp() {}\nfunction spin() {}\n', [['spinUp', 'function', 1, 1], ['spin', 'function', 2, 2]]],
    ['src/data.js', 'javascript', 'const mjs = 1;\nconst json = 2;\nconst x300 = 3;\n', [['mjs', 'const', 1, 1], ['json', 'const', 2, 2], ['x300', 'const', 3, 3]]]],
}], (s) => {
  assert.equal(find(s, 'settings.json').empty, true, 'a missing file name is no matches, not a search for json');
  assert.equal(find(s, 'helpers.mjs').empty, true, 'a missing .mjs file is no matches');
  assert.equal(find(s, '1.2.300').empty, true, 'a version number is no matches');
  assert.equal(find(s, 'Gizmo.spin').hits[0].name, 'spin', 'a real qualified name still falls back to its last part');
}));

test('one name: --scope repo accepts the short name when one repository has it, not when two owners have it', { skip }, () => withStore([
  { key: 'acme/gadgets', files: [['a.js', 'javascript', 'function a() {}\n']] },
  { key: 'acme/shared', files: [['b.js', 'javascript', 'function b() {}\n']] },
  { key: 'other/shared', files: [['c.js', 'javascript', 'function c() {}\n']] },
], (s) => {
  const keys = (scope) => resolveScope(s.db, scope, { cwd: s.dir }).views.map((v) => v.repo_key);
  assert.deepEqual(keys('repo:gadgets'), ['acme/gadgets']);
  assert.deepEqual(keys('repo:Gadgets'), ['acme/gadgets']);
  assert.deepEqual(keys('repo:acme/shared'), ['acme/shared'], 'the full key still works');
  assert.deepEqual(keys('repo:shared'), [], 'two owners: not accepted');
  assert.match(resolveScope(s.db, 'repo:shared', { cwd: s.dir }).note, /no indexed repo named shared/);
}));

// ---- several words ----

const SENTENCE = [
  ['src/quota.js', 'javascript', 'export function parseQuota(x) {\n  return x;\n}\n', [['parseQuota', 'function', 1, 3]]],
  ['docs/retry.md', 'markdown', 'The parseQuota retry backoff is capped at one minute.\n'],
  ['lib/quota-gate.js', 'javascript', '// gate\nmodule.exports = {};\n'],
  ['docs/gate.md', 'markdown', 'The quota-gate retry backoff is described here.\n'],
  ['docs/far.md', 'markdown', 'parseQuota is used in many places.\n\nretry later, backoff too.\n'],
];

test('several words: a line with every word comes before the name results, after a definition spelled exactly like a name', { skip }, () => withStore([{ key: 'acme/proj', files: SENTENCE }], (s) => {
  const r = find(s, 'parseQuota retry backoff');
  assert.equal(r.hits[0].type, 'def', 'the exact definition first');
  assert.equal(r.hits[0].name, 'parseQuota');
  assert.equal(r.hits[1].path, 'docs/retry.md', 'then the one line holding every word');
  assert.equal(r.hits[1].line, 1);
  assert.match(formatSearch(r).text, /^lines with every word of it, then the names in it: parseQuota\./m);
}));

test('several words: with a kebab name the line with every word comes before the file called like it', { skip }, () => withStore([{ key: 'acme/proj', files: SENTENCE }], (s) => {
  const r = find(s, 'quota-gate retry backoff');
  assert.equal(r.hits[0].path, 'docs/gate.md');
  assert.ok(paths(r).indexOf('lib/quota-gate.js') > 0, 'the file called like the name follows');
  assert.equal(r.ambiguous, null);
}));

test('several words: words spread over several lines are not a one-line match, the order stays as the name search gives it', { skip }, () => withStore([{
  key: 'acme/proj',
  files: SENTENCE.filter((f) => f[0] !== 'docs/retry.md' && f[0] !== 'docs/gate.md'),
}], (s) => {
  const r = find(s, 'parseQuota retry backoff');
  assert.equal(r.nameFallback.oneLine, undefined);
  assert.match(formatSearch(r).text, /^searched the names in it first: parseQuota\./m);
  assert.equal(r.hits[0].type, 'def');
}));

test('several words: one-line matches are at most three, no file is listed twice, and the hidden count is true', { skip }, () => withStore([{
  key: 'acme/proj',
  files: [
    ['src/quota.js', 'javascript', 'export function parseQuota(x) {}\n', [['parseQuota', 'function', 1, 1]]],
    ...Array.from({ length: 7 }, (_, i) => [`docs/n${i}.md`, 'markdown', `Note ${i}: parseQuota retry backoff here.\n`]),
  ],
}], (s) => {
  const r = find(s, 'parseQuota retry backoff');
  const text = r.hits.filter((h) => h.type === 'text');
  assert.ok(text.length <= 4, 'three lines of the whole sentence at most, plus one text line of the name itself');
  assert.equal(r.nameFallback.oneLine, 3);
  assert.equal(new Set(paths(r)).size, r.hits.length, 'no file listed twice');
  const shownNotes = paths(r).filter((p) => p.startsWith('docs/')).length;
  assert.equal(r.nameFallback.hidden, 7 - shownNotes, 'every note not shown is counted');
  assert.equal(r.ambiguous, null);
}));

test('several words: of several names, the files holding more of them come first', { skip }, () => withStore([{
  key: 'acme/proj',
  files: [
    ...Array.from({ length: 4 }, (_, i) => [`src/a${i}.js`, 'javascript', `// alphaThing ${i}\n`]),
    ...Array.from({ length: 4 }, (_, i) => [`src/b${i}.js`, 'javascript', `// betaThing ${i}\n`]),
    ['src/both.js', 'javascript', '// alphaThing and betaThing\n'],
  ],
}], (s) => {
  const r = find(s, 'what do alphaThing and betaThing share');
  assert.equal(r.hits[0].path, 'src/both.js');
}));

// ---- plain words only ----

const GATES = [
  ...Array.from({ length: 5 }, (_, i) => [`src/g${i}.js`, 'javascript', 'function gate() {}\n', [['gate', 'function', 1, 1]]]),
  ...Array.from({ length: 4 }, (_, i) => [`docs/p${i}.md`, 'markdown', `Paragraph ${i}: the gate decides whether an adult may pass and the longer the text goes on the more it wants a cut to sixty.\n`]),
];

test('plain words: one "no good match" line with the next step, and three candidates at most', { skip }, () => withStore([{ key: 'acme/proj', files: GATES }], (s) => {
  const r = find(s, 'does the gate let an adult pass');
  assert.equal(r.weak, true);
  assert.equal(r.hits.length, 3);
  assert.equal(r.total, 3);
  assert.equal(r.has_more, false);
  assert.equal(r.ambiguous, null);
  const text = formatSearch(r).text;
  assert.match(text, /^no good match: only plain words of it match \(gate\)\. Next: search for one name \(function, class, file or exact string\), or grep\. Closest:$/m);
  assert.equal((text.match(/no good match/g) || []).length, 1);
  assert.doesNotMatch(text, /sig:/, 'no signatures');
  assert.match(text, /has_more: no$/);
  for (const l of text.split('\n').filter((x) => x.startsWith('text '))) {
    const snippet = l.replace(/^text \S+:\d+ /, '');
    assert.ok(snippet.length <= 60, `snippet of ${snippet.length} characters`);
  }
}));

test('plain words: no whole-sentence match and five definitions of one word list three, with no ambiguity block', { skip }, () => withStore([{ key: 'acme/proj', files: GATES.slice(0, 5) }], (s) => {
  const r = find(s, 'does the gate let an adult pass');
  assert.equal(r.weak, true);
  assert.equal(r.hits.length, 3);
  assert.doesNotMatch(formatSearch(r).text, /ambiguous:/);
}));

test('plain words: --kind def and --kind text are not shortened', { skip }, () => withStore([{ key: 'acme/proj', files: GATES }], (s) => {
  for (const kind of ['def', 'refs', 'text', 'file']) assert.equal(find(s, 'does the gate let an adult pass', { kind }).weak, undefined, kind);
  assert.doesNotMatch(formatSearch(find(s, 'does the gate let an adult pass', { kind: 'text' })).text, /no good match/);
}));

test('plain words: the empty reply gives the same next step', { skip }, () => withStore([{ key: 'acme/proj', files: GATES }], (s) => {
  const text = formatSearch(find(s, 'where is the function doesNotExistAnywhere defined')).text;
  assert.match(text, NEXT_STEP);
  assert.match(text, /no index matches; fall back to grep/);
}));
