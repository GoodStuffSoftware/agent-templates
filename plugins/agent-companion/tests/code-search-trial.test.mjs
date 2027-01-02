// Code search trial library (hooks/lib/code-search-trial.mjs): pattern and command eligibility, the halves, the answer text, and the
// read-only index lookup against a fixture repo indexed through the real CLI. Grammars: AGENT_COMPANION_TEST_GRAMMARS, else downloaded.
import './helpers.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realTmpdir } from './helpers.mjs';
import { sqliteAvailable } from '../scripts/lib/code-index/db.mjs';
import { ensureAll } from '../scripts/lib/code-index/grammars.mjs';
import { normPath, hashId } from '../scripts/lib/code-index/repos.mjs';
import { answerText, armOf, eligibleGrep, eligibleShell, grepPaths, lookup, namesOfPattern, searchId } from '../hooks/lib/code-search-trial.mjs';
import { attributeLines } from '../scripts/lib/feature-ledger-lib.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'code-index.mjs');
const elig = mkdtempSync(join(realTmpdir(), 'cst-elig-'));
mkdirSync(join(elig, '.git'));
mkdirSync(join(elig, 'src'));
after(() => rmSync(elig, { recursive: true, force: true }));

const sh = (cmd, opts) => eligibleShell(cmd, elig, opts);
const ps = (cmd) => sh(cmd, { tool: 'PowerShell' });
const b64 = (s) => Buffer.from(s).toString('base64');

test('namesOfPattern follows the flavor of the search', () => {
  assert.deepEqual(namesOfPattern('logRow|gateOn', 'tool'), ['logRow', 'gateOn']);
  assert.deepEqual(namesOfPattern('\\blogRow\\b|logRow', 'extended'), ['logRow']);
  assert.deepEqual(namesOfPattern('logRow\\|gateOn', 'basic'), ['logRow', 'gateOn']);
  assert.equal(namesOfPattern('logRow|gateOn', 'basic'), null);
  assert.equal(namesOfPattern('logRow\\|gateOn', 'rust'), null);
  assert.equal(namesOfPattern('logRow|gateOn', 'fixed'), null);
  assert.deepEqual(namesOfPattern('logRow', 'fixed'), ['logRow']);
  for (const p of ['get.*Item', 'export function x', 'a.b', 'ab', '', 'foo|', undefined]) assert.equal(namesOfPattern(p), null, String(p));
});

test('eligible commands: form, list and names', () => {
  const cases = [
    ['grep -rn findRoot src', 'simple', ['findRoot']],
    ['rg findRoot', 'simple', ['findRoot']],
    ['cd src && grep -n "onboardingCompleted\\|cleanMode" settingsStore.ts | head', 'chain', ['onboardingCompleted', 'cleanMode']],
    ['grep -rn foo src | grep -v test', 'pipe', ['foo']],
    ['sed -n 1,9p f; grep -n WELCOME_SEEN_KEY -r src', 'chain', ['WELCOME_SEEN_KEY']],
    ['rg alpha src | grep beta', 'pipe', ['alpha', 'beta']],
    ['cat src/a.js | grep -n beta', 'pipe', ['beta']],
    ['head -n 50 src/a.js | sort | grep beta', 'pipe', ['beta']],
    ['grep -rl alpha src | xargs grep -n beta', 'pipe', ['alpha', 'beta']],
    ['grep -e alpha -e beta -r src 2>/dev/null', 'simple', ['alpha', 'beta']],
    ['grep -E "alpha|beta" -A 3 src/a.js', 'simple', ['alpha', 'beta']],
    ['grep -n beta < src/a.js', 'simple', ['beta']],
    ['npm test | grep FAIL; grep -rn alpha src', 'chain', ['alpha']],
  ];
  for (const [cmd, form, names] of cases) {
    const got = sh(cmd);
    assert.deepEqual([got.form, got.names, got.root], [form, names, elig], `${cmd}: ${JSON.stringify(got)}`);
    assert.equal(got.list, names.length > 1 && !/rg alpha|xargs/.test(cmd), cmd);
  }
});

