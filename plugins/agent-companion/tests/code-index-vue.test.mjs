// Code index: .vue files. Symbols and calls come from the script blocks, with the line numbers of the real file.
// Real parsing needs the pinned grammars (installed into a temp dir, or AGENT_COMPANION_TEST_GRAMMARS); those tests skip when they cannot be had.
import './helpers.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseFile, resetParsers, vueScript } from '../scripts/lib/code-index/parse.mjs';
import { ensureAll, grammarStatus, languageForExtension, loadPins, pinDir } from '../scripts/lib/code-index/grammars.mjs';
import { sqliteAvailable, openCodeDb, closeDb, setMeta, getMeta } from '../scripts/lib/code-index/db.mjs';
import { workLanguages } from '../scripts/lib/code-index/index-worker.mjs';
import { reindexView, refillBatch, refillCounts } from '../scripts/lib/code-index/indexer.mjs';

const nodeOk = Number(process.versions.node.split('.')[0]) >= 22;
let dir = null, ownDir = null;
before(async () => {
  if (!nodeOk) return;
  if (process.env.AGENT_COMPANION_TEST_GRAMMARS) { dir = process.env.AGENT_COMPANION_TEST_GRAMMARS; return; }
  ownDir = mkdtempSync(join(tmpdir(), 'ci-vue-'));
  try {
    const r = await ensureAll(undefined, { dir: ownDir, timeoutMs: 120_000, fetchImpl: globalThis.fetch });
    if (r.runtime.ok && Object.values(r.grammars).every((g) => g.ok)) dir = ownDir;
  } catch { /* stays null */ }
});
after(() => { resetParsers(); if (ownDir) rmSync(ownDir, { recursive: true, force: true }); });

const parse = (text, extra = {}) => parseFile(text, { path: 'Widget.vue', dir, ...extra });
const byName = (r) => Object.fromEntries(r.symbols.map((s) => [s.name, s]));

test('the vue extension is a language of its own; the script blocks keep their lines', () => {
  assert.deepEqual(languageForExtension('.vue'), { language: 'vue', grammar: 'javascript' });
  const text = '<template>\n  <p>{{ x }}</p>\n</template>\n<script>\nfunction a() {}\n</script>\n';
  const v = vueScript(text);
  assert.equal(v.lang, 'javascript');
  assert.equal(v.text.split('\n').length, text.split('\n').length);
  assert.equal(v.text.split('\n')[4], 'function a() {}');
  assert.equal(v.text.split('\n')[1].trim(), '');
  assert.equal(vueScript('<script setup lang="ts">let a: number</script>').lang, 'typescript');
  assert.equal(vueScript('<script lang="tsx">x</script>').lang, 'tsx');
  assert.equal(vueScript('<script src="a.js" />\n<template></template>').text.trim(), '');
  assert.equal(vueScript('<script setup generic="T extends Map<string, number>" lang=\'ts\'>x</script>').lang, 'typescript');
});

test('one script block: definitions and calls on the lines of the file', async (t) => {
  if (!dir) return t.skip('grammars not available');
  const r = await parse('<template>\n  <button @click="greet">Hi</button>\n</template>\n\n<script>\nexport default {\n  name: "Widget",\n};\nfunction greet(name) {\n  return shout(name);\n}\nfunction shout(s) { return s; }\n</script>\n<style>\n.a { color: red; }\n</style>\n');
  assert.equal(r.parse, 'ok', r.reason);
  assert.equal(r.language, 'vue');
  const s = byName(r);
  assert.equal(s.greet.kind, 'function');
  assert.equal(s.greet.start_line, 9);
  assert.equal(s.shout.start_line, 12);
  assert.ok(r.refs.some((x) => x.name === 'shout' && x.kind === 'call' && x.line === 10));
  assert.ok(r.idents.includes('button'), 'template words stay searchable as text');
});

test('script setup, both blocks, and lang="ts"', async (t) => {
  if (!dir) return t.skip('grammars not available');
  const setup = await parse('<script setup lang="ts">\ninterface Props { id: number }\nconst props = defineProps<Props>();\nfunction toggle(open: boolean): void { flip(open); }\n</script>\n<template><i/></template>\n');
  assert.equal(setup.parse, 'ok');
  const s = byName(setup);
  assert.equal(s.Props.kind, 'interface');
  assert.equal(s.toggle.start_line, 4);
  assert.ok(setup.refs.some((x) => x.name === 'flip' && x.kind === 'call'));
  const both = await parse('<script>\nexport function plain() {}\n</script>\n\n<script setup>\nfunction inSetup() { plain(); }\n</script>\n');
  const b = byName(both);
  assert.equal(b.plain.start_line, 2);
  assert.equal(b.inSetup.start_line, 6);
  assert.ok(both.refs.some((x) => x.name === 'plain' && x.line === 6));
});

