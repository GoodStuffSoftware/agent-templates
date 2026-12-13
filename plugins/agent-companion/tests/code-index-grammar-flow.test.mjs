// Code index parser flow (0.36.19): the build path fetches the parser, a wrong hash is refused, offline falls back to text search and waits
// its back-off, two sessions never fetch at once, and a store indexed without symbols is refilled. No network: tarballs are built in the test
// and served by an injected fetch; the real registry is switched off for the whole file (isolate.mjs).
import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb, lockHolder } from '../scripts/lib/code-index/db.mjs';
import {
  ensureGrammarsBackoff, grammarStatus, readFetchState, readParseFailures, FETCH_BACKOFF_BASE_MS, FETCH_BACKOFF_CAP_MS, FETCH_LOCK_STALE_MS, tarballUrl,
} from '../scripts/lib/code-index/grammars.mjs';
import { runJob, kickRefill, refillPending } from '../scripts/lib/code-index/index-worker.mjs';
import { refillCounts, reindexView, triedMarker, refillPrepare, refillWrite, REFILL_TIMEOUT_SLICES } from '../scripts/lib/code-index/indexer.mjs';
import { symbolsState } from '../scripts/lib/code-index/symbols-state.mjs';
import { search, formatSearch, outline, formatOutline } from '../scripts/lib/code-index/search.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const CLI = join(HERE, '..', 'scripts', 'code-index.mjs');
const HOOKS = join(HERE, '..', 'hooks');

// ---- a tiny npm tarball builder and a registry that serves it ----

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
const GO_TAR = tgz([{ name: 'package/tree-sitter-go.wasm', data: 'go' }, { name: 'package/queries/tags.scm', data: '(function_declaration name: (identifier) @name) @definition.function' }]);
const cfg = () => ({
  schema: 1, registry: 'https://registry.npmjs.org',
  runtime: { package: 'web-tree-sitter', version: '0.27.2', integrity: integrityOf(RUNTIME_TAR), files: ['web-tree-sitter.js', 'web-tree-sitter.wasm'], entry: 'web-tree-sitter.js', wasm: 'web-tree-sitter.wasm' },
  grammars: { go: { package: 'tree-sitter-go', version: '0.25.0', integrity: integrityOf(GO_TAR), languages: { go: { wasm: 'tree-sitter-go.wasm', extensions: ['.go'] } } } },
});

/** A fake registry: serves the given tarballs by url, counts every request. */
function registry(c, { runtime = RUNTIME_TAR, go = GO_TAR, gate = null, offline = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (gate) await gate;
    if (offline) throw new Error('getaddrinfo ENOTFOUND registry.npmjs.org');
    const buf = url === tarballUrl(c.runtime) ? runtime : url === tarballUrl(c.grammars.go) ? go : null;
    if (!buf) return { ok: false, status: 404, headers: new Map() };
    return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => buf };
  };
  return { fetchImpl, calls };
}

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, windowsHide: true, encoding: 'utf8' });
function world() {
  const root = mkdtempSync(join(tmpdir(), 'ci-flow-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'main.go'), 'package demo\n\nfunc addNumbers(a, b int) int {\n\treturn a + b\n}\n');
  writeFileSync(join(repo, 'notes.txt'), 'plain words\n');
  git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x');
  const dir = join(root, 'grammars');
  return { root, repo, dir, db: join(root, 'code.db'), lock: join(root, 'lock.json'), cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }) };
}
const opts = (w, c, extra = {}) => ({ dbPath: w.db, lockPath: w.lock, grammars: { dir: w.dir, cfg: c, ...extra } });
const peek = (w, fn) => { const db = openCodeDb({ path: w.db }); try { return fn(db); } finally { closeDb(db); } };

// A parser that behaves like the real one for a Go file: one function symbol, one call reference.
function fakeParser(log = []) {
  return {
    name: 'fake',
    parse: async ({ path, text, lang }) => {
      log.push({ path, lang, lockHeld: !!lockHolder() });
      return { parse: 'ok', lang, symbols: [{ ord: 0, name: 'addNumbers', qual: 'addNumbers', kind: 'function', sig: 'func addNumbers(a, b int) int', start_line: 3, end_line: 5 }], refs: [] };
    },
  };
}

