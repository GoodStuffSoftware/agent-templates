// Code index CLI end to end (ADR 0011, L10): the real parse.mjs through reindexView on a temp git repo with JS, TS and Python.
// Grammars: AGENT_COMPANION_TEST_GRAMMARS, else downloaded (as code-index-parse.test.mjs does). Skips when offline or when
// node:sqlite is absent.
import './helpers.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, cpSync, appendFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sqliteAvailable } from '../scripts/lib/code-index/db.mjs';
import { ensureAll } from '../scripts/lib/code-index/grammars.mjs';
import { hashId, normPath } from '../scripts/lib/code-index/repos.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'scripts', 'code-index.mjs');
const nodeOk = Number(process.versions.node.split('.')[0]) >= 22;

let skipWhy = !nodeOk ? 'node < 22' : !sqliteAvailable() ? 'node:sqlite with FTS5 is not available' : '';
let tmp; let repo; let state; let env;
const gitIn = (args) => spawnSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' });
const cli = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: opts.cwd || repo, env: opts.env ? { ...env, ...opts.env } : env, windowsHide: true, encoding: opts.raw ? null : 'utf8' });

before(async () => {
  if (skipWhy) return;
  tmp = mkdtempSync(join(tmpdir(), 'ci-cli-'));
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
  env = { ...process.env, AGENT_COMPANION_STATE_DIR: state, RESOURCE_QUEUE: '0', CLAUDE_CODE_SESSION_ID: 'cli-test' };
  writeFileSync(join(repo, 'src', 'users.js'), 'export function fetchUserRecord(id) {\n  return lookupTable[id];\n}\nexport class UserService {\n  getUserName(id) { return fetchUserRecord(id).name; }\n}\n');
  writeFileSync(join(repo, 'src', 'types.ts'), 'export interface AccountSettings { theme: string }\nexport function loadAccountSettings(): AccountSettings { return { theme: "dark" }; }\n');
  writeFileSync(join(repo, 'src', 'tool.py'), 'def compute_checksum(data):\n    return sum(data)\n\nclass ChecksumRunner:\n    def run(self, data):\n        return compute_checksum(data)\n');
  writeFileSync(join(repo, 'README.md'), '# Demo\nNotes about zebrafish migration paths.\n');
  gitIn(['init', '-q', '-b', 'main']);
  gitIn(['config', 'user.email', 'ci-test']); gitIn(['config', 'user.name', 'ci-test']); gitIn(['config', 'core.autocrlf', 'false']);
  gitIn(['add', '.']); gitIn(['commit', '-q', '-m', 'init']);
});
after(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

const T = (name, fn) => test(name, async (t) => { if (skipWhy) return t.skip(skipWhy); await fn(t); });

T('build indexes the repo and status lists the view', () => {
  const b = cli(['build', '--root', repo]);
  assert.match(b.stdout, /build: 1 view\(s\), 4 file\(s\)/, b.stdout + b.stderr);
  const s = cli(['status']);
  assert.match(s.stdout, /demo@main main 4 files fresh/);
});

T('search def, refs, text, file: header first, has_more last, cold under 1 s', () => {
  const t0 = Date.now();
  const d = cli(['search', 'fetchUserRecord', '--kind', 'def']);
  const ms = Date.now() - t0;
  console.log(`cold search: ${ms} ms`);
  assert.ok(ms < 1000, `cold search took ${ms} ms`);
  const lines = d.stdout.trim().split('\n');
  assert.match(lines[0], /^index: demo@main fresh$/);
  assert.match(d.stdout, /src\/users\.js:1-3/);
  assert.equal(lines.at(-1), 'has_more: no');
  const r = cli(['search', 'fetchUserRecord', '--kind', 'refs']);
  assert.match(r.stdout, /users\.js/);
  assert.equal(r.stdout.trim().split('\n').at(-1), 'has_more: no');
  const x = cli(['search', 'zebrafish', '--kind', 'text']);
  assert.ok(x.stdout.includes('README.md'));
  const f = cli(['search', 'types.ts', '--kind', 'file']);
  assert.match(f.stdout, /src\/types\.ts/);
  const p = cli(['search', 'compute_checksum', '--kind', 'def']);
  assert.match(p.stdout, /tool\.py/);
  const lim = cli(['search', 'user', '--limit', '1']);
  assert.match(lim.stdout.trim().split('\n').at(-1), /^has_more: (no|yes cursor=\S+)$/);
  const j = cli(['search', 'fetchUserRecord', '--kind', 'def', '--json']);
  assert.equal(JSON.parse(j.stdout).kind, 'def');
});

T('outline lists symbols of a file', () => {
  const o = cli(['outline', 'src/users.js']);
  assert.match(o.stdout.split('\n')[0], /^index: demo@main fresh$/);
  assert.match(o.stdout, /class UserService/);
  assert.match(o.stdout, /getUserName/);
  const one = cli(['outline', 'src/users.js', '--symbol', 'fetchUserRecord']);
  assert.ok(!/UserService/.test(one.stdout));
});

T('outline --symbol prints the source lines of the match; without it nothing but symbols', () => {
  const one = cli(['outline', 'src/users.js', '--symbol', 'fetchUserRecord']);
  const lines = one.stdout.split('\n');
  const at = lines.findIndex((l) => /^function fetchUserRecord 1-3/.test(l));
  assert.ok(at > 0, one.stdout);
  assert.deepEqual(lines.slice(at + 1, at + 4), ['export function fetchUserRecord(id) {', '  return lookupTable[id];', '}']);
  const all = cli(['outline', 'src/users.js']).stdout;
  assert.ok(!all.includes('return lookupTable'), 'the plain outline prints no source');
  const j = JSON.parse(cli(['outline', 'src/users.js', '--symbol', 'fetchUserRecord', '--json']).stdout);
  assert.equal(j.symbols[0].source, 'export function fetchUserRecord(id) {\n  return lookupTable[id];\n}');
  assert.equal(j.symbols[0].clipped, false);
  const pj = JSON.parse(cli(['outline', 'src/users.js', '--json']).stdout);
  assert.ok(pj.symbols.every((x) => !('source' in x) && !('clipped' in x)));
  const none = cli(['outline', 'src/users.js', '--symbol', 'fetchUser']);
  assert.match(none.stdout, /no symbol matches that name in src\/users\.js\nnearest: fetchUserRecord/);
});

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const realGrep = (cmd) => spawnSync('bash', ['-c', cmd], { cwd: repo, windowsHide: true });

T('grep with a handled pattern equals the real grep byte for byte', (t) => {
  const cmd = 'grep -rnw fetchUserRecord src';
  const real = realGrep(cmd);
  if (real.error) return t.skip('no real grep on this machine');
  const mine = cli(['grep', '-rnw', 'fetchUserRecord', 'src', '--orig', b64(cmd)], { raw: true });
  assert.equal(mine.stdout.toString('latin1'), real.stdout.toString('latin1'));
  assert.equal(mine.status, real.status);
});

T('grep with an unhandled pattern falls back to exec and logs fallback-exec', async () => {
  const cmd = 'grep -rn zebra src README.md';
  const real = realGrep(cmd);
  const mine = cli(['grep', '-rn', 'zebra', 'src', 'README.md', '--orig', b64(cmd)], { raw: true });
  assert.equal(mine.stdout.toString('latin1'), real.stdout.toString('latin1'));
  assert.equal(mine.status, real.status);
  const { readFileSync } = await import('node:fs');
  const log = readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8');
  assert.match(log, /"action":"fallback-exec"/);
  assert.match(log, /"action":"query"/);
  assert.match(log, /"action":"index"/);
});

T('an edit plus a dirty mark, then catchup, shows the new symbol', () => {
  appendFileSync(join(repo, 'src', 'users.js'), 'export function brandNewHelperFn() { return 42; }\n');
  const dir = join(state, 'state', 'code-index', 'dirty'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${hashId(normPath(repo))}.jsonl`), `${JSON.stringify({ path: 'src/users.js' })}\n`);
  const c = cli(['catchup', '--cwd', repo]);
  assert.match(c.stdout, /catchup: demo@main 1 file\(s\) updated/, c.stdout);
  const s = cli(['search', 'brandNewHelperFn', '--kind', 'def']);
  assert.match(s.stdout, /brandNewHelperFn/);
});

T('stats, plan and sweep run', () => {
  assert.match(cli(['stats']).stdout, /query: \d+/);
  assert.match(cli(['plan', '--root', repo]).stdout, /plan: 1 view\(s\), 4 tracked file\(s\)/);
  assert.match(cli(['sweep']).stdout, /sweep: 1 view\(s\)/);
});

// ---- freshen: errors fall back, dirty paths survive a failed run, a HEAD move is caught up at once ----

const dirtyPath = () => join(state, 'state', 'code-index', 'dirty', `${hashId(normPath(repo))}.jsonl`);

T('freshen: a store error is not swallowed (catchup says partial) and the dirty paths stay for the next run', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { existsSync, readFileSync } = await import('node:fs');
  appendFileSync(join(repo, 'src', 'users.js'), 'export function afterStoreErrorFn() { return 1; }\n');
  mkdirSync(join(state, 'state', 'code-index', 'dirty'), { recursive: true });
  writeFileSync(dirtyPath(), `${JSON.stringify({ path: 'src/users.js' })}\n`);
  const lock = new DatabaseSync(join(state, 'state', 'code-index', 'code.db'));
  lock.exec('PRAGMA busy_timeout=0');
  lock.exec('BEGIN IMMEDIATE'); // a second writer now fails with SQLITE_BUSY after the CLI's 300 ms
  let locked;
  try { locked = cli(['catchup', '--cwd', repo]); } finally { try { lock.exec('ROLLBACK'); } catch { /* none */ } lock.close(); }
  assert.match(locked.stdout, /catchup: demo@main partial \(/, `an error must make the catchup partial, not "0 file(s) updated": ${locked.stdout}${locked.stderr}`);
  assert.ok(existsSync(dirtyPath()), 'the dirty list is put back when the run failed');
  assert.match(readFileSync(dirtyPath(), 'utf8'), /src\/users\.js/);
  const again = cli(['catchup', '--cwd', repo]);
  assert.match(again.stdout, /catchup: demo@main \d+ file\(s\) updated/, again.stdout);
  assert.equal(existsSync(dirtyPath()), false, 'a handled list is dropped');
  assert.match(cli(['search', 'afterStoreErrorFn', '--kind', 'def']).stdout, /afterStoreErrorFn/);
});

T('freshen: grep falls back (pass reason index partial) when the store errors', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  appendFileSync(join(repo, 'src', 'users.js'), 'export function grepAfterErrorFn() { return 2; }\n');
  writeFileSync(dirtyPath(), `${JSON.stringify({ path: 'src/users.js' })}\n`);
  const lock = new DatabaseSync(join(state, 'state', 'code-index', 'code.db'));
  lock.exec('BEGIN IMMEDIATE');
  const cmd = 'grep -rnw grepAfterErrorFn src';
  let mine;
  try { mine = cli(['grep', '-rnw', 'grepAfterErrorFn', 'src', '--orig', b64(cmd)], { raw: true }); } finally { try { lock.exec('ROLLBACK'); } catch { /* none */ } lock.close(); }
  const real = realGrep(cmd);
  assert.equal(mine.stdout.toString('latin1'), real.stdout.toString('latin1'), 'the original grep ran on the live files');
  assert.match(readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8'), /"action":"fallback-exec"[^\n]*"reason":"index partial"/);
  cli(['catchup', '--cwd', repo]);
});

T('freshen: paths a hook appends while a run is working are kept, not cleared with the handled ones (S2)', async () => {
  const { existsSync, readFileSync, readdirSync } = await import('node:fs');
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    const { takeDirty } = await import('../scripts/code-index.mjs');
    mkdirSync(join(state, 'state', 'code-index', 'dirty'), { recursive: true });
    writeFileSync(dirtyPath(), `${JSON.stringify({ path: 'a.js' })}\n`);
    const view = { path: repo };
    const taken = takeDirty(view);
    assert.deepEqual(taken.paths, ['a.js']);
    appendFileSync(dirtyPath(), `${JSON.stringify({ path: 'b.js' })}\n`); // the hook writes between the read and the clear
    taken.done(true);
    assert.ok(existsSync(dirtyPath()), 'the path written meanwhile is still on the list');
    assert.match(readFileSync(dirtyPath(), 'utf8'), /b\.js/);
    assert.ok(!/a\.js/.test(readFileSync(dirtyPath(), 'utf8')), 'the handled path is gone');
    assert.deepEqual(readdirSync(join(dirtyPath(), '..')).filter((n) => n.endsWith('.work')), [], 'no work file is left behind');
    // a failed run puts what it took back, next to what arrived meanwhile
    const second = takeDirty(view);
    assert.deepEqual(second.paths, ['b.js']);
    appendFileSync(dirtyPath(), `${JSON.stringify({ path: 'c.js' })}\n`);
    second.done(false);
    const left = readFileSync(dirtyPath(), 'utf8');
    assert.ok(/b\.js/.test(left) && /c\.js/.test(left), left);
    rmSync(dirtyPath(), { force: true });
  } finally { if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev; }
});

T('freshen: a HEAD move inside the 60 s sweep interval is still caught up at once (S3)', () => {
  assert.match(cli(['catchup', '--cwd', repo]).stdout, /catchup: demo@main/); // a sweep just ran: swept_at is now
  writeFileSync(join(repo, 'src', 'probe.js'), 'export function headMoveProbeFn() { return 3; }\n');
  gitIn(['add', '.']); gitIn(['commit', '-q', '-m', 'head moves']);
  const s = cli(['search', 'headMoveProbeFn', '--kind', 'def']);
  assert.match(s.stdout, /src\/probe\.js/, `the new commit is searchable at once: ${s.stdout}${s.stderr}`);
  assert.match(s.stdout.split('\n')[0], /fresh$/);
});

T('a commit that changes no indexed file: one catch-up advances view.head, the next grep does no catch-up and search is fresh', async () => {
  assert.match(cli(['catchup', '--cwd', repo]).stdout, /catchup: demo@main/);
  const headOf = async () => (await sql("SELECT head FROM view WHERE path LIKE '%/demo'"))[0].head;
  const before = await headOf();
  gitIn(['commit', '-q', '--allow-empty', '-m', 'no file changes']);
  const after = gitIn(['rev-parse', 'HEAD']).stdout.trim();
  assert.notEqual(after, before);
  const stale = cli(['search', 'fetchUserRecord', '--kind', 'def']); // freshen runs a sweep on the head move
  assert.match(stale.stdout.split('\n')[0], /fresh$/, stale.stdout + stale.stderr);
  assert.equal(await headOf(), after, 'view.head advanced without any file change');
  // A head that still differed from view.head would bypass the 60 s sweep interval and re-sweep (swept_at would move).
  const sweptAt = async () => (await sql("SELECT swept_at FROM view WHERE path LIKE '%/demo'"))[0].swept_at;
  const s0 = await sweptAt();
  const again = cli(['search', 'fetchUserRecord', '--kind', 'def']);
  assert.match(again.stdout.split('\n')[0], /fresh$/);
  assert.equal(await headOf(), after);
  assert.equal(await sweptAt(), s0, 'no further catch-up sweep ran');
});

// ---- 0.36.0 wrap-up: identical files, the view write lock, telemetry fields, sweep --landed, ingest ----
// Extra temp repos live under tmp/extra, indexed into the same temp state; these tests come last so the counts above hold.

const gitAt = (cwd, args) => spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
function mkRepo(dir, files) {
  mkdirSync(dir, { recursive: true });
  gitAt(dir, ['init', '-q', '-b', 'main']);
  for (const a of [['user.email', 'ci-test'], ['user.name', 'ci-test'], ['core.autocrlf', 'false']]) gitAt(dir, ['config', ...a]);
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), body); }
  gitAt(dir, ['add', '.']); gitAt(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}
const logRows = () => { try { return readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
async function sql(query, ...args) {
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(join(state, 'state', 'code-index', 'code.db'), { readOnly: true });
  try { return d.prepare(query).all(...args); } finally { d.close(); }
}
const realGrepIn = (cmd, cwd) => spawnSync('bash', ['-c', cmd], { cwd, windowsHide: true });
const lockFile = () => join(state, 'state', 'code-index', 'lock.json');
const dupsDir = () => join(tmp, 'extra', 'dups');

T('byte-identical files: one content row, one file row per path, and a handled grep takes the index path with no fallback', async (t) => {
  const same = 'export function twinFn() { return 1; }\n';
  const files = { 'other.js': 'export function soloFn() { return 2; }\n' };
  for (const n of ['a', 'b', 'c', 'd']) files[`dup/${n}.js`] = same;
  const dups = mkRepo(dupsDir(), files);
  const b = cli(['build', '--root', dups], { cwd: dups });
  assert.match(b.stdout, /build: 1 view\(s\), 5 file\(s\)/, b.stdout + b.stderr);
  assert.ok(!/UNIQUE|error/i.test(b.stdout + b.stderr), b.stdout + b.stderr);
  const oid = gitAt(dups, ['hash-object', 'dup/a.js']).stdout.trim();
  assert.equal((await sql('SELECT count(*) AS n FROM content WHERE oid = ?', oid))[0].n, 1);
  const vf = await sql("SELECT count(*) AS n, count(DISTINCT content_id) AS c FROM view_file WHERE path LIKE 'dup/%'");
  assert.deepEqual([Number(vf[0].n), Number(vf[0].c)], [4, 1]);
  assert.match(cli(['status'], { cwd: dups }).stdout, /dups@main main 5 files fresh/);
  const cmd = 'grep -rnw twinFn dup';
  const real = realGrepIn(cmd, dups);
  if (real.error) return t.skip('no real grep on this machine');
  const fallbacks = () => logRows().filter((r) => r.action === 'fallback-exec').length;
  const before = fallbacks();
  const mine = cli(['grep', '-rnw', 'twinFn', 'dup', '--orig', b64(cmd)], { cwd: dups, raw: true });
  // Real grep -r lists files in directory order (filesystem-dependent: hash order on ext4); the index prints path-sorted.
  // So compare the same lines, then check the index's own order is sorted.
  const sortedLines = (buf) => buf.toString('latin1').split('\n').filter(Boolean).sort();
  assert.deepEqual(sortedLines(mine.stdout), sortedLines(real.stdout));
  const mineLines = mine.stdout.toString('latin1').split('\n').filter(Boolean);
  assert.deepEqual(mineLines, [...mineLines].sort());
  assert.equal(mine.status, real.status);
  assert.equal(real.stdout.toString().trim().split('\n').length, 4);
  assert.equal(fallbacks(), before, 'the index answered: no fallback-exec row');
  const last = logRows().at(-1);
  assert.equal(last.action, 'query');
  assert.equal(last.source, 'rewrite');
});

T('telemetry rows: the agent is only what the Bash hook tags (--agent-id); the environment never names one (Claude Code never sets CLAUDE_AGENT_ID)', () => {
  const rows = logRows();
  assert.ok(rows.length > 5);
  assert.ok(rows.every((r) => !('agent' in r) || r.agent === null), 'a CLI call with no tag has a null agent');
  const withEnv = cli(['stats'], { env: { CLAUDE_AGENT_ID: 'agent-should-not-appear' } });
  assert.ok(!readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8').includes('agent-should-not-appear'), withEnv.stderr);
});

T('a busy write lock: grep falls back to the real grep (output right), the view head is not written, and the next run catches up', async (t) => {
  const dups = dupsDir();
  assert.match(cli(['catchup', '--cwd', dups], { cwd: dups }).stdout, /catchup: dups@main/);
  appendFileSync(join(dups, 'other.js'), 'export function lockedOutFn() { return 3; }\n');
  gitAt(dups, ['commit', '-q', '-am', 'head moves under a lock']);
  const head = gitAt(dups, ['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'test' })); // held by a live process (this one)
  const cmd = 'grep -rnw twinFn dup';
  let mine;
  try { mine = cli(['grep', '-rnw', 'twinFn', 'dup', '--orig', b64(cmd)], { cwd: dups, raw: true }); } finally { rmSync(lockFile(), { force: true }); }
  const real = realGrepIn(cmd, dups);
  if (real.error) return t.skip('no real grep on this machine');
  assert.equal(mine.stdout.toString('latin1'), real.stdout.toString('latin1'), 'the original grep answered');
  assert.equal(mine.status, real.status);
  const fb = logRows().filter((r) => r.action === 'fallback-exec').at(-1);
  assert.equal(fb.reason, 'index partial');
  assert.notEqual((await sql("SELECT head FROM view WHERE path LIKE '%dups'"))[0].head, head, 'the view row was not written without the lock');
  assert.match(cli(['catchup', '--cwd', dups], { cwd: dups }).stdout, /catchup: dups@main \d+ file\(s\) updated/);
  assert.equal((await sql("SELECT head FROM view WHERE path LIKE '%dups'"))[0].head, head);
  assert.equal(existsSync(lockFile()), false, 'the lock is released after the run');
});

T('sweep: a view whose directory is gone is dropped, and not while the write lock is held', async () => {
  const gone = mkRepo(join(tmp, 'extra', 'gone-repo'), { 'g.js': 'export function goneFn() { return 1; }\n' });
  assert.match(cli(['build', '--root', gone], { cwd: gone }).stdout, /build: 1 view\(s\)/);
  const present = async () => (await sql("SELECT view_id FROM view WHERE path LIKE '%gone-repo'")).length;
  assert.equal(await present(), 1);
  rmSync(gone, { recursive: true, force: true });
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'test' }));
  let busy;
  try { busy = cli(['sweep'], { cwd: repo }); } finally { rmSync(lockFile(), { force: true }); }
  assert.equal(busy.status, 0, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /sweep: \d+ view\(s\), \d+ change\(s\), 0 missing view\(s\) dropped/, busy.stdout + busy.stderr);
  assert.equal(await present(), 1, 'the view row survives a busy lock');
  assert.match(cli(['sweep'], { cwd: repo }).stdout, /sweep: \d+ view\(s\), \d+ change\(s\), 1 missing view\(s\) dropped/);
  assert.equal(await present(), 0);
});

T('sweep: a view whose folder is still there but emptied (no .git) is dropped; a normal checkout and a worktree stay', async () => {
  const base = join(tmp, 'extra', 'emptied');
  const main = mkRepo(join(base, 'erepo'), { 'e.js': 'export function emptiedKeepFn() { return 1; }\n' });
  const wtGone = join(base, 'erepo-gone');
  const wtKept = join(base, 'erepo-kept');
  assert.equal(gitAt(main, ['worktree', 'add', '-q', '-b', 'feat/emptied-gone', wtGone]).status, 0);
  assert.equal(gitAt(main, ['worktree', 'add', '-q', '-b', 'feat/emptied-kept', wtKept]).status, 0);
  assert.match(cli(['build', '--root', base], { cwd: base }).stdout, /build: 3 view\(s\)/);
  const views = async () => (await sql("SELECT path FROM view WHERE path LIKE '%/erepo%' ORDER BY path")).map((v) => v.path.replace(/^.*\//, ''));
  assert.deepEqual(await views(), ['erepo', 'erepo-gone', 'erepo-kept']);
  // the folder survives, its contents (the .git file included) do not
  rmSync(join(wtGone, '.git'), { force: true });
  rmSync(join(wtGone, 'e.js'), { force: true });
  assert.equal(existsSync(wtGone), true);
  assert.match(cli(['sweep'], { cwd: repo }).stdout, /sweep: \d+ view\(s\), \d+ change\(s\), 1 missing view\(s\) dropped/);
  assert.deepEqual(await views(), ['erepo', 'erepo-kept'], 'only the emptied folder lost its view');
  assert.match(cli(['sweep'], { cwd: repo }).stdout, /, 0 missing view\(s\) dropped/, 'nothing else goes at the next sweep');
});

T('sweep --landed: drops the worktree views of a branch and its orphan content, keeps main; a busy lock changes nothing', async () => {
  const base = join(tmp, 'extra', 'landed');
  const main = mkRepo(join(base, 'lrepo'), { 'keep.js': 'export function keepFn() { return 1; }\n' });
  const wt = join(base, 'lrepo-wt');
  assert.equal(gitAt(main, ['worktree', 'add', '-q', '-b', 'feat/landed-e2e', wt]).status, 0);
  writeFileSync(join(wt, 'wt-only.js'), 'export function worktreeOnlyFn() { return 9; }\n');
  gitAt(wt, ['add', '.']); gitAt(wt, ['commit', '-q', '-m', 'wt change']);
  const b = cli(['build', '--root', base], { cwd: base });
  assert.match(b.stdout, /build: 2 view\(s\), 3 file\(s\)/, b.stdout + b.stderr);
  const views = () => sql("SELECT kind, branch FROM view WHERE path LIKE '%lrepo%' ORDER BY kind");
  assert.deepEqual((await views()).map((v) => `${v.kind}:${v.branch}`), ['main:main', 'worktree:feat/landed-e2e']);
  assert.match(cli(['search', 'worktreeOnlyFn', '--kind', 'def'], { cwd: wt }).stdout, /wt-only\.js/, 'searched from inside the worktree');
  // busy lock: the command queues the request (the next normal sweep replays it), exits 0 and drops nothing
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'test' }));
  let busy;
  try { busy = cli(['sweep', '--landed', 'feat/landed-e2e'], { cwd: base }); } finally { rmSync(lockFile(), { force: true }); }
  assert.equal(busy.status, 0, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /being written by another process.*queued and the next sweep drops them/, busy.stdout + busy.stderr);
  assert.equal((await views()).length, 2, 'nothing dropped while the lock was held');
  // a branch no view has: no view dropped (it still collects orphans earlier tests in this file left in the shared store)
  assert.match(cli(['sweep', '--landed', 'feat/not-a-branch'], { cwd: base }).stdout, /sweep: dropped 0 view\(s\) of feat\/not-a-branch; \d+ orphan content row\(s\) removed/);
  assert.equal((await views()).length, 2, 'no view dropped for an unknown branch');
  // the real thing
  const s = cli(['sweep', '--landed', 'feat/landed-e2e'], { cwd: base });
  assert.match(s.stdout, /sweep: dropped 1 view\(s\) of feat\/landed-e2e; 1 orphan content row\(s\) removed/, s.stdout + s.stderr);
  assert.deepEqual((await views()).map((v) => `${v.kind}:${v.branch}`), ['main:main']);
  assert.equal((await sql('SELECT count(*) AS n FROM view_file WHERE view_id NOT IN (SELECT view_id FROM view)'))[0].n, 0, 'no file rows of a dropped view');
  assert.match(cli(['search', 'worktreeOnlyFn', '--kind', 'def'], { cwd: main }).stdout, /no matches/, 'its symbols are gone');
  assert.match(cli(['search', 'keepFn', '--kind', 'def'], { cwd: main }).stdout, /keep\.js/, 'the main view is untouched');
  const row = logRows().filter((r) => r.action === 'sweep' && r.views_dropped === 1).at(-1);
  assert.ok(row && /^[0-9a-f]+$/.test(String(row.landed)), 'the branch is hashed in telemetry');
  assert.ok(!readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8').includes('landed-e2e'), 'no raw branch name in telemetry');
});

// ---- the sweep --landed replay queue (landed-pending.json) ----
const landedQueue = () => join(state, 'state', 'code-index', 'landed-pending.json');
const seedQueue = (list) => { mkdirSync(dirname(landedQueue()), { recursive: true }); writeFileSync(landedQueue(), JSON.stringify(list)); };
const readQueue = () => JSON.parse(readFileSync(landedQueue(), 'utf8'));
const withBusyLock = (fn) => {
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'test' }));
  try { return fn(); } finally { rmSync(lockFile(), { force: true }); rmSync(landedQueue(), { force: true }); }
};

T('landed queue: entries older than 3 days expire when the queue is next written', () => {
  const day = 24 * 3600 * 1000;
  seedQueue([{ branch: 'old/stale', at: Date.now() - 4 * day }, { branch: 'old/fresh', at: Date.now() - 2 * day }]);
  withBusyLock(() => {
    assert.equal(cli(['sweep', '--landed', 'feat/q-new'], { cwd: tmp }).status, 0);
    assert.deepEqual(readQueue().map((e) => e.branch), ['old/fresh', 'feat/q-new']);
  });
});

T('landed queue: capped at 50 entries, the oldest dropped', () => {
  seedQueue(Array.from({ length: 50 }, (_, i) => ({ branch: `cap/${i}`, at: Date.now() - 1000 + i })));
  withBusyLock(() => {
    assert.equal(cli(['sweep', '--landed', 'feat/q-new'], { cwd: tmp }).status, 0);
    const q = readQueue().map((e) => e.branch);
    assert.equal(q.length, 50);
    assert.equal(q.at(-1), 'feat/q-new');
    assert.ok(!q.includes('cap/0'), 'the oldest entry was dropped');
  });
});

T('landed queue: an entry stays queued when the lock is still busy at replay', () => {
  seedQueue([{ branch: 'feat/q-wait', at: Date.now() }]);
  withBusyLock(() => {
    const r = cli(['sweep'], { cwd: tmp });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(readQueue().map((e) => e.branch), ['feat/q-wait']);
  });
});

T('landed queue: concurrent busy --landed sweeps each keep their entry', async () => {
  const names = ['feat/c1', 'feat/c2', 'feat/c3', 'feat/c4', 'feat/c5', 'feat/c6'];
  rmSync(landedQueue(), { force: true });
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'test' }));
  try {
    await Promise.all(names.map((b) => new Promise((res) => {
      spawn(process.execPath, [CLI, 'sweep', '--landed', b], { cwd: tmp, env, windowsHide: true, stdio: 'ignore' }).on('close', res);
    })));
    assert.deepEqual(readQueue().map((e) => e.branch).sort(), names);
  } finally { rmSync(lockFile(), { force: true }); rmSync(landedQueue(), { force: true }); }
});

T('search --kind transcript with transcript_store off: one line, nothing searched; the query row says off', () => {
  const off = cli(['search', 'quokkaflux', '--kind', 'transcript', '--scope', 'all'], { env: { CLAUDE_PLUGIN_OPTION_TRANSCRIPT_STORE: 'false' } });
  assert.equal(off.status, 0, off.stderr);
  const lines = off.stdout.trim().split('\n');
  assert.equal(lines.length, 1, off.stdout);
  assert.match(lines[0], /transcript store is off.*not searched/);
  assert.ok(logRows().some((r) => r.action === 'query' && r.kind === 'transcript' && r.outcome === 'off'));
  const j = JSON.parse(cli(['search', 'x', '--kind', 'transcript', '--json'], { env: { CLAUDE_PLUGIN_OPTION_TRANSCRIPT_STORE: 'false' } }).stdout);
  assert.equal(j.transcriptStore, 'off');
});

T('ingest: --session and --backfill ingest transcripts from the claude dir, re-runs see them unchanged, search finds them, purge removes them', async () => {
  const home = join(tmp, 'claude-home');
  const dir = join(home, 'projects', 'proj-a');
  mkdirSync(dir, { recursive: true });
  const line = (type, uuid, ts, role, content) => `${JSON.stringify({ type, uuid, sessionId: 'sess-ing-1', cwd: repo, timestamp: ts, message: { role, content } })}\n`;
  const f1 = join(dir, 'sess-ing-1.jsonl');
  writeFileSync(f1, line('user', 'u1', '2026-01-01T10:00:00.000Z', 'user', 'Please investigate the quokkaflux regression')
    + line('assistant', 'a1', '2026-01-01T10:00:05.000Z', 'assistant', [{ type: 'text', text: 'The quokkaflux module needs a retry.' }]));
  const env2 = { CLAUDE_CONFIG_DIR: home, CLAUDE_PLUGIN_OPTION_TRANSCRIPT_STORE: 'true' };
  assert.equal(cli(['ingest'], { env: env2 }).status, 1, 'no flag: usage, exit 1');
  const i1 = cli(['ingest', '--session', 'sess-ing-1'], { env: env2 });
  assert.match(i1.stdout, /ingest: 1 file\(s\), 2 entr\(ies\), 0 unchanged, 0 error\(s\)/, i1.stdout + i1.stderr);
  const i2 = cli(['ingest', '--session', 'sess-ing-1'], { env: env2 });
  assert.match(i2.stdout, /ingest: 1 file\(s\), 0 entr\(ies\), 1 unchanged, 0 error\(s\)/, i2.stdout);
  const found = cli(['search', 'quokkaflux', '--kind', 'transcript', '--scope', 'all'], { env: env2 });
  assert.ok(/quokkaflux/.test(found.stdout) && !/no matches/.test(found.stdout), found.stdout + found.stderr);
  // an appended line is picked up; a second session file comes in through --backfill
  appendFileSync(f1, line('user', 'u2', '2026-01-01T11:00:00.000Z', 'user', 'follow up about the quokkaflux retry'));
  writeFileSync(join(dir, 'sess-ing-2.jsonl'), line('user', 'v1', '2026-01-02T10:00:00.000Z', 'user', 'a different session mentioning zorblatt').replace('sess-ing-1', 'sess-ing-2'));
  const bf = cli(['ingest', '--backfill'], { env: env2 });
  assert.match(bf.stdout, /ingest: 2 file\(s\), 2 entr\(ies\), 0 unchanged, 0 error\(s\)/, bf.stdout + bf.stderr);
  const z = cli(['search', 'zorblatt', '--kind', 'transcript', '--scope', 'all'], { env: env2 }).stdout;
  assert.ok(/zorblatt/.test(z) && !/no matches/.test(z), z);
  assert.ok(logRows().some((r) => r.action === 'index' && r.kind === 'ingest' && r.outcome === 'ok'));
  const p = cli(['purge', '--transcripts'], { env: env2 });
  assert.match(p.stdout, /purge: 2 session\(s\)/, p.stdout + p.stderr);
  assert.match(cli(['search', 'quokkaflux', '--kind', 'transcript', '--scope', 'all'], { env: env2 }).stdout, /no matches/, 'purged');
  assert.equal(cli(['purge'], { env: env2 }).status, 1);
});

T('grep with the write lock held by a live pid falls back to the real grep at once (no 3 s lock wait)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = join(state, 'state', 'code-index');
  const db = new DatabaseSync(join(dir, 'code.db'));
  db.exec('UPDATE view SET swept_at = 0');
  db.close();
  const lock = join(dir, 'lock.json');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), kind: 'build' }));
  try {
    const cmd = 'grep -rnw fetchUserRecord src';
    const real = realGrep(cmd);
    const t0 = Date.now();
    const mine = cli(['grep', '-rnw', 'fetchUserRecord', 'src', '--orig', b64(cmd)], { raw: true });
    const ms = Date.now() - t0;
    assert.equal(mine.stdout.toString('latin1'), real.stdout.toString('latin1'));
    assert.equal(mine.status, real.status);
    assert.ok(ms < 2000, `grep took ${ms} ms while the lock was held`);
    assert.match(readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8'), /index partial/);
  } finally { rmSync(lock, { force: true }); }
});

// ---- 0.36.0 migration fix: a populated v1 code.db is refilled by the automatic pass a session start kicks, no manual build ----
// Each test gets its own state dir (the migration empties every view of its store, so it must not share the one above).

/** Build a one-repo store in its own state dir with the code index of 0.35 (schema 1): symbols, content, FTS rows, a directory snapshot, tokenizer meta. */
async function v1Store(name) {
  const st = join(tmp, 'mig', name, 'state');
  mkdirSync(join(st, 'state', 'code-index'), { recursive: true });
  const grammars = join(st, 'state', 'code-index', 'grammars');
  try { symlinkSync(join(state, 'state', 'code-index', 'grammars'), grammars, 'junction'); } catch { cpSync(join(state, 'state', 'code-index', 'grammars'), grammars, { recursive: true }); }
  const dir = mkRepo(join(tmp, 'mig', name, 'repo'), { 'src/old.js': 'export function legacySymbolFn() { return 1; }\n', 'notes.md': '# Notes\nmarmotburrow appears here.\n' });
  const e = { AGENT_COMPANION_STATE_DIR: st };
  const run = (args) => cli(args, { cwd: dir, env: e });
  const dbPath = join(st, 'state', 'code-index', 'code.db');
  const q = async (query) => { const { DatabaseSync } = await import('node:sqlite'); const d = new DatabaseSync(dbPath, { readOnly: true }); d.exec('PRAGMA busy_timeout = 5000'); try { return d.prepare(query).all(); } finally { d.close(); } };
  const b = run(['build', '--root', dir]);
  assert.match(b.stdout, /build: 1 view\(s\), 2 file\(s\)/, b.stdout + b.stderr);
  assert.match(run(['catchup', '--cwd', dir]).stdout, /catchup: /); // a sweep: leaves the directory snapshot
  assert.ok((await q("SELECT count(*) AS n FROM meta WHERE key LIKE 'sweep.dirs.%'"))[0].n >= 1, 'the store has a directory snapshot');
  assert.ok((await q('SELECT count(*) AS n FROM symbol'))[0].n >= 1);
  const { DatabaseSync } = await import('node:sqlite');
  const w = new DatabaseSync(dbPath);
  w.exec("UPDATE meta SET value='1' WHERE key='schema'"); // the code half of the migration is data-only: a v2 store marked schema 1 is a populated 0.35 store
  w.close();
  return { dir, run, q, e, st };
}
const viewRow = (s) => s.q("SELECT head, synced_at FROM view WHERE path LIKE '%/repo'").then((r) => r[0]);

T('v1 code.db, sweep path: the writer open migrates, the sweep refills the index and sets view.head and synced_at, no manual build', async () => {
  const s = await v1Store('sweep');
  const head = gitAt(s.dir, ['rev-parse', 'HEAD']).stdout.trim();
  const sw = s.run(['sweep']);
  assert.match(sw.stdout, /sweep: \d+ view\(s\), \d+ change\(s\), \d+ missing view\(s\) dropped, 1 view\(s\) deferred to the background pass, 1 full pass\(es\) started in the background/, sw.stdout + sw.stderr);
  assert.equal((await s.q("SELECT value FROM meta WHERE key='schema'"))[0].value, '2');
  // The full pass runs in the detached below-normal worker (job kind 'views'), not inline in the sweep process: wait for it.
  const t0 = Date.now();
  while (Date.now() - t0 < 90_000) { const v0 = await viewRow(s); if (v0.head && (await s.q('SELECT count(*) AS n FROM view_file'))[0].n >= 2) break; await new Promise((r) => setTimeout(r, 300)); }
  assert.ok((await s.q('SELECT count(*) AS n FROM view_file'))[0].n >= 2, 'the view is refilled');
  const v = await viewRow(s);
  assert.equal(v.head, head, 'view.head is set');
  assert.ok(Number(v.synced_at) > 0, 'synced_at is set');
  assert.match(s.run(['search', 'legacySymbolFn', '--kind', 'def']).stdout, /src\/old\.js/);
  assert.match(s.run(['search', 'marmotburrow', '--kind', 'text']).stdout, /notes\.md/);
  assert.equal((await s.q("SELECT value FROM meta WHERE key='schema'"))[0].value, '2', 'a second command does not migrate again');
  const before = (await s.q('SELECT count(*) AS n FROM content'))[0].n;
  s.run(['sweep']);
  assert.equal((await s.q('SELECT count(*) AS n FROM content'))[0].n, before, 'a second sweep leaves the filled index as it is');
});

T('v1 code.db, catchup path: after a writer migrates, catchup starts the background pass that refills the view and sets view.head and synced_at', async () => {
  const s = await v1Store('catchup');
  const head = gitAt(s.dir, ['rev-parse', 'HEAD']).stdout.trim();
  const { openCodeDb, closeDb } = await import('../scripts/lib/code-index/db.mjs');
  closeDb(openCodeDb({ path: join(s.st, 'state', 'code-index', 'code.db') })); // the writer open the first writer to run does
  assert.equal((await s.q('SELECT count(*) AS n FROM view_file'))[0].n, 0, 'migrated: the derived rows are gone');
  assert.equal((await viewRow(s)).head, null);
  const c = s.run(['catchup', '--cwd', s.dir]);
  assert.match(c.stdout, /catchup: repo@main partial \(.*\); background pass started/, c.stdout + c.stderr);
  const t0 = Date.now(); let v;
  while (Date.now() - t0 < 90_000) { v = await viewRow(s); if (v.head && (await s.q('SELECT count(*) AS n FROM view_file'))[0].n >= 2) break; await new Promise((r) => setTimeout(r, 300)); }
  assert.equal(v.head, head, 'the background pass set view.head');
  assert.ok(Number(v.synced_at) > 0);
  assert.match(s.run(['search', 'legacySymbolFn', '--kind', 'def']).stdout, /src\/old\.js/);
});

T('v1 code.db, session-start path: the first-build kick (what the hook sends when its read-only open fails) migrates and refills', async () => {
  const s = await v1Store('build');
  const b = s.run(['build', '--root', s.dir]); // kickCli(['build', '--background', '--root', root]) runs this body in the worker
  assert.match(b.stdout, /build: 1 view\(s\), 2 file\(s\)/, b.stdout + b.stderr);
  const v = await viewRow(s);
  assert.equal(v.head, gitAt(s.dir, ['rev-parse', 'HEAD']).stdout.trim());
  assert.ok(Number(v.synced_at) > 0);
  assert.match(s.run(['search', 'legacySymbolFn', '--kind', 'def']).stdout, /src\/old\.js/);
});

// ---- 0.36.19 review fixes ----
T('a search that ends in an error is logged as an error, not as answered', () => {
  const before = logRows().length;
  const bad = cli(['search', 'fetchUserRecord', '--kind', 'nonsense']);
  assert.match(bad.stdout, /^error: unknown kind/m);
  const cur = cli(['search', 'fetchUserRecord', '--kind', 'def', '--cursor', 'bogus']);
  assert.match(cur.stdout, /^error: /m);
  const rows = logRows().slice(before).filter((r) => r.action === 'query');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.outcome), ['error', 'error']);
});

// ---- --path (search) and a file argument (outline) in another checkout ----
// One fixture: a repository with a sibling worktree and a nested worktree (<repo>/.claude/worktrees/x), and another repository.
let pc;
function pathCo() {
  if (pc) return pc;
  const base = join(tmp, 'extra', 'pathco');
  const main = mkRepo(join(base, 'prepo'), { 'src/deep/core.js': 'export function mainCoreFn() { return 1; }\n', 'top.js': 'export function mainTopFn() { return 2; }\n', '..foo/bar/dots.js': 'export function dotsFn() { return 9; }\n' });
  appendFileSync(join(main, '.git', 'info', 'exclude'), '.claude/\n');
  const sib = join(base, 'prepo-sib');
  const nested = join(main, '.claude', 'worktrees', 'nest');
  assert.equal(gitAt(main, ['worktree', 'add', '-q', '-b', 'feat/pc-sib', sib]).status, 0);
  assert.equal(gitAt(main, ['worktree', 'add', '-q', '-b', 'feat/pc-nest', nested]).status, 0);
  const add = (wt, files) => {
    for (const [rel, body] of Object.entries(files)) { mkdirSync(join(wt, rel, '..'), { recursive: true }); writeFileSync(join(wt, rel), body); }
    gitAt(wt, ['add', '.']); gitAt(wt, ['commit', '-q', '-m', 'worktree files']);
  };
  add(sib, { 'sibonly.js': 'export function sibOnlyFn() { return 3; }\n', 'src/deep/sibdeep.js': 'export function sibDeepFn() { return 4; }\n' });
  add(main, { 'mainonly.js': 'export function mainOnlyFn() { return 8; }\n' }); // after the worktrees were made: they do not have it
  add(nested, { 'nestonly.js': 'export function nestOnlyFn() { return 5; }\n' });
  const other = mkRepo(join(base, 'orepo'), { 'oth.js': 'export function otherRepoFn() { return 6; }\n', 'lib/inner.js': 'export function otherInnerFn() { return 7; }\n' });
  const b = cli(['build', '--root', base], { cwd: base });
  assert.match(b.stdout, /build: 4 view\(s\)/, b.stdout + b.stderr);
  return (pc = { base, main, sib, nested, other });
}
const NOTE = /\(--path is in another checkout: searched [^)]+\)/;
const slashed = (p) => p.replace(/\\/g, '/');

T('search --path with a folder of another worktree, a nested worktree or another repository searches that checkout and says so', () => {
  const { main, sib, nested, other } = pathCo();
  const r = (q, p) => cli(['search', q, '--kind', 'def', '--path', p], { cwd: main }).stdout;
  const a = r('sibOnlyFn', sib);
  assert.match(a.split('\n')[0], /^index: prepo@feat\/pc-sib fresh /, a);
  assert.match(a.split('\n')[0], NOTE);
  assert.match(a, /sibonly\.js:1-1/, a);
  const n = r('nestOnlyFn', nested);
  assert.match(n.split('\n')[0], /^index: prepo@feat\/pc-nest fresh /, n);
  assert.match(n, /nestonly\.js:1-1/, n);
  const o = r('otherRepoFn', other);
  assert.match(o.split('\n')[0], /^index: orepo@main fresh /, o);
  assert.match(o, /oth\.js:1-1/, o);
  assert.match(r('otherRepoFn', slashed(other)), /oth\.js:1-1/, 'the same folder with forward slashes');
  if (process.platform === 'win32') assert.match(r('otherRepoFn', slashed(other).replace(/^([A-Za-z]):/, (m, d) => '/' + d.toLowerCase())), /oth\.js:1-1/, 'the /c/x spelling');
  // the other checkout is searched, not the current one: the current checkout's own symbol is not found there
  assert.match(r('mainOnlyFn', sib), /no matches/);
  // from a worktree to the main checkout: still another checkout
  const back = cli(['search', 'mainTopFn', '--kind', 'def', '--path', main], { cwd: nested }).stdout;
  assert.match(back.split('\n')[0], /^index: prepo@main fresh /, back);
  assert.match(back.split('\n')[0], NOTE);
  assert.match(back, /top\.js:1-1/, back);
});

T('search --path with a subfolder or a file of another checkout limits the answer to it', () => {
  const { main, sib } = pathCo();
  const r = (q, p) => cli(['search', q, '--path', p], { cwd: main }).stdout;
  const deep = join(sib, 'src', 'deep');
  assert.match(r('sibDeepFn', deep), /src\/deep\/sibdeep\.js:1-1/);
  const cut = r('sibOnlyFn', deep);
  assert.match(cut, NOTE);
  assert.match(cut, /no matches/, 'sibonly.js is outside the subfolder');
  assert.match(cut, /fall back to grep -rn "sibOnlyFn" .*deep/, 'the hint names the path as written');
  assert.match(r('sibOnlyFn', join(sib, 'sibonly.js')), /sibonly\.js:1-1/);
  assert.match(r('sibDeepFn', join(sib, 'sibonly.js')), /no matches/, 'a file path limits to that file');
});

T('search --path inside the current checkout works as before: relative, prefix, absolute, upper case, no note', () => {
  const { main } = pathCo();
  const forms = ['src', 'src/', './src', './src/de', 'SRC', 'sr', main + '/src', join(main, 'src')];
  if (process.platform === 'win32') forms.push(join(main, 'src').toUpperCase(), slashed(main).toLowerCase() + '/src', slashed(main).replace(/^([A-Za-z]):/, (m, d) => '/' + d.toLowerCase()) + '/src'); // upper case, c:/x, and the /c/x spelling
  for (const p of forms) {
    const out = cli(['search', 'mainCoreFn', '--kind', 'def', '--path', p], { cwd: main }).stdout;
    assert.ok(!NOTE.test(out), `${p}: no other-checkout note\n${out}`);
    assert.ok(!/^error:/m.test(out), `${p}: no error\n${out}`);
    assert.match(out.split('\n')[0], /^index: prepo@main fresh$/, `${p}\n${out}`);
    assert.match(out, /core\.js:1-1/, `${p}\n${out}`);
  }
  // a plain pattern that matches no file says so (and is not an error)
  const none = cli(['search', 'mainCoreFn', '--kind', 'def', '--path', 'zzz'], { cwd: main }).stdout;
  assert.match(none, /no indexed file under --path zzz\. fall back to grep/);
  assert.ok(!/^error:/m.test(none));
  // a subfolder as the working directory: a relative path is still read against the checkout
  assert.match(cli(['search', 'mainCoreFn', '--kind', 'def', '--path', 'src'], { cwd: join(main, 'src') }).stdout, /core\.js:1-1/);
});

T('search --path that is missing or in no checkout says what is wrong; an explicit --cwd wins', () => {
  const { base, main, sib } = pathCo();
  const missing = cli(['search', 'sibOnlyFn', '--path', join(base, 'nope')], { cwd: main }).stdout;
  assert.match(missing, /^error: --path .*nope: no such file or folder/m, missing);
  assert.match(cli(['search', 'sibOnlyFn', '--path', '../nope'], { cwd: main }).stdout, /^error: --path \.\.\/nope: no such file or folder/m);
  assert.match(cli(['search', 'sibOnlyFn', '--path', join(sib, 'no-such-folder')], { cwd: main }).stdout, /^error: .*no such file or folder/m, 'a missing folder in another checkout');
  const loose = cli(['search', 'sibOnlyFn', '--path', base], { cwd: main }).stdout; // a real folder that is no checkout
  assert.match(loose, /^error: --path .*not inside a git checkout/m, loose);
  assert.equal(JSON.parse(cli(['search', 'sibOnlyFn', '--path', join(base, 'nope'), '--json'], { cwd: main }).stdout).ok, false);
  // --cwd names the checkout: --path stays a filter inside it, as before (a folder of another checkout then matches nothing)
  const wins = cli(['search', 'sibOnlyFn', '--kind', 'def', '--cwd', main, '--path', sib], { cwd: main }).stdout;
  assert.ok(!NOTE.test(wins), wins);
  assert.match(wins.split('\n')[0], /^index: prepo@main fresh$/, wins);
  assert.match(wins, /no indexed file under --path/);
  const rows = logRows().filter((r) => r.action === 'query').slice(-8);
  assert.ok(rows.some((r) => r.outcome === 'error'), 'a refused path is logged as an error');
});

T('outline of a file in another checkout reads that checkout; inside the current one nothing changes', () => {
  const { base, main, sib, nested, other } = pathCo();
  const o = (f) => cli(['outline', f], { cwd: main }).stdout;
  const a = o(join(sib, 'sibonly.js'));
  assert.match(a.split('\n')[0], /^index: prepo@feat\/pc-sib fresh \(file is in another checkout: searched [^)]+\)$/, a);
  assert.match(a, /^sibonly\.js$/m);
  assert.match(a, /function sibOnlyFn 1-1/);
  assert.match(o(join(nested, 'nestonly.js')), /function nestOnlyFn 1-1/);
  const t = o(join(other, 'lib', 'inner.js'));
  assert.match(t.split('\n')[0], /^index: orepo@main fresh /, t);
  assert.match(t, /^lib\/inner\.js$/m);
  const own = o(join(main, 'top.js'));
  assert.match(own.split('\n')[0], /^index: prepo@main fresh$/, own);
  assert.match(own, /function mainTopFn 1-1/);
  assert.match(o('top.js'), /function mainTopFn 1-1/);
  assert.match(o(join(base, 'nope.js')), /^error: file .*nope\.js: no such file or folder/m);
  const wins = cli(['outline', join(sib, 'sibonly.js'), '--cwd', main], { cwd: main }).stdout;
  assert.ok(!/another checkout/.test(wins), wins);
  assert.match(wins, /^error: /m, 'with --cwd the file is not in the checkout, as before');
  assert.equal(JSON.parse(cli(['outline', join(sib, 'sibonly.js'), '--json'], { cwd: main }).stdout).fromMainCopy, undefined);
});

T('grep with an operand in another checkout needs no change: the real grep runs and answers', (t) => {
  const { main, sib } = pathCo();
  const cmd = `grep -rnw sibOnlyFn ${slashed(sib)}`; // a whole-word pattern: the operand is the only reason the index cannot answer
  const real = realGrepIn(cmd, main);
  if (real.error) return t.skip('no real grep on this machine');
  const before = logRows().filter((r) => r.action === 'fallback-exec').length;
  const mine = cli(['grep', '-rnw', 'sibOnlyFn', slashed(sib), '--orig', b64(cmd)], { cwd: main, raw: true });
  assert.equal(mine.stdout.toString('latin1'), real.stdout.toString('latin1'));
  assert.ok(real.stdout.toString().includes('sibonly.js'), 'the real grep found the file');
  assert.equal(mine.status, real.status);
  const fb = logRows().filter((r) => r.action === 'fallback-exec');
  assert.equal(fb.length, before + 1);
  assert.match(fb.at(-1).reason, /^not handled: operand/);
});

T('search --path with a plain name in a folder that is no checkout stays a filter, not an error', () => {
  const { base } = pathCo();
  const plain = join(base, 'plainfolder');
  mkdirSync(join(plain, 'docs'), { recursive: true });
  const out = cli(['search', 'mainCoreFn', '--scope', 'all', '--path', 'docs'], { cwd: plain }).stdout;
  assert.ok(!/^error:/m.test(out), out);
  assert.ok(!NOTE.test(out), out);
  const o = cli(['outline', 'docs'], { cwd: plain }).stdout;
  assert.ok(!/not inside a git checkout/.test(o), o);
  // written as a folder, the same place is still refused
  assert.match(cli(['search', 'mainCoreFn', '--path', join(plain, 'docs')], { cwd: plain }).stdout, /^error: --path .*not inside a git checkout/m);
});

T('search --path in another checkout searches that checkout only, whatever --scope says', () => {
  const { main, sib, other } = pathCo();
  for (const scope of ['all', 'repo:orepo', 'stack:none']) {
    for (const p of [sib, join(sib, 'src')]) {
      const r = JSON.parse(cli(['search', 'otherRepoFn', '--scope', scope, '--path', p, '--json'], { cwd: main }).stdout);
      assert.equal(r.scope, 'here', `${scope} ${p}`);
      assert.equal(r.total, 0, `${scope} ${p}: the other repository is not searched`);
    }
  }
  // the checkout's top folder as the path: this checkout is searched, the other repositories are not
  const top = cli(['search', 'otherRepoFn', '--scope', 'all', '--path', sib], { cwd: main }).stdout;
  assert.match(top.split('\n')[0], /^index: prepo@feat\/pc-sib fresh /, top);
  assert.match(top, /no matches/, top);
  assert.match(cli(['search', 'sibOnlyFn', '--scope', 'all', '--path', sib], { cwd: main }).stdout, /sibonly\.js:1-1/);
  // the logged row says what was searched
  assert.equal(logRows().filter((r) => r.action === 'query').at(-1).scope, 'here');
  // a path of another repository, and a path inside the current checkout, keep their scope
  assert.match(cli(['search', 'otherRepoFn', '--scope', 'all', '--path', other], { cwd: main }).stdout, /oth\.js:1-1/);
  const own = JSON.parse(cli(['search', 'mainCoreFn', '--scope', 'all', '--path', 'src', '--json'], { cwd: main }).stdout);
  assert.equal(own.scope, 'all');
  assert.ok(own.total > 0);
});

// ---- spellings of a place inside the current checkout, and what an empty answer under --path says ----
const hasDef = (out) => /core\.js:1-1/.test(out);
const topDef = (out) => /top\.js:1-1/.test(out);
const sr = (q, p, cwd, extra = [], env) => cli(['search', q, '--kind', 'def', '--path', p, ...extra], { cwd, env }).stdout;

T('search --path . , ./ and the top folder itself mean the whole checkout at its top, and the working folder inside a subfolder', () => {
  const { main } = pathCo();
  const top = [['.', main], ['./', main], [main, main], [main + '/', main], [join(main, 'src', '..'), main]];
  if (process.platform === 'win32') top.push([slashed(main).replace(/^([A-Za-z]):/, (m, d) => '/' + d.toLowerCase()), main]);
  for (const [p] of top) {
    const out = sr('mainTopFn', p, main);
    assert.ok(topDef(out), `${p}\n${out}`);
    assert.ok(!NOTE.test(out) && !/^error:/m.test(out), `${p}\n${out}`);
  }
  assert.ok(hasDef(sr('mainCoreFn', '.', main)));
  const deep = join(main, 'src', 'deep');
  assert.ok(hasDef(sr('mainCoreFn', '.', deep)), '. in a subfolder is that subfolder');
  assert.ok(hasDef(sr('mainCoreFn', './', deep)));
  assert.match(sr('mainTopFn', '.', deep), /^no matches\./m, 'top.js is not in the subfolder, but the subfolder has files');
  assert.ok(topDef(sr('mainTopFn', '../..', deep)), '../.. from src/deep is the top');
  assert.ok(hasDef(sr('mainCoreFn', '..', deep)), '.. from src/deep is src');
  assert.ok(hasDef(sr('mainCoreFn', '../deep', deep)));
  assert.ok(topDef(sr('mainTopFn', '../../top.js', deep)));
  assert.ok(hasDef(sr('mainCoreFn', './src', deep)), './src stays read from the checkout top, also in a subfolder');
  assert.ok(hasDef(sr('mainCoreFn', 'src/de', deep)), 'a plain prefix stays read from the checkout top');
});

T('search --path ~/x reads the home folder; a home folder outside the checkout is not a filter', () => {
  const { main } = pathCo();
  const home = join(main, 'src');
  const env = { HOME: home, USERPROFILE: home };
  assert.ok(hasDef(sr('mainCoreFn', '~/deep', main, [], env)));
  assert.ok(hasDef(sr('mainCoreFn', '~', main, [], env)));
  assert.match(sr('mainTopFn', '~', main, [], env), /^no matches\./m);
});

T('search --path with these spellings in another checkout: from its subfolder, and from a folder of the first checkout', () => {
  const { main, sib } = pathCo();
  const deep = join(sib, 'src', 'deep');
  assert.match(sr('sibDeepFn', '.', deep), /src\/deep\/sibdeep\.js:1-1/);
  assert.match(sr('sibOnlyFn', '../..', deep), /sibonly\.js:1-1/);
  assert.match(sr('sibOnlyFn', '.', deep), /^no matches\./m);
  // from the main checkout, the sibling named with a dot segment is still another checkout
  const out = sr('sibOnlyFn', join(sib, '.'), main);
  assert.match(out.split('\n')[0], NOTE);
  assert.match(out, /sibonly\.js:1-1/);
});

T('outline understands the same spellings', () => {
  const { main } = pathCo();
  const o = (f, cwd = main) => cli(['outline', f], { cwd }).stdout;
  const deep = join(main, 'src', 'deep');
  assert.match(o('../../top.js', deep), /function mainTopFn 1-1/);
  assert.match(o('./top.js', deep), /function mainTopFn 1-1/, './x stays read from the checkout top');
  assert.match(o('../deep/core.js', deep), /function mainCoreFn 1-1/);
  assert.match(cli(['outline', '~/deep/core.js'], { cwd: main, env: { HOME: join(main, 'src'), USERPROFILE: join(main, 'src') } }).stdout, /function mainCoreFn 1-1/);
  if (process.platform === 'win32') assert.match(o(slashed(join(main, 'top.js')).replace(/^([A-Za-z]):/, (m, d) => '/' + d.toLowerCase())), /function mainTopFn 1-1/);
});

T('an empty search under a --path with no indexed file says so; with files under it, or when the filters explain it, it stays no matches', () => {
  const { main } = pathCo();
  const deep = join(main, 'src', 'deep');
  const none = sr('mainCoreFn', 'zzz', main);
  assert.match(none, /^no indexed file under --path zzz\. fall back to grep -rn "mainCoreFn" zzz$/m, none);
  assert.ok(!/no matches/.test(none));
  assert.match(sr('mainCoreFn', '../zzz', deep), /^no indexed file under --path \.\.\/zzz\. fall back to grep -rn "mainCoreFn" \.\.\/zzz$/m, 'the path as written');
  const j = JSON.parse(cli(['search', 'mainCoreFn', '--kind', 'def', '--path', 'zzz', '--json'], { cwd: main }).stdout);
  assert.equal(j.empty, true);
  assert.equal(j.noIndexedFileUnder, 'zzz');
  // files under the path, the name is not in them: plain no matches
  const some = JSON.parse(cli(['search', 'nameThatIsNowhere', '--kind', 'def', '--path', 'src', '--json'], { cwd: main }).stdout);
  assert.equal(some.empty, true);
  assert.equal(some.noIndexedFileUnder, undefined);
  assert.match(sr('nameThatIsNowhere', 'src', main), /^no matches\./m);
  // --lang leaves the files out: files do match the path, so the path is not blamed
  const lang = cli(['search', 'mainCoreFn', '--kind', 'def', '--path', 'src', '--lang', 'python'], { cwd: main }).stdout;
  assert.match(lang, /^no matches\./m, lang);
  // --kind memory does not look at --path at all: never blamed
  const mem = cli(['search', 'mainCoreFn', '--kind', 'memory', '--path', 'zzz'], { cwd: main }).stdout;
  assert.ok(!/no indexed file/.test(mem), mem);
  // an answer with hits is untouched
  const hit = JSON.parse(cli(['search', 'mainCoreFn', '--kind', 'def', '--path', 'src', '--json'], { cwd: main }).stdout);
  assert.ok(hit.total > 0 && hit.noIndexedFileUnder === undefined);
  // no --path: plain no matches
  assert.match(cli(['search', 'nameThatIsNowhere', '--kind', 'def'], { cwd: main }).stdout, /^no matches\./m);
});

T('search --path with a . or .. segment in the middle or at the end reads it inside this checkout', () => {
  const { main } = pathCo();
  const deep = join(main, 'src', 'deep');
  const m = slashed(main);
  for (const p of [`${m}/src/../src/deep`, `${m}/src/./deep`, `${m}/src/deep/..`, `${m}/src/deep/.`, './src/../src/deep', './src/./deep', 'src/../src/deep', 'src/./deep', 'src/deep/..']) {
    const out = sr('mainCoreFn', p, main);
    assert.ok(hasDef(out), `${p}\n${out}`);
    assert.ok(!/no indexed file|^error:/m.test(out) && !NOTE.test(out), `${p}\n${out}`);
  }
  assert.ok(topDef(sr('mainTopFn', `${m}/src/..`, main)), 'an absolute path ending in ..');
  assert.ok(topDef(sr('mainTopFn', 'src/..', main)), 'a plain path ending in .. is the top');
  assert.ok(topDef(sr('mainTopFn', './src/..', deep)), './x/.. is read from the top, also in a subfolder');
  assert.ok(hasDef(sr('mainCoreFn', './src/../src', deep)));
  assert.ok(hasDef(sr('mainCoreFn', 'src/../src/deep', deep)), 'a plain path is read from the top, also in a subfolder');
  assert.ok(hasDef(sr('mainCoreFn', `${m}/src/./deep`, deep)));
});

T('search --path that leaves the checkout through .. is not a filter for the whole checkout', () => {
  const { main } = pathCo();
  for (const p of ['src/../../zzzgone', './src/../../zzzgone']) {
    const out = sr('mainTopFn', p, main);
    assert.ok(!topDef(out), `${p}\n${out}`);
  }
  const sib = sr('sibOnlyFn', 'src/../../prepo-sib', main);
  assert.match(sib.split('\n')[0], NOTE, sib);
  assert.match(sib, /sibonly\.js:1-1/, sib);
  assert.ok(!topDef(sr('mainTopFn', `${slashed(main)}/../zzzgone`, main)));
});

T('outline reads a . or .. segment in a file path inside this checkout', () => {
  const { main } = pathCo();
  const deep = join(main, 'src', 'deep');
  const o = (f, cwd = main) => cli(['outline', f], { cwd }).stdout;
  for (const f of [`${slashed(main)}/src/../src/deep/core.js`, `${slashed(main)}/src/./deep/core.js`, './src/../src/deep/core.js', 'src/./deep/core.js', 'src/../src/deep/core.js']) {
    assert.match(o(f), /function mainCoreFn 1-1/, f);
  }
  assert.match(o('./src/../src/deep/core.js', deep), /function mainCoreFn 1-1/, 'read from the top, also in a subfolder');
  assert.match(o('src/../top.js', deep), /function mainTopFn 1-1/);
});

T('search --path: ./.. and ./../x read from the working folder like .. and ../x; a name that starts with two dots is a plain name', () => {
  const { main } = pathCo();
  const deep = join(main, 'src', 'deep');
  assert.ok(hasDef(sr('mainCoreFn', './..', deep)), './.. from src/deep is src');
  assert.ok(hasDef(sr('mainCoreFn', './../deep', deep)), './../x is read from the working folder');
  assert.ok(topDef(sr('mainTopFn', './../..', deep)));
  assert.match(sr('dotsFn', '..foo/./bar', deep), /dots\.js:1-1/, 'a name that starts with two dots is read from the top');
});

T('search --path with a . or .. segment: another drive-letter case, a missing folder after resolving', () => {
  const { main } = pathCo();
  const m = slashed(main);
  const flip = m.replace(/^([A-Za-z]):/, (_, l) => (l === l.toLowerCase() ? l.toUpperCase() : l.toLowerCase()) + ':');
  if (flip !== m) assert.ok(hasDef(sr('mainCoreFn', `${flip}/src/../src/deep`, main)), flip);
  const out = sr('mainCoreFn', 'src/../nonexistentdir', main);
  assert.match(out, /no indexed file under --path/, out);
  assert.ok(!hasDef(out));
});
