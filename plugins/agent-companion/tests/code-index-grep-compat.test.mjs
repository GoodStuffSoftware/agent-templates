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
  tokenizeCommand, parseGrepCommand, parseGrepToolInput, compileGrepPattern, answerGrep, runGrepCommand, dbIndex,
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
  const r = runGrepCommand('grep -rnw getUserName src', { root, index: { candidates: () => [], has: () => false }, extra: ['src/dirty.js'], platform: 'linux' });
  assert.equal(text(r), 'src/dirty.js:1:getUserName again\n');
  rmSync(join(root, 'src/dirty.js'));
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
    assert.equal(ours.output.toString('latin1'), real.stdout.toString('latin1'), cmd);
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
      db.prepare('INSERT INTO view_file(view_id, path, content_id, mtime_ms, size) VALUES(?, ?, ?, 1, 1)').run(v, rel, i + 1);
      db.prepare('INSERT INTO content_fts(rowid, idents) VALUES(?, ?)').run(i + 1, tokenBag(readFileSync(join(root, rel), 'latin1')).join(' '));
    }
    const idx = dbIndex(db, v);
    assert.deepEqual(idx.candidates({ mode: 'all', tokens: ['getusername'] }).sort(), ['src/names.js', 'top.js']);
    assert.deepEqual(idx.candidates({ mode: 'any', tokens: ['httpserver', 'bar'] }).sort(), ['src/a.js', 'src/names.js']);
    assert.deepEqual(idx.candidates({ mode: 'all', tokens: ['getusername', 'httpserver'] }), ['src/names.js']);
    assert.equal(idx.has('top.js'), true);
    assert.equal(idx.has('nope.js'), false);
    assert.equal(text(runGrepCommand('grep -rnw HTTPServer src', { root, index: idx, platform: 'linux' })), 'src/names.js:3:HTTPServer.start();\n');
  } finally { closeDb(db); }
});

void statSync;