// ---- 1. the build path has a caller for the grammar step ----

test('build path: the job the hook, the worker and the command run fetches the runtime and the grammars', { skip }, async () => {
  const w = world(); const c = cfg(); const reg = registry(c);
  try {
    assert.equal(grammarStatus({ cfg: c, dir: w.dir }).complete, false);
    const r = await runJob({ kind: 'build', searchRoots: [w.repo] }, opts(w, c, { fetchImpl: reg.fetchImpl }));
    assert.equal(r.ran, true);
    assert.equal(reg.calls.length, 2, `the build did not fetch (calls: ${reg.calls.join(', ')}): the grammar step has no caller`);
    assert.deepEqual([...reg.calls].sort(), [tarballUrl(c.runtime), tarballUrl(c.grammars.go)].sort());
    const st = grammarStatus({ cfg: c, dir: w.dir });
    assert.equal(st.complete, true);
    assert.deepEqual(st.languages, ['go']);
    assert.deepEqual(r.grammarsInstalled.sort(), ['go', 'runtime']);
    // complete: a second build fetches nothing
    await runJob({ kind: 'build', searchRoots: [w.repo] }, opts(w, c, { fetchImpl: reg.fetchImpl }));
    assert.equal(reg.calls.length, 2);
  } finally { w.cleanup(); }
});

test('build path: a small job (an edit catch-up) fetches after it, with the store lock released', { skip }, async () => {
  const w = world(); const c = cfg();
  let lockDuringFetch = 'unset';
  const reg = registry(c);
  const spy = async (url, o) => { lockDuringFetch = !!lockHolder(Date.now(), w.lock); return reg.fetchImpl(url, o); };
  try {
    const r = await runJob({ kind: 'view', root: w.repo }, opts(w, c, { fetchImpl: spy }));
    assert.equal(r.ran, true);
    assert.equal(reg.calls.length, 2);
    assert.equal(lockDuringFetch, false, 'a download must never run while this process holds the store lock');
  } finally { w.cleanup(); }
});

test('the code-index command build step runs the grammar step (real CLI process, downloads switched off: no lock, no failure recorded)', { skip }, () => {
  const w = world();
  try {
    const state = join(w.root, 'state');
    const env = { ...process.env, AGENT_COMPANION_STATE_DIR: state, RESOURCE_QUEUE: '0', CLAUDE_CODE_SESSION_ID: 'flow-test', AGENT_COMPANION_GRAMMAR_FETCH_NO_NET: '1' };
    const b = spawnSync(process.execPath, [CLI, 'build', '--root', w.repo], { cwd: w.repo, env, windowsHide: true, encoding: 'utf8' });
    assert.match(b.stdout, /build: 1 view\(s\)/, b.stdout + b.stderr);
    // The switch is off: the grammar step ran and refused before the fetch lock and the state file, so no failure is recorded and no back-off builds up.
    const gdir = join(state, 'state', 'code-index', 'grammars');
    assert.equal(existsSync(join(gdir, 'fetch-state.json')), false, 'a switched-off download must not record a failure');
    assert.equal(existsSync(join(gdir, 'fetch.lock')), false);
    const s = spawnSync(process.execPath, [CLI, 'status'], { cwd: w.repo, env, windowsHide: true, encoding: 'utf8' });
    assert.match(s.stdout, /symbols: OFF/, s.stdout);
    assert.match(s.stdout, /downloads are switched off/, s.stdout);
  } finally { w.cleanup(); }
});

test('no hook starts a download or a refill', () => {
  const bad = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.mjs$/.test(e.name) && /ensureGrammarsBackoff|ensureAll|ensureRuntime|ensureGrammar\b|kickRefill|grammarStep|code-index\/grammars/.test(readFileSync(p, 'utf8'))) bad.push(p); } };
  walk(HOOKS);
  assert.deepEqual(bad, [], 'a hook must not reach the grammar fetch or the refill; the detached worker does');
});

// ---- 2. a wrong hash is refused ----

