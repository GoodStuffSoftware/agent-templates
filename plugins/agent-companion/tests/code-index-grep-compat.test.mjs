// code-index grep-compat.mjs: parse, decide, and print what grep / rg print, or say "not handled".
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tokenBag } from '../scripts/lib/code-index/tokens.mjs';
import {
  tokenizeCommand, parseGrepCommand, parseGrepToolInput, compileGrepPattern, answerGrep, runGrepCommand, dbIndex, findBash, runOriginal,
} from '../scripts/lib/code-index/grep-compat.mjs';
import { sqliteAvailable, openCodeDb, closeDb } from '../scripts/lib/code-index/db.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-grep-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const put = (rel, body) => { const p = join(root, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };
put('src/a.js', 'foo bar\nxx fooBar yy\nlast foo');
put('src/sub/b.js', 'foo\r\nz\r\n');
put('.hid/h.js', 'hidtok hid\n');
put('top.js', 'foo top\nuse getUserName(x)\n');
put('src/names.js', 'const getUserName = 1;\nget_user_name();\nHTTPServer.start();\nlet userNameX = 0;\n');
put('src/latin.txt', Buffer.from('foo caf\xe9\n', 'latin1'));
put('src/uni.js', 'foo été\nfoo plain\n');
put('src/crlf.js', 'ends foo\r\nnext\r\n');
put('b1/net.txt', 'HTTP 404 Not Found\nnot 4040\n');
put('b1/dash.js', 'call x-getUser() now\nlet y = getUser$x;\nplain getUser here\nmygetUser nope\n');
put('b1/attr.html', '<div data-userId="3"></div>\nuserId = 4\nuserIdx = 5\n');
put('b1/kebab.js', 'a fooBar-baz b\nfooBar-bazz\nxfooBar-baz\n');

function walk(d, out = []) {
  for (const e of readdirSync(join(root, d), { withFileTypes: true })) {
    const rel = d ? `${d}/${e.name}` : e.name;
    if (e.isDirectory()) walk(rel, out); else out.push(rel);
  }
  return out;
}
const ALL = walk('');

/** A stand-in for the index: candidate files are the ones whose identifier token bag satisfies the plan. */
const fakeIndex = {
  candidates(plan) {
    return ALL.filter((rel) => {
      const bag = new Set(tokenBag(readFileSync(join(root, rel), 'latin1')));
      return plan.mode === 'any' ? plan.tokens.some((t) => bag.has(t)) : plan.tokens.every((t) => bag.has(t));
    });
  },
  has: (rel) => ALL.includes(rel),
  // as recorded when indexed: the file's mtime and size now (a test edits a file after this call to make it stale)
  entries(rel) {
    const m = new Map();
    for (const f of ALL) {
      if (rel !== '' && f !== rel && !f.startsWith(`${rel}/`)) continue;
      const st = statSync(join(root, f));
      m.set(f, { mtime_ms: Math.floor(st.mtimeMs), size: st.size });
    }
    return m;
  },
};
const run = (cmd, o = {}) => runGrepCommand(cmd, { root, cwd: root, index: fakeIndex, platform: 'linux', ...o });
const text = (r) => { if (!r.handled) throw new Error('not handled: ' + r.reason); return r.output.toString('latin1'); };

function realRun(bin, args) {
  const r = spawnSync(bin, args, { cwd: root, windowsHide: true, encoding: 'buffer' });
  return r.error ? null : r;
}
const haveGrep = !!realRun('grep', ['--version']);
const haveRg = !!realRun('rg', ['--version']);

test('tokenizeCommand takes one simple command and refuses shell syntax', () => {
  assert.deepEqual(tokenizeCommand(`grep -rn "foo bar" 'a b'`), ['grep', '-rn', 'foo bar', 'a b']);
  for (const bad of ['grep a | head', 'grep a > f', 'grep $X f', 'grep a *.js', 'grep a; ls', 'grep "$X" f', 'grep a\\ b', 'grep a\nls', 'grep "unterminated']) {
    assert.equal(tokenizeCommand(bad), null, bad);
  }
});

