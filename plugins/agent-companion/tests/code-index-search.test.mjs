// Code index query layer (ADR 0011): symbol/refs/text/file/memory/transcript search over synthetic rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './helpers.mjs';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, statSync, readFileSync, utimesSync } from 'node:fs';
import { sqliteAvailable, openCodeDb, closeDb, internName, codeDbPath } from '../scripts/lib/code-index/db.mjs';
import { symbolsState } from '../scripts/lib/code-index/symbols-state.mjs';
import { symbolFtsText, tokenString } from '../scripts/lib/code-index/tokens.mjs';
import { compressText, ftsText } from '../scripts/lib/code-index/transcripts.mjs';
import {
  openSearchDb, search, formatSearch, outline, formatOutline, resolveScope, hitLine,
} from '../scripts/lib/code-index/search.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';

// ---- synthetic store ----

function seed(fx, opts = {}) {
  const root = fx.dir;
  const db = openCodeDb({ attachTranscripts: true });
  const now = Date.now();
  const ins = {
    repo: db.prepare('INSERT INTO repo(common_dir,key,main_path,main_branch,origin,stack,seen_at) VALUES(?,?,?,?,?,?,?)'),
    view: db.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at) VALUES(?,?,?,?,?,?)'),
    content: db.prepare('INSERT INTO content(oid,lang,size,parse,parser,indexed_at) VALUES(?,?,?,?,?,?)'),
    vf: db.prepare('INSERT INTO view_file(view_id,path,content_id,mtime_ms,size) VALUES(?,?,?,?,?)'),
    sym: db.prepare('INSERT INTO symbol(content_id,ord,parent_ord,name_id,qual,kind,sig,sig_hash,body_hash,start_line,end_line) VALUES(?,?,?,?,?,?,?,?,?,?,?)'),
    symFts: db.prepare('INSERT INTO symbol_fts(rowid,name,qual,sig) VALUES(?,?,?,?)'),
    cFts: db.prepare('INSERT INTO content_fts(rowid,idents) VALUES(?,?)'),
    xref: db.prepare('INSERT INTO xref(content_id,line,name_id,kind,in_ord) VALUES(?,?,?,?,?)'),
    anchor: db.prepare('INSERT INTO anchor(memory,idx,origin,repo_key,path,symbol,kind,status,resolved_path) VALUES(?,?,?,?,?,?,?,?,?)'),
  };
  const id = (r) => Number(r.lastInsertRowid);
  const mk = (key, name, stack, branch) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const repo = id(ins.repo.run(join(dir, '.git'), key, dir, 'main', null, JSON.stringify(stack), now));
    const view = id(ins.view.run(repo, dir, 'main', branch, 'h1', now));
    return { repo, view, dir, key };
  };
  const A = mk('org/alpha', 'alpha', ['python'], 'main');
  const B = mk('org/beta', 'beta', ['node'], 'main');
  // alpha worktree
  const wtDir = join(root, 'alpha-wt');
  mkdirSync(wtDir, { recursive: true });
  const wtView = id(ins.view.run(A.repo, wtDir, 'worktree', 'feat-x', 'h2', now));

  const files = {};
  const content = (oid, lang, text) => id(ins.content.run(oid, lang, text.length, 'ok', 'fake', now));
  const place = (v, dir, rel, cid, text) => {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
    const st = statSync(abs);
    ins.vf.run(v, rel, cid, Math.floor(st.mtimeMs), st.size);
    return abs;
  };
  const symbol = (cid, ord, parent, name, qual, kind, sig, s, e) => {
    const sid = id(ins.sym.run(cid, ord, parent, internName(db, name), qual, kind, sig, 'sh', 'bh', s, e));
    ins.symFts.run(sid, symbolFtsText(name), symbolFtsText(qual), tokenString(sig || ''));
    return sid;
  };

  // alpha: users.py (class UserService, method getUser, function parse_user_name)
  const usersSrc = 'class UserService:\n    def getUser(self, uid):\n        return load_record(uid)\n\ndef parse_user_name(raw):\n    return raw.strip()\n';
  const c1 = content('oid-users', 'python', usersSrc);
  files.users = place(A.view, A.dir, 'src/users.py', c1, usersSrc);
  place(wtView, wtDir, 'src/users.py', c1, usersSrc); // identical blob in the worktree
  symbol(c1, 0, null, 'UserService', 'UserService', 'class', 'class UserService', 1, 6);
  symbol(c1, 1, 0, 'getUser', 'UserService.getUser', 'method', 'def getUser(self, uid)', 2, 3);
  symbol(c1, 2, null, 'parse_user_name', 'parse_user_name', 'function', 'def parse_user_name(raw)', 5, 6);
  ins.cFts.run(c1, tokenString(usersSrc));
  ins.xref.run(c1, 3, internName(db, 'load_record'), 'call', 1);

  // alpha: caller file (refs to getUser) and a notes file
  const callSrc = 'from users import UserService\nsvc = UserService()\nsvc.getUser(7)\n';
  const c2 = content('oid-call', 'python', callSrc);
  place(A.view, A.dir, 'src/app.py', c2, callSrc);
  ins.cFts.run(c2, tokenString(callSrc));
  symbol(c2, 0, null, 'main_entry', 'main_entry', 'function', 'def main_entry()', 1, 3);
  ins.xref.run(c2, 3, internName(db, 'getUser'), 'call', 0);
  ins.xref.run(c2, 1, internName(db, 'UserService'), 'import', null);

  // alpha: diverged file in the worktree only
  const wtSrc = 'def getUser(uid):\n    return None\n';
  const c3 = content('oid-wt', 'python', wtSrc);
  place(wtView, wtDir, 'src/legacy.py', c3, wtSrc);
  symbol(c3, 0, null, 'getUser', 'getUser', 'function', 'def getUser(uid)', 1, 2);
  ins.cFts.run(c3, tokenString(wtSrc));

  // beta: user.js defines getUser too (cross-repo ambiguity), plus a README
  const jsSrc = 'export function getUser(id) {\n  return db.find(id);\n}\n';
  const c4 = content('oid-beta', 'javascript', jsSrc);
  place(B.view, B.dir, 'lib/user.js', c4, jsSrc);
  symbol(c4, 0, null, 'getUser', 'getUser', 'function', 'function getUser(id)', 1, 3);
  ins.cFts.run(c4, tokenString(jsSrc));
  const md = '# Beta\nSetup the database connection pool here.\n';
  const c5 = content('oid-readme', 'markdown', md);
  place(B.view, B.dir, 'docs/README.md', c5, md);
  ins.cFts.run(c5, tokenString(md));

  // anchors
  ins.anchor.run('mem-a.md', 0, 'frontmatter', 'org/alpha', 'src/users.py', 'UserService.getUser', 'method', 'fresh', null);
  ins.anchor.run('mem-b.md', 0, 'frontmatter', 'org/alpha', 'src/users.py', null, 'file', 'path-only', null);
  ins.anchor.run('mem-c.md', 0, 'frontmatter', 'org/beta', 'lib/user.js', 'getUser', 'function', 'stale', null);

  // transcripts (attached as tr)
  const sess = db.prepare('INSERT INTO tr.session(session_id,kind,repo_key,branch,pr,source,started_at) VALUES(?,?,?,?,?,?,?)');
  const ent = db.prepare('INSERT INTO tr.entry(session_id,uuid,ts,role,chars,text_z) VALUES(?,?,?,?,?,?)');
  const entFts = db.prepare('INSERT INTO tr.entry_fts(rowid,text) VALUES(?,?)');
  sess.run('aaaaaaaa-0001', 'main', 'org/alpha', 'feat-x', 12, 'a.jsonl', Date.parse('2026-02-01T00:00:00Z'));
  sess.run('bbbbbbbb-0002', 'main', 'org/beta', 'main', null, 'b.jsonl', Date.parse('2026-02-02T00:00:00Z'));
  const addEntry = (s, u, ts, role, text) => entFts.run(id(ent.run(s, u, ts, role, text.length, compressText(text))), text + ' ' + ftsText(text));
  addEntry('aaaaaaaa-0001', 'u1', Date.parse('2026-02-01T10:00:00Z'), 'user', 'please fix the retry backoff in the sync worker');
  addEntry('aaaaaaaa-0001', 'u2', Date.parse('2026-02-01T10:05:00Z'), 'assistant', 'the retry backoff now doubles up to a cap');
  addEntry('bbbbbbbb-0002', 'u3', Date.parse('2026-02-02T09:00:00Z'), 'user', 'retry backoff question for the beta service');

  if (opts.big) {
    // src/big.py: a 300-line function, ten 3000-character lines, two methods named run, two long functions named twin
    const rows = [];
    rows.push('def long_one():');
    for (let n = 2; n <= 300; n++) rows.push('    x = ' + n);
    for (let n = 301; n <= 310; n++) rows.push('    # ' + 'w'.repeat(3000));
    rows.push('class P:', '    def run(self): pass', 'class Q:', '    def run(self): pass');
    rows.push('def twin():');
    for (let n = 316; n <= 464; n++) rows.push('    t = ' + n);
    rows.push('class Holder:');
    rows.push('    def twin(self):');
    for (let n = 467; n <= 614; n++) rows.push('        u = ' + n);
    const bigSrc = rows.join('\n') + '\n';
    const cb = content('oid-big', 'python', bigSrc);
    files.big = place(A.view, A.dir, 'src/big.py', cb, bigSrc);
    symbol(cb, 0, null, 'long_one', 'long_one', 'function', 'def long_one()', 1, 300);
    symbol(cb, 1, null, 'wide', 'wide', 'function', 'def wide()', 301, 310);
    symbol(cb, 2, null, 'P', 'P', 'class', 'class P', 311, 312);
    symbol(cb, 3, 2, 'run', 'P.run', 'method', 'def run(self)', 312, 312);
    symbol(cb, 4, null, 'Q', 'Q', 'class', 'class Q', 313, 314);
    symbol(cb, 5, 4, 'run', 'Q.run', 'method', 'def run(self)', 314, 314);
    symbol(cb, 6, null, 'twin', 'twin', 'function', 'def twin()', 315, 464);
    symbol(cb, 7, null, 'Holder', 'Holder', 'class', 'class Holder', 465, 614);
    symbol(cb, 8, 7, 'twin', 'Holder.twin', 'method', 'def twin(self)', 466, 614);
    ins.cFts.run(cb, tokenString('long_one wide twin'));
  }
  closeDb(db);
  return { root, A, B, wtDir, files };
}