test('a tarball that does not match its pinned hash is refused and leaves nothing behind', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    const evil = tgz([{ name: 'package/web-tree-sitter.js', data: 'throw new Error("evil")' }, { name: 'package/web-tree-sitter.wasm', data: 'rt' }]);
    const reg = registry(c, { runtime: evil });
    const r = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 1000 });
    assert.equal(r.reason, 'failed');
    assert.match(r.failed.runtime, /integrity|hash|mismatch/i);
    assert.deepEqual(r.installed, []);
    assert.equal(reg.calls.length, 1, 'without the runtime nothing else is fetched');
    assert.equal(grammarStatus({ cfg: c, dir: w.dir }).runtime, false);
    assert.deepEqual(readdirSync(w.dir).filter((n) => n.includes('@')), [], 'no package folder, not even a temp one');
    // a good runtime but a tampered grammar: the runtime stays, the grammar does not
    const badGo = tgz([{ name: 'package/tree-sitter-go.wasm', data: 'tampered' }, { name: 'package/queries/tags.scm', data: 'x' }]);
    const reg2 = registry(c, { go: badGo });
    const r2 = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg2.fetchImpl, now: 1000, force: true });
    assert.deepEqual(r2.installed, ['runtime']);
    assert.match(r2.failed.go, /integrity|hash|mismatch/i);
    const st = grammarStatus({ cfg: c, dir: w.dir });
    assert.deepEqual([st.runtime, st.grammars.go, st.languages], [true, false, []]);
    assert.deepEqual(readdirSync(w.dir).filter((n) => n.includes('tree-sitter-go')), []);
  } finally { w.cleanup(); }
});

test('a folder with its marker but without its file does not count as installed, and is fetched again', { skip }, async () => {
  const w = world(); const c = cfg(); const reg = registry(c);
  try {
    await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 1 });
    assert.equal(grammarStatus({ cfg: c, dir: w.dir }).complete, true);
    rmSync(join(w.dir, 'tree-sitter-go@0.25.0', 'tree-sitter-go.wasm'));
    assert.equal(grammarStatus({ cfg: c, dir: w.dir }).complete, false);
    const r = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 2 });
    assert.deepEqual(r.installed, ['go']);
    assert.equal(grammarStatus({ cfg: c, dir: w.dir }).complete, true);
  } finally { w.cleanup(); }
});

// ---- 3. offline: text search keeps working, the retry waits ----

test('offline: the build finishes, text search finds the code, the retry waits 10 min then doubles to a cap', { skip }, async () => {
  const w = world(); const c = cfg(); const reg = registry(c, { offline: true });
  try {
    const t0 = 5_000_000;
    const r = await runJob({ kind: 'build', searchRoots: [w.repo] }, opts(w, c, { fetchImpl: reg.fetchImpl, now: t0 }));
    assert.equal(r.ran, true, 'an offline fetch must not fail the build');
    assert.equal(reg.calls.length, 1, 'the runtime failed, so the run ends there');
    let st = readFetchState(w.dir);
    assert.equal(st.failures, 1);
    assert.equal(st.nextAt, t0 + FETCH_BACKOFF_BASE_MS);
    assert.match(JSON.stringify(st.errors), /ENOTFOUND/);
    // text search works without symbols
    peek(w, (db) => {
      const res = search(db, 'addNumbers', { kind: 'text', scope: 'all' });
      assert.equal(res.hits.some((h) => h.path === 'main.go'), true, 'text search lost the file');
      // and the empty definition answer says why
      const def = search(db, 'addNumbers', { kind: 'def', scope: 'all', grammarsDir: w.dir, grammarsCfg: c });
      assert.equal(def.empty, true);
      assert.match(formatSearch(def).text, /symbols are off \(parser not installed/);
      const s = symbolsState(db, { dir: w.dir, cfg: c, now: t0 });
      assert.equal(s.state, 'off');
      assert.match(s.text, /symbols: OFF.*ENOTFOUND.*next download try in 10 min/s);
    });
    // before the retry time: no request
    await runJob({ kind: 'build', searchRoots: [w.repo] }, opts(w, c, { fetchImpl: reg.fetchImpl, now: t0 + FETCH_BACKOFF_BASE_MS - 1 }));
    assert.equal(reg.calls.length, 1, 'fetched again inside the back-off window');
    // after it: one request, a longer wait
    await runJob({ kind: 'build', searchRoots: [w.repo] }, opts(w, c, { fetchImpl: reg.fetchImpl, now: t0 + FETCH_BACKOFF_BASE_MS }));
    assert.equal(reg.calls.length, 2);
    st = readFetchState(w.dir);
    assert.equal(st.failures, 2);
    assert.equal(st.nextAt, t0 + FETCH_BACKOFF_BASE_MS + 2 * FETCH_BACKOFF_BASE_MS);
    // the cap
    writeFileSync(join(w.dir, 'fetch-state.json'), JSON.stringify({ failures: 30, lastAttempt: 1, nextAt: 0, errors: {} }));
    await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 10 });
    assert.equal(readFetchState(w.dir).nextAt, 10 + FETCH_BACKOFF_CAP_MS);
    // back online: installs, and the failure count resets
    const ok = registry(c);
    const back = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: ok.fetchImpl, now: 10 + FETCH_BACKOFF_CAP_MS });
    assert.equal(back.reason, 'fetched');
    assert.deepEqual([readFetchState(w.dir).failures, readFetchState(w.dir).nextAt], [0, 0]);
  } finally { w.cleanup(); }
});

