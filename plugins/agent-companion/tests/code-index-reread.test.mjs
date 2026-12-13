// Code index: rows parsed by an older query set of their language are read again by the refill (C++ calls, query revision 3).
// A fake parser and a fake registry stand in for the real ones; no network, no real grammar.
import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sqliteAvailable, openCodeDb, closeDb, lockHolder } from '../scripts/lib/code-index/db.mjs';
import { ensureGrammarsBackoff, tarballUrl, queryRevOf, pluginVersion } from '../scripts/lib/code-index/grammars.mjs';
import { runJob, refillPending } from '../scripts/lib/code-index/index-worker.mjs';
import { refillCounts, reindexView, refillPrepare, refillWrite, isStaleRow, keptMarker } from '../scripts/lib/code-index/indexer.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';

function header(name, size) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
function tgz(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.data);
    parts.push(header(e.name, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
const integrityOf = (buf) => 'sha512-' + createHash('sha512').update(buf).digest('base64');
const RUNTIME_TAR = tgz([{ name: 'package/web-tree-sitter.js', data: 'export default 1;\n' }, { name: 'package/web-tree-sitter.wasm', data: 'rt' }]);
const tagsTar = (name) => tgz([{ name: `package/tree-sitter-${name}.wasm`, data: name }, { name: 'package/queries/tags.scm', data: '(function_declaration name: (identifier) @name) @definition.function' }]);
const GO_TAR = tagsTar('go');
const CPP_TAR = tagsTar('cpp');
const cfg = () => ({
  schema: 1, registry: 'https://registry.npmjs.org',
  runtime: { package: 'web-tree-sitter', version: '0.27.2', integrity: integrityOf(RUNTIME_TAR), files: ['web-tree-sitter.js', 'web-tree-sitter.wasm'], entry: 'web-tree-sitter.js', wasm: 'web-tree-sitter.wasm' },
  grammars: {
    go: { package: 'tree-sitter-go', version: '0.25.0', integrity: integrityOf(GO_TAR), languages: { go: { wasm: 'tree-sitter-go.wasm', extensions: ['.go'] } } },
    cpp: { package: 'tree-sitter-cpp', version: '0.23.4', integrity: integrityOf(CPP_TAR), languages: { cpp: { wasm: 'tree-sitter-cpp.wasm', extensions: ['.cpp', '.h'] } } },
  },
});
const OLD = (lang) => `web-tree-sitter@0.27.2+tree-sitter-${lang}@x+q2`;
const NEW = (lang) => `web-tree-sitter@0.27.2+tree-sitter-${lang}@x+q${queryRevOf(lang)}`;

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, windowsHide: true, encoding: 'utf8' });
const CPP_FILES = ['a.cpp', 'b.cpp', 'c.cpp'];
function world() {
  const root = mkdtempSync(join(tmpdir(), 'ci-reread-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  for (const f of CPP_FILES) writeFileSync(join(repo, f), `void ${f[0]}() { ${f[0]}_plain(); Ns::${f[0]}_qualified(); }\n`);
  writeFileSync(join(repo, 'main.go'), 'package demo\n\nfunc add(a, b int) int {\n\treturn a + b\n}\n');
  git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x');
  return { root, repo, dir: join(root, 'grammars'), db: join(root, 'code.db'), lock: join(root, 'lock.json'), cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }) };
}
const opts = (w, c, extra = {}) => ({ dbPath: w.db, lockPath: w.lock, grammars: { dir: w.dir, cfg: c }, gapMs: 0, ...extra });
const peek = (w, fn) => { const db = openCodeDb({ path: w.db }); try { return fn(db); } finally { closeDb(db); } };

/** A parser of one query revision: `rev` 2 stores plain calls only, 3 also the qualified ones. Logs each file it parses and whether the store lock was held. */
function parserOf(rev, log = []) {
  return {
    name: 'fake',
    parse: async ({ path, text, lang }) => {
      log.push({ path, lang, lockHeld: !!lockHolder() });
      const refs = [];
      const re = /(?<!void )(?:(Ns)::)?(\w+)\(\)/g; // the definition `void a()` is not a call
      for (const m of text.matchAll(re)) if (!m[1] || rev >= 3) refs.push({ line: 1, name: m[2], kind: 'call', in_ord: null });
      const parser = lang === 'cpp' ? `web-tree-sitter@0.27.2+tree-sitter-cpp@x+q${rev}` : OLD(lang);
      return { parse: 'ok', lang, parser, symbols: [{ ord: 0, name: 'sym', qual: 'sym', kind: 'function', start_line: 1, end_line: 1 }], refs };
    },
  };
}