test('commands that give no answer, and why', () => {
  const cases = [
    ['grep -n "export function x" src/a.js', 'regex'], ['grep -rn "get.*Item" src', 'regex'], ['grep -v alpha -r src', 'invert'],
    ['grep -f pats.txt -r src', 'pattern-file'], ['grep -n alpha logs/run.log', 'logs-config'], ['grep -rn alpha /etc', 'outside-root'],
    ['grep -rn alpha "$DIR"', 'outside-root'], ['cd .. && grep -rn alpha .', 'no-repo'], ['cat /etc/hosts | grep alpha', 'outside-root'],
    ['grep -rn "a1x\\|b2x\\|c3x\\|d4x\\|e5x\\|f6x" src', 'names:too-many'], ['grep -n alpha', 'not-a-search'],
    ['cat <<EOF > f\ngrep alpha\nEOF', 'heredoc'], ['grep -rn alpha src &', 'background'],
    ['echo $(grep -rn alpha src)', 'unparsable'], ['grep -rn "alpha src', 'unparsable'], ['for f in *; do grep alpha f; done', 'unparsable'],
    ['npm test', 'no-search'],
  ];
  for (const [cmd, reason] of cases) {
    const got = sh(cmd);
    assert.deepEqual([got.skip, got.reason, got.log], [true, reason, false], `${cmd}: ${JSON.stringify(got)}`);
  }
  assert.equal(sh('grep -rn alpha src', { background: true }).reason, 'background');
});

test('a grep over command output is logged as filters_command_output, not served', () => {
  for (const cmd of ['npm test | grep FAIL', 'git log --oneline | grep alpha', 'find . -name x | grep alpha | head']) {
    const got = sh(cmd);
    assert.deepEqual([got.reason, got.log, got.names.length], ['filters_command_output', true, 1], cmd);
  }
  assert.equal(ps('npm test | Select-String FAIL').reason, 'filters_command_output');
});

test('counts and files without a match are logged with their own reason, not served', () => {
  for (const [cmd, reason] of [
    ['grep -L alpha src/a.js', 'files_without_match'], ['grep --files-without-match alpha -r src', 'files_without_match'],
    ['rg --files-without-match alpha', 'files_without_match'], ['grep -c alpha src/a.js', 'count_only'], ['grep --count alpha src/a.js', 'count_only'],
    ['grep -rnc alpha src', 'count_only'], ['rg -c alpha src', 'count_only'], ['rg --count-matches alpha', 'count_only'], ['cat src/a.js | grep -c alpha', 'count_only'],
  ]) {
    const got = sh(cmd);
    assert.deepEqual([got.skip, got.reason, got.log, got.names], [true, reason, true, ['alpha']], `${cmd}: ${JSON.stringify(got)}`);
  }
  assert.deepEqual(sh('rg -L alpha src').names, ['alpha']); // rg -L follows links: a plain search
  assert.equal(sh('npm test | grep -c FAIL').reason, 'filters_command_output');
  assert.deepEqual(sh('grep -rn alpha src | grep -c beta').names, ['alpha']); // the search counts, the counting stage does not
  const tool = eligibleGrep({ pattern: 'alpha', output_mode: 'count' }, elig);
  assert.deepEqual([tool.skip, tool.reason, tool.log, tool.names], [true, 'count_only', true, ['alpha']]);
});

test('a search filtered to logs or config files is not eligible', () => {
  for (const cmd of [
    'grep -rn alpha . --include=*.log', "grep -rn alpha src --include='*.{json,yaml}'", 'grep -rn --include *.yml --include=*.toml alpha src',
    "rg -g '*.log' alpha", "rg --glob='**/*.json' alpha", "rg --iglob '*.INI' alpha", 'rg -t json alpha', 'rg --type=log alpha',
  ]) assert.deepEqual([sh(cmd).reason, sh(cmd).log], ['logs-config', false], cmd);
  for (const cmd of ["grep -rn alpha src --include='*.js'", "grep -rn alpha src --include='*.{js,json}'", "rg -g '!*.log' alpha", 'rg -t js alpha', 'grep -rn alpha src --exclude=*.log']) {
    assert.deepEqual(sh(cmd).names, ['alpha'], cmd);
  }
  for (const extra of [{ glob: '*.log' }, { glob: '*.{json,yaml}' }, { glob: '*.log, *.lock' }, { type: 'yaml' }]) {
    assert.equal(eligibleGrep({ pattern: 'alpha', ...extra }, elig).reason, 'logs-config', JSON.stringify(extra));
  }
  for (const extra of [{ glob: '*.mjs' }, { glob: '*.log *.js' }, { glob: '!*.log' }, { type: 'js' }]) {
    assert.deepEqual(eligibleGrep({ pattern: 'alpha', ...extra }, elig).names, ['alpha'], JSON.stringify(extra));
  }
});