// ---- 4. two sessions never fetch at once ----

test('a second session does not fetch while the first one does, and a dead or stale holder is replaced', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    let release; const gate = new Promise((r) => { release = r; });
    const slow = registry(c, { gate });
    const first = ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: slow.fetchImpl, now: 1000 });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(slow.calls.length, 1);
    const other = registry(c);
    const second = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: other.fetchImpl, now: 1001 });
    assert.equal(second.reason, 'locked');
    assert.equal(other.calls.length, 0, 'the second session fetched while the first held the lock');
    release();
    const done = await first;
    assert.equal(done.reason, 'fetched');
    assert.equal(existsSync(join(w.dir, 'fetch.lock')), false, 'the lock stays behind');

    // a lock held by a live process, fresh: refused. Held longer than the stale limit: taken over.
    rmSync(join(w.dir, 'tree-sitter-go@0.25.0'), { recursive: true, force: true });
    writeFileSync(join(w.dir, 'fetch.lock'), JSON.stringify({ pid: process.pid, at: 5000 }));
    const live = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: other.fetchImpl, now: 5000 + 1000 });
    assert.equal(live.reason, 'locked');
    const stale = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: other.fetchImpl, now: 5000 + FETCH_LOCK_STALE_MS + 1 });
    assert.equal(stale.reason, 'fetched');
    // a holder whose process is gone: taken over at once
    rmSync(join(w.dir, 'tree-sitter-go@0.25.0'), { recursive: true, force: true });
    const dead = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true });
    assert.equal(dead.status, 0);
    writeFileSync(join(w.dir, 'fetch.lock'), JSON.stringify({ pid: dead.pid, at: 9000 }));
    const gone = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: other.fetchImpl, now: 9001 });
    assert.equal(gone.reason, 'fetched');
  } finally { w.cleanup(); }
});

test('a temp folder left by a dead run is swept and never counts as installed', { skip }, async () => {
  const w = world(); const c = cfg(); const reg = registry(c);
  try {
    mkdirSync(w.dir, { recursive: true });
    const old = join(w.dir, 'tree-sitter-go@0.25.0.tmp-1-1000');
    mkdirSync(old); writeFileSync(join(old, 'tree-sitter-go.wasm'), 'half');
    assert.equal(grammarStatus({ cfg: c, dir: w.dir }).grammars.go, false);
    await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 1000 + FETCH_LOCK_STALE_MS + 5 });
    assert.equal(existsSync(old), false);
    assert.equal(grammarStatus({ cfg: c, dir: w.dir }).complete, true);
  } finally { w.cleanup(); }
});

// ---- 5. an old store without symbols is refilled ----

async function oldStore(w, c) {
  // indexed with no parser at all, as 0.36.18 did: every file identifiers only
  const db = openCodeDb({ path: w.db });
  try { await reindexView(db, w.repo, { parser: null }); } finally { closeDb(db); }
  const reg = registry(c);
  const r = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 1 });
  assert.equal(r.reason, 'fetched');
}

