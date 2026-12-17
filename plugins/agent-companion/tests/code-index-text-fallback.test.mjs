// Code search when the index cannot answer for this folder: one line saying why, then a text search of the folder's own files (and never
// another checkout's hits). One test per state of the table, as text and as --json; then the text search itself (git missing, failing or out of
// time, names with regex characters, quotes or a leading dash, the output limits, a file not yet committed) and the empty query with --path.
// Temporary store and temporary git repos with a plain parser (made-up data only); no worker is started (a marker held by this test stands in).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb } from '../scripts/lib/code-index/db.mjs';
import { reindexView } from '../scripts/lib/code-index/indexer.mjs';
import { claimPending, pendingPath, pendingScope } from '../scripts/lib/code-index/index-worker.mjs';
import { MAIN_COPY_NOTE } from '../scripts/lib/code-index/new-views.mjs';
import { unrewriteMsysQuery } from '../scripts/code-index.mjs';
import { NEXT_STEP } from '../scripts/lib/code-index/search.mjs';
import { textFallback, incompleteState, canFallBack, pathInside, STATE_WHY, FALLBACK_MS } from '../scripts/lib/code-index/text-fallback.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const CLI = fileURLToPath(new URL('../scripts/code-index.mjs', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-tf-')));
test.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

const G = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
const git = (cwd, ...a) => execFileSync('git', [...G, ...a], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, body) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, body); };
const plainParser = { name: 'plain@1', parse: () => ({ parse: 'ok', symbols: [], xrefs: [] }) };
const repoWith = (name, files) => {
  const d = join(root, name); mkdirSync(d, { recursive: true }); git(d, 'init', '-q', '-b', 'main');
  for (const [rel, body] of Object.entries(files)) put(d, rel, body);
  git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', 'c1');
  return d;
};

