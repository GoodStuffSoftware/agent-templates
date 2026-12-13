// Code index parser (ADR 0011, L6). Fallback tests run offline; real parsing installs the pinned runtime and grammars into
// a temp dir and skips cleanly when the network (or node) does not allow it. AGENT_COMPANION_TEST_GRAMMARS may name an
// already-installed grammars dir to reuse.
import './helpers.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, cpSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseFile, resetParsers, identifiersOnly, MAX_PARSE_BYTES, QUERIES_DIR } from '../scripts/lib/code-index/parse.mjs';
import { ensureAll, pluginVersion } from '../scripts/lib/code-index/grammars.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, 'fixtures', 'code-index-src');
const src = (f) => readFileSync(join(SRC, f), 'utf8');

const nodeOk = Number(process.versions.node.split('.')[0]) >= 22;
let dir = null;       // installed grammars dir, or null when unavailable
let ownDir = null;
let skipWhy = nodeOk ? 'grammars could not be installed (offline?)' : 'node < 22';

before(async () => {
  if (!nodeOk) return;
  if (process.env.AGENT_COMPANION_TEST_GRAMMARS) { dir = process.env.AGENT_COMPANION_TEST_GRAMMARS; return; }
  ownDir = mkdtempSync(join(tmpdir(), 'ci-parse-'));
  try {
    const r = await ensureAll(undefined, { dir: ownDir, timeoutMs: 120_000, fetchImpl: globalThis.fetch });
    if (r.runtime.ok && Object.values(r.grammars).every((g) => g.ok)) dir = ownDir;
  } catch { /* stays null */ }
});
after(() => { resetParsers(); if (ownDir) rmSync(ownDir, { recursive: true, force: true }); });

// ---- offline: the identifiers-only fallback ----------------------------------------------------------------------

test('missing runtime gives identifiers-only with a reason, never throws', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'ci-parse-empty-'));
  try {
    const r = await parseFile('function getUserName() { return fooBar; }', { language: 'javascript', dir: empty });
    assert.equal(r.ok, false);
    assert.equal(r.parse, 'idents-only');
    assert.equal(r.reason, 'runtime-missing');
    assert.equal(r.language, 'javascript');
    assert.equal(r.parser, null);
    assert.deepEqual(r.symbols, []);
    assert.deepEqual(r.refs, []);
    assert.ok(r.idents.includes('getUserName') && r.idents.includes('fooBar'));
  } finally { rmSync(empty, { recursive: true, force: true }); }
});

test('unsupported language and oversize files fall back with reasons', async () => {
  const a = await parseFile('some words here', { path: 'notes.xyz' });
  assert.equal(a.parse, 'idents-only');
  assert.equal(a.reason, 'unsupported-language');
  assert.equal(a.language, null);
  assert.deepEqual(a.idents, ['some', 'words', 'here']);
  const big = await parseFile('x'.repeat(2000), { language: 'python', maxBytes: 1000 });
  assert.equal(big.reason, 'size');
  assert.equal(big.language, 'python');
  assert.ok(MAX_PARSE_BYTES >= 100 * 1024);
});

test('bad input never throws', async () => {
  for (const v of [undefined, null, 42]) {
    const r = await parseFile(v, { language: 'python' });
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.idents));
  }
  const r = await parseFile('x', { language: 'python', cfg: { grammars: null } });
  assert.equal(r.parse, 'error');
  assert.equal(identifiersOnly('a b', 'why').reason, 'why');
});

// ---- real parsing ----------------------------------------------------------------------------------------------

const CASES = [
  { file: 'sample.js', language: 'javascript', symbols: { Counter: 'class', 'Counter.increment': 'method', bump: 'function', double: 'function', run: 'function' }, calls: ['bump', 'double', 'increment'], imports: ['node:fs'] },
  { file: 'sample.ts', language: 'typescript', symbols: { Shape: 'interface', Id: 'type', Color: 'enum', Square: 'class', 'Square.area': 'method', makeSquare: 'function' }, calls: ['helper'], imports: ['./helper'] },
  { file: 'sample.tsx', language: 'tsx', symbols: { Badge: 'function', Panel: 'class', 'Panel.render': 'method' }, calls: [], imports: ['react'] },
  { file: 'sample.py', language: 'python', symbols: { Greeter: 'class', 'Greeter.greet': 'method', format_name: 'function', main: 'function' }, calls: ['format_name', 'basename', 'greet'], imports: ['os', 'collections'] },
  { file: 'sample.cpp', language: 'cpp', symbols: { Circle: 'class', 'Circle.area': 'method', scale: 'function' }, calls: ['scale'], imports: ['vector', 'widget.h'] },
  { file: 'sample.cs', language: 'c-sharp', symbols: { IShape: 'interface', Rect: 'class', 'Rect.Area': 'method' }, calls: ['Mul'], imports: ['System', 'System.Collections.Generic'] },
  { file: 'sample.go', language: 'go', symbols: { Point: 'type', Sum: 'method', add: 'function' }, calls: ['add', 'Println'], imports: ['fmt', 'strings'] },
  { file: 'sample.rs', language: 'rust', symbols: { Store: 'class', Named: 'interface', lookup: 'function' }, calls: ['lookup'], imports: ['std::collections::HashMap'] },
  { file: 'Sample.java', language: 'java', symbols: { Named: 'interface', Sample: 'class', 'Sample.name': 'method', 'Sample.helper': 'method' }, calls: ['helper', 'trim'], imports: ['java.util.List'] },
];