function withStore(fn, opts = {}) {
  const fx = makeFixture();
  try {
    const s = seed(fx, opts);
    const db = openSearchDb();
    try { return fn({ db, fx, ...s }); } finally { closeDb(db); }
  } finally { fx.cleanup(); }
}

const here = (s) => ({ cwd: join(s.A.dir, 'src') });

// ---- definitions ----

test('def: exact name ranks first and carries path, lines, kind, sig', { skip }, () => withStore((s) => {
  const r = search(s.db, 'UserService', { kind: 'def', ...here(s) });
  assert.equal(r.ok, true);
  const top = r.hits[0];
  assert.equal(top.type, 'def');
  assert.equal(top.qual, 'UserService');
  assert.equal(top.kind, 'class');
  assert.equal(top.path, 'src/users.py');
  assert.deepEqual([top.start, top.end], [1, 6]);
  assert.equal(top.repo, 'org/alpha');
  assert.match(r.header, /^index: org\/alpha@main fresh$/);
  // the method UserService.getUser also matches the token userservice (qual) but ranks after the class
  assert.ok(r.hits.every((h, i) => i === 0 || h.tier >= r.hits[0].tier));
}));

test('def: identifier forms match across snake, camel and parts', { skip }, () => withStore((s) => {
  for (const q of ['parse_user_name', 'parseUserName', 'parse user name']) {
    const r = search(s.db, q, { kind: 'def', ...here(s) });
    assert.equal(r.hits[0]?.qual, 'parse_user_name', q);
  }
  const prefix = search(s.db, 'parse_us', { kind: 'def', ...here(s) });
  assert.equal(prefix.hits[0]?.qual, 'parse_user_name');
  assert.ok(prefix.hits[0].tier > 1);
}));