test('git grep, findstr and Select-String are logged, not served', () => {
  for (const [got, reason] of [
    [sh('git grep resolveScope'), 'form:git-grep'], [sh('findstr /s resolveScope *.js'), 'form:findstr'],
    [ps('Select-String -Pattern resolveScope -Path src\\a.js'), 'form:select-string'],
    [ps('Get-ChildItem src -Recurse | Select-String resolveScope'), 'form:select-string'],
  ]) assert.deepEqual([got.skip, got.reason, got.log, got.names], [true, reason, true, ['resolveScope']]);
  assert.deepEqual(ps('Get-Content src\\a.js | Select-String "alpha|beta"').names, ['alpha', 'beta']);
});

test('shell escapes: backslash is an escape in Bash and literal in PowerShell', () => {
  assert.deepEqual(sh('grep -rn al\\pha src').names, ['alpha']);
  assert.deepEqual(sh('grep -rn "alpha\\|beta" src').names, ['alpha', 'beta']);
  assert.deepEqual(sh('grep -rn alpha\\|beta src').reason, 'regex'); // the shell eats the backslash: a literal |
  assert.deepEqual(ps('rg alpha src\\').names, ['alpha']);
  assert.equal(ps('rg al\\pha src').reason, 'regex');
  assert.deepEqual(ps('rg `\n  alpha src').names, ['alpha']);
  assert.deepEqual(sh('grep -rn \\\n  alpha src').names, ['alpha']);
});

test("bash-tail's rewrites are decoded before reading the command", () => {
  const got = sh(`node "C:/x/scripts/code-index.mjs" grep --orig ${b64('grep -rn alpha src')} --agent-id a1`);
  assert.deepEqual([got.form, got.names, got.stages], ['simple', ['alpha'], ['grep -rn alpha src']]);
  assert.deepEqual(sh('__acf=$(mktemp)\n{ grep -rn alpha src\n} > "$__acf" 2>&1\ntail "$__acf"').names, ['alpha']);
});

test('eligibleGrep: the Grep tool', () => {
  const got = eligibleGrep({ pattern: 'logRow|gateOn', glob: '*.mjs', '-C': 2 }, elig);
  assert.deepEqual([got.form, got.list, got.names], ['grep_tool', true, ['logRow', 'gateOn']]);
  for (const [input, reason] of [
    [{ pattern: 'a.*b' }, 'regex'], [{ pattern: 'alpha', multiline: true }, 'multiline'], [{ pattern: 'alpha', path: '..' }, 'outside-root'],
    [{ pattern: 'alpha', path: join(elig, 'logs') }, 'logs-config'], [{ pattern: 'a1x|b2x|c3x|d4x|e5x|f6x' }, 'names:too-many'],
  ]) assert.equal(eligibleGrep(input, elig).reason, reason);
  assert.equal(eligibleGrep({ pattern: 'alpha' }, null).reason, 'no-repo');
});

test('armOf: names in any order and repeated give the same half; both halves occur; a new salt changes the split', () => {
  const key = 'agent:w1';
  assert.equal(armOf(key, ['b', 'a', 'a']), armOf(key, ['a', 'b']));
  assert.equal(searchId(key, ['b', 'a', 'a']), searchId(key, ['a', 'b']));
  const keys = Array.from({ length: 1000 }, (_, i) => `agent:${i}`);
  const served = keys.filter((k) => armOf(k, ['alpha']) === 'served').length;
  assert.ok(served > 450 && served < 550, String(served));
  assert.ok(keys.some((k) => armOf(k, ['alpha']) !== armOf(k, ['alpha'], 'other')));
});

test('answerText: at most 3 places a name and 600 characters; empty with nothing to say', () => {
  assert.equal(answerText([]), '');
  assert.equal(answerText([{ name: 'x', places: [] }]), '');
  const one = answerText([{ name: 'alpha', places: [{ path: 'a/b.js', line: 1, kind: '' }] }]);
  for (const script of ['code-search-trial.mjs', 'bash-exit.mjs', null]) assert.deepEqual(attributeLines(script, one), [['code_search_trial', one.length]], String(script));
  const places = Array.from({ length: 5 }, (_, i) => ({ path: 'a/b.js', line: i + 1, kind: 'function' }));
  assert.equal(answerText([{ name: 'alpha', places }]), '[code-search] From the code index: alpha: a/b.js:1 (function), a/b.js:2 (function), a/b.js:3 (function)');
  const long = Array.from({ length: 5 }, (_, i) => ({ name: `name${i}`, places: places.map((p) => ({ ...p, path: 'p/'.repeat(30) + 'f.js' })) }));
  const text = answerText(long);
  assert.ok(text.length <= 600 && text.length > 400, String(text.length));
});