for (const c of CASES) {
  test(`parses ${c.language}`, async (t) => {
    if (!dir) return t.skip(skipWhy);
    const r = await parseFile(src(c.file), { path: c.file, dir });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.parse, 'ok');
    assert.equal(r.language, c.language);
    assert.match(r.parser, /^web-tree-sitter@\d/);
    assert.ok(r.parser.includes('tree-sitter-'));
    const byQual = Object.fromEntries(r.symbols.map((s) => [s.qual, s.kind]));
    for (const [q, k] of Object.entries(c.symbols)) assert.equal(byQual[q], k, `${q} in ${JSON.stringify(byQual)}`);
    for (const s of r.symbols) {
      assert.ok(Number.isInteger(s.ord) && s.start_line >= 1 && s.end_line >= s.start_line);
      assert.match(s.sig_hash, /^[0-9a-f]{8}$/);
      assert.match(s.body_hash, /^[0-9a-f]{8}$/);
      assert.ok(s.sig.length <= 200);
      assert.ok(s.parent_ord === null || s.parent_ord < s.ord);
    }
    assert.deepEqual(r.symbols.map((s) => s.ord), r.symbols.map((_, i) => i));
    const calls = new Set(r.refs.filter((x) => x.kind === 'call').map((x) => x.name));
    for (const n of c.calls) assert.ok(calls.has(n), `call ${n} in ${[...calls]}`);
    const imports = new Set(r.refs.filter((x) => x.kind === 'import').map((x) => x.name));
    for (const n of c.imports) assert.ok(imports.has(n), `import ${n} in ${[...imports]}`);
    for (const x of r.refs) assert.ok(x.in_ord === null || (x.in_ord >= 0 && x.in_ord < r.symbols.length));
    assert.ok(r.idents.length > 0);
  });
}

test('call refs carry the enclosing symbol and nested symbols link to parents', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const r = await parseFile(src('sample.js'), { language: 'javascript', dir });
  const sym = Object.fromEntries(r.symbols.map((s) => [s.qual, s]));
  assert.equal(sym['Counter.increment'].parent_ord, sym.Counter.ord);
  const bumpCall = r.refs.find((x) => x.kind === 'call' && x.name === 'bump');
  assert.equal(bumpCall.in_ord, sym['Counter.increment'].ord);
  assert.equal(bumpCall.line, 6);
  assert.equal(sym.bump.start_line, 10);
  assert.equal(sym.bump.end_line, 12);
  assert.equal(sym.bump.sig, 'function bump(value, step)');
});

test('hashes track edits: body change keeps sig_hash, signature change moves it', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const base = 'function add(a, b) {\n  return a + b;\n}\n';
  const a = (await parseFile(base, { language: 'javascript', dir })).symbols[0];
  const b = (await parseFile(base.replace('a + b', 'b + a'), { language: 'javascript', dir })).symbols[0];
  const c = (await parseFile(base.replace('(a, b)', '(a, b, c)'), { language: 'javascript', dir })).symbols[0];
  assert.equal(a.sig_hash, b.sig_hash);
  assert.notEqual(a.body_hash, b.body_hash);
  assert.notEqual(a.sig_hash, c.sig_hash);
  const ws = (await parseFile(base.replace('  return', '      return'), { language: 'javascript', dir })).symbols[0];
  assert.equal(a.body_hash, ws.body_hash, 'whitespace does not change the hash');
});

test('non-ASCII text keeps signatures and lines intact', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const code = '# café — 日本語\nclass Été:\n    def go(self, x):\n        return x\n';
  const r = await parseFile(code, { language: 'python', dir });
  assert.equal(r.ok, true, r.reason);
  const go = r.symbols.find((s) => s.name === 'go');
  assert.equal(go.sig, 'def go(self, x)');
  assert.equal(go.start_line, 3);
});

test('time cap falls back to identifiers-only; parser instances are reused after it', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const slow = await parseFile(src('sample.py'), { language: 'python', dir, timeoutMs: -1 });
  assert.equal(slow.parse, 'idents-only');
  assert.equal(slow.reason, 'timeout');
  assert.ok(slow.idents.includes('Greeter'));
  const a = await parseFile(src('sample.py'), { language: 'python', dir });
  const b = await parseFile(src('sample.py'), { language: 'python', dir });
  assert.equal(a.ok, true);
  assert.deepEqual(a, b);
});

test('syntax errors still yield a result', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const r = await parseFile('function ok() { return 1; }\nfunction broken( {{{ \n', { language: 'javascript', dir });
  assert.equal(r.parse, 'ok');
  assert.ok(r.symbols.some((s) => s.name === 'ok'));
});

