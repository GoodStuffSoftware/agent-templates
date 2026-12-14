// The two notes of `code-index.mjs status`:
//  - "symbols: filling ..., N to go" must not count files no slice can fill (rows no live view holds). The worker has to hand its `orphans` count to the driver
//    through the slice's result file; before, it dropped it and the note kept no orphans.
//  - "last index N ago" read only the last full pass, so it looked stale while smaller updates and sweeps kept the index current.
import './helpers.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable, openCodeDb, closeDb, codeDbPath, codeIndexDir, setMeta } from '../scripts/lib/code-index/db.mjs';
import { ensureGrammarsBackoff, tarballUrl } from '../scripts/lib/code-index/grammars.mjs';
import { drive, runJob, main as workerMain } from '../scripts/lib/code-index/index-worker.mjs';
import { reindexView } from '../scripts/lib/code-index/indexer.mjs';
import { symbolsState, UNREADABLE_CHECK_MAX } from '../scripts/lib/code-index/symbols-state.mjs';

const skip = sqliteAvailable() ? false : 'node:sqlite with FTS5 not available';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const CLI = join(HERE, '..', 'scripts', 'code-index.mjs');

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, windowsHide: true, encoding: 'utf8' });

/** Run fn with a private state folder (the worker's log and the fill note go there, never to the real one). */
const withState = async (fn) => {
  const state = mkdtempSync(join(tmpdir(), 'ci-notes-'));
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try { return await fn(state); } finally {
    if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev;
    rmSync(state, { recursive: true, force: true, maxRetries: 3 });
  }
};

function repoWith(root, files) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x');
  return repo;
}

// ---- "N to go": the slice result file carries `orphans` ----

// A tiny npm tarball builder, so a grammar folder is installed by grammars.mjs itself (injected fetch, no network).
function header(name, size) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8'); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
const tgz = (entries) => { const parts = []; for (const e of entries) { const d = Buffer.from(e.data); parts.push(header(e.name, d.length), d, Buffer.alloc((512 - (d.length % 512)) % 512)); } parts.push(Buffer.alloc(1024)); return gzipSync(Buffer.concat(parts)); };
const RUNTIME_TAR = tgz([{ name: 'package/web-tree-sitter.js', data: 'export default 1;\n' }, { name: 'package/web-tree-sitter.wasm', data: 'rt' }]);
const GO_TAR = tgz([{ name: 'package/tree-sitter-go.wasm', data: 'go' }, { name: 'package/queries/tags.scm', data: '(function_declaration name: (identifier) @name) @definition.function' }]);
const integrityOf = (b) => 'sha512-' + createHash('sha512').update(b).digest('base64');
const cfg = () => ({
  schema: 1, registry: 'https://registry.npmjs.org',
  runtime: { package: 'web-tree-sitter', version: '0.0.0', integrity: integrityOf(RUNTIME_TAR), files: ['web-tree-sitter.js', 'web-tree-sitter.wasm'], entry: 'web-tree-sitter.js', wasm: 'web-tree-sitter.wasm' },
  grammars: { go: { package: 'tree-sitter-go', version: '0.0.0', integrity: integrityOf(GO_TAR), languages: { go: { wasm: 'tree-sitter-go.wasm', extensions: ['.go'] } } } },
});
const okParser = { name: 'fake', parse: async () => ({ parse: 'ok', lang: 'go', symbols: [], refs: [] }) };