test('refill: files stored without symbols get them in the background job, parsed outside the store lock, and once only', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    peek(w, (db) => {
      const before = refillCounts(db, ['go']);
      assert.equal(before.pending, 1);
      const def = search(db, 'addNumbers', { kind: 'def', scope: 'all', grammarsDir: w.dir, grammarsCfg: c });
      assert.equal(def.empty, true);
      assert.match(formatSearch(def).text, /symbols are still filling \(1 file\(s\) to go\)/);
      assert.equal(symbolsState(db, { dir: w.dir, cfg: c }).state, 'filling');
      const o = outline(db, 'main.go', { cwd: w.repo, grammarsDir: w.dir, grammarsCfg: c });
      assert.match(formatOutline(o), /symbols are still filling/);
    });
    assert.equal(refillPending({ dbPath: w.db, grammars: { dir: w.dir, cfg: c } }), 1);
    const seen = [];
    const parser = fakeParser(seen);
    const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser, gapMs: 0 });
    assert.equal(r.ran, true);
    assert.equal(r.results[0].files, 1);
    assert.equal(r.remaining, 0);
    assert.deepEqual(seen.map((s) => s.lockHeld), [false], 'the store lock was held while parsing');
    assert.equal(lockHolder(Date.now(), w.lock), null, 'the lock stays behind');
    peek(w, (db) => {
      const def = search(db, 'addNumbers', { kind: 'def', scope: 'all' });
      assert.equal(def.hits.length, 1);
      assert.equal(def.hits[0].path, 'main.go');
      assert.equal(symbolsState(db, { dir: w.dir, cfg: c }).state, 'on');
      assert.match(formatOutline(outline(db, 'main.go', { cwd: w.repo })), /function addNumbers 3-5/);
      assert.equal(refillCounts(db, ['go']).pending, 0);
    });
    // nothing left: no second pass parses it again
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser, gapMs: 0 });
    assert.equal(seen.length, 1);
  } finally { w.cleanup(); }
});

test('refill: a file that cannot be parsed is marked tried and not picked again; a batch size bounds each pass', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    for (let i = 0; i < 5; i++) writeFileSync(join(w.repo, `f${i}.go`), `package demo\n\nfunc fn${i}() {}\n`);
    git(w.repo, 'add', '.'); git(w.repo, 'commit', '-qm', 'more');
    await oldStore(w, c);
    const calls = []; let n = 0;
    const flaky = { name: 'fake', parse: async ({ path, lang }) => { calls.push(path); return n++ === 0 ? { parse: 'idents-only', lang, symbols: [] } : { parse: 'ok', lang, symbols: [{ ord: 0, name: path, qual: path, kind: 'function', start_line: 1, end_line: 1 }] }; } };
    const r = await runJob({ kind: 'refill', batch: 2 }, { ...opts(w, c), parser: flaky, gapMs: 0 });
    assert.equal(r.results[0].batches, 3, '6 files in batches of 2');
    assert.deepEqual([r.results[0].files, r.results[0].failed], [5, 1]);
    assert.equal(r.remaining, 0);
    const once = calls.length;
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: flaky, gapMs: 0 });
    assert.equal(calls.length, once, 'the failed file was parsed again');
    peek(w, (db) => {
      const cnt = refillCounts(db, ['go']);
      assert.deepEqual([cnt.pending, cnt.tried], [0, 1]);
      assert.match(symbolsState(db, { dir: w.dir, cfg: c }).text, /1 file\(s\) could not be parsed/);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM content WHERE parser = ?').get(triedMarker('go')).n, 1);
    });
    // a new pinned grammar version ends the stamp: the file is tried again
    assert.notEqual(triedMarker('go'), 'tried:go');
  } finally { w.cleanup(); }
});

test('refill: it starts only when a grammar is installed and there is work, never from an empty store', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    assert.equal(refillPending({ dbPath: w.db, grammars: { dir: w.dir, cfg: c } }), 0);
    const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser: fakeParser(), gapMs: 0 });
    assert.equal(r.reason, 'no-grammars');
    const k = kickRefill({ dbPath: w.db, grammars: { dir: w.dir, cfg: c } });
    assert.deepEqual([k.started, k.reason], [false, 'nothing-to-fill']);
  } finally { w.cleanup(); }
});