test('parseGrepCommand: flags, clusters, -e, options after operands, unsupported flags', () => {
  const p = parseGrepCommand('grep -rnw foo src -i');
  assert.ok(p.ok);
  assert.deepEqual([p.tool, p.recursive, p.lineNumber, p.word, p.ignoreCase, p.patterns, p.operands], ['grep', true, true, true, true, ['foo'], ['src']]);
  assert.deepEqual(parseGrepCommand('rg -e foo -n src').patterns, ['foo']);
  assert.equal(parseGrepCommand('egrep foo f').extended, true);
  assert.equal(parseGrepCommand('grep -- -foo f').patterns[0], '-foo');
  for (const bad of ['grep -A2 foo f', 'grep -v foo f', 'grep -P foo f', 'rg -g "*.js" foo', 'rg -u foo', 'rg --hidden foo', 'grep --include=x foo -r',
    'git grep foo', 'findstr foo f', 'grep -e a -e b f', 'grep -lc foo f', 'rg --color always foo', 'ls']) {
    assert.equal(parseGrepCommand(bad).ok, false, bad);
  }
});

test('parseGrepToolInput maps Grep-tool input and refuses glob, type, context and paging', () => {
  const p = parseGrepToolInput({ pattern: 'getUserName', path: 'src', output_mode: 'content', '-i': true });
  assert.ok(p.ok);
  assert.deepEqual([p.tool, p.lineNumber, p.ignoreCase, p.operands], ['rg', true, true, ['src']]);
  assert.equal(parseGrepToolInput({ pattern: 'x', glob: '*.js' }).ok, false);
  assert.equal(parseGrepToolInput({ pattern: 'x', head_limit: 5 }).ok, false);
  const r = answerGrep(parseGrepToolInput({ pattern: '\\bgetUserName\\b', output_mode: 'files_with_matches' }), { root, index: fakeIndex, platform: 'linux' });
  assert.ok(r.handled);
  assert.equal(r.output, null);
  assert.deepEqual(r.files, ['src/names.js', 'top.js']);
});

test('compileGrepPattern: the identifier subset only', () => {
  assert.ok(compileGrepPattern(parseGrepCommand('grep -rw getUserName .')).regex);
  assert.ok(compileGrepPattern(parseGrepCommand('grep -rEw "foo|bar" .')).regex);
  for (const bad of ['grep -r "foo|bar" .', 'grep -r "fo.*o" .', 'grep -r "\\<foo\\>" .', 'grep -r "[a-z]foo" .', 'grep -r "x" .', 'grep -rP foo .', 'grep -r "\\(foo" .']) {
    const p = parseGrepCommand(bad);
    assert.ok(!p.ok || compileGrepPattern(p).error, bad);
  }
});

test('fixed expected output: grep -rn over a directory, flags -i -w -c -l -h -H', () => {
  assert.equal(text(run('grep -rnw getUserName src')), 'src/names.js:1:const getUserName = 1;\n');
  assert.equal(text(run('grep -rnw getUserName .')), './src/names.js:1:const getUserName = 1;\n./top.js:2:use getUserName(x)\n');
  assert.equal(text(run('grep -rlwi getusername')), 'src/names.js\ntop.js\n');
  assert.equal(text(run('grep -cw getUserName top.js src/names.js')), 'top.js:1\nsrc/names.js:1\n');
  assert.equal(text(run('grep -nw foo src/a.js')), '1:foo bar\n3:last foo\n');
  assert.equal(text(run('grep -Hw "foo bar" src/a.js')), 'src/a.js:foo bar\n');
  assert.equal(text(run('grep -rh -w foo src/a.js top.js')), 'foo bar\nlast foo\nfoo top\n');
  const none = run('grep -rnw nosuchidentifierhere src');
  assert.ok(none.handled && none.exitCode === 1 && text(none) === '');
});

test('fixed expected output: rg conventions (no line numbers by default, backslash on win32, hidden files skipped)', () => {
  assert.equal(text(run('rg -w getUserName src')), 'src/names.js:const getUserName = 1;\n');
  assert.equal(text(run('rg -nw getUserName ./src', { platform: 'win32' })), './src\\names.js:1:const getUserName = 1;\n');
  assert.equal(text(run('rg -w foo src/a.js')), 'foo bar\nlast foo\n');
  assert.equal(text(run('rg -cw foo src/a.js')), '2\n');
  assert.equal(text(run('rg -lw getUserName')), 'src/names.js\ntop.js\n');
  assert.equal(text(run('rg -Sw Foobar src/a.js')), '');
  assert.equal(text(run('rg -Sw foobar src/a.js')), 'xx fooBar yy\n');
  assert.ok(!text(run('rg -lw hidtok')).includes('.hid'), 'rg skips hidden directories');
  assert.ok(text(run('grep -rlw hidtok')).includes('.hid/h.js'), 'grep does not');
});

