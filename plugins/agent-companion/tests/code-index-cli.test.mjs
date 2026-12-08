// Code index CLI end to end (ADR 0011, L10): the real parse.mjs through reindexView on a temp git repo with JS, TS and Python.
// Grammars: AGENT_COMPANION_TEST_GRAMMARS, else downloaded (as code-index-parse.test.mjs does). Skips when offline or when
// node:sqlite is absent.
import './helpers.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, cpSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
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
const cli = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: opts.cwd || repo, env, windowsHide: true, encoding: opts.raw ? null : 'utf8' });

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
      const r = await ensureAll(undefined, { dir: grammars, timeoutMs: 120_000 });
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

T('stats, plan, migrate and sweep run', () => {
  assert.match(cli(['stats']).stdout, /query: \d+/);
  assert.match(cli(['plan', '--root', repo]).stdout, /plan: 1 view\(s\), 4 tracked file\(s\)/);
  assert.match(cli(['migrate']).stdout, /code_index=on/);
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
  assert.match(readFileSync(join(state, 'telemetry', 'code-index.jsonl'), 'utf8'), /"action":"fallback-exec","reason":"index partial"/);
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