/** A store built by the old query set (0.36.19 and before) with the grammars installed. */
async function oldStore(w, c) {
  const db = openCodeDb({ path: w.db });
  try { await reindexView(db, w.repo, { parser: parserOf(2) }); } finally { closeDb(db); }
  const fetchImpl = async (url) => {
    const buf = url === tarballUrl(c.runtime) ? RUNTIME_TAR : url === tarballUrl(c.grammars.go) ? GO_TAR : url === tarballUrl(c.grammars.cpp) ? CPP_TAR : null;
    return buf ? { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => buf } : { ok: false, status: 404, headers: new Map() };
  };
  assert.equal((await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl, now: 1 })).reason, 'fetched');
}
const callNames = (w) => peek(w, (db) => db.prepare(`SELECT v.path, n.name FROM xref x JOIN name n ON n.name_id = x.name_id JOIN content c ON c.content_id = x.content_id
  JOIN view_file v ON v.content_id = c.content_id WHERE x.kind = 'call' ORDER BY v.path, n.name`).all().map((r) => `${r.path}:${r.name}`));
const parsers = (w) => peek(w, (db) => Object.fromEntries(db.prepare('SELECT v.path, c.parser FROM content c JOIN view_file v ON v.content_id = c.content_id').all().map((r) => [r.path, r.parser])));

test('cpp has its own revision and the others stay on 2', () => {
  assert.equal(queryRevOf('cpp'), 3);
  for (const l of ['javascript', 'typescript', 'tsx', 'python', 'c-sharp', 'go', 'rust', 'java']) assert.equal(queryRevOf(l), 2, l);
});

test('isStaleRow: only an ok row of a revised language with an older revision (or a re-read time-limit marker)', () => {
  const row = (lang, parser, parse = 'ok') => ({ lang, parse, parser });
  assert.equal(isStaleRow(row('cpp', OLD('cpp'))), true);
  assert.equal(isStaleRow(row('cpp', 'timeout:1:tree-sitter-cpp@0.23.4')), true);
  assert.equal(isStaleRow(row('cpp', NEW('cpp'))), false);
  assert.equal(isStaleRow(row('cpp', 'web-tree-sitter@0.27.2+tree-sitter-cpp@x+q4')), false, 'a newer plugin version wrote it: left alone');
  assert.equal(isStaleRow(row('cpp', 'tried:tree-sitter-cpp@0.23.4')), false);
  assert.equal(isStaleRow(row('cpp', 'fake')), false, 'a test parser name is not a stored revision');
  assert.equal(isStaleRow(row('cpp', OLD('cpp'), 'idents-only')), false, 'rows without symbols are the fill, not the re-read');
  assert.equal(isStaleRow(row('go', OLD('go'))), false, 'no other language is read again');
  assert.equal(isStaleRow(row('javascript', OLD('javascript'))), false);
  assert.equal(isStaleRow(null), false);
});

test('re-read: only the cpp rows are parsed again, outside the lock, and gain the qualified calls; a second slice has nothing to do', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    assert.deepEqual(await callNames(w), ['a.cpp:a_plain', 'b.cpp:b_plain', 'c.cpp:c_plain']);
    peek(w, (db) => {
      const n = refillCounts(db, ['go', 'cpp']);
      assert.equal(n.reread, 3);
      assert.equal(n.pending, 0, 'they have symbols: not part of the fill count the status line shows');
    });
    assert.equal(refillPending({ dbPath: w.db, grammars: { dir: w.dir, cfg: c } }), 3);
    const seen = [];
    const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser: parserOf(3, seen) });
    assert.equal(r.ran, true);
    assert.equal(r.results[0].files, 3);
    assert.equal(r.remaining, 0);
    assert.deepEqual(seen.map((s) => s.path).sort(), CPP_FILES, 'the go file is not parsed again');
    assert.deepEqual(seen.map((s) => s.lockHeld), [false, false, false]);
    assert.deepEqual(await callNames(w), ['a.cpp:a_plain', 'a.cpp:a_qualified', 'b.cpp:b_plain', 'b.cpp:b_qualified', 'c.cpp:c_plain', 'c.cpp:c_qualified']);
    const p = await parsers(w);
    for (const f of CPP_FILES) assert.equal(p[f], NEW('cpp'));
    assert.equal(p['main.go'], OLD('go'), 'a row of another language is untouched');
    peek(w, (db) => assert.equal(refillCounts(db, ['go', 'cpp']).reread, 0));
    assert.equal(refillPending({ dbPath: w.db, grammars: { dir: w.dir, cfg: c } }), 0);
    const again = [];
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: parserOf(3, again) });
    assert.equal(again.length, 0);
  } finally { w.cleanup(); }
});