test('an uninstalled grammar in an installed runtime falls back', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const rt = mkdtempSync(join(tmpdir(), 'ci-parse-rt-'));
  try {
    const { ensureRuntime } = await import('../scripts/lib/code-index/grammars.mjs');
    const got = await ensureRuntime({ dir: rt });
    if (!got.ok) return t.skip('runtime not installable');
    const r = await parseFile('def f(): pass', { language: 'python', dir: rt });
    assert.equal(r.parse, 'idents-only');
    assert.equal(r.reason, 'grammar-missing');
  } finally { resetParsers(); rmSync(rt, { recursive: true, force: true }); }
});

// ---- C++ calls: qualified and template forms (query revision 3 of cpp) ----------------------------------------------

// line of calls.cpp -> the name stored for the call on it
const CPP_CALLS = {
  plain: [2, 'plain'], field: [3, 'field'], arrow: [4, 'arrow'],
  qualified: [5, 'qualified'], 'nested two scopes': [6, 'nested'], 'nested four scopes': [7, 'deepest'],
  'template function': [8, 'make'], 'template method': [9, 'tmpl'], 'qualified template': [10, 'qtmpl'],
  'nested qualified template': [11, 'nested_tmpl'], 'template method through a pointer': [12, 'arrow_tmpl'],
  'static call on a template type': [13, 'from'], 'global scope': [14, 'global'],
  'template method after the template keyword': [20, 'dep'],
};
for (const [form, [line, name]] of Object.entries(CPP_CALLS)) {
  test(`C++ call stored: ${form}`, async (t) => {
    if (!dir) return t.skip(skipWhy);
    const r = await parseFile(src('calls.cpp'), { path: 'calls.cpp', dir });
    assert.equal(r.parse, 'ok');
    const rows = r.refs.filter((x) => x.kind === 'call' && x.line === line);
    assert.deepEqual(rows.map((x) => x.name), [name]);
    assert.equal(rows[0].in_ord, 0, 'the call belongs to run()');
  });
}

test('C++ calls: every call line gives exactly one row, and a type name is not a call', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const r = await parseFile(src('calls.cpp'), { path: 'calls.cpp', dir });
  const calls = r.refs.filter((x) => x.kind === 'call');
  assert.equal(calls.length, Object.keys(CPP_CALLS).length);
  assert.equal(new Set(calls.map((x) => `${x.line}:${x.name}`)).size, calls.length);
  assert.ok(!calls.some((x) => x.line === 15), 'a template type is not a call');
  assert.ok(!calls.some((x) => x.line >= 16 && x.line <= 19), 'a cast is not a call');
  assert.ok(!calls.some((x) => x.line >= 21 && x.line <= 23), 'a template type, a function declaration and a declaration with constructor arguments are not calls');
});

test('the query revision is per language: only cpp moved', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const cpp = await parseFile(src('sample.cpp'), { path: 'sample.cpp', dir });
  const js = await parseFile(src('sample.js'), { path: 'sample.js', dir });
  const py = await parseFile(src('sample.py'), { path: 'sample.py', dir });
  assert.match(cpp.parser, /\+q3$/);
  assert.match(js.parser, /\+q2$/);
  assert.match(py.parser, /\+q2$/);
});

// The call rows of the other languages, exactly: a later change to one language's queries must not alter another's unnoticed. line:name of every call row.
const CALL_ROWS = {
  'sample.js': { language: 'javascript', rows: ['6:bump', '19:double', '19:increment'] },
  'sample.ts': { language: 'typescript', rows: ['15:helper'] },
  'sample.py': { language: 'python', rows: ['7:format_name', '11:basename', '11:title', '15:Greeter', '16:greet', '16:print'] },
};
for (const [file, { language, rows }] of Object.entries(CALL_ROWS)) {
  test(`${language}: the call rows are exactly these`, async (t) => {
    if (!dir) return t.skip(skipWhy);
    const r = await parseFile(src(file), { path: file, dir });
    assert.equal(r.parse, 'ok');
    assert.deepEqual(r.refs.filter((x) => x.kind === 'call').map((x) => `${x.line}:${x.name}`), rows);
  });
}

test('a C++ extra query that does not compile: the base calls stay, and the name does not claim the current revision', async (t) => {
  if (!dir) return t.skip(skipWhy);
  const qdir = mkdtempSync(join(tmpdir(), 'ci-queries-'));
  try {
    cpSync(QUERIES_DIR, qdir, { recursive: true });
    writeFileSync(join(qdir, 'cpp.extra.scm'), '(call_expression function: (no_such_node_type) @name) @reference.call\n');
    const r = await parseFile(src('calls.cpp'), { path: 'calls.cpp', dir, queriesDir: qdir });
    assert.equal(r.parse, 'ok');
    assert.ok(r.refs.some((x) => x.kind === 'call' && x.name === 'plain'), 'the base query still gives calls');
    assert.ok(r.parser.endsWith(`+q3!${pluginVersion()}`), r.parser);
    const good = await parseFile(src('calls.cpp'), { path: 'calls.cpp', dir });
    assert.match(good.parser, /\+q3$/);
  } finally { resetParsers(); rmSync(qdir, { recursive: true, force: true }); }
});