test('answerText: every definition of every name comes before any text match, and the limit cuts text matches first', () => {
  const dir = 'p/'.repeat(12);
  const results = Array.from({ length: 5 }, (_, i) => ({ name: `name${i}`, places: [
    { path: `${dir}def${i}.js`, line: 1, kind: 'function', def: true },
    { path: `${dir}text${i}.js`, line: 2, kind: '' }, { path: `${dir}more${i}.js`, line: 3, kind: '' }] }));
  const text = answerText(results);
  assert.ok(text.length <= 600, String(text.length));
  for (let i = 0; i < 5; i++) assert.ok(text.includes(`def${i}.js:1 (function)`), `def${i} is missing: ${text}`);
  assert.ok(text.includes('text0.js:2') && !text.includes('more4.js'), `text matches are cut first: ${text}`);
  assert.ok(text.lastIndexOf('def4.js') < text.indexOf('text0.js'), text);
  // one name: its definition and its text match stay in one group
  assert.equal(answerText([{ name: 'a', places: [{ path: 'd.js', line: 1, kind: '', def: true }, { path: 't.js', line: 2, kind: '' }] }]),
    '[code-search] From the code index: a: d.js:1, t.js:2');
  // a definition the limit cut is never traded for a shorter text match
  const full = [{ name: 'a', places: [{ path: `${'x'.repeat(500)}.js`, line: 1, kind: '', def: true }, { path: 't.js', line: 2, kind: '' }] },
    { name: 'b', places: [{ path: `${'y'.repeat(100)}.js`, line: 1, kind: '', def: true }] }];
  assert.ok(!answerText(full).includes('t.js'), answerText(full));
});

test('grepPaths: files named by the search, repo relative', () => {
  const stdout = `src/a.js:3:x\n./src/b.js:x\n${join(elig, 'src', 'c.js')}:1:x\n12:no path\nplain words here\n/etc/hosts:1:x\n`;
  assert.deepEqual(grepPaths('Bash', { stdout }, { root: elig }), { paths: ['src/a.js', 'src/b.js', 'src/c.js'], total: 3 });
  assert.deepEqual(grepPaths('Grep', { filenames: [join(elig, 'src', 'a.js')] }, { root: elig }).paths, ['src/a.js']);
  assert.deepEqual(grepPaths('Grep', { content: 'src/a.js:1:x' }, { root: elig }).paths, ['src/a.js']);
  assert.deepEqual(grepPaths('Bash', undefined, { root: elig }), { paths: [], total: 0 });
});

// ---------------------------------------------------------------- the index lookup (fixture built through the real CLI) --

let skipWhy = Number(process.versions.node.split('.')[0]) < 22 ? 'node < 22' : !sqliteAvailable() ? 'node:sqlite with FTS5 is not available' : '';
let tmp; let repo; let state; let savedState;
const gitIn = (args) => spawnSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' });