test('re-read: small steps that survive a stopped job; the next job finishes only what is left', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    // a job that dies after its first batch: one batch of one row is prepared and written, then nothing more happens
    const db = openCodeDb({ path: w.db });
    try {
      const prep = await refillPrepare(db, { parser: parserOf(3), languages: ['go', 'cpp'], limit: 1 });
      assert.equal(prep.jobs.length, 1);
      assert.equal(refillWrite(db, prep.jobs).filled, 1);
    } finally { closeDb(db); }
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 2));
    const seen = [];
    const r = await runJob({ kind: 'refill', batch: 1 }, { ...opts(w, c), parser: parserOf(3, seen) });
    assert.equal(seen.length, 2, 'the row already rewritten is not parsed again');
    assert.equal(r.results[0].batches, 2, 'one short write per batch');
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 0));
    assert.equal((await callNames(w)).filter((x) => x.endsWith('_qualified')).length, 3);
  } finally { w.cleanup(); }
});

test('re-read: a row written by a newer version, or by the old one after the update, is handled in the right direction', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    const db = openCodeDb({ path: w.db });
    try { db.prepare("UPDATE content SET parser = ? WHERE oid = (SELECT oid FROM content WHERE lang = 'cpp' ORDER BY content_id LIMIT 1)").run('web-tree-sitter@0.27.2+tree-sitter-cpp@x+q4'); } finally { closeDb(db); }
    const seen = [];
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: parserOf(3, seen) });
    assert.equal(seen.length, 2, 'the row of a newer revision is not taken back');
    assert.equal(Object.values(await parsers(w)).filter((p) => p.endsWith('+q4')).length, 1);
    // the old version indexes a new C++ file after the update (it stores the old revision): the next slice reads it
    writeFileSync(join(w.repo, 'd.cpp'), 'void d() { d_plain(); Ns::d_qualified(); }\n');
    git(w.repo, 'add', '.'); git(w.repo, 'commit', '-qm', 'd');
    const db2 = openCodeDb({ path: w.db });
    try { await reindexView(db2, w.repo, { parser: parserOf(2) }); } finally { closeDb(db2); }
    assert.equal((await parsers(w))['d.cpp'], OLD('cpp'));
    const more = [];
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: parserOf(3, more) });
    assert.deepEqual(more.map((s) => s.path), ['d.cpp']);
    assert.ok((await callNames(w)).includes('d.cpp:d_qualified'));
  } finally { w.cleanup(); }
});

test('re-read: a time limit keeps the old rows and the old marker logic: three slices, then the row stays as it was', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    let calls = 0;
    const slow = { name: 'fake', parse: async ({ lang }) => { calls++; return { parse: 'idents-only', reason: 'timeout', lang, symbols: [] }; } };
    for (let i = 1; i <= 3; i++) await runJob({ kind: 'refill' }, { ...opts(w, c), parser: slow });
    assert.equal(calls, 9, 'every cpp row is tried once per slice');
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: slow });
    assert.equal(calls, 9, 'then they are marked and not tried again');
    assert.deepEqual(await callNames(w), ['a.cpp:a_plain', 'b.cpp:b_plain', 'c.cpp:c_plain'], 'the symbols and calls it had are still there');
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 0));
  } finally { w.cleanup(); }
});

test('re-read: a file that changed since it was indexed waits, and the slice still ends with nothing left to chase', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    appendFileSync(join(w.repo, 'a.cpp'), '// edited, not committed\n');
    const seen = [];
    const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser: parserOf(3, seen) });
    assert.deepEqual(seen.map((s) => s.path).sort(), ['b.cpp', 'c.cpp']);
    assert.equal(r.remaining, 0, 'the waiting row is not counted as work a restart can do');
    assert.equal(r.orphans, 0, 'it has symbols, so it is not one of the rows the status line leaves out');
  } finally { w.cleanup(); }
});