test('def: identical blob in a worktree collapses to one hit with an also-in count', { skip }, () => withStore((s) => {
  const r = search(s.db, 'parse_user_name', { kind: 'def', scope: 'repo:org/alpha', ...here(s) });
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].alsoIn, 1);
  assert.match(hitLine(r.hits[0]), /\[also in 1 worktree\]/);
  // from inside the worktree, that view is shown
  const w = search(s.db, 'parse_user_name', { kind: 'def', cwd: s.wtDir });
  assert.equal(w.hits[0].view, s.wtDir);
  assert.equal(w.hits[0].branch, 'feat-x');
}));

test('def: lessons count comes from anchors on the file', { skip }, () => withStore((s) => {
  const r = search(s.db, 'parse_user_name', { kind: 'def', ...here(s) });
  assert.equal(r.hits[0].lessons, 2); // two memories anchor src/users.py
  assert.match(hitLine(r.hits[0]), /\[lessons: 2\]/);
  const off = search(s.db, 'parse_user_name', { kind: 'def', lessons: false, ...here(s) });
  assert.equal(off.hits[0].lessons, undefined);
}));

test('def: equal matches in two repos are ambiguous, never picked', { skip }, () => withStore((s) => {
  const r = search(s.db, 'getUser', { kind: 'def', scope: 'all', ...here(s) });
  assert.ok(r.ambiguous);
  assert.equal(r.ambiguous.name, 'getUser');
  assert.ok(r.ambiguous.count >= 2);
  assert.ok(r.ambiguous.candidates.length <= 5);
  const repos = new Set(r.ambiguous.candidates.map((c) => c.repo));
  assert.ok(repos.has('org/alpha') && repos.has('org/beta'));
  const text = formatSearch(r).text;
  assert.match(text, /ambiguous: \d+ definitions of getUser/);
  // inside one repo and view the method is unique at that tier
  const one = search(s.db, 'UserService.getUser', { kind: 'def', ...here(s) });
  assert.equal(one.ambiguous, null);
  assert.equal(one.hits[0].qual, 'UserService.getUser');
}));

test('ambiguous: a list cut at five says so and the cursor gives the rest', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = manyDefs(fx, 11, 'dupHandler');
    const db = openSearchDb();
    try {
      const r = search(db, 'dupHandler', { kind: 'def', cwd: dir });
      assert.equal(r.ambiguous.count, 11);
      assert.equal(r.ambiguous.candidates.length, 5);
      const f = formatSearch(r);
      assert.match(f.text, /ambiguous: 11 definitions of dupHandler \(5 shown\)/);
      assert.equal(f.has_more, true);
      assert.match(f.text.split('\n').at(-1), /^has_more: yes cursor=\S+$/);
      assert.ok(f.cursor);
      // the cursor lists the six not shown, none of the five again
      const rest = search(db, 'dupHandler', { kind: 'def', cwd: dir, cursor: f.cursor });
      assert.equal(rest.ok, true);
      assert.equal(rest.offset, 5);
      assert.equal(rest.hits.length, 6);
      const shown = new Set(r.ambiguous.candidates.map((c) => c.path));
      assert.ok(rest.hits.every((h) => !shown.has(h.path)), 'no candidate repeated');
      assert.equal(formatSearch(rest).text.split('\n').at(-1), 'has_more: no');
      // the default answer stays short: five candidate lines, one header, one tail
      assert.ok(f.text.length < 700, 'default answer stays short: ' + f.text.length);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('ambiguous: three definitions and nothing else end with has_more: no', { skip }, () => withStore((s) => {
  const t = formatSearch(search(s.db, 'getUser', { kind: 'def', scope: 'all', ...here(s) })).text;
  assert.doesNotMatch(t, /shown\)/);
}));

// ---- scope ----

test('scope here is the current view; outside any view it widens to all with a note', { skip }, () => withStore((s) => {
  const r = search(s.db, 'getUser', { kind: 'def', ...here(s) });
  assert.ok(r.hits.length >= 1 && r.hits.every((h) => h.repo === 'org/alpha'));
  assert.ok(!r.hits.some((h) => h.path === 'src/legacy.py')); // worktree-only file is not in the main view
  const out = search(s.db, 'getUser', { kind: 'def', cwd: join(s.root, 'nowhere') });
  assert.match(out.note, /not inside an indexed view/);
  assert.ok(out.hits.some((h) => h.repo === 'org/beta'));
}));

test('scope repo:, stack: and all', { skip }, () => withStore((s) => {
  const repo = search(s.db, 'getUser', { kind: 'def', scope: 'repo:org/beta', ...here(s) });
  assert.ok(repo.hits.length && repo.hits.every((h) => h.repo === 'org/beta'));
  const stack = search(s.db, 'getUser', { kind: 'def', scope: 'stack:node', ...here(s) });
  assert.ok(stack.hits.some((h) => h.repo === 'org/beta'));
  const python = search(s.db, 'getUser', { kind: 'def', scope: 'stack:python', cwd: join(s.root, 'nowhere') });
  assert.ok(python.hits.length && python.hits.every((h) => h.repo === 'org/alpha'));
  const all = search(s.db, 'getUser', { kind: 'def', scope: 'all', ...here(s) });
  assert.ok(new Set(all.hits.map((h) => h.repo)).size === 2);
  assert.match(all.header, /^index: 2 repos/);
  const none = resolveScope(s.db, 'repo:org/missing', here(s));
  assert.equal(none.views.length, 0);
  assert.match(none.note, /no indexed repo/);
}));

test('repo scope adds the current worktree view of that repo', { skip }, () => withStore((s) => {
  const r = search(s.db, 'getUser', { kind: 'def', scope: 'repo:org/alpha', cwd: s.wtDir });
  assert.ok(r.hits.some((h) => h.path === 'src/legacy.py' && h.branch === 'feat-x'));
}));

test('path prefix and language filters', { skip }, () => withStore((s) => {
  const p = search(s.db, 'getUser', { kind: 'def', scope: 'all', path: 'lib/', ...here(s) });
  assert.ok(p.hits.length && p.hits.every((h) => h.path.startsWith('lib/')));
  const abs = search(s.db, 'parse_user_name', { kind: 'def', path: join(s.A.dir, 'src'), ...here(s) });
  assert.equal(abs.hits.length, 1);
  const l = search(s.db, 'getUser', { kind: 'def', scope: 'all', lang: 'javascript', ...here(s) });
  assert.ok(l.hits.length && l.hits.every((h) => h.repo === 'org/beta'));
}));

test('current repo ranks before other repos at the same tier', { skip }, () => withStore((s) => {
  const r = search(s.db, 'getUser', { kind: 'def', scope: 'all', cwd: join(s.B.dir, 'lib') });
  assert.equal(r.hits[0].repo, 'org/beta');
}));

// ---- refs ----

test('refs: grouped per file, labelled unresolved, with the enclosing symbol', { skip }, () => withStore((s) => {
  const r = search(s.db, 'getUser', { kind: 'refs', ...here(s) });
  assert.equal(r.hits.length, 1);
  const h = r.hits[0];
  assert.equal(h.type, 'refs');
  assert.equal(h.resolved, false);
  assert.equal(h.path, 'src/app.py');
  assert.deepEqual(h.lines, [{ line: 3, kind: 'call', in: 'main_entry' }]);
  assert.match(hitLine(h), /unresolved name matches/);
  const none = search(s.db, 'nobodyCalls', { kind: 'refs', ...here(s) });
  assert.equal(none.empty, true);
}));

// ---- text ----

test('text: every word must be present; snippet read from the unchanged working file', { skip }, () => withStore((s) => {
  const r = search(s.db, 'load record', { kind: 'text', ...here(s) });
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].path, 'src/users.py');
  assert.equal(r.hits[0].line, 3);
  assert.match(r.hits[0].snippet, /load_record/);
  const miss = search(s.db, 'load record zebra', { kind: 'text', ...here(s) });
  assert.equal(miss.empty, true);
}));