before(async () => {
  if (skipWhy) return;
  tmp = mkdtempSync(join(realTmpdir(), 'cst-ix-'));
  state = join(tmp, 'state');
  repo = join(tmp, 'demo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const grammars = join(state, 'state', 'code-index', 'grammars');
  mkdirSync(dirname(grammars), { recursive: true });
  try {
    if (process.env.AGENT_COMPANION_TEST_GRAMMARS) {
      try { symlinkSync(process.env.AGENT_COMPANION_TEST_GRAMMARS, grammars, 'junction'); } catch { cpSync(process.env.AGENT_COMPANION_TEST_GRAMMARS, grammars, { recursive: true }); }
    } else {
      const r = await ensureAll(undefined, { dir: grammars, timeoutMs: 120_000, fetchImpl: globalThis.fetch });
      if (!r.runtime.ok || !Object.values(r.grammars).every((g) => g.ok)) skipWhy = 'grammars could not be installed (offline?)';
    }
  } catch { skipWhy = 'grammars could not be installed (offline?)'; }
  if (skipWhy) return;
  writeFileSync(join(repo, 'src', 'users.js'), 'export function fetchUserRecord(id) {\n  return lookupTable[id];\n}\n');
  writeFileSync(join(repo, 'src', 'other.js'), 'import { fetchUserRecord } from "./users.js";\nexport const x = fetchUserRecord(2);\n');
  gitIn(['init', '-q', '-b', 'main']);
  gitIn(['config', 'user.email', 'ci-test']); gitIn(['config', 'user.name', 'ci-test']); gitIn(['config', 'core.autocrlf', 'false']);
  gitIn(['add', '.']); gitIn(['commit', '-q', '-m', 'init']);
  const env = { ...process.env, AGENT_COMPANION_STATE_DIR: state, RESOURCE_QUEUE: '0', CLAUDE_CODE_SESSION_ID: 'cst-test' };
  const b = spawnSync(process.execPath, [CLI, 'build', '--root', repo], { cwd: repo, env, windowsHide: true, encoding: 'utf8' });
  if (!/build: 1 view/.test(b.stdout || '')) skipWhy = 'index build failed: ' + String(b.stdout || '') + String(b.stderr || '').slice(0, 200);
  savedState = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
});
after(() => {
  if (savedState !== undefined) process.env.AGENT_COMPANION_STATE_DIR = savedState;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const T = (name, fn) => test(name, async (t) => { if (skipWhy) return t.skip(skipWhy); await fn(t); });

T('lookup: a fresh view answers with file and line, definitions first', async () => {
  const got = await lookup(repo, ['fetchUserRecord'], { deadlineMs: 20_000 });
  assert.equal(got.index_state, 'fresh', JSON.stringify(got));
  assert.deepEqual(got.hits[0].places[0], { path: 'src/users.js', line: 1, kind: 'function', def: true });
  assert.ok(got.paths.includes('src/users.js') && got.paths_total === got.paths.length);
  assert.match(answerText(got.hits), /^\[code-search\] From the code index: fetchUserRecord: src\/users\.js:1 \(function\)/);
});

T('lookup: a definition goes ahead of a text match that search() listed first; the name is compared ignoring case', async () => {
  const search = () => ({ ok: true, hits: [
    { type: 'text', path: 'src/other.js', line: 1, snippet: 'import { fetchUserRecord }' },
    { type: 'def', path: 'src/users.js', start: 1, name: 'FetchUserRecord', kind: 'function' }] });
  const got = await lookup(repo, ['fetchUserRecord'], { deadlineMs: 20_000, search });
  assert.deepEqual(got.hits[0].places.map((p) => [p.path, !!p.def]), [['src/users.js', true], ['src/other.js', false]]);
});

T('lookup: no match for any name gives no hits and no text', async () => {
  const got = await lookup(repo, ['nothingCalledThis'], { deadlineMs: 20_000 });
  assert.deepEqual([got.index_state, got.hits, got.paths_total, answerText(got.hits)], ['fresh', [], 0, '']);
});

T('lookup: a search that throws is an error, a slow one a timeout', async () => {
  assert.equal((await lookup(repo, ['alpha'], { search: () => { throw new Error('boom'); } })).index_state, 'error');
  let clock = 0;
  const slow = () => { clock += 500; return { ok: true, hits: [] }; };
  const got = await lookup(repo, ['alpha', 'beta'], { search: slow, now: () => clock });
  assert.deepEqual([got.index_state, got.hits, got.lookup_ms], ['timeout', [], 500]);
});

T('lookup: a folder with no live view, and a missing index file', async () => {
  assert.equal((await lookup(elig, ['alpha'])).index_state, 'no_view');
  const keep = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = join(tmp, 'empty-state');
  try { assert.equal((await lookup(repo, ['alpha'])).index_state, 'no_index'); } finally { process.env.AGENT_COMPANION_STATE_DIR = keep; }
});

T('lookup: pending dirty marks, then a moved head', async () => {
  const dir = join(state, 'state', 'code-index', 'dirty');
  mkdirSync(dir, { recursive: true });
  const mark = join(dir, hashId(normPath(repo)) + '.jsonl');
  writeFileSync(mark, '{}\n');
  assert.equal((await lookup(repo, ['fetchUserRecord'])).index_state, 'dirty');
  rmSync(mark);
  gitIn(['commit', '-q', '--allow-empty', '-m', 'next']);
  assert.equal((await lookup(repo, ['fetchUserRecord'])).index_state, 'stale');
});