test('an old-style pass (retry of rows without symbols) does not touch a stored row of an older revision', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    const db = openCodeDb({ path: w.db });
    try { await reindexView(db, w.repo, { parser: parserOf(3), retry: true }); } finally { closeDb(db); }
    const p = await parsers(w);
    for (const f of CPP_FILES) assert.equal(p[f], OLD('cpp'), 'only the refill rereads');
  } finally { w.cleanup(); }
});

test('re-read: rows no live folder holds do not count as work, so no worker starts for them; a folder that holds them again brings them back', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    const o = { dbPath: w.db, grammars: { dir: w.dir, cfg: c } };
    assert.equal(refillPending(o), 3);
    const db = openCodeDb({ path: w.db });
    try { db.prepare("UPDATE view SET state = 'gone'").run(); } finally { closeDb(db); }
    assert.equal(refillPending(o), 0, 'stale rows with no live folder are not work');
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 0));
    const db2 = openCodeDb({ path: w.db });
    try { db2.prepare("UPDATE view SET state = 'live'").run(); } finally { closeDb(db2); }
    assert.equal(refillPending(o), 3, 'a folder holds them again: they are picked up');
    const seen = [];
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: parserOf(3, seen) });
    assert.equal(seen.length, 3);
  } finally { w.cleanup(); }
});

test('re-read: a row parsed while the extra query was broken is read again under another plugin version only', { skip }, async () => {
  const ver = pluginVersion();
  const row = (parser) => ({ lang: 'cpp', parse: 'ok', parser });
  assert.equal(isStaleRow(row(`web-tree-sitter@0.27.2+tree-sitter-cpp@x+q3!${ver}`)), false, 'read once in this version: not again');
  assert.equal(isStaleRow(row('web-tree-sitter@0.27.2+tree-sitter-cpp@x+q3!0.0.1')), true, 'another version: once more');
  assert.equal(isStaleRow(row(`web-tree-sitter@0.27.2+tree-sitter-cpp@x+q2!${ver}`)), true, 'an older revision');
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    const stamp = (p) => { const db = openCodeDb({ path: w.db }); try { db.prepare("UPDATE content SET parser = ? WHERE lang = 'cpp'").run(p); } finally { closeDb(db); } };
    stamp(`web-tree-sitter@0.27.2+tree-sitter-cpp@x+q3!${ver}`);
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 0));
    stamp('web-tree-sitter@0.27.2+tree-sitter-cpp@x+q3!0.0.1');
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 3));
    // the sql and the js agree, and a pass with a still-broken query leaves them not stale again
    const broken = { name: 'fake', parse: async ({ lang }) => ({ parse: 'ok', lang, parser: `web-tree-sitter@0.27.2+tree-sitter-cpp@x+q3!${ver}`, symbols: [], refs: [] }) };
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: broken });
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 0));
    const seen = [];
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: parserOf(3, seen) });
    assert.equal(seen.length, 0, 'no endless re-reading');
  } finally { w.cleanup(); }
});

test('re-read: a failed re-read keeps the old calls, is not tried again for this revision, and a later revision reads it again', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    let calls = 0;
    const bad = { name: 'fake', parse: async ({ lang }) => { calls++; return { parse: 'idents-only', reason: 'parse-error', lang, symbols: [] }; } };
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: bad });
    assert.equal(calls, 3);
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: bad });
    assert.equal(calls, 3, 'not tried again for this revision');
    assert.deepEqual(await callNames(w), ['a.cpp:a_plain', 'b.cpp:b_plain', 'c.cpp:c_plain'], 'the old calls are still there');
    const p = await parsers(w);
    for (const f of CPP_FILES) assert.equal(p[f], keptMarker('cpp'));
    assert.match(keptMarker('cpp'), /^kept:q3:/);
    // a later revision (a row is stale when its revision is lower than the language's)
    const row = (parser) => ({ lang: 'cpp', parse: 'ok', parser });
    assert.equal(isStaleRow(row('kept:q3:tree-sitter-cpp@0.23.4')), false);
    assert.equal(isStaleRow(row('kept:q2:tree-sitter-cpp@0.23.4')), true);
    const db = openCodeDb({ path: w.db });
    try { db.prepare("UPDATE content SET parser = 'kept:q2:tree-sitter-cpp@0.23.4' WHERE lang = 'cpp'").run(); } finally { closeDb(db); }
    peek(w, (d) => assert.equal(refillCounts(d, ['go', 'cpp']).reread, 3));
  } finally { w.cleanup(); }
});