test('text: a file edited since indexing gets no snippet', { skip }, () => withStore((s) => {
  writeFileSync(s.files.users, readFileSync(s.files.users, 'utf8') + '# edited\n');
  const r = search(s.db, 'load record', { kind: 'text', ...here(s) });
  assert.equal(r.hits[0].snippet, null);
  assert.equal(r.hits[0].line, null);
  const quiet = search(s.db, 'load record', { kind: 'text', snippets: false, ...here(s) });
  assert.equal(quiet.hits[0].snippet, null);
}));

test('text: mtime mismatch alone also drops the snippet', { skip }, () => withStore((s) => {
  const t = new Date(Date.now() - 3600_000);
  utimesSync(s.files.users, t, t);
  const r = search(s.db, 'load record', { kind: 'text', ...here(s) });
  assert.equal(r.hits[0].snippet, null);
}));

// ---- file / memory / any ----

test('file: basename match ranks before path-only match', { skip }, () => withStore((s) => {
  const r = search(s.db, 'users.py', { kind: 'file', scope: 'all', ...here(s) });
  assert.equal(r.hits[0].path, 'src/users.py');
  assert.equal(r.hits[0].type, 'file');
  const dir = search(s.db, 'src', { kind: 'file', ...here(s) });
  assert.ok(dir.hits.length >= 2);
}));

test('memory: anchors by path or symbol with status', { skip }, () => withStore((s) => {
  const r = search(s.db, 'users.py', { kind: 'memory', ...here(s) });
  assert.deepEqual(r.hits.map((h) => h.memory).sort(), ['mem-a.md', 'mem-b.md']);
  assert.equal(r.hits.find((h) => h.memory === 'mem-a.md').status, 'fresh');
  const sym = search(s.db, 'getUser', { kind: 'memory', scope: 'all', ...here(s) });
  assert.ok(sym.hits.some((h) => h.memory === 'mem-c.md' && h.status === 'stale'));
}));

test('any: definitions first, no duplicate files, transcripts excluded', { skip }, () => withStore((s) => {
  const r = search(s.db, 'parse_user_name', { ...here(s) });
  assert.equal(r.hits[0].type, 'def');
  const files = r.hits.filter((h) => h.type !== 'memory').map((h) => h.repo + h.path);
  assert.equal(new Set(files).size, files.length);
  assert.ok(!r.hits.some((h) => h.type === 'transcript'));
}));

test('empty result names the grep fallback', { skip }, () => withStore((s) => {
  const r = search(s.db, 'zzzNoSuchThing', { ...here(s) });
  assert.equal(r.empty, true);
  assert.match(r.fallback, /grep -rn "zzzNoSuchThing"/);
  const f = formatSearch(r);
  assert.match(f.text, /no matches\. no index matches; fall back to grep/);
  assert.match(f.text, /has_more: no$/);
}));

// ---- transcripts ----