const state = join(root, 'store');
const ci = join(state, 'state', 'code-index');
mkdirSync(ci, { recursive: true });
const dbPath = join(ci, 'code.db');
const emptyState = join(root, 'store-none'); // a store with no code.db: "no index"
mkdirSync(emptyState, { recursive: true });
process.env.AGENT_COMPANION_STATE_DIR = state;
process.env.CLAUDE_PLUGIN_OPTION_CODE_STORE = 'true';
const childEnv = (extra = {}) => ({ ...process.env, RESOURCE_QUEUE: '0', CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', ...extra });
const cli = (args, cwd, extra = {}) => new Promise((resolve) => {
  const t0 = Date.now();
  const c = spawn(process.execPath, [CLI, ...args], { cwd, env: childEnv(extra), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  c.stdout.on('data', (d) => { stdout += d; });
  c.stderr.on('data', (d) => { stderr += d; });
  c.on('close', (status) => resolve({ status, stdout, stderr, ms: Date.now() - t0 }));
});
const first = (r) => r.stdout.split('\n')[0];

const main = repoWith('demo', {
  'src/keep.js': 'export function keeper() { return 2; }\n',
  'src/other.js': 'export function other() { return 3; }\n',
  'notes.txt': '# Demo\nkeeper is described here.\n',
});
// A folder the index never heard of (not a worktree of anything indexed).
const lone = repoWith('lone', { 'lib/solo.js': 'export function soloFunction() { return 1; }\n', 'docs/solo.md': 'soloFunction is documented.\n' });
let wts = 0;
const newWorktree = () => { const w = join(root, `wt-${wts++}`); git(main, 'worktree', 'add', '-q', '-b', `w-${wts}`, w); return w; };
const markerOf = (wt) => pendingPath('wtview', pendingScope({ kind: 'wtview', root: wt }));
const holdMarker = (wt) => { rmSync(markerOf(wt), { force: true }); const m = claimPending('wtview', Date.now(), pendingScope({ kind: 'wtview', root: wt })); assert.ok(m, 'marker taken'); return () => rmSync(markerOf(wt), { force: true }); };
const indexMain = async () => { const db = openCodeDb({ path: dbPath }); try { await reindexView(db, main, { parser: plainParser }); } finally { closeDb(db); } };
const WAIT = { CODE_INDEX_NEWVIEW_WAIT_MS: '300' };

test('the one-line reasons are the table\'s, and the state is decided as the table says', () => {
  assert.deepEqual(Object.keys(STATE_WHY).sort(), ['building', 'no-index', 'not-indexed', 'not-up-to-date']);
  const other = { started: true };
  assert.equal(incompleteState({ borrowed: true, kick: other }, { empty: false }), 'building');
  assert.equal(incompleteState({ borrowed: true, kick: { reason: 'pending' } }, { empty: false }), 'building');
  assert.equal(incompleteState({ borrowed: true, kick: { reason: 'excluded' } }, { empty: false }), 'not-indexed');
  assert.equal(incompleteState({ borrowed: true, kick: other, wait: { why: 'no-view-expected' } }, { empty: false }), 'not-indexed');
  assert.equal(incompleteState({ borrowed: false, view: { path: 'x' }, partial: true }, { empty: true }), 'not-up-to-date');
  assert.equal(incompleteState({ borrowed: false, view: { path: 'x' }, partial: true }, { empty: false }), '', 'partial with hits is trusted');
  assert.equal(incompleteState({ borrowed: false, view: { path: 'x' }, partial: false }, { empty: true }), '', 'up to date and empty: unchanged');
  assert.equal(incompleteState({ borrowed: false, view: null, partial: false }, { empty: true }), 'not-indexed');
});

test('which searches may fall back to text', () => {
  assert.equal(canFallBack({ query: 'x' }), true);
  for (const kind of ['any', 'def', 'refs', 'text']) assert.equal(canFallBack({ kind, query: 'x', scope: 'here' }), true, kind);
  for (const kind of ['transcript', 'memory', 'file']) assert.equal(canFallBack({ kind, query: 'x' }), false, kind);
  assert.equal(canFallBack({ query: 'x', scope: 'all' }), false);
  assert.equal(canFallBack({ query: 'x', cursor: 'abc' }), false, 'a later page');
  assert.equal(canFallBack({ query: '  ' }), false);
});

test('--path inside the checkout as a relative path; outside it is null', () => {
  assert.equal(pathInside('C:/r/demo', ''), '');
  assert.equal(pathInside('C:/r/demo', './src\\a'), 'src/a');
  assert.equal(pathInside('C:/r/demo', 'C:/r/demo/src'), 'src');
  assert.equal(pathInside('C:/r/demo', 'c:\\R\\Demo'), '');
  assert.equal(pathInside('C:/r/demo', 'C:/r/other/src'), null);
  assert.equal(pathInside('C:/r/demo', '../x'), null);
  assert.equal(pathInside('C:/r/demo', '.'), '', '. is the whole checkout');
  assert.equal(pathInside('C:/r/demo', './'), '');
  assert.equal(pathInside('C:/r/demo', '~/x'), null, 'a home path cannot limit this search');
  assert.equal(pathInside('C:/r/demo', '~'), null);
  assert.equal(pathInside('C:/r/demo', '.hidden'), '.hidden', 'a dot folder is still a folder');
});

test('state: no index at all: the old line is replaced by the reason and a text search of this folder', { skip }, async () => {
  const r = await cli(['search', 'keeper'], main, { AGENT_COMPANION_STATE_DIR: emptyState });
  assert.equal(first(r), 'index: no code index yet (code-index.mjs build); this is a text search of its files instead', r.stdout + r.stderr);
  assert.match(r.stdout, /^text src\/keep\.js:1 export function keeper/m);
  assert.match(r.stdout, /^text notes\.txt:2 /m);
  assert.ok(r.stdout.indexOf('src/keep.js') < r.stdout.indexOf('notes.txt'), 'the declaring line before the document');
  assert.ok(!/error:/.test(r.stdout));
  const j = await cli(['search', 'keeper', '--json'], main, { AGENT_COMPANION_STATE_DIR: emptyState });
  const o = JSON.parse(j.stdout);
  assert.equal(o.ok, true); assert.equal(o.index, 'none');
  assert.equal(o.textSearch.state, 'no-index');
  assert.equal(o.textSearch.note, STATE_WHY['no-index']);
  assert.equal(o.textSearch.hits[0].path, 'src/keep.js'); assert.equal(o.textSearch.hits[0].declares, true);
  assert.deepEqual(o.textSearch.notFound, []);
});

test('state: no index and --path . searches the whole checkout; ~/x is not turned into a false "absent"', { skip }, async () => {
  const r = await cli(['search', 'keeper', '--path', '.'], main, { AGENT_COMPANION_STATE_DIR: emptyState });
  assert.match(r.stdout, /^text src\/keep\.js:1 export function keeper/m, r.stdout + r.stderr);
  assert.ok(!/not in this folder/.test(r.stdout));
  const h = await cli(['search', 'keeper', '--path', '~/x'], main, { AGENT_COMPANION_STATE_DIR: emptyState });
  assert.ok(!/not in this folder/.test(h.stdout), 'a path it cannot limit to is not reported as an absent name');
  assert.match(h.stdout, /^index: none/m);
});

test('state: no index and a name that is in no file: "not in this folder\'s files", an empty answer that is true', { skip }, async () => {
  const r = await cli(['search', 'noSuchNameAnywhere'], main, { AGENT_COMPANION_STATE_DIR: emptyState });
  assert.equal(first(r).startsWith('index: no code index yet'), true, r.stdout);
  assert.ok(r.stdout.includes('not in this folder\'s files: noSuchNameAnywhere'), r.stdout);
  const o = JSON.parse((await cli(['search', 'noSuchNameAnywhere', '--json'], main, { AGENT_COMPANION_STATE_DIR: emptyState })).stdout);
  assert.deepEqual(o.textSearch.notFound, ['noSuchNameAnywhere']); assert.deepEqual(o.textSearch.hits, []);
});

test('state: no index and no checkout (or git missing): the old message stays, never "not in this folder\'s files"', { skip }, async () => {
  const bare = join(root, 'not-a-checkout'); mkdirSync(bare, { recursive: true });
  const a = await cli(['search', 'keeper'], bare, { AGENT_COMPANION_STATE_DIR: emptyState });
  const nogit = await cli(['search', 'keeper'], main, { AGENT_COMPANION_STATE_DIR: emptyState, PATH: bare, Path: bare });
  for (const r of [a, nogit]) {
    assert.ok(r.stdout.startsWith('index: none\nerror: code index not built'), r.stdout + r.stderr);
    assert.ok(!r.stdout.includes('not in this folder'), r.stdout);
  }
});

test('state: folder not indexed: the reason and a text search of this folder, not the hits of the other repositories', { skip }, async () => {
  await indexMain();
  // the indexed repository has the same name as one of the lone folder's functions: it must not show
  put(main, 'src/solo-twin.js', 'export function soloFunction() { return 99; }\n'); git(main, 'add', '-A'); git(main, 'commit', '-q', '-m', 'twin');
  await indexMain();
  const r = await cli(['search', 'soloFunction'], lone, WAIT);
  assert.equal(first(r), 'index: this folder is not indexed; this is a text search of its files instead', r.stdout + r.stderr);
  assert.match(r.stdout, /^text lib\/solo\.js:1 export function soloFunction/m);
  assert.ok(!r.stdout.includes('solo-twin'), 'no hit of another repository');
  const o = JSON.parse((await cli(['search', 'soloFunction', '--json'], lone, WAIT)).stdout);
  assert.equal(o.textSearch.state, 'not-indexed');
  assert.ok(o.textSearch.hits.every((h) => !String(h.path).includes('twin')));
  assert.ok(o.hits !== undefined, 'the existing fields stay');
});

test('state: still being built, wait over: the reason and a text search of the new folder, never the main copy\'s hits', { skip }, async () => {
  await indexMain();
  const wt = newWorktree();
  put(wt, 'src/only-here.js', 'export function onlyInThisWorktree() { return 7; }\n');
  git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'w1');
  const release = holdMarker(wt); // a job that never finishes
  try {
    const r = await cli(['search', 'onlyInThisWorktree'], wt, WAIT);
    assert.equal(first(r), 'index: the index of this folder is still being built; this is a text search of its files instead', r.stdout + r.stderr);
    assert.match(r.stdout, /^text src\/only-here\.js:1 export function onlyInThisWorktree/m);
    const k = await cli(['search', 'keeper', '--kind', 'text'], wt, WAIT);
    assert.ok(!k.stdout.includes(MAIN_COPY_NOTE), 'never the other copy\'s hits');
    assert.match(k.stdout, /^text src\/keep\.js:1 /m, 'this folder\'s own copy of the same file');
    const j = JSON.parse((await cli(['search', 'onlyInThisWorktree', '--json'], wt, WAIT)).stdout);
    assert.equal(j.textSearch.state, 'building');
    assert.equal(j.textSearch.hits[0].path, 'src/only-here.js');
    // the telemetry row says the index did not answer (from: none), not "main-copy"
    const rows = readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.action === 'query');
    assert.equal(rows.at(-1).from, 'none', JSON.stringify(rows.at(-1)));
  } finally { release(); }
});

test('state: partial and empty: the reason and a text search; partial with hits: unchanged; up to date and empty: unchanged', { skip }, async () => {
  await indexMain();
  // A lock held by another live process (this test's own child, killed at the end) makes freshen answer "partial: index writer busy".
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { windowsHide: true, stdio: 'ignore' });
  const lockFile = join(ci, 'lock.json');
  rmSync(lockFile, { force: true });
  writeFileSync(lockFile, JSON.stringify({ pid: holder.pid, at: Date.now() }));
  try {
    const hits = await cli(['search', 'keeper', '--kind', 'text'], main, WAIT);
    assert.match(first(hits), /partial/, hits.stdout);
    assert.ok(!hits.stdout.includes('text search of its files'), 'partial with hits stays as it was');
    const none = await cli(['search', 'absentFromEverywhere'], main, WAIT);
    assert.equal(first(none), 'index: the index of this folder is not up to date; this is a text search of its files instead', none.stdout);
    assert.ok(none.stdout.includes('not in this folder\'s files: absentFromEverywhere'));
    const lit = await cli(['search', 'other'], main, WAIT);
    assert.equal(first(lit).startsWith('index: the index'), false, 'partial with hits');
    const j = JSON.parse((await cli(['search', 'absentFromEverywhere', '--json'], main, WAIT)).stdout);
    assert.equal(j.textSearch.state, 'not-up-to-date');
  } finally { rmSync(lockFile, { force: true }); holder.kill(); }
});

test('state: up to date and empty: no text search, the plain "no matches"', { skip }, async () => {
  await indexMain();
  const r = await cli(['search', 'absentFromEverywhere'], main, WAIT);
  assert.ok(!r.stdout.includes('text search of its files'), r.stdout);
  assert.ok(!r.stdout.includes('not in this folder'), r.stdout);
  const j = JSON.parse((await cli(['search', 'absentFromEverywhere', '--json'], main, WAIT)).stdout);
  assert.equal(j.textSearch, undefined);
  assert.equal(j.empty, true);
});

test('an empty query with --path to one file prints that file\'s outline; a folder keeps the "empty query" error', { skip }, async () => {
  await indexMain();
  const r = await cli(['search', '--path', 'src/keep.js'], main, WAIT);
  assert.ok(!/empty query/.test(r.stdout), r.stdout);
  assert.ok(r.stdout.includes('src/keep.js'), r.stdout);
  const o = JSON.parse((await cli(['search', '--path', 'src/keep.js', '--json'], main, WAIT)).stdout);
  assert.notEqual(o.ok, false);
  const d = await cli(['search', '--path', 'src'], main, WAIT);
  assert.ok(/empty query/.test(d.stdout), d.stdout);
});

// ---- the text search itself ----
const tfRepo = repoWith('tf', {
  'src/a.js': 'const re = /a.b(c)/;\nconst aXb = 1;\n',
  'src/quote.js': 'const s = "it\'s \\"quoted\\"";\nlet -rf = 1; // --force\n',
  'src/decl.js': 'export function Widget() {}\n// Widget used\n',
});

test('names with regex characters, quotes or a leading dash are plain text: nothing is read as a pattern or an option', () => {
  const dot = textFallback('a.b(c)', tfRepo);
  assert.equal(dot.ok, true);
  assert.deepEqual(dot.hits.map((h) => `${h.path}:${h.line}`), ['src/a.js:1']);
  const loose = textFallback('a.b', tfRepo);
  assert.deepEqual(loose.hits.map((h) => h.path + ':' + h.line), ['src/a.js:1'], '"a.b" does not match aXb');
  const q = textFallback('it\'s', tfRepo);
  assert.equal(q.hits[0].path, 'src/quote.js');
  const dq = textFallback('"quoted\\"', tfRepo);
  assert.equal(dq.hits[0].path, 'src/quote.js');
  const dash = textFallback('-rf', tfRepo);
  assert.equal(dash.ok, true);
  assert.equal(dash.hits[0].path, 'src/quote.js');
  const opt = textFallback('--force', tfRepo);
  assert.equal(opt.hits[0].path, 'src/quote.js');
  const shell = textFallback('$(touch pwned); `x` | &', tfRepo);
  assert.equal(shell.ok, true);
});

test('a name that is nowhere is reported as absent only when the search finished', () => {
  const r = textFallback('NoSuchThing', tfRepo);
  assert.deepEqual(r.notFound, ['NoSuchThing']);
  assert.ok(r.lines.includes('not in this folder\'s files: NoSuchThing'));
});

test('declaring lines first, then the other lines; a file named like the query is listed', () => {
  const r = textFallback('Widget', tfRepo);
  assert.equal(r.hits[0].declares, true); assert.equal(r.hits[0].line, 1);
  assert.equal(r.hits[1].declares, undefined);
  put(tfRepo, 'src/widget-panel.js', 'x\n');
  const f = textFallback('widget-panel', tfRepo);
  assert.ok(f.hits.some((h) => h.type === 'file' && h.path === 'src/widget-panel.js'), JSON.stringify(f.hits));
  rmSync(join(tfRepo, 'src/widget-panel.js'));
});

test('a file not yet committed or added is searched too; an ignored one is not', () => {
  put(tfRepo, 'src/fresh-untracked.js', 'export const brandNewName = 1;\n');
  put(tfRepo, '.gitignore', 'ignored.txt\n');
  put(tfRepo, 'ignored.txt', 'brandNewName\n');
  const r = textFallback('brandNewName', tfRepo);
  assert.deepEqual(r.hits.map((h) => h.path), ['src/fresh-untracked.js']);
  rmSync(join(tfRepo, 'src/fresh-untracked.js')); rmSync(join(tfRepo, 'ignored.txt')); rmSync(join(tfRepo, '.gitignore'));
});

test('--path limits the search to a folder or file', () => {
  const r = textFallback('Widget', tfRepo, { path: 'src/decl.js' });
  assert.ok(r.hits.length > 0 && r.hits.every((h) => h.path === 'src/decl.js'));
  const none = textFallback('Widget', tfRepo, { path: 'src/a.js' });
  assert.deepEqual(none.notFound, ['Widget']);
});

test('output limits: 20 lines in all, 8 per name, 2 per file, 160 characters a line, and the rest is counted', () => {
  const files = {};
  for (let i = 0; i < 30; i++) files[`pkg/f${String(i).padStart(2, '0')}.js`] = `${'// manyHits '.repeat(1)}${'x'.repeat(300)}\n// manyHits again\n// manyHits third\n`;
  const d = repoWith('many', files);
  const r = textFallback('manyHits', d);
  assert.equal(r.ok, true);
  assert.ok(r.hits.length <= 8, `one name: at most 8 lines (${r.hits.length})`);
  const perFile = {}; for (const h of r.hits) perFile[h.path] = (perFile[h.path] || 0) + 1;
  assert.ok(Object.values(perFile).every((n) => n <= 2), JSON.stringify(perFile));
  assert.ok(r.hits.every((h) => h.text.length <= 160));
  assert.ok(r.more.length === 1 && r.more[0].count > 0, 'the lines not shown are counted');
  assert.ok(r.lines.some((l) => /more lines? of manyHits: git grep -n -F -e 'manyHits'/.test(l)));
  // six names: the total stays at 20 lines
  const names = ['manyHits', 'again', 'third', 'pkg', 'xxxxxxxx', 'js'].join(' ');
  const six = textFallback(names, d);
  assert.ok(six.hits.length <= 20, String(six.hits.length));
});

test('git missing, failing or out of time: not ok, so the caller keeps its old message', () => {
  const nogit = textFallback('Widget', tfRepo, { git: [join(root, 'no-such-git-binary')] });
  assert.equal(nogit.ok, false);
  const script = join(root, 'fake-git.mjs');
  writeFileSync(script, 'process.stderr.write("fatal: broken\\n"); process.exit(128);\n');
  const failing = textFallback('Widget', tfRepo, { git: [process.execPath, script] });
  assert.equal(failing.ok, false);
  assert.ok(failing.why.includes('128'), failing.why);
  const slow = join(root, 'slow-git.mjs');
  writeFileSync(slow, 'setTimeout(() => {}, 15000);\n');
  const t0 = Date.now();
  const timed = textFallback('Widget', tfRepo, { git: [process.execPath, slow], limitMs: 400 });
  assert.equal(timed.ok, false);
  assert.ok(Date.now() - t0 < 5000, `gave up at the limit (${Date.now() - t0} ms)`);
  assert.equal(FALLBACK_MS, 3000);
});

test('a name that was not finished is never reported as absent when git grep runs out of time', () => {
  // ls-files answers, grep takes too long: the answer says it stopped and lists no name as absent
  const script = join(root, 'half-git.mjs');
  writeFileSync(script, 'const a = process.argv; if (a.includes("ls-files")) { console.log("src/a.js"); process.exit(0); }\nsetTimeout(() => {}, 15000);\n');
  const r = textFallback('Widget', tfRepo, { git: [process.execPath, script], limitMs: 1500 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.notFound, []); assert.equal(r.cut, true); assert.ok(r.lines.some((l) => l.startsWith('text search stopped at its limit')));
});

test('a query that Git Bash rewrote to the Git install folder is searched as typed', () => {
  const env = { MSYSTEM: 'MINGW64', EXEPATH: 'C:\\Program Files\\Git' };
  assert.deepEqual(unrewriteMsysQuery(['C:/Program Files/Git/api/users'], env), ['/api/users']);
  assert.deepEqual(unrewriteMsysQuery(['c:\\program files\\git\\api'], env), ['/api'], 'case and slash style ignored');
  assert.deepEqual(unrewriteMsysQuery(['C:/Program Files/Git/api', 'more'], env), ['/api', 'more']);
  assert.deepEqual(unrewriteMsysQuery(['C:/Program Files/Git/api'], { EXEPATH: env.EXEPATH }), ['C:/Program Files/Git/api'], 'not in an MSYS shell');
  assert.deepEqual(unrewriteMsysQuery(['C:/Program Files/Gitlab/x'], env), ['C:/Program Files/Gitlab/x'], 'another folder with the same start');
  assert.deepEqual(unrewriteMsysQuery(['C:/Program Files/Git'], env), ['C:/Program Files/Git'], 'the folder itself is not a rewritten word');
  assert.deepEqual(unrewriteMsysQuery(['fetchUser'], env), ['fetchUser']);
  assert.deepEqual(unrewriteMsysQuery([], env), []);
});

// ---- a qualified name in a partial index, a sentence without a name, and --json when the text search answered ----
const withPartial = async (fn) => {
  { const db = openCodeDb({ path: dbPath }); try { db.prepare('UPDATE view SET swept_at = NULL').run(); } finally { closeDb(db); } } // a sweep is due, so the busy lock makes the answer partial
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { windowsHide: true, stdio: 'ignore' });
  const lockFile = join(ci, 'lock.json');
  rmSync(lockFile, { force: true });
  writeFileSync(lockFile, JSON.stringify({ pid: holder.pid, at: Date.now() }));
  try { await fn(); } finally { rmSync(lockFile, { force: true }); holder.kill(); }
};

test('incompleteState: a last-part answer counts as empty for a partial index, and only there', () => {
  const fr = { borrowed: false, view: { path: 'x' }, partial: true };
  assert.equal(incompleteState(fr, { empty: false, lastPart: 'b' }), 'not-up-to-date');
  assert.equal(incompleteState(fr, { empty: false }), '');
  assert.equal(incompleteState({ ...fr, partial: false }, { empty: false, lastPart: 'b' }), '', 'up to date: the last-part answer stands');
});

test('partial index: a qualified name found only by its last part is looked up as text; found there, the text answer wins', { skip }, async () => {
  await indexMain();
  put(main, 'src/late.js', 'export const x = Gadget.keeper(1);\n'); // not indexed: the index is partial
  await withPartial(async () => {
    const r = await cli(['search', 'Gadget.keeper'], main, WAIT);
    assert.equal(first(r), 'index: the index of this folder is not up to date; this is a text search of its files instead', r.stdout);
    assert.match(r.stdout, /^text src\/late\.js:1 /m);
    const j = JSON.parse((await cli(['search', 'Gadget.keeper', '--json'], main, WAIT)).stdout);
    assert.equal(j.textSearch.state, 'not-up-to-date');
    assert.equal(j.textSearch.hits[0].path, 'src/late.js');
  });
  rmSync(join(main, 'src/late.js'));
});

test('partial index: a qualified name the text search does not find either keeps the last-part reply as it is', { skip }, async () => {
  await indexMain();
  await withPartial(async () => {
    const r = await cli(['search', 'Missing.keeper'], main, WAIT);
    assert.ok(!r.stdout.includes('text search of its files'), r.stdout);
    assert.ok(!r.stdout.includes('not in this folder'), r.stdout);
    assert.match(r.stdout, /searched its last part, keeper/, r.stdout);
    assert.match(first(r), / partial$/, 'the index was partial: ' + r.stdout);
    const j = JSON.parse((await cli(['search', 'Missing.keeper', '--json'], main, WAIT)).stdout);
    assert.equal(j.textSearch, undefined);
    assert.equal(j.lastPart, 'keeper');
  });
});

test('a sentence without any name: one line says no text matches it and the next step, not "not in this folder\'s files: <sentence>"', () => {
  const r = textFallback('zzz qqq xyzzy plugh', tfRepo);
  assert.equal(r.ok, true);
  assert.equal(r.sentence, true);
  assert.ok(r.lines.includes(`no text matches the sentence; next: ${NEXT_STEP}`), r.lines.join('\n'));
  assert.ok(!r.lines.join('\n').includes('not in this folder'));
  const one = textFallback('NoSuchThing', tfRepo);
  assert.ok(one.lines.includes('not in this folder\'s files: NoSuchThing'), 'one name: as before');
});

test('--json with a text search answer: hits empty, total 0, empty tells whether the text search found something', { skip }, async () => {
  const found = JSON.parse((await cli(['search', 'soloFunction', '--json'], lone, WAIT)).stdout);
  assert.ok(found.textSearch.hits.length > 0);
  assert.deepEqual(found.hits, []); assert.equal(found.total, 0); assert.equal(found.empty, false); assert.equal(found.has_more, false);
  const none = JSON.parse((await cli(['search', 'noSuchNameAnywhere', '--json'], lone, WAIT)).stdout);
  assert.deepEqual(none.hits, []); assert.equal(none.total, 0); assert.equal(none.empty, true);
  assert.deepEqual(none.textSearch.notFound, ['noSuchNameAnywhere']);
});