test('not handled: refusals that keep the answer exact', () => {
  const cases = {
    'grep foo': 'stdin', 'grep -r foo src/missing.js': 'missing operand', 'grep foo src': 'directory without -r',
    'grep -r "foo|bar" src': 'basic alternation', 'rg -w foo src/uni.js': 'boundary next to non-ASCII',
    'grep -rnw foo src/latin.txt': 'invalid UTF-8', 'grep -rn "\\bfoo$" src/crlf.js': 'CR with $ anchor',
    'rg -w foo src/a.js src/a.js': 'overlapping operands', 'grep -rcw foo src': '-c over a directory', 'grep -rn "x y" .': 'no identifier tokens',
    'grep -rnw foo ..': 'outside the view', 'grep -rnw foo src\\a.js': 'backslash operand',
  };
  for (const [cmd, why] of Object.entries(cases)) {
    const r = run(cmd);
    assert.equal(r.handled, false, `${cmd} (${why}) -> ${JSON.stringify(r.reason)}`);
  }
  assert.equal(run('grep -rnw foo src', { scope: 'exact' }).handled, false);
  assert.equal(run('rg foo src/a.js', { env: { RIPGREP_CONFIG_PATH: 'x' } }).handled, false);
  assert.equal(run('grep -rnw foo src/names.js').handled, true);
  put('.ignore', 'x\n');
  assert.equal(run('rg -w getUserName src').handled, false, '.ignore changes what rg walks');
  rmSync(join(root, '.ignore'));
});

test('extra paths are scanned even when the index does not list them', () => {
  put('src/dirty.js', 'getUserName again\n');
  try {
    const idx = { candidates: () => [], has: () => false, entries: (rel) => new Map([...fakeIndex.entries(rel)].filter(([p]) => p !== 'src/dirty.js')) };
    const r = runGrepCommand('grep -rnw getUserName src', { root, index: idx, extra: ['src/dirty.js'], platform: 'linux' });
    assert.equal(text(r), 'src/dirty.js:1:getUserName again\n');
  } finally { rmSync(join(root, 'src/dirty.js'), { force: true }); }
});

test('B1: the token bag finds real -w / \\b matches (404, x-getUser, getUser$x, data-userId, fooBar-baz)', () => {
  const cases = [
    ['grep -rnw 404 b1', 'b1/net.txt:1:HTTP 404 Not Found\n'],
    ['grep -rnw getUser b1', 'b1/dash.js:1:call x-getUser() now\nb1/dash.js:2:let y = getUser$x;\nb1/dash.js:3:plain getUser here\n'],
    ['grep -rnw userId b1', 'b1/attr.html:1:<div data-userId="3"></div>\nb1/attr.html:2:userId = 4\n'],
    ['grep -rn "\\bfooBar-baz\\b" b1', 'b1/kebab.js:1:a fooBar-baz b\n'],
  ];
  for (const [cmd, want] of cases) {
    assert.equal(text(run(cmd)), want, cmd);
    if (haveGrep) {
      const real = realRun('grep', tokenizeCommand(cmd).slice(1));
      assert.equal(want, real.stdout.toString('latin1'), `${cmd} (real grep)`);
    }
  }
  assert.ok(tokenBag('x-getUser() getUser$x data-userId 404').includes('getuser') && tokenBag('HTTP 404').includes('404') && tokenBag('data-userId').includes('userid'));
});