test('transcript: results carry date, role, session, branch and PR; ranked and snippeted', { skip }, () => withStore((s) => {
  const r = search(s.db, 'retry backoff', { kind: 'transcript', scope: 'all', ...here(s) });
  assert.equal(r.hits.length, 3);
  const h = r.hits.find((x) => x.session === 'aaaaaaaa-0001' && x.role === 'user');
  assert.equal(h.date, '2026-02-01');
  assert.equal(h.sessionShort, 'aaaaaaaa');
  assert.equal(h.branch, 'feat-x');
  assert.equal(h.pr, 12);
  assert.match(h.snippet, /retry backoff/);
  assert.match(hitLine(h), /^2026-02-01 user aaaaaaaa feat-x PR#12: /);
}));

test('transcript: narrower scopes keep only that repo\'s sessions', { skip }, () => withStore((s) => {
  const r = search(s.db, 'retry backoff', { kind: 'transcript', ...here(s) });
  assert.equal(r.hits.length, 2);
  assert.ok(r.hits.every((h) => h.repo === 'org/alpha'));
  const b = search(s.db, 'retry backoff', { kind: 'transcript', scope: 'repo:org/beta', ...here(s) });
  assert.deepEqual(b.hits.map((h) => h.session), ['bbbbbbbb-0002']);
}));

test('transcript: identifier-split words find camel-cased text', { skip }, () => {
  const fx = makeFixture();
  try {
    const s = seed(fx);
    const w = openCodeDb({ attachTranscripts: true });
    const e = w.prepare('INSERT INTO tr.entry(session_id,uuid,ts,role,chars,text_z) VALUES(?,?,?,?,?,?)');
    const text = 'rename getUserName everywhere';
    const eid = Number(e.run('aaaaaaaa-0001', 'u9', Date.parse('2026-02-03T00:00:00Z'), 'user', text.length, compressText(text)).lastInsertRowid);
    w.prepare('INSERT INTO tr.entry_fts(rowid,text) VALUES(?,?)').run(eid, text + ' ' + ftsText(text));
    closeDb(w);
    const db = openSearchDb();
    try {
      const r = search(db, 'getusername', { kind: 'transcript', scope: 'all', cwd: s.A.dir });
      assert.equal(r.hits.length, 1);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('transcript: a v1 (pre-redaction) transcripts store is never searched read-only; code search still works', { skip }, async () => {
  const fx = makeFixture();
  try {
    const s = seed(fx);
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(join(fx.stateDir, 'state', 'code-index', 'transcripts.db'));
    raw.exec("UPDATE meta SET value='1' WHERE key='schema'; ALTER TABLE session DROP COLUMN source_head"); // the rows are still there: a store written before redaction
    assert.ok(raw.prepare('SELECT COUNT(*) n FROM entry').get().n > 0);
    raw.close();
    const db = openSearchDb(); // read-only, asks for transcripts
    try {
      assert.ok(!db.prepare('PRAGMA database_list').all().some((r) => r.name === 'tr'), 'the v1 transcripts store is not attached');
      const t = search(db, 'retry backoff', { kind: 'transcript', scope: 'all', cwd: s.A.dir });
      assert.equal(t.transcriptsUnavailable, true);
      assert.equal(t.hits.length, 0);
      assert.match(formatSearch(t).text, /transcript store needs upgrading/);
      assert.doesNotMatch(formatSearch(t).text, /not built/);
      const c = search(db, 'UserService', { kind: 'def', scope: 'all', cwd: s.A.dir });
      assert.ok(c.hits.length > 0, 'code hits still work');
    } finally { closeDb(db); }
    // a writer open migrates it (and empties it); the next read-only open attaches it again
    closeDb(openCodeDb({ attachTranscripts: true }));
    const db2 = openSearchDb();
    try { assert.ok(db2.prepare('PRAGMA database_list').all().some((r) => r.name === 'tr')); } finally { closeDb(db2); }
  } finally { fx.cleanup(); }
});

test('transcript: store missing -> opens without it and reports so', { skip }, () => {
  const fx = makeFixture();
  try {
    const s = seed(fx);
    const db = openSearchDb({ transcripts: false });
    try {
      const r = search(db, 'retry', { kind: 'transcript', scope: 'all', cwd: s.A.dir });
      assert.equal(r.transcriptsUnavailable, true);
      assert.equal(r.empty, true);
      assert.match(formatSearch(r).text, /transcript store not built/);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

// ---- limits, cursor, budget ----

function manyDefs(fx, n, same) {
  const w = openCodeDb();
  const rid = Number(w.prepare('INSERT INTO repo(common_dir,key,main_path,main_branch,stack,seen_at) VALUES(?,?,?,?,?,?)').run(join(fx.dir, 'big', '.git'), 'org/big', join(fx.dir, 'big'), 'main', '[]', 1).lastInsertRowid);
  const vid = Number(w.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at) VALUES(?,?,?,?,?,?)').run(rid, join(fx.dir, 'big'), 'main', 'main', 'h', 1).lastInsertRowid);
  for (let i = 0; i < n; i++) {
    const cid = Number(w.prepare('INSERT INTO content(oid,lang,size,parse,indexed_at) VALUES(?,?,?,?,?)').run('big-' + i, 'python', 10, 'ok', 1).lastInsertRowid);
    w.prepare('INSERT INTO view_file(view_id,path,content_id) VALUES(?,?,?)').run(vid, `pkg/m${i}.py`, cid);
    const name = same || `handleEvent${i}`;
    const sid = Number(w.prepare('INSERT INTO symbol(content_id,ord,name_id,qual,kind,sig,sig_hash,body_hash,start_line,end_line) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(cid, 0, internName(w, name), name, 'function', `def ${name}(event, context, options)`, 's', 'b', 1, 5).lastInsertRowid);
    w.prepare('INSERT INTO symbol_fts(rowid,name,qual,sig) VALUES(?,?,?,?)').run(sid, symbolFtsText(name), symbolFtsText(name), '');
  }
  closeDb(w);
  return join(fx.dir, 'big');
}

test('limit pages with a stateless cursor; a foreign cursor is refused', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = manyDefs(fx, 25);
    const db = openSearchDb();
    try {
      const p1 = search(db, 'handleEvent', { kind: 'def', cwd: dir, limit: 10 });
      assert.equal(p1.hits.length, 10);
      assert.equal(p1.has_more, true);
      assert.equal(p1.total, 25);
      const p2 = search(db, 'handleEvent', { kind: 'def', cwd: dir, limit: 10, cursor: p1.cursor });
      assert.equal(p2.offset, 10);
      const p3 = search(db, 'handleEvent', { kind: 'def', cwd: dir, limit: 10, cursor: p2.cursor });
      assert.equal(p3.hits.length, 5);
      assert.equal(p3.has_more, false);
      assert.equal(p3.cursor, null);
      const seen = new Set([...p1.hits, ...p2.hits, ...p3.hits].map((h) => h.path));
      assert.equal(seen.size, 25);
      const bad = search(db, 'handleEvents', { kind: 'def', cwd: dir, cursor: p1.cursor });
      assert.equal(bad.ok, false);
      assert.match(bad.error, /cursor/);
      assert.equal(search(db, 'x', { kind: 'bogus' }).ok, false);
      assert.equal(search(db, '  ').ok, false);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('limit is clamped and the total is capped', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = manyDefs(fx, 30);
    const db = openSearchDb();
    try {
      assert.equal(search(db, 'handleEvent', { kind: 'def', cwd: dir, limit: 100000 }).limit, 100);
      assert.equal(search(db, 'handleEvent', { kind: 'def', cwd: dir, limit: 0 }).limit, 20);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('budget cuts at a line, always shows one hit, and hands back a cursor to the rest', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = manyDefs(fx, 25);
    const db = openSearchDb();
    try {
      const r = search(db, 'handleEvent', { kind: 'def', cwd: dir, limit: 25 });
      const f = formatSearch(r, { budgetTokens: 200 }); // 480 chars
      assert.ok(f.shown >= 1 && f.shown < 25);
      assert.ok(f.text.length < 480 + 200);
      assert.equal(f.has_more, true);
      assert.match(f.text.split('\n').at(-1), /^has_more: yes cursor=\S+$/);
      const next = search(db, 'handleEvent', { kind: 'def', cwd: dir, limit: 25, cursor: f.cursor });
      assert.equal(next.offset, f.shown);
      assert.equal(next.hits[0].path, r.hits[f.shown].path);
      const tiny = formatSearch(r, { budgetTokens: 1 });
      assert.ok(tiny.shown >= 1);
      const wide = formatSearch(r, { budgetTokens: 100000 });
      assert.equal(wide.shown, 25);
      assert.equal(wide.text.split('\n').at(-1), 'has_more: no');
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('format: header first, one line per hit, has_more last', { skip }, () => withStore((s) => {
  const r = search(s.db, 'parse_user_name', { kind: 'def', ...here(s) });
  const lines = formatSearch(r).text.split('\n');
  assert.equal(lines[0], r.header);
  assert.match(lines[1], /^def parse_user_name function src\/users\.py:5-6 sig: def parse_user_name\(raw\)/);
  assert.equal(lines.at(-1), 'has_more: no');
}));

// ---- outline ----

test('outline lists a file\'s symbols with nesting and filters by symbol', { skip }, () => withStore((s) => {
  const o = outline(s.db, join(s.A.dir, 'src', 'users.py'), { cwd: here(s).cwd });
  assert.equal(o.ok, true);
  assert.deepEqual(o.symbols.map((x) => [x.name, x.depth]), [['UserService', 0], ['getUser', 1], ['parse_user_name', 0]]);
  const one = outline(s.db, 'src/users.py', { cwd: here(s).cwd, symbol: 'getUser' });
  assert.deepEqual(one.symbols.map((x) => x.qual), ['UserService.getUser']);
  assert.match(formatOutline(o), /class UserService 1-6/);
  assert.equal(outline(s.db, 'src/none.py', { cwd: here(s).cwd }).ok, false);
  assert.equal(outline(s.db, 'src/users.py', { cwd: join(s.root, 'nowhere') }).ok, false);
}));

// ---- outline --symbol prints the source ----

test('outline --symbol prints the match header, then its source lines', { skip }, () => withStore((s) => {
  const o = outline(s.db, 'src/users.py', { cwd: here(s).cwd, symbol: 'getUser' });
  assert.equal(o.symbols[0].source, '    def getUser(self, uid):\n        return load_record(uid)');
  assert.equal(o.symbols[0].clipped, false);
  const lines = formatOutline(o).split('\n');
  const at = lines.findIndex((l) => /^  method getUser 2-3/.test(l));
  assert.ok(at > 0);
  assert.deepEqual(lines.slice(at + 1), ['    def getUser(self, uid):', '        return load_record(uid)']);
}));

test('outline without --symbol is unchanged: no source, no extra fields', { skip }, () => withStore((s) => {
  const o = outline(s.db, 'src/users.py', { cwd: here(s).cwd });
  assert.ok(o.symbols.every((x) => !('source' in x) && !('clipped' in x)));
  assert.deepEqual(formatOutline(o).split('\n').slice(1), ['src/users.py', 'class UserService 1-6 sig: class UserService', '  method getUser 2-3 sig: def getUser(self, uid)', 'function parse_user_name 5-6 sig: def parse_user_name(raw)']);
  assert.ok(!('stale' in o) && !('nearest' in o));
}));

test('outline --symbol cuts at 200 lines and says how to read the rest', { skip }, () => withStore((s) => {
  const o = outline(s.db, 'src/big.py', { cwd: here(s).cwd, symbol: 'long_one' });
  assert.equal(o.symbols[0].source.split('\n').length, 200);
  assert.equal(o.symbols[0].clipped, true);
  const t = formatOutline(o);
  assert.match(t, /\[cut: lines 1-200 of 1-300 shown \(limit 200 lines, 16 KB per call\); rest: Read src\/big\.py offset=201 limit=100\]/);
  assert.ok(t.includes('    x = 200\n[cut') && !t.includes('x = 201'));
}, { big: true }));

test('outline --symbol cuts at 16 KB and names the lines shown', { skip }, () => withStore((s) => {
  const o = outline(s.db, 'src/big.py', { cwd: here(s).cwd, symbol: 'wide' });
  const m = o.symbols[0];
  assert.equal(m.clipped, true);
  assert.ok(Buffer.byteLength(m.source, 'utf8') <= 16 * 1024);
  assert.equal(m.shownTo, 300 + m.source.split('\n').length);
  assert.match(formatOutline(o), new RegExp('\\[cut: lines 301-' + m.shownTo + ' of 301-310 shown .*Read src/big\\.py offset=' + (m.shownTo + 1) + ' limit=' + (310 - m.shownTo) + '\\]'));
}, { big: true }));

test('outline --symbol with several matches prints each until the shared cap', { skip }, () => withStore((s) => {
  const two = outline(s.db, 'src/big.py', { cwd: here(s).cwd, symbol: 'run' });
  assert.deepEqual(two.symbols.map((x) => [x.qual, x.source, x.clipped]), [['P.run', '    def run(self): pass', false], ['Q.run', '    def run(self): pass', false]]);
  const twin = outline(s.db, 'src/big.py', { cwd: here(s).cwd, symbol: 'twin' });
  assert.equal(twin.symbols.length, 2);
  assert.equal(twin.symbols[0].source.split('\n').length, 150);
  assert.equal(twin.symbols[0].clipped, false);
  assert.equal(twin.symbols[1].source.split('\n').length, 50);
  assert.equal(twin.symbols[1].clipped, true);
  assert.match(formatOutline(twin), /\[cut: lines 466-515 of 466-614 shown .*offset=516 limit=99\]/);
}, { big: true }));

test('outline --symbol prints no source for a file changed since it was indexed', { skip }, () => withStore((s) => {
  writeFileSync(join(s.A.dir, 'src', 'users.py'), 'class UserService:\n    def getUser(self, uid):\n        return other(uid)\n\ndef parse_user_name(raw):\n    return raw.strip()\n# edited\n');
  const o = outline(s.db, 'src/users.py', { cwd: here(s).cwd, symbol: 'getUser' });
  assert.equal(o.stale, true);
  assert.equal(o.symbols[0].source, null);
  const t = formatOutline(o);
  assert.ok(!t.includes('return other'));
  assert.match(t, /source not shown: src\/users\.py changed since it was indexed, so the index is stale for this file\..*Read src\/users\.py offset=2 limit=2/);
}));

test('outline --symbol with no match says so and lists the nearest names', { skip }, () => withStore((s) => {
  const o = outline(s.db, 'src/users.py', { cwd: here(s).cwd, symbol: 'parse_user' });
  assert.equal(o.symbols.length, 0);
  assert.deepEqual(o.nearest, ['parse_user_name']);
  assert.match(formatOutline(o), /no symbol matches that name in src\/users\.py\nnearest: parse_user_name$/);
  const far = outline(s.db, 'src/users.py', { cwd: here(s).cwd, symbol: 'zzz' });
  assert.match(formatOutline(far), /symbols here: UserService, getUser, parse_user_name$/);
}));

test('outline --symbol --json carries source and clipped per match', { skip }, () => withStore((s) => {
  const o = JSON.parse(JSON.stringify(outline(s.db, 'src/big.py', { cwd: here(s).cwd, symbol: 'long_one' })));
  assert.equal(o.symbols[0].clipped, true);
  assert.equal(o.symbols[0].source.split('\n').length, 200);
}, { big: true }));

// ---- read-only ----

test('read-only: handle refuses writes and a search leaves the store byte-identical', { skip }, () => {
  const fx = makeFixture();
  try {
    const s = seed(fx);
    const before = readFileSync(codeDbPath());
    const db = openSearchDb();
    try {
      assert.throws(() => db.exec("INSERT INTO meta(key,value) VALUES('x','y')"), /readonly|read-only/i);
      for (const kind of ['def', 'refs', 'text', 'file', 'memory', 'transcript', 'any']) {
        search(db, 'getUser', { kind, scope: 'all', cwd: s.A.dir });
      }
      outline(db, 'src/users.py', { cwd: s.A.dir });
    } finally { closeDb(db); }
    const after = readFileSync(codeDbPath());
    assert.ok(before.equals(after), 'code.db bytes changed');
  } finally { fx.cleanup(); }
});

test('read-only: missing store and too-old schema fail instead of creating or migrating', { skip }, () => {
  const fx = makeFixture();
  try {
    assert.throws(() => openSearchDb(), /not built/);
    assert.throws(() => statSync(codeDbPath()));
    seed(fx);
    const w = openCodeDb();
    w.exec("UPDATE meta SET value='0' WHERE key='schema'");
    closeDb(w);
    assert.throws(() => openSearchDb(), /schema too old/);
  } finally { fx.cleanup(); }
});

test('S1: a one-view search is not starved by better-ranked candidates that live only in another view', { skip }, () => {
  const fx = makeFixture();
  try {
    const w = openCodeDb();
    const mkRepo = (key, name) => {
      const dir = join(fx.dir, name);
      mkdirSync(dir, { recursive: true });
      const rid = Number(w.prepare('INSERT INTO repo(common_dir,key,main_path,main_branch,stack,seen_at) VALUES(?,?,?,?,?,?)').run(join(dir, '.git'), key, dir, 'main', '[]', 1).lastInsertRowid);
      const vid = Number(w.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at) VALUES(?,?,?,?,?,?)').run(rid, dir, 'main', 'main', 'h', 1).lastInsertRowid);
      return { dir, vid };
    };
    const addDef = (v, oid, rel, name, sig) => {
      const cid = Number(w.prepare('INSERT INTO content(oid,lang,size,parse,indexed_at) VALUES(?,?,?,?,?)').run(oid, 'python', 10, 'ok', 1).lastInsertRowid);
      w.prepare('INSERT INTO view_file(view_id,path,content_id) VALUES(?,?,?)').run(v, rel, cid);
      const sid = Number(w.prepare('INSERT INTO symbol(content_id,ord,name_id,qual,kind,sig,sig_hash,body_hash,start_line,end_line) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(cid, 0, internName(w, name), name, 'function', sig, 's', 'b', 1, 5).lastInsertRowid);
      w.prepare('INSERT INTO symbol_fts(rowid,name,qual,sig) VALUES(?,?,?,?)').run(sid, symbolFtsText(name), symbolFtsText(name), tokenString(sig));
    };
    const A = mkRepo('org/a', 'a');
    const B = mkRepo('org/b', 'b');
    // 450 exact-name matches live only in view B and outrank view A's single longer-named match (more than MAX_CANDIDATES = 400)
    for (let i = 0; i < 450; i++) addDef(B.vid, 'b-' + i, `pkg/m${i}.py`, 'sprocket', 'def sprocket()');
    addDef(A.vid, 'a-0', 'only/here.py', 'sprocket_assembler_kit_part_holder', 'def sprocket_assembler_kit_part_holder()');
    closeDb(w);
    const db = openSearchDb();
    try {
      const r = search(db, 'sprocket', { kind: 'def', cwd: A.dir, scope: 'here' });
      assert.equal(r.ok, true);
      assert.deepEqual(r.hits.map((h) => h.path), ['only/here.py'], 'the view A hit is found although 450 better-ranked rows exist in view B');
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

// ---- 0.36.19 review fixes: the answer says when it may be incomplete ----

test('text mode says so when the store changed between two pages of one cursor', { skip }, () => {
  const base = { ok: true, header: 'index: x', hits: [], total: 0, offset: 10, limit: 10, has_more: false, cursor: null, empty: true, fallback: 'grep', queryHash: 'q', snapshot: 's', multiRepo: false };
  assert.match(formatSearch({ ...base, snapshotChanged: true }).text, /^note: index changed since this cursor was issued; results may repeat or skip$/m);
  assert.doesNotMatch(formatSearch({ ...base, snapshotChanged: false }).text, /index changed/);
  assert.doesNotMatch(formatSearch(base).text, /index changed/);
});

/** A python file stored without symbols (waits for the fill), held by the live view of repo `key` (or by none when key is null); its file exists on disk, so a refill could read it. */
function pendingRow(fx, oid, key, { state } = {}) {
  const w = openCodeDb();
  try {
    const cid = Number(w.prepare('INSERT INTO content(oid,lang,size,parse,indexed_at) VALUES(?,?,?,?,?)').run(oid, 'python', 10, 'idents-only', 1).lastInsertRowid);
    if (key) {
      const v = w.prepare('SELECT v.view_id, v.repo_id, v.path FROM view v JOIN repo r ON r.repo_id = v.repo_id WHERE r.key = ? ORDER BY v.view_id').get(key);
      let viewId = v.view_id;
      // a view that is no longer live (its worktree was retired): a second view row of the same repository
      if (state) viewId = Number(w.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at,state) VALUES(?,?,?,?,?,?,?)').run(v.repo_id, `${v.path}-${oid}`, 'worktree', 'x', 'h', 1, state).lastInsertRowid);
      // the file is on disk as stored (a refill could read it), except in the retired view, whose folder does not exist
      let mtime = null; let size = null;
      if (!state) { mkdirSync(join(v.path, 'pending'), { recursive: true }); writeFileSync(join(v.path, 'pending', `${oid}.py`), 'x = 1\n'); const st = statSync(join(v.path, 'pending', `${oid}.py`)); mtime = Math.floor(st.mtimeMs); size = st.size; }
      w.prepare('INSERT INTO view_file(view_id,path,content_id,mtime_ms,size) VALUES(?,?,?,?,?)').run(viewId, `pending/${oid}.py`, cid, mtime, size);
    }
    return cid;
  } finally { closeDb(w); }
}

/** A grammar folder with the runtime and python installed (the parser is "on"), the way the filling note needs it. */
function pyGrammars(fx) {
  const gdir = join(fx.dir, 'grammars');
  const cfg = { schema: 1, registry: 'x', runtime: { package: 'rt', version: '1.0.0', integrity: 'i1', files: ['rt.js', 'rt.wasm'], entry: 'rt.js', wasm: 'rt.wasm' }, grammars: { py: { package: 'gpy', version: '1.0.0', integrity: 'i2', languages: { python: { wasm: 'py.wasm', extensions: ['.py'] } } } } };
  const mkPin = (folder, files) => { const d = join(gdir, folder); mkdirSync(d, { recursive: true }); for (const f of files) writeFileSync(join(d, f), ''); return d; };
  return { gdir, cfg, mkPin, install: () => { writeFileSync(join(mkPin('rt@1.0.0', ['rt.js', 'rt.wasm']), '.verified'), 'i1'); writeFileSync(join(mkPin('gpy@1.0.0', ['py.wasm']), '.verified'), 'i2'); } };
}

test('the "still filling" note counts only files a live view of the searched repository holds', { skip }, () => {
  const fx = makeFixture();
  try {
    const dirBig = manyDefs(fx, 3);
    // a second repository with its own defs and its own waiting file
    const w = openCodeDb();
    const rid = Number(w.prepare('INSERT INTO repo(common_dir,key,main_path,main_branch,stack,seen_at) VALUES(?,?,?,?,?,?)').run(join(fx.dir, 'other', '.git'), 'org/other', join(fx.dir, 'other'), 'main', '[]', 1).lastInsertRowid);
    w.prepare('INSERT INTO view(repo_id,path,kind,branch,head,synced_at) VALUES(?,?,?,?,?,?)').run(rid, join(fx.dir, 'other'), 'main', 'main', 'h', 1);
    closeDb(w);
    const g = pyGrammars(fx); g.install();
    const opts = { kind: 'def', cwd: dirBig, grammarsDir: g.gdir, grammarsCfg: g.cfg };
    const note = (r) => /symbols are still filling \((\d+) file/.exec(formatSearch(r).text)?.[1] || null;
    const db = openSearchDb();
    try {
      // a waiting file that no live view holds (its folder is gone: a retired view), and one that a view of ANOTHER repository holds
      pendingRow(fx, 'nobody-1', null);
      pendingRow(fx, 'gone-view-1', 'org/other', { state: 'gone' });
      assert.equal(note(search(db, 'handleEvent0', opts)), null, 'files without a live view are not "to go"');
      pendingRow(fx, 'elsewhere-1', 'org/other');
      pendingRow(fx, 'elsewhere-2', 'org/other');
      assert.equal(note(search(db, 'handleEvent0', opts)), null, 'files of another repository are not "to go" in this search');
      pendingRow(fx, 'mine-1', 'org/big');
      assert.equal(note(search(db, 'handleEvent0', opts)), '1', 'only the searched repository\'s own waiting file counts');
      // the other repository, searched from its own folder, counts its own two live files and nothing of the first repository
      assert.equal(note(search(db, 'noSuchNameAnywhere', { ...opts, cwd: join(fx.dir, 'other') })), '2');
      // status keeps the total over all repositories, but only of live ones: 2 + 1, not the 5 stored rows
      assert.equal(symbolsState(db, { dir: g.gdir, cfg: g.cfg }).pending, 3);    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});

test('a definition answer with hits says so while symbols are still being filled, and only then', { skip }, () => {
  const fx = makeFixture();
  try {
    const dir = manyDefs(fx, 3);
    pendingRow(fx, 'pending-1', 'org/big');
    const { gdir, cfg, mkPin } = pyGrammars(fx);
    const db = openSearchDb();
    try {
      const none = search(db, 'handleEvent0', { kind: 'def', cwd: dir, grammarsDir: gdir, grammarsCfg: cfg });
      assert.equal(none.empty, false);
      assert.doesNotMatch(formatSearch(none).text, /still filling/, 'parser not installed: no note on an answer with hits');
      writeFileSync(join(mkPin('rt@1.0.0', ['rt.js', 'rt.wasm']), '.verified'), 'i1');
      writeFileSync(join(mkPin('gpy@1.0.0', ['py.wasm']), '.verified'), 'i2');
      const r = search(db, 'handleEvent0', { kind: 'def', cwd: dir, grammarsDir: gdir, grammarsCfg: cfg });
      assert.equal(r.empty, false);
      assert.match(formatSearch(r).text, /note: symbols are still filling/);
      const txt = search(db, 'handleEvent0', { kind: 'text', cwd: dir, grammarsDir: gdir, grammarsCfg: cfg });
      assert.doesNotMatch(formatSearch(txt).text, /still filling/);
    } finally { closeDb(db); }
  } finally { fx.cleanup(); }
});
