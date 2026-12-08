// Code index grammar distribution + tar reader (ADR 0011, L2). No network: tarballs are built in-test.
import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readTarGz, extractTarGz, verifyIntegrity, safeEntryPath, TarError } from '../scripts/lib/code-index/tar.mjs';
import {
  loadPins, validatePins, ensureGrammar, ensureRuntime, installedGrammar, languageForExtension, tarballUrl,
} from '../scripts/lib/code-index/grammars.mjs';

function header(name, size, type) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
function tgz(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    parts.push(header(e.name, data.length, e.type ?? '0'));
    if (data.length) {
      parts.push(data);
      parts.push(Buffer.alloc((512 - (data.length % 512)) % 512));
    }
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
const integrityOf = (buf) => 'sha512-' + createHash('sha512').update(buf).digest('base64');
const scratch = () => mkdtempSync(join(tmpdir(), 'ci-gram-'));

const GOOD = [
  { name: 'package/tree-sitter-go.wasm', data: 'WASMBYTES' },
  { name: 'package/queries/tags.scm', data: '(function_declaration name: (identifier) @name) @definition.function' },
  { name: 'package/grammar.js', data: 'module.exports = {}' },
  { name: 'package/src/parser.c', data: 'int x;' },
  { name: 'package/package.json', data: '{}' },
];

function cfgFor(buf, extra = {}) {
  return {
    schema: 1,
    registry: 'https://registry.npmjs.org',
    runtime: {
      package: 'web-tree-sitter', version: '0.27.2', integrity: integrityOf(tgz([{ name: 'package/web-tree-sitter.js', data: 'x' }, { name: 'package/web-tree-sitter.wasm', data: 'w' }, { name: 'package/other.txt', data: 'o' }])),
      files: ['web-tree-sitter.js', 'web-tree-sitter.wasm'], entry: 'web-tree-sitter.js', wasm: 'web-tree-sitter.wasm',
    },
    grammars: {
      go: { package: 'tree-sitter-go', version: '0.25.0', integrity: integrityOf(buf), languages: { go: { wasm: 'tree-sitter-go.wasm', extensions: ['.go'] } }, ...extra },
    },
  };
}

test('shipped config: valid, pins every grammar and the runtime, integrity shape', () => {
  const cfg = loadPins();
  assert.equal(cfg.runtime.package, 'web-tree-sitter');
  assert.deepEqual(Object.keys(cfg.grammars).sort(), ['c-sharp', 'cpp', 'go', 'java', 'javascript', 'python', 'rust', 'typescript']);
  assert.equal(languageForExtension('.ts').language, 'typescript');
  assert.equal(languageForExtension('.TSX').language, 'tsx');
  assert.equal(languageForExtension('.zzz'), null);
  assert.equal(tarballUrl(cfg.grammars.go), 'https://registry.npmjs.org/tree-sitter-go/-/tree-sitter-go-0.25.0.tgz');
});

test('validatePins rejects bad shapes', () => {
  const ok = () => JSON.parse(JSON.stringify(loadPins()));
  const bad = [
    (c) => { c.grammars.go.integrity = 'sha1-abc'; },
    (c) => { c.grammars.go.version = '^0.25.0'; },
    (c) => { c.grammars.go.package = '../evil'; },
    (c) => { delete c.grammars.go.languages; },
    (c) => { c.grammars.go.languages.go.wasm = '../x.wasm'; },
    (c) => { c.grammars.go.languages.go.wasm = 'dir/x.wasm'; },
    (c) => { c.grammars.rust.languages.rust.extensions.push('.go'); },
    (c) => { c.registry = 'https://example.invalid'; },
    (c) => { c.runtime.files = ['../x']; },
    (c) => { c.runtime.entry = 'missing.js'; },
    (c) => { c.schema = 2; },
    (c) => { c.grammars = {}; },
    (c) => { c.grammars.go.maxInflated = -1; },
  ];
  for (const mutate of bad) {
    const c = ok();
    mutate(c);
    assert.throws(() => validatePins(c));
  }
  assert.doesNotThrow(() => validatePins(ok()));
});

test('tar: reads files, skips directories, strips nothing itself', () => {
  const e = readTarGz(tgz([{ name: 'package/', type: '5' }, ...GOOD]));
  assert.deepEqual(e.map((x) => x.path), GOOD.map((x) => x.name));
  assert.equal(e[0].data.toString(), 'WASMBYTES');
});

test('tar: refuses traversal, absolute and drive paths', () => {
  for (const name of ['package/../evil.wasm', '../evil.wasm', '/etc/x.wasm', 'C:/x.wasm', 'package\\..\\x.wasm', 'package/a/../../x']) {
    assert.throws(() => readTarGz(tgz([{ name, data: 'x' }])), (e) => e instanceof TarError && e.code === 'unsafe-path', name);
  }
  assert.equal(safeEntryPath('package/queries/tags.scm'), true);
  assert.equal(safeEntryPath('package/a..b/c'), true);
});

test('tar: refuses symlink, hardlink and device entries', () => {
  assert.throws(() => readTarGz(tgz([{ name: 'package/ln', type: '2' }])), (e) => e.code === 'link');
  assert.throws(() => readTarGz(tgz([{ name: 'package/hl', type: '1' }])), (e) => e.code === 'link');
  assert.throws(() => readTarGz(tgz([{ name: 'package/dev', type: '3' }])), (e) => e.code === 'bad-type');
});

test('tar: caps inflated size and entry count; rejects non-gzip and truncation', () => {
  assert.throws(() => readTarGz(tgz([{ name: 'package/big', data: Buffer.alloc(20000) }]), { maxInflated: 4096 }), (e) => e.code === 'too-large');
  assert.throws(() => readTarGz(tgz([{ name: 'a', data: 'x' }, { name: 'b', data: 'x' }, { name: 'c', data: 'x' }]), { maxEntries: 2 }), (e) => e.code === 'too-many');
  assert.throws(() => readTarGz(Buffer.from('not gzip')), (e) => e.code === 'bad-gzip');
  const full = tgz([{ name: 'package/x', data: Buffer.alloc(2000) }]);
  assert.throws(() => readTarGz(gzipSync(gunzipSync(full).subarray(0, 700))), (e) => e.code === 'truncated');
});

test('tar: honors a pax path header', () => {
  const pax = (() => {
    const rec = ' path=package/long/pax-name.wasm\n';
    const len = String(rec.length + String(rec.length).length + 1).length; // digits
    let total = rec.length + len; if (String(total).length !== len) total += 1;
    return `${total}${rec}`;
  })();
  const e = readTarGz(tgz([{ name: 'PaxHeader', type: 'x', data: pax }, { name: 'short', data: 'z' }]));
  assert.equal(e[0].path, 'package/long/pax-name.wasm');
});

test('verifyIntegrity: match passes, mismatch and malformed pins refused', () => {
  const buf = Buffer.from('hello');
  assert.equal(verifyIntegrity(buf, integrityOf(buf)), true);
  assert.throws(() => verifyIntegrity(Buffer.from('hellp'), integrityOf(buf)), (e) => e.code === 'integrity-mismatch');
  assert.throws(() => verifyIntegrity(buf, 'sha1-xx'), (e) => e.code === 'bad-integrity');
});

test('extract: only allowed files land, with the top folder stripped; no temp files left', () => {
  const d = scratch();
  try {
    const written = extractTarGz(tgz(GOOD), d, (r) => r.endsWith('.wasm') || r === 'queries/tags.scm');
    assert.deepEqual(written.sort(), ['queries/tags.scm', 'tree-sitter-go.wasm']);
    assert.equal(existsSync(join(d, 'grammar.js')), false);
    assert.equal(existsSync(join(d, 'src')), false);
    assert.equal(readFileSync(join(d, 'tree-sitter-go.wasm'), 'utf8'), 'WASMBYTES');
    assert.ok(!readdirSync(d).some((f) => f.includes('.tmp-')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('extract: a hostile entry aborts before anything is written', () => {
  const d = scratch();
  try {
    const bad = tgz([{ name: 'package/ok.wasm', data: 'a' }, { name: 'package/../../escape.wasm', data: 'b' }]);
    assert.throws(() => extractTarGz(bad, d, () => true), TarError);
    assert.deepEqual(readdirSync(d), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('ensureGrammar: verifies, extracts only wasm + tags.scm, then is idempotent offline', async () => {
  const d = scratch();
  try {
    const buf = tgz(GOOD);
    const cfg = cfgFor(buf);
    const r = await ensureGrammar('go', { cfg, dir: d, tarball: buf });
    assert.equal(r.ok, true, r.error);
    assert.ok(r.dir.endsWith('tree-sitter-go@0.25.0'));
    assert.equal(readFileSync(r.wasm.go, 'utf8'), 'WASMBYTES');
    assert.ok(r.tags && existsSync(r.tags));
    assert.equal(existsSync(join(r.dir, 'grammar.js')), false);
    assert.equal(existsSync(join(r.dir, 'package.json')), false);
    // second call: no tarball, no fetch available -> still ok from the verified folder
    const again = await ensureGrammar('go', { cfg, dir: d, fetchImpl: () => { throw new Error('network used'); } });
    assert.equal(again.ok, true);
    assert.ok(installedGrammar('go', { cfg, dir: d }));
    assert.deepEqual(readdirSync(d).filter((f) => f.includes('.tmp-')), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('ensureGrammar: integrity mismatch is refused and leaves nothing behind', async () => {
  const d = scratch();
  try {
    const cfg = cfgFor(tgz(GOOD));
    const tampered = tgz([...GOOD, { name: 'package/extra.wasm', data: 'evil' }]);
    const r = await ensureGrammar('go', { cfg, dir: d, tarball: tampered });
    assert.equal(r.ok, false);
    assert.match(r.error, /integrity/);
    assert.equal(installedGrammar('go', { cfg, dir: d }), null);
    assert.deepEqual(readdirSync(d), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('ensureGrammar: hostile tarball with a valid pin is refused; missing wasm reported', async () => {
  const d = scratch();
  try {
    const evil = tgz([{ name: 'package/tree-sitter-go.wasm', data: 'x' }, { name: 'package/ln', type: '2' }]);
    const r = await ensureGrammar('go', { cfg: cfgFor(evil), dir: d, tarball: evil });
    assert.equal(r.ok, false);
    const nowasm = tgz([{ name: 'package/queries/tags.scm', data: 'q' }]);
    const r2 = await ensureGrammar('go', { cfg: cfgFor(nowasm), dir: d, tarball: nowasm });
    assert.equal(r2.ok, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('ensureGrammar: network failure, bad status and unknown id return ok:false without throwing', async () => {
  const d = scratch();
  try {
    const cfg = cfgFor(tgz(GOOD));
    const down = await ensureGrammar('go', { cfg, dir: d, fetchImpl: async () => { throw new Error('offline'); } });
    assert.deepEqual([down.ok, down.error], [false, 'offline']);
    const st = await ensureGrammar('go', { cfg, dir: d, fetchImpl: async () => ({ ok: false, status: 503 }) });
    assert.equal(st.ok, false);
    assert.equal((await ensureGrammar('nope', { cfg, dir: d })).ok, false);
    let url;
    const buf = tgz(GOOD);
    const good = await ensureGrammar('go', { cfg, dir: d, fetchImpl: async (u, o) => { url = u; assert.ok(o.signal); return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => buf }; } });
    assert.equal(good.ok, true, good.error);
    assert.equal(url, 'https://registry.npmjs.org/tree-sitter-go/-/tree-sitter-go-0.25.0.tgz');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('ensureRuntime: extracts only the listed files', async () => {
  const d = scratch();
  try {
    const rtTar = tgz([{ name: 'package/web-tree-sitter.js', data: 'x' }, { name: 'package/web-tree-sitter.wasm', data: 'w' }, { name: 'package/other.txt', data: 'o' }]);
    const cfg = cfgFor(tgz(GOOD));
    const r = await ensureRuntime({ cfg, dir: d, tarball: rtTar });
    assert.equal(r.ok, true, r.error);
    assert.ok(existsSync(r.entry) && existsSync(r.wasm));
    assert.ok(r.entryUrl.startsWith('file:///'));
    assert.equal(existsSync(join(r.dir, 'other.txt')), false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