test('"to go": a file that can never be filled (its file is gone) is not reported as still to go; the worker hands its orphans to the driver in the result file', { skip }, async () => {
  await withState(async (state) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-w-'));
    try {
      const repo = repoWith(root, { 'main.go': 'package demo\n\nfunc addNumbers(a, b int) int {\n\treturn a + b\n}\n' });
      const dbPath = join(root, 'code.db'); const dir = join(root, 'grammars'); const c = cfg();
      const db0 = openCodeDb({ path: dbPath });
      try { await reindexView(db0, repo, { parser: null }); } finally { closeDb(db0); }
      const fetchImpl = async (url) => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => (url === tarballUrl(c.runtime) ? RUNTIME_TAR : GO_TAR) });
      assert.equal((await ensureGrammarsBackoff({ cfg: c, dir, fetchImpl, now: 1 })).reason, 'fetched');
      rmSync(join(repo, 'main.go')); // the file the stored row came from is gone: no slice can fill it

      let resultSeen = null;
      const opts = { dbPath, lockPath: join(root, 'lock.json'), parser: okParser, gapMs: 0, grammars: { dir, cfg: c } };
      // One slice the way the product runs it: a job file with `slice` and `resultFile`, the worker's main(), then the driver reads the result file.
      const runSlice = async (j) => {
        const jobFile = join(root, 'slice-job.json'); const resultFile = join(root, 'slice-result.json');
        writeFileSync(jobFile, JSON.stringify({ ...j, slice: true, resultFile }));
        await workerMain(['--job', jobFile], opts);
        resultSeen = JSON.parse(readFileSync(resultFile, 'utf8'));
        return resultSeen;
      };
      const d = await drive({ kind: 'refill' }, { runSlice });
      assert.equal(d.refills, 1);
      assert.equal(resultSeen.orphans, 1, 'the result file carries the orphans');
      const note = JSON.parse(readFileSync(join(codeIndexDir(), 'fill-state.json'), 'utf8'));
      assert.equal(note.orphans, 1, 'the driver keeps them in the note');
      assert.equal(note.unfinished, false);

      const db = openCodeDb({ path: dbPath });
      try {
        const s = symbolsState(db, { dir, cfg: c });
        assert.notEqual(s.state, 'filling', s.text);
        assert.doesNotMatch(s.text, /to go/, s.text);
      } finally { closeDb(db); }
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

// ---- "last index N ago": shows when the index was last brought up to date ----

const statusOf = (state, ...args) => spawnSync(process.execPath, [CLI, 'status', ...args], {
  env: { ...process.env, AGENT_COMPANION_STATE_DIR: state, RESOURCE_QUEUE: '0' }, windowsHide: true, encoding: 'utf8', timeout: 60000,
});

async function storeAt(root, { fullPass, synced, swept }) {
  const repo = repoWith(root, { 'a.txt': 'hello status\n' });
  const db = openCodeDb({ path: codeDbPath() });
  try {
    await reindexView(db, repo, { parser: null });
    setMeta(db, 'last_index_at', String(fullPass));
    db.prepare('UPDATE view SET synced_at = ?, swept_at = ?').run(synced, swept);
  } finally { closeDb(db); }
}
const MIN = 60000; const HOUR = 3600000;

test('"last index": a small update newer than the last full pass is what the first line shows; the full pass is its own, named figure', { skip }, async () => {
  await withState(async (state) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-s-'));
    try {
      const now = Date.now();
      await storeAt(root, { fullPass: now - 6 * HOUR, synced: now - 3 * MIN, swept: null });
      const r = statusOf(state);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const first = r.stdout.split('\n')[0];
      assert.match(first, /1 view\(s\), brought up to date 3m ago, last full pass 6h ago/, first);
      assert.doesNotMatch(first, /last index/);
      // a sweep that compared the disk with the index counts too
      const db = openCodeDb({ path: codeDbPath() });
      try { db.prepare('UPDATE view SET swept_at = ?').run(now - 2 * MIN); } finally { closeDb(db); }
      assert.match(statusOf(state).stdout.split('\n')[0], /brought up to date 2m ago, last full pass 6h ago/);
      // --json keeps its shape: one array of views
      const j = JSON.parse(statusOf(state, '--json').stdout);
      assert.ok(Array.isArray(j) && j.length === 1 && 'freshness' in j[0] && 'synced' in j[0] && 'swept' in j[0]);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

test('"last index": with nothing newer the two figures agree; a store never brought up to date says so', { skip }, async () => {
  await withState(async (state) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-n-'));
    try {
      const now = Date.now();
      await storeAt(root, { fullPass: now - 2 * HOUR, synced: now - 5 * HOUR, swept: null });
      assert.match(statusOf(state).stdout.split('\n')[0], /brought up to date 2h ago, last full pass 2h ago/);
      const db = openCodeDb({ path: codeDbPath() });
      try { setMeta(db, 'last_index_at', '0'); db.prepare('UPDATE view SET synced_at = NULL, swept_at = NULL').run(); } finally { closeDb(db); }
      assert.match(statusOf(state).stdout.split('\n')[0], /not brought up to date yet, last full pass never/);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

// ---- the note of one search ("N file(s) to go") counts only what a refill could still fill ----

const goSource = (name) => `package demo\n\nfunc ${name}(a, b int) int {\n\treturn a + b\n}\n`;

/** Two repositories (repoA: a1, a2; repoB: b1), each file with its own text, indexed without a parser (every Go file waits for symbols). */
async function twoRepos(root, c) {
  const make = (name, files) => {
    const repo = join(root, name);
    mkdirSync(repo, { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
    git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x');
    return repo;
  };
  const a = make('repoA', { 'a1.go': goSource('alphaOne'), 'a2.go': goSource('alphaTwo') });
  const b = make('repoB', { 'b1.go': goSource('betaOne') });
  const dbPath = join(root, 'code.db'); const dir = join(root, 'grammars');
  const db0 = openCodeDb({ path: dbPath });
  try { await reindexView(db0, a, { parser: null }); await reindexView(db0, b, { parser: null }); } finally { closeDb(db0); }
  const fetchImpl = async (url) => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => (url === tarballUrl(c.runtime) ? RUNTIME_TAR : GO_TAR) });
  assert.equal((await ensureGrammarsBackoff({ cfg: c, dir, fetchImpl, now: 1 })).reason, 'fetched');
  const db = openCodeDb({ path: dbPath });
  let ids;
  try {
    const idOf = (file) => db.prepare('SELECT v.repo_id FROM view_file vf JOIN view v ON v.view_id = vf.view_id WHERE vf.path = ?').get(file).repo_id;
    ids = { a: idOf('a1.go'), b: idOf('b1.go') };
  } finally { closeDb(db); }
  return { a, b, dbPath, dir, ids };
}
const noteOf = (S, c, repoIds) => { const db = openCodeDb({ path: S.dbPath }); try { return symbolsState(db, { dir: S.dir, cfg: c, repoIds }); } finally { closeDb(db); } };
const toGo = (s) => /(\d+) to go/.exec(s.text)?.[1] ?? null;

test('search note: leftover rows only (their files are gone) leave no "to go" note for that repository', { skip }, async () => {
  await withState(async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-f-'));
    try {
      const c = cfg(); const S = await twoRepos(root, c);
      assert.equal(toGo(noteOf(S, c, [S.ids.a])), '2', 'before: both files of repoA are real work');
      rmSync(join(S.a, 'a1.go')); writeFileSync(join(S.a, 'a2.go'), goSource('alphaTwo') + '// changed\n'); // gone, and changed since it was indexed
      const s = noteOf(S, c, [S.ids.a]);
      assert.notEqual(s.state, 'filling', s.text);
      assert.doesNotMatch(s.text, /to go/, s.text);
      assert.equal(s.hint, '', 'no "still filling" hint either');
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

test('search note: real work left still shows its number', { skip }, async () => {
  await withState(async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-r-'));
    try {
      const c = cfg(); const S = await twoRepos(root, c);
      const s = noteOf(S, c, [S.ids.a]);
      assert.equal(s.state, 'filling');
      assert.equal(toGo(s), '2', s.text);
      assert.match(s.hint, /\(2 file\(s\) to go\)/);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

test('search note: leftover rows and real work together count only the real work', { skip }, async () => {
  await withState(async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-b-'));
    try {
      const c = cfg(); const S = await twoRepos(root, c);
      rmSync(join(S.a, 'a1.go')); // a2.go is still there and fillable
      const s = noteOf(S, c, [S.ids.a]);
      assert.equal(s.state, 'filling');
      assert.equal(toGo(s), '1', s.text);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

test('search note: two repositories each get their own count; leftovers of one never hide the work of the other', { skip }, async () => {
  await withState(async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-t-'));
    try {
      const c = cfg(); const S = await twoRepos(root, c);
      rmSync(join(S.a, 'a1.go')); rmSync(join(S.a, 'a2.go')); // repoA: only leftovers; repoB: one real file
      assert.doesNotMatch(noteOf(S, c, [S.ids.a]).text, /to go/);
      assert.equal(toGo(noteOf(S, c, [S.ids.b])), '1');
      assert.equal(toGo(noteOf(S, c, [S.ids.a, S.ids.b])), '1', 'both together: only repoB is real work');
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

test('search note: a fill-state.json from an older version (no orphans, or a different total) does not change the per-repository count', { skip }, async () => {
  await withState(async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-o-'));
    try {
      const c = cfg(); const S = await twoRepos(root, c);
      rmSync(join(S.a, 'a1.go'));
      for (const note of [{ unfinished: true, at: 1 }, { unfinished: false, orphans: 387, at: 1 }, 'not json']) {
        writeFileSync(join(codeIndexDir(), 'fill-state.json'), typeof note === 'string' ? note : JSON.stringify(note));
        assert.equal(toGo(noteOf(S, c, [S.ids.a])), '1', JSON.stringify(note));
        assert.equal(toGo(noteOf(S, c, [S.ids.b])), '1', JSON.stringify(note));
      }
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});

test('search note: above the waiting-row limit the unreadable rows are not checked (no lstat per row); at or below it they are', { skip }, async () => {
  await withState(async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-notes-l-'));
    try {
      const c = cfg(); const S = await twoRepos(root, c);
      rmSync(join(S.a, 'a1.go')); rmSync(join(S.a, 'a2.go')); // both of repoA's waiting rows are leftovers
      const withLimit = (unreadableMax) => { const db = openCodeDb({ path: S.dbPath }); try { return symbolsState(db, { dir: S.dir, cfg: c, repoIds: [S.ids.a], unreadableMax }); } finally { closeDb(db); } };
      assert.doesNotMatch(withLimit(2).text, /to go/, 'at the limit: checked, nothing to go');
      assert.equal(toGo(withLimit(1)), '2', 'above the limit: not checked, the count stays as it is');
      assert.equal(UNREADABLE_CHECK_MAX, 1000);
    } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
});