test('B2: a scope holding files the index lacks falls back, with a distinct code', () => {
  put('b1/vendor/lib.js', 'getUser vendored\n');
  try {
    const r = run('grep -rnw getUser b1');
    assert.equal(r.handled, false);
    assert.equal(r.code, 'unindexed-in-scope');
    assert.equal(run('grep -rnw getUser b1/vendor/lib.js').code, 'unindexed-in-scope', 'unindexed file operand');
    // rg skips what git ignores: an ignored unindexed directory is fine, one that is not ignored is not
    assert.equal(run('rg -w getUser b1', { isIgnored: (rel) => rel === 'b1/vendor/' }).handled, true);
    assert.equal(run('rg -w getUser b1', { isIgnored: () => false }).code, 'unindexed-in-scope');
    assert.equal(run('rg -w getUser b1', { isIgnored: () => null }).handled, false);
  } finally { rmSync(join(root, 'b1/vendor'), { recursive: true, force: true }); }
  assert.equal(run('grep -rnw getUser b1').handled, true, 'back to indexed only');
  assert.equal(run('grep -rnw getUser b1', { index: { candidates: fakeIndex.candidates, has: fakeIndex.has } }).handled, false, 'an index that cannot list entries cannot be checked');
});

test('B3: files edited after they were indexed are read again, not trusted', () => {
  const snap = fakeIndex.entries('');
  const idx = { candidates: (plan) => fakeIndex.candidates(plan).filter((p) => p !== 'b1/dash.js'), has: fakeIndex.has, entries: () => snap };
  const f = join(root, 'b1/dash.js');
  const before = readFileSync(f);
  try {
    assert.equal(run('grep -rnw getUser b1', { index: idx }).output.length, 0, 'an unchanged file the candidate list lacks is not read');
    writeFileSync(f, `${before.toString()}edited getUser line\n`);
    const out = text(run('grep -rnw getUser b1', { index: idx }));
    assert.ok(out.includes('b1/dash.js:5:edited getUser line\n'), out);
  } finally { writeFileSync(f, before); }
});

test('N1: -i over a file with non-ASCII text falls back; over ASCII text it answers', () => {
  assert.equal(run('grep -rnwi foo src/uni.js').handled, false);
  assert.equal(run('grep -rnw plain src/uni.js').handled, true, 'without -i a non-ASCII line elsewhere in the file is not an obstacle');
  assert.equal(run('grep -rniw plain src/uni.js').handled, false);
  assert.equal(run('grep -rnwi getUserName src/names.js').handled, true);
});

test('item 7: findBash picks Git Bash and never System32 bash.exe (WSL)', () => {
  const have = (set) => (p) => set.includes(String(p).replace(/\\/g, '/'));
  const wsl = 'C:/Windows/System32/bash.exe';
  const git = 'C:/Program Files/Git/bin/bash.exe';
  const env = (o) => ({ PATH: 'C:\\Windows\\System32', ...o });
  assert.equal(findBash({ platform: 'linux' }), 'bash');
  assert.equal(findBash({ platform: 'win32', env: env({ SHELL: wsl }), exists: have([wsl]) }), null, 'WSL is never used');
  assert.equal(findBash({ platform: 'win32', env: env({ SHELL: git }), exists: have([git]) }), git, 'the invoking shell first');
  assert.equal(findBash({ platform: 'win32', env: env({ SHELL: wsl, ProgramFiles: 'C:/Program Files' }), exists: have([wsl, git]) }), join('C:/Program Files', 'Git/bin/bash.exe'));
  assert.equal(findBash({ platform: 'win32', env: env({ PATH: 'D:\\tools\\Git\\cmd;C:\\Windows\\System32' }), exists: have(['D:/tools/Git/cmd/git.exe', 'D:/tools/Git/bin/bash.exe', wsl]) }), join('D:\\tools\\Git', 'bin/bash.exe'), 'bash.exe beside the git on PATH');
  assert.equal(findBash({ platform: 'win32', env: env({}), exists: have([]) }), null);
  if (process.platform !== 'win32') {
    const r = runOriginal('printf "%s" hello', { cwd: root, encoding: 'utf8', stdin: 'ignore' });
    assert.equal(r.stdout, 'hello');
    assert.equal(runOriginal('printf "%s" hi', { cwd: root, encoding: 'utf8', stdin: 'ignore', bash: null }).stdout, 'hi', 'no bash: the command words run directly');
  }
});