test('no script block, empty file, Windows line endings', async (t) => {
  if (!dir) return t.skip('grammars not available');
  const none = await parse('<template><div>hello</div></template>\n<style>.a{}</style>\n');
  assert.equal(none.parse, 'ok');
  assert.deepEqual(none.symbols, []);
  assert.ok(none.idents.includes('hello'));
  const empty = await parse('');
  assert.equal(empty.parse, 'ok');
  assert.deepEqual(empty.symbols, []);
  const crlf = await parse('<template>\r\n<p/>\r\n</template>\r\n<script>\r\nfunction a() {}\r\nfunction b() { a(); }\r\n</script>\r\n');
  const c = byName(crlf);
  assert.equal(c.a.start_line, 5);
  assert.equal(c.b.start_line, 6);
});

test('a </script> in a string ends the block, as in a browser; the file is never an error', async (t) => {
  if (!dir) return t.skip('grammars not available');
  const r = await parse('<script>\nfunction before() {}\nconst s = "</script>";\nfunction after() {}\n</script>\n');
  assert.notEqual(r.parse, 'error');
  const s = byName(r);
  assert.equal(s.before.start_line, 2);
  assert.equal(s.after, undefined, 'after the first </script> the rest is not script');
});

test('a file above the parse limit is stored as text only', async (t) => {
  if (!dir) return t.skip('grammars not available');
  const r = await parse('<script>\nfunction a() {}\n</script>\n', { maxBytes: 10 });
  assert.equal(r.parse, 'idents-only');
  assert.equal(r.reason, 'size');
  assert.equal(r.language, 'vue');
});

// A fake install (marker plus empty files): enough for grammarStatus, which only checks that the files are there.
function fakeInstall(ids, { runtime = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-vue-fake-'));
  const cfg = loadPins();
  const put = (pin, files) => {
    const d = pinDir(pin, root);
    mkdirSync(d, { recursive: true });
    for (const f of files) writeFileSync(join(d, f), '');
    writeFileSync(join(d, '.verified'), `${pin.integrity}\n`);
  };
  if (runtime) put(cfg.runtime, cfg.runtime.files.filter((f) => f !== 'package.json').concat('package.json'));
  for (const id of ids) put(cfg.grammars[id], Object.values(cfg.grammars[id].languages).map((l) => l.wasm));
  return root;
}

test('grammarStatus lists vue only when both the JavaScript and the TypeScript grammars are ready', () => {
  const made = [];
  try {
    const none = fakeInstall([]); made.push(none);
    assert.equal(grammarStatus({ dir: none }).languages.includes('vue'), false);
    const js = fakeInstall(['javascript']); made.push(js);
    const stJs = grammarStatus({ dir: js });
    assert.ok(stJs.languages.includes('javascript'));
    assert.equal(stJs.languages.includes('vue'), false, 'a lang="ts" block would come back grammar-missing');
    const ts = fakeInstall(['typescript']); made.push(ts);
    assert.equal(grammarStatus({ dir: ts }).languages.includes('vue'), false);
    const both = fakeInstall(['javascript', 'typescript']); made.push(both);
    assert.equal(grammarStatus({ dir: both }).languages.includes('vue'), true);
  } finally { for (const d of made) rmSync(d, { recursive: true, force: true }); }
});

test('the refill still takes .vue files when only the JavaScript grammar is ready', () => {
  const js = fakeInstall(['javascript']);
  try {
    const st = grammarStatus({ dir: js });
    assert.ok(!st.languages.includes('vue'));
    assert.ok(workLanguages(st).includes('vue'));
    assert.equal(workLanguages(st).filter((l) => l === 'vue').length, 1);
    assert.deepEqual(workLanguages({ languages: [] }), []);
    assert.deepEqual(workLanguages({ languages: ['javascript', 'typescript', 'vue'] }), ['javascript', 'typescript', 'vue']);
  } finally { rmSync(js, { recursive: true, force: true }); }
});

const skipDb = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, windowsHide: true, encoding: 'utf8' });