// ---- 6. what may stamp a file "tried" (0.36.19 review: findings on wrong marks) ----

async function manyGoFiles(w, c, n) {
  for (let i = 0; i < n; i++) writeFileSync(join(w.repo, `f${i}.go`), `package demo\n\nfunc fn${i}() {}\n`);
  git(w.repo, 'add', '.'); git(w.repo, 'commit', '-qm', 'more');
  await oldStore(w, c);
}
const counts = (w) => peek(w, (db) => refillCounts(db, ['go']));
const okParse = (lang) => ({ parse: 'ok', lang, symbols: [{ ord: 0, name: 'x', qual: 'x', kind: 'function', start_line: 1, end_line: 1 }] });

test('refill: a parser that does not load marks nothing tried, stops that language for the slice, and the status line says why', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await manyGoFiles(w, c, 4);
    for (const bad of [
      async ({ lang }) => ({ parse: 'error', reason: 'grammar-load: boom', lang, symbols: [] }),
      async ({ lang }) => ({ parse: 'error', reason: 'runtime-load: no wasm', lang, symbols: [] }),
      async () => { throw new Error('wasm gone'); },
    ]) {
      let calls = 0;
      const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser: { name: 'fake', parse: async (a) => { calls++; return bad(a); } }, gapMs: 0 });
      assert.equal(calls, 1, 'a language whose parser does not load is not tried file after file');
      assert.deepEqual([r.results[0].files, r.results[0].failed, r.progress], [0, 0, 0]);
      assert.equal(r.remaining, 5, 'the files still wait, and the driver can see it');
      const cnt = counts(w);
      assert.deepEqual([cnt.pending, cnt.tried], [5, 0], 'nothing was stamped');
      const st = peek(w, (db) => symbolsState(db, { dir: w.dir, cfg: c }));
      assert.match(st.text, /go/); assert.match(st.text, /does not load|could not load|not load/i);
      assert.doesNotMatch(st.text, /could not be parsed/);
      assert.equal(readParseFailures(w.dir).go?.reason !== undefined, true);
    }
    // the parser works again: the files are filled and the note about it is gone
    const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser: { name: 'fake', parse: async ({ lang }) => okParse(lang) }, gapMs: 0 });
    assert.deepEqual([r.results[0].files, r.remaining], [5, 0]);
    assert.deepEqual(readParseFailures(w.dir), {});
  } finally { w.cleanup(); }
});

test('refill: a time limit leaves the file waiting; only the third separate slice marks it', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    let calls = 0;
    const slow = { name: 'fake', parse: async ({ lang }) => { calls++; return { parse: 'idents-only', reason: 'timeout', lang, symbols: [] }; } };
    assert.equal(REFILL_TIMEOUT_SLICES, 3);
    const seen = [];
    for (let i = 1; i <= REFILL_TIMEOUT_SLICES; i++) {
      const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser: slow, gapMs: 0 });
      assert.equal(calls, i, 'one try per slice, never again inside the same slice');
      seen.push(counts(w).tried);
      assert.equal(r.ran, true);
    }
    assert.deepEqual(seen, [0, 0, 1], 'marked at the third separate slice');
    await runJob({ kind: 'refill' }, { ...opts(w, c), parser: slow, gapMs: 0 });
    assert.equal(calls, 3, 'a marked file is not tried again');
  } finally { w.cleanup(); }
});

test('refill: a file that changed since it was indexed is left waiting, the slice ends, and nothing is marked', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await oldStore(w, c);
    writeFileSync(join(w.repo, 'main.go'), 'package demo\n\n// edited after the index\nfunc addNumbers(a, b int) int {\n\treturn a + b\n}\n');
    let calls = 0;
    const parser = { name: 'fake', parse: async ({ lang }) => { calls++; return okParse(lang); } };
    const r = await runJob({ kind: 'refill' }, { ...opts(w, c), parser, gapMs: 0 });
    assert.equal(r.ran, true);
    assert.equal(calls, 0);
    assert.deepEqual([r.progress, r.remaining, r.orphans], [0, 0, 1], 'held by no live view: nothing a restart can improve');
    assert.deepEqual([counts(w).pending, counts(w).tried], [1, 0]);
  } finally { w.cleanup(); }
});