test('against the real grep: same bytes for the handled cases', { skip: haveGrep ? false : 'grep not on PATH' }, () => {
  const cmds = [
    'grep -rnw foo src/a.js', 'grep -rnw foo src/a.js top.js', 'grep -rnw getUserName src top.js',
    'grep -rnEw "getUserName|HTTPServer" src', 'grep -rniw getusername src top.js', 'grep -rcw foo src/a.js top.js', 'grep -rlw getUserName src',
    'grep -rnw getUserName', 'grep -rnHw foo src/a.js', 'grep -rhw getUserName src', 'grep -rnFw getUserName src',
    'grep -rn "\\bfoo\\b" src/a.js', 'grep -rn "^foo\\b" src/a.js', "grep -rn '\\bfoo$' src/a.js",
  ];
  for (const cmd of cmds) {
    const ours = run(cmd);
    assert.ok(ours.handled, `${cmd}: ${ours.reason}`);
    const argv = tokenizeCommand(cmd).slice(1);
    const real = realRun('grep', argv);
    // Real grep -r lists files in directory order (filesystem-dependent); ours prints path-sorted by design. Same lines, order aside.
    const sortedLines = (b) => b.toString('latin1').split('\n').filter(Boolean).sort();
    assert.deepEqual(sortedLines(ours.output), sortedLines(real.stdout), cmd);
    assert.equal(ours.exitCode, real.status, cmd);
  }
});

test('against the real rg: same lines for the handled cases (rg orders multi-file output by thread timing)', { skip: haveRg ? false : 'rg not on PATH' }, () => {
  const sortLines = (b) => b.toString('latin1').split('\n').filter(Boolean).sort();
  for (const cmd of ['rg -nw getUserName src', 'rg -w foo src/a.js', 'rg -cw foo src/a.js top.js', 'rg -lw getUserName', 'rg -iw getusername top.js src/names.js', 'rg -w HTTPServer']) {
    const ours = run(cmd, { platform: process.platform });
    assert.ok(ours.handled, `${cmd}: ${ours.reason}`);
    const real = realRun('rg', tokenizeCommand(cmd).slice(1));
    assert.deepEqual(sortLines(ours.output), sortLines(real.stdout), cmd);
  }
});

test('dbIndex answers candidates and membership from code.db', { skip: sqliteAvailable() ? false : 'node:sqlite with FTS5 not available' }, () => {
  const db = openCodeDb();
  try {
    db.prepare("INSERT INTO repo(common_dir, key, main_path, seen_at) VALUES('/x', 'kx', '/x', 1)").run();
    const repoId = db.prepare("SELECT repo_id FROM repo WHERE key = 'kx'").get().repo_id;
    db.prepare("INSERT INTO view(repo_id, path, kind) VALUES(?, '/x', 'main')").run(repoId);
    const v = db.prepare("SELECT view_id FROM view WHERE path = '/x'").get().view_id;
    for (const [i, rel] of ['src/names.js', 'top.js', 'src/a.js'].entries()) {
      db.prepare("INSERT INTO content(content_id, oid, size, parse, indexed_at) VALUES(?, ?, 1, 'ok', 1)").run(i + 1, `oid${i}`);
      db.prepare('INSERT INTO view_file(view_id, path, content_id, mtime_ms, size) VALUES(?, ?, ?, ?, ?)').run(v, rel, i + 1, Math.floor(statSync(join(root, rel)).mtimeMs), statSync(join(root, rel)).size);
      db.prepare('INSERT INTO content_fts(rowid, idents) VALUES(?, ?)').run(i + 1, tokenBag(readFileSync(join(root, rel), 'latin1')).join(' '));
    }
    const idx = dbIndex(db, v);
    assert.deepEqual(idx.candidates({ mode: 'all', tokens: ['getusername'] }).sort(), ['src/names.js', 'top.js']);
    assert.deepEqual(idx.candidates({ mode: 'any', tokens: ['httpserver', 'bar'] }).sort(), ['src/a.js', 'src/names.js']);
    assert.deepEqual(idx.candidates({ mode: 'all', tokens: ['getusername', 'httpserver'] }), ['src/names.js']);
    assert.equal(idx.has('top.js'), true);
    assert.equal(idx.has('nope.js'), false);
    assert.deepEqual([...idx.entries('src').keys()].sort(), ['src/a.js', 'src/names.js']);
    assert.deepEqual([...idx.entries('').keys()].sort(), ['src/a.js', 'src/names.js', 'top.js']);
    assert.equal(text(runGrepCommand('grep -nw HTTPServer src/names.js', { root, index: idx, platform: 'linux' })), '3:HTTPServer.start();\n');
  } finally { closeDb(db); }
});

void statSync;