test('an index built before .vue was a language gets the symbols from the refill, nothing else is re-read', { skip: skipDb }, async (t) => {
  if (!dir) return t.skip('grammars not available');
  const root = mkdtempSync(join(tmpdir(), 'ci-vue-idx-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'Card.vue'), '<template><p/></template>\n<script>\nfunction openCard() {}\n</script>\n');
  writeFileSync(join(repo, 'util.js'), 'function helper() {}\n');
  git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x');
  const dbPath = join(root, 'code.db');
  const real = { name: 'parse.mjs', parse: ({ path, text, lang }) => parseFile(text, { language: lang, path, dir }) };
  try {
    // The older version: no parser language for .vue, so the file is stored as text with lang NULL.
    let db = openCodeDb({ path: dbPath });
    try {
      await reindexView(db, repo, { parser: { name: 'old', languageFor: (p) => (p.endsWith('.js') ? 'javascript' : null), parse: async () => null } });
      db.prepare("UPDATE content SET lang = NULL WHERE lang = 'vue'").run();
      db.prepare("DELETE FROM meta WHERE key = 'vue-lang-at'").run();
    } finally { closeDb(db); }
    db = openCodeDb({ path: dbPath }); // this version opens the store: the .vue rows get their language
    try {
      assert.ok(Number(getMeta(db, 'vue-lang-at')) > 0);
      const rows = db.prepare('SELECT c.lang, v.path FROM content c JOIN view_file v ON v.content_id = c.content_id ORDER BY v.path').all().map((r) => `${r.path}:${r.lang}`);
      assert.deepEqual(rows, ['Card.vue:vue', 'util.js:javascript']);
      assert.equal(refillCounts(db, ['vue']).byLanguage.vue, 1);
      const r = await refillBatch(db, { parser: real, languages: ['vue'] });
      assert.equal(r.filled, 1);
      const syms = db.prepare("SELECT n.name, s.start_line FROM symbol s JOIN name n ON n.name_id = s.name_id JOIN content c ON c.content_id = s.content_id WHERE c.lang = 'vue'").all();
      assert.deepEqual(syms.map((x) => [x.name, x.start_line]), [['openCard', 3]]);
      assert.equal(db.prepare("SELECT parse FROM content WHERE lang = 'javascript'").get().parse, 'idents-only', 'a row of another language is not touched');
    } finally { closeDb(db); }
    // An older version sharing the store rewrites the row (a retry pass) or stores a new .vue file: lang NULL again. This version finds it at a
    // later open, at most once an hour, and a row an older version did not touch stays as it is.
    db = openCodeDb({ path: dbPath });
    try {
      db.prepare("UPDATE content SET lang = NULL WHERE lang = 'vue'").run();
      db.prepare("UPDATE content SET parser = 'x' WHERE lang = 'javascript'").run();
    } finally { closeDb(db); }
    db = openCodeDb({ path: dbPath });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM content WHERE lang = 'vue'").get().n, 0, 'checked less than an hour ago: not again yet');
      setMeta(db, 'vue-lang-at', Date.now() - 3700_000);
    } finally { closeDb(db); }
    db = openCodeDb({ path: dbPath });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM content WHERE lang = 'vue'").get().n, 1);
      assert.equal(db.prepare("SELECT parser FROM content WHERE lang = 'javascript'").get().parser, 'x');
    } finally { closeDb(db); }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
});

test('the status line counts .vue as a file the refill fills, not one that waits, when only the JavaScript grammar is ready', { skip: skipDb }, async () => {
  const js = fakeInstall(['javascript']);
  const root = mkdtempSync(join(tmpdir(), 'ci-vue-state-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'Card.vue'), '<template><p/></template>\n<script>\nfunction openCard() {}\n</script>\n');
  git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x');
  const db = openCodeDb({ path: join(root, 'code.db') });
  try {
    await reindexView(db, repo, { parser: { name: 'old', languageFor: (p) => (p.endsWith('.vue') ? 'vue' : null), parse: async () => null } });
    const { symbolsState } = await import('../scripts/lib/code-index/symbols-state.mjs');
    const s = symbolsState(db, { dir: js, cfg: loadPins() });
    assert.equal(s.waiting, 0, 'the refill takes .vue with the JavaScript grammar');
    assert.equal(s.pending, 1);
    assert.equal(s.state, 'filling');
  } finally { closeDb(db); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); rmSync(js, { recursive: true, force: true }); }
});