test('refill: a batch is closed by the work in it (symbols plus references) as well as by the file count; one large file may go alone', { skip }, async () => {
  const w = world(); const c = cfg();
  try {
    await manyGoFiles(w, c, 5); // 6 files
    const sizes = new Map();
    const parser = { name: 'fake', parse: async ({ path, lang }) => {
      const n = path === 'f2.go' ? 500 : 30;
      return { parse: 'ok', lang, symbols: Array.from({ length: n }, (_, i) => ({ ord: i, name: `s${i}`, qual: `s${i}`, kind: 'function', start_line: 1, end_line: 1 })), refs: [] };
    } };
    const db = openCodeDb({ path: w.db });
    try {
      const cursors = new Map(); const picks = [];
      for (let i = 0; i < 10; i++) {
        const p = await refillPrepare(db, { parser, languages: ['go'], limit: 25, workCap: 100, cursors });
        if (!p.picked) break;
        picks.push(p.jobs.map((j) => j.c.content_id));
        sizes.set(i, p.jobs.reduce((n, j) => n + (j.parsed.symbols?.length || 0), 0));
        refillWrite(db, p.jobs);
      }
      assert.equal(picks.flat().length, 6, 'every file is picked once');
      assert.ok(picks.length >= 3, `the work cap split the files into batches: ${JSON.stringify(picks)}`);
      for (const [i, n] of sizes) assert.ok(n <= 100 || picks[i].length === 1, `batch ${i} holds ${n} symbols in ${picks[i].length} files`);
      assert.ok([...sizes.values()].includes(500), 'the large file went alone');
    } finally { closeDb(db); }
  } finally { w.cleanup(); }
});

// ---- 7. the off switch ----

test('downloads switched off: nothing takes the fetch lock, nothing is recorded, and the status line says so', { skip }, async () => {
  const w = world(); const c = cfg();
  const prev = process.env.AGENT_COMPANION_GRAMMAR_FETCH_NO_NET;
  process.env.AGENT_COMPANION_GRAMMAR_FETCH_NO_NET = '1';
  try {
    const r = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, now: 1000 });
    assert.deepEqual([r.ran, r.reason], [false, 'off']);
    const r2 = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, now: 1000 + 3600_000, force: true });
    assert.deepEqual([r2.ran, r2.reason], [false, 'off']);
    assert.equal(existsSync(join(w.dir, 'fetch.lock')), false);
    assert.equal(existsSync(join(w.dir, 'fetch-state.json')), false, 'no failure is recorded, so no back-off builds up');
    assert.equal(readFetchState(w.dir).failures, 0);
    // an injected fetch (a test) still runs
    const reg = registry(c);
    const ok = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 5 });
    assert.equal(ok.reason, 'fetched');
    // the status line names the switch
    rmSync(w.dir, { recursive: true, force: true });
    const db = openCodeDb({ path: w.db });
    try { await reindexView(db, w.repo, { parser: null }); } finally { closeDb(db); }
    const st = peek(w, (d) => symbolsState(d, { dir: w.dir, cfg: c }));
    assert.equal(st.state, 'off');
    assert.match(st.text, /downloads are switched off/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_GRAMMAR_FETCH_NO_NET; else process.env.AGENT_COMPANION_GRAMMAR_FETCH_NO_NET = prev;
    w.cleanup();
  }
});

test('a stale fetch lock is broken with the shared helper: it leaves no side file and a lock that changed in between is kept', { skip }, async () => {
  const w = world(); const c = cfg(); const reg = registry(c);
  try {
    mkdirSync(w.dir, { recursive: true });
    writeFileSync(join(w.dir, 'fetch.lock'), JSON.stringify({ pid: process.pid, at: 1 }));
    const r = await ensureGrammarsBackoff({ cfg: c, dir: w.dir, fetchImpl: reg.fetchImpl, now: 1 + FETCH_LOCK_STALE_MS + 1 });
    assert.equal(r.reason, 'fetched');
    assert.deepEqual(readdirSync(w.dir).filter((n) => /stale/.test(n)), []);
  } finally { w.cleanup(); }
});
