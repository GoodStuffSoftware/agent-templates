// code-graph.mjs: opt-in code graph through graphify, tested with a fake graphify (a node script) in a temp home.
// Nothing here runs the real graphify or touches the real ~/.claude.

import { makeFixture, assertNotRealHome, PLUGIN_ROOT } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import cp, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

// Count every process the library starts, so the "never spawns" claim is measured, not read off the source.
const spawned = [];
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const real = cp[name];
  cp[name] = function counted(...a) { spawned.push(name); return real.apply(this, a); };
}
syncBuiltinESMExports();
const cg = await import('../scripts/code-graph.mjs');

const SCRIPT = join(PLUGIN_ROOT, 'scripts', 'code-graph.mjs');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

// What the fake graphify does: log its call, write graph.json into GRAPHIFY_OUT, print a big answer for query.
const FAKE = `
import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
appendFileSync(join(here, 'calls.log'), JSON.stringify({ args, out: process.env.GRAPHIFY_OUT || '' }) + '\\n');
if (args[0] === '--version') { console.log('graphify 9.9.9'); process.exit(0); }
const sleep = Number(process.env.FAKE_SLEEP_MS || 0);
if (sleep) await new Promise((r) => setTimeout(r, sleep));
if (args[0] === 'extract' || args[0] === 'update') {
  if (process.env.FAKE_FAIL) process.exit(Number(process.env.FAKE_FAIL));
  mkdirSync(process.env.GRAPHIFY_OUT, { recursive: true });
  writeFileSync(join(process.env.GRAPHIFY_OUT, 'graph.json'), '{"nodes":[]}');
  console.log('wrote graph');
  process.exit(0);
}
if (args[0] === 'query') {
  for (let i = 0; i < 2000; i++) console.log('NODE label' + i + ' [src=file' + i + '.py loc=L' + i + ' community=1]');
  process.exit(0);
}
process.exit(1);
`;

function setup() {
  const fx = makeFixture();
  const toolDir = join(fx.dir, 'tools');
  mkdirSync(toolDir, { recursive: true });
  const bin = join(toolDir, 'fake-graphify.mjs');
  writeFileSync(bin, FAKE);
  const repo = makeRepo(fx.dir, 'trialapp-2', SHA_A);
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE_PLUGIN_OPTION_|^CLAUDE_CODE_SESSION_ID$|^GRAPHIFY_/i.test(k))),
    AGENT_COMPANION_HOME_OVERRIDE: fx.dir,
    AGENT_COMPANION_STATE_DIR: fx.stateDir,
    HOME: fx.dir,
    USERPROFILE: fx.dir,
    APPDATA: join(fx.dir, 'roaming'),
    LOCALAPPDATA: join(fx.dir, 'local'),
    PATH: join(fx.dir, 'emptybin'),
    RESOURCE_QUEUE: '0',
    CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'nudge',
    CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'trialapp',
    CLAUDE_PLUGIN_OPTION_CODE_GRAPH_BIN: bin,
  };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CLAUDE_PLUGIN_DATA;
  assertNotRealHome(fx.stateDir, 'state dir');
  return { fx, bin, repo, env, toolDir, calls: () => callsOf(toolDir) };
}

function makeRepo(parent, name, sha) {
  const root = join(parent, name);
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${sha}\n`);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'm.py'), 'def a():\n    return 1\n');
  return root;
}

function tree(root) {
  const out = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out.push(p.slice(root.length)); } };
  walk(root);
  return out.sort();
}

function callsOf(toolDir) {
  try { return readFileSync(join(toolDir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

function cli(s, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...s.env, ...extraEnv }, cwd: s.repo, encoding: 'utf8', timeout: 60 * 1000, windowsHide: true });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function telemetry(s) {
  try { return readFileSync(join(s.fx.stateDir, 'telemetry', 'code-graph.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

// In-process calls read options from process.env.
function withEnv(s, fn) {
  const saved = {};
  const keys = Object.keys(s.env).filter((k) => /^CLAUDE_PLUGIN_OPTION_|^APPDATA$|^LOCALAPPDATA$|^RESOURCE_QUEUE$/.test(k));
  for (const k of keys) { saved[k] = process.env[k]; process.env[k] = s.env[k]; }
  try { return fn(); } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

function seedGraph(s, { builtAt = Date.now(), builtHead = SHA_A } = {}) {
  const info = withEnv(s, () => cg.graphInfo(s.repo));
  const p = cg.graphPaths(info.key);
  mkdirSync(p.out, { recursive: true });
  writeFileSync(p.graph, '{}');
  writeFileSync(p.state, JSON.stringify({ builtAt, builtHead }));
  return p;
}

test('off by default: no output, no work, no files', () => {
  const s = setup();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'off' };
    for (const args of [['build'], ['update'], ['update', '--background'], ['query', 'anything']]) {
      const r = cli(s, args, env);
      assert.equal(r.code, 0);
      assert.equal(r.out, '', `${args.join(' ')} must print nothing when off`);
    }
    const st = cli(s, ['status'], env);
    assert.equal(st.code, 0);
    assert.match(st.out, /^code-graph: off/);
    assert.equal(existsSync(join(s.fx.stateDir, 'state', 'code-graph')), false);
    assert.equal(existsSync(join(s.fx.stateDir, 'telemetry', 'code-graph.jsonl')), false);
    assert.equal(s.calls().length, 0, 'the exe is never run');
    // Also off when on but the repo is not listed.
    const other = cli(s, ['update'], { CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'someother' });
    assert.equal(other.out, '');
    assert.equal(s.calls().length, 0);
  } finally { s.fx.cleanup(); }
});

test('project match: basename prefix, the main checkout name for a linked worktree', () => {
  const s = setup();
  try {
    withEnv(s, () => {
      assert.equal(cg.isEnabled(s.repo), true);
      assert.equal(cg.isEnabled(join(s.repo, 'src')), true, 'a subfolder resolves to its repo');
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS = 'other, TRIAL';
      assert.equal(cg.isEnabled(s.repo), true, 'case-insensitive prefix in a list');
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS = 'rialapp';
      assert.equal(cg.isEnabled(s.repo), false, 'a prefix, not a substring');
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS = '';
      assert.equal(cg.isEnabled(s.repo), false, 'an empty list matches nothing');
    });
    // A linked worktree named for an agent still matches by its main checkout's name.
    const main = makeRepo(s.fx.dir, 'trialapp', SHA_A);
    const wt = join(main, '.claude', 'worktrees', 'agent-one');
    const gitdir = join(main, '.git', 'worktrees', 'agent-one');
    mkdirSync(wt, { recursive: true });
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${gitdir}\n`);
    writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/feature\n');
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(main, '.git', 'refs', 'heads', 'feature'), `${SHA_B}\n`);
    withEnv(s, () => {
      assert.equal(cg.isEnabled(wt), true);
      assert.equal(cg.readHead(wt), SHA_B, 'HEAD of a linked worktree resolves through its own gitdir');
      assert.notEqual(cg.graphInfo(wt).key, cg.graphInfo(main).key, 'one graph per worktree');
    });
  } finally { s.fx.cleanup(); }
});

test('enabled with the exe missing: one line, exit 0, telemetry row, nothing run', () => {
  const s = setup();
  try {
    const env = { CLAUDE_PLUGIN_OPTION_CODE_GRAPH_BIN: '', CLAUDE_CODE_SESSION_ID: 'sess-test-1' };
    const r = cli(s, ['update'], env);
    assert.equal(r.code, 0);
    assert.equal(r.out.split('\n').length, 1);
    assert.match(r.out, /graphify not found/);
    const q = cli(s, ['query', 'x'], env);
    assert.equal(q.code, 0);
    assert.match(q.out, /graphify not found/);
    const st = cli(s, ['status', '--json'], env);
    assert.equal(st.code, 0);
    const j = JSON.parse(st.out);
    assert.equal(j.enabled, true);
    assert.equal(j.bin, null);
    const rows = telemetry(s);
    assert.ok(rows.some((x) => x.action === 'update' && x.outcome === 'no-bin' && x.session === 'sess-test-1'));
  } finally { s.fx.cleanup(); }
});

test('build and update write state outside the repo and set GRAPHIFY_OUT', () => {
  const s = setup();
  try {
    const before = tree(s.repo);
    const env = { CLAUDE_CODE_SESSION_ID: 'sess-test-2' };
    const b = cli(s, ['build'], env);
    assert.equal(b.code, 0);
    assert.match(b.out, /build ok/);
    assert.deepEqual(tree(s.repo), before, 'the repo is untouched');
    const info = withEnv(s, () => cg.graphInfo(s.repo));
    assert.ok(info.dir.startsWith(join(s.fx.stateDir, 'state', 'code-graph')), 'graph lives under the plugin state dir');
    assert.equal(existsSync(info.graphPath), true);
    const st = JSON.parse(readFileSync(join(info.dir, 'state.json'), 'utf8'));
    assert.equal(st.builtHead, SHA_A);
    assert.ok(st.builtAt > Date.now() - 60 * 1000);
    assert.equal(existsSync(join(info.dir, 'lock.json')), false, 'the lock is released');
    const [c1] = s.calls();
    assert.deepEqual(c1.args.slice(0, 1), ['extract']);
    assert.ok(c1.args.includes('--code-only'), 'code-only: no LLM calls');
    assert.equal(c1.out, join(info.dir, 'out'));

    const u = cli(s, ['update'], env);
    assert.match(u.out, /update ok/);
    assert.equal(s.calls().at(-1).args[0], 'update', 'incremental once a graph exists');
    assert.deepEqual(tree(s.repo), before);

    const rows = telemetry(s);
    assert.deepEqual(rows.map((r) => `${r.action}:${r.outcome}`), ['build:ok', 'update:ok']);
    for (const r of rows) {
      assert.equal(r.repo, info.key);
      assert.equal(r.session, 'sess-test-2');
      assert.equal(typeof r.durationMs, 'number');
      assert.ok(r.ts);
    }
    const stat = JSON.parse(cli(s, ['status', '--json'], env).out);
    assert.equal(stat.bin.version, '9.9.9');
    assert.equal(stat.stale, false);
  } finally { s.fx.cleanup(); }
});

test('a failed build prints one line, exits 0, keeps the old state and records the attempt', () => {
  const s = setup();
  try {
    const r = cli(s, ['build'], { FAKE_FAIL: '3' });
    assert.equal(r.code, 0);
    assert.match(r.out, /build failed \(exit 3\)/);
    const info = withEnv(s, () => cg.graphInfo(s.repo));
    assert.equal(info.hasGraph, false);
    assert.equal(info.lastAttempt.outcome, 'failed');
    assert.equal(existsSync(join(info.dir, 'lock.json')), false);
    assert.ok(telemetry(s).some((x) => x.outcome === 'failed'));
  } finally { s.fx.cleanup(); }
});

test('stale detection: no graph, HEAD moved, graph too old, fresh', () => {
  const s = setup();
  try {
    withEnv(s, () => {
      const none = cg.graphInfo(s.repo);
      assert.equal(none.stale, true);
      assert.equal(none.reason, 'no-graph');
    });
    seedGraph(s);
    withEnv(s, () => {
      const fresh = cg.graphInfo(s.repo);
      assert.equal(fresh.stale, false);
      assert.equal(fresh.builtHead, SHA_A);
      assert.equal(fresh.head, SHA_A);
    });
    writeFileSync(join(s.repo, '.git', 'refs', 'heads', 'main'), `${SHA_B}\n`);
    withEnv(s, () => {
      const moved = cg.graphInfo(s.repo);
      assert.equal(moved.stale, true);
      assert.equal(moved.reason, 'head-moved');
    });
    writeFileSync(join(s.repo, '.git', 'refs', 'heads', 'main'), `${SHA_A}\n`);
    seedGraph(s, { builtAt: Date.now() - (cg.STALE_AFTER_MIN + 1) * 60 * 1000 });
    withEnv(s, () => {
      const old = cg.graphInfo(s.repo);
      assert.equal(old.stale, true);
      assert.equal(old.reason, 'age');
      assert.ok(old.ageMin > cg.STALE_AFTER_MIN);
    });
    // A packed ref counts too.
    rmSync(join(s.repo, '.git', 'refs', 'heads', 'main'));
    writeFileSync(join(s.repo, '.git', 'packed-refs'), `# pack-refs\n${SHA_A} refs/heads/main\n`);
    seedGraph(s);
    withEnv(s, () => assert.equal(cg.graphInfo(s.repo).stale, false));
  } finally { s.fx.cleanup(); }
});

test('single flight: a live lock skips the run, a dead lock is broken', () => {
  const s = setup();
  try {
    const info = withEnv(s, () => cg.graphInfo(s.repo));
    const p = cg.graphPaths(info.key);
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const held = cli(s, ['update']);
    assert.equal(held.code, 0);
    assert.match(held.out, /another update is running/);
    assert.equal(s.calls().length, 0, 'nothing was run while the lock was held');
    assert.equal(existsSync(p.lock), true, 'the holder keeps its lock');
    const bg = cli(s, ['update', '--background']);
    assert.match(bg.out, /already in progress/);
    withEnv(s, () => {
      assert.equal(cg.graphInfo(s.repo).building, true);
      assert.equal(cg.startBackground('update', s.repo).started, false);
    });
    assert.ok(telemetry(s).some((x) => x.outcome === 'locked'));

    // A holder that is gone: the next run breaks the lock and builds.
    const dead = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true });
    writeFileSync(p.lock, JSON.stringify({ pid: dead.pid ?? 999999, at: Date.now() }));
    const run = cli(s, ['update']);
    assert.match(run.out, /build ok/);
    assert.equal(existsSync(p.lock), false);
  } finally { s.fx.cleanup(); }
});

test('--background starts a detached run that finishes, logs and releases the lock', async () => {
  const s = setup();
  try {
    const r = cli(s, ['update', '--background']);
    assert.equal(r.code, 0);
    assert.match(r.out, /started in the background/);
    const info = withEnv(s, () => cg.graphInfo(s.repo));
    const stateFile = join(info.dir, 'state.json');
    const deadline = Date.now() + 30 * 1000;
    while (Date.now() < deadline && !(existsSync(stateFile) && !existsSync(join(info.dir, 'lock.json')))) await new Promise((res) => setTimeout(res, 100));
    assert.equal(existsSync(stateFile), true, 'the background run wrote its state');
    assert.equal(existsSync(join(info.dir, 'lock.json')), false);
    assert.ok(existsSync(join(info.dir, 'build.log')));
    assert.deepEqual(telemetry(s).map((x) => `${x.action}:${x.outcome}`), ['update:started', 'update:ok']);
  } finally { s.fx.cleanup(); }
});

test('query output is capped at the budget and the budget is passed on', () => {
  const s = setup();
  try {
    cli(s, ['build']);
    const r = cli(s, ['query', 'how', 'is', 'x', 'saved', '--budget', '100']);
    assert.equal(r.code, 0);
    assert.ok(r.out.length <= 100 * cg.CHARS_PER_TOKEN + 200, `capped, got ${r.out.length} chars`);
    assert.match(r.out, /output cut by \d+ characters to fit the 100-token budget/);
    const call = s.calls().find((c) => c.args[0] === 'query');
    assert.equal(call.args[1], 'how is x saved');
    assert.equal(call.args[call.args.indexOf('--budget') + 1], '100');
    assert.equal(call.args[call.args.indexOf('--graph') + 1].startsWith(s.fx.stateDir), true);
    assert.ok(telemetry(s).some((x) => x.action === 'query' && x.outcome === 'ok'));
    // Short output passes through whole.
    assert.equal(cg.capOutput('short', 100), 'short');
    // No graph yet: one line.
    const s2 = setup();
    try {
      const n = cli(s2, ['query', 'x']);
      assert.match(n.out, /no graph built yet/);
    } finally { s2.fx.cleanup(); }
  } finally { s.fx.cleanup(); }
});

test('isEnabled and graphInfo never spawn a process and are fast', () => {
  const s = setup();
  try {
    seedGraph(s);
    withEnv(s, () => {
      cg.isEnabled(s.repo); cg.graphInfo(s.repo); // warm
      const marks = spawned.length;
      const times = [];
      for (let i = 0; i < 100; i++) {
        const t = process.hrtime.bigint();
        cg.isEnabled(s.repo);
        cg.graphInfo(s.repo);
        times.push(Number(process.hrtime.bigint() - t) / 1000000);
      }
      assert.equal(spawned.length, marks, 'no child process was started');
      times.sort((a, b) => a - b);
      const p95 = times[Math.floor(times.length * 0.95)];
      console.log(`# isEnabled+graphInfo p50 ${times[50].toFixed(2)} ms, p95 ${p95.toFixed(2)} ms (hook budget 30 ms)`);
      assert.ok(p95 < 100, `p95 ${p95} ms`);
      // And the off path does less still.
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH = 'off';
      assert.equal(cg.isEnabled(s.repo), false);
      assert.equal(cg.graphInfo(s.repo), null);
      assert.equal(cg.startBackground('update', s.repo).started, false);
      assert.equal(spawned.length, marks);
    });
    // Control: status does run the exe (for its version), so the counter works.
    const before = spawned.length;
    withEnv(s, () => cg.statusInfo(s.repo));
    assert.ok(spawned.length > before, 'statusInfo spawns, which proves the counter sees spawns');
  } finally { s.fx.cleanup(); }
});

test('findBin: the option, then PATH, then the Python user Scripts folders', () => {
  const s = setup();
  try {
    const win = process.platform === 'win32';
    const exe = win ? 'graphify.exe' : 'graphify';
    const pathDir = join(s.fx.dir, 'pathdir');
    const scripts = win ? join(s.fx.dir, 'roaming', 'Python', 'Python312', 'Scripts') : join(s.fx.dir, '.local', 'bin');
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, exe), '');
    const env = { PATH: pathDir, APPDATA: join(s.fx.dir, 'roaming'), LOCALAPPDATA: join(s.fx.dir, 'local') };
    withEnv(s, () => {
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_BIN = '';
      assert.deepEqual(cg.findBin(env), { path: join(scripts, exe), source: 'python-scripts' });
      writeFileSync(join(pathDir, exe), '');
      assert.deepEqual(cg.findBin(env), { path: join(pathDir, exe), source: 'PATH' });
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_BIN = s.bin;
      assert.deepEqual(cg.findBin(env), { path: s.bin, source: 'option' });
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_BIN = join(s.fx.dir, 'missing.exe');
      assert.equal(cg.findBin(env).source, 'PATH', 'an option that points nowhere falls through');
    });
  } finally { s.fx.cleanup(); }
});

test('planRun goes through the resource queue when present, direct when opted out', () => {
  const s = setup();
  try {
    withEnv(s, () => {
      const q = cg.planRun(s.bin, ['update', 'x'], { ...process.env, RESOURCE_QUEUE: '1', CI_LOCAL_LOCK: '1' });
      assert.equal(q.queued, true);
      assert.match(q.args[0], /resource-queue\.mjs$/);
      assert.deepEqual(q.args.slice(1, 4), ['run', '--resource', 'box:4']);
      assert.equal(q.args[q.args.indexOf('--') + 1], process.execPath, 'the exact argv follows --');
      const d = cg.planRun(s.bin, ['update', 'x'], { ...process.env, RESOURCE_QUEUE: '0' });
      assert.equal(d.queued, false);
      assert.deepEqual(d.args, [s.bin, 'update', 'x']);
    });
  } finally { s.fx.cleanup(); }
});

test('the options are declared with off, empty and empty defaults', () => {
  const m = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig;
  assert.equal(m.code_graph.default, 'off');
  assert.equal(m.code_graph_projects.default, '');
  assert.equal(m.code_graph_bin.default, '');
  for (const k of ['code_graph', 'code_graph_projects', 'code_graph_bin']) assert.equal(m[k].type, 'string');
  assert.equal(m.code_graph_excludes.default, '', 'excludes: empty by default, so current users see no change');
  assert.equal(m.code_graph_excludes.type, 'string');
});

// ---------- 0.32.2: excludes, nested repos, the size cap ----------

const idOf = (s) => withEnv(s, () => cg.repoIdentity(s.repo));
const runs = (s) => s.calls().filter((c) => c.args[0] !== '--version');

test('excludes: parse the option, filter by project, drop unsafe entries, keep names with spaces', () => {
  const raw = 'Game SDK; trialapp:gen\\out/ ;other:nope\n./vendor/big/ ; ../up ; /abs/ok ; C:/x ; !neg ; #c ; ';
  assert.deepEqual(cg.parseExcludes(raw).map((e) => [e.project, e.dir]), [
    ['', 'Game SDK'], ['trialapp', 'gen/out'], ['other', 'nope'], ['', 'vendor/big'], ['', 'abs/ok'],
  ]);
  const s = setup();
  try {
    assert.deepEqual(cg.userExcludeDirs(idOf(s), raw), ['Game SDK', 'gen/out', 'vendor/big', 'abs/ok'], 'other:nope is for another repo');
    assert.deepEqual(cg.userExcludeDirs(idOf(s), ''), []);
  } finally { s.fx.cleanup(); }
});

test('nested repos: any subfolder with a .git file or folder is found, not entered, and skipped dirs are not scanned', () => {
  const s = setup();
  try {
    const mk = (rel, git) => {
      const d = join(s.repo, rel);
      mkdirSync(d, { recursive: true });
      if (git === 'file') writeFileSync(join(d, '.git'), 'gitdir: /x/.git/worktrees/w\n');
      if (git === 'dir') mkdirSync(join(d, '.git'));
      writeFileSync(join(d, 'f.cpp'), 'int a;');
    };
    mk('worktrees/copy one', 'file');
    mk('worktrees/copy one/inner', 'file'); // inside a found repo: never reached
    mk('vendor/lib', 'dir');
    mk('node_modules/pkg', 'dir'); // never scanned
    mk('plain/dir', null);
    mk('generated/sdk', 'file');
    assert.deepEqual(cg.findNestedRepos(s.repo), ['generated/sdk', 'vendor/lib', 'worktrees/copy one']);
    assert.deepEqual(cg.findNestedRepos(s.repo, new Set(['generated'])), ['vendor/lib', 'worktrees/copy one'], 'an already excluded dir is not scanned');
    assert.deepEqual(cg.findNestedRepos(s.repo, new Set(), 2), [], 'the scan is bounded');
    const plan = withEnv(s, () => {
      process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_EXCLUDES = 'generated/sdk;Game SDK';
      try { return cg.excludePlan(cg.repoIdentity(s.repo)); } finally { delete process.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_EXCLUDES; }
    });
    assert.deepEqual(plan.user, ['generated/sdk', 'Game SDK']);
    assert.deepEqual(plan.auto, ['vendor/lib', 'worktrees/copy one'], 'a configured dir is not listed twice');
    assert.deepEqual(plan.patterns, ['/generated/sdk/', '/Game SDK/', '/vendor/lib/', '/worktrees/copy one/']);
  } finally { s.fx.cleanup(); }
});

test('build passes the excludes to graphify, leaves the repo alone, and a changed list forces one fresh full build', () => {
  const s = setup();
  try {
    mkdirSync(join(s.repo, 'worktrees', 'w1'), { recursive: true });
    writeFileSync(join(s.repo, 'worktrees', 'w1', '.git'), 'gitdir: /x\n');
    mkdirSync(join(s.repo, 'Game SDK'), { recursive: true });
    writeFileSync(join(s.repo, 'Game SDK', 'a.h'), 'int a;');
    const before = tree(s.repo);
    const env = { CLAUDE_PLUGIN_OPTION_CODE_GRAPH_EXCLUDES: 'Game SDK' };
    const excludesOf = (c) => c.args.flatMap((a, i) => (c.args[i - 1] === '--exclude' ? [a] : []));
    assert.match(cli(s, ['build'], env).out, /build ok/);
    assert.deepEqual(excludesOf(runs(s)[0]), ['/Game SDK/', '/worktrees/w1/']);
    assert.deepEqual(tree(s.repo), before, 'a build writes nothing into the repo');
    const st1 = JSON.parse(cli(s, ['status', '--json'], env).out);
    assert.equal(st1.excludesChanged, false);
    assert.equal(st1.reason, '');
    // Same list: an update, with no --exclude (graphify keeps the stored list).
    assert.match(cli(s, ['update'], env).out, /update ok/);
    assert.equal(runs(s).at(-1).args[0], 'update');
    assert.equal(runs(s).at(-1).args.includes('--exclude'), false);
    // Changed list: the graph is stale for that reason, and an update becomes a fresh full build with the new list.
    const env2 = { CLAUDE_PLUGIN_OPTION_CODE_GRAPH_EXCLUDES: '' };
    assert.equal(JSON.parse(cli(s, ['status', '--json'], env2).out).reason, 'excludes');
    const graph = JSON.parse(cli(s, ['status', '--json'], env2).out).graphPath;
    writeFileSync(graph, '{"old":true}');
    assert.match(cli(s, ['update'], env2).out, /build ok/);
    assert.equal(runs(s).at(-1).args[0], 'extract');
    assert.deepEqual(excludesOf(runs(s).at(-1)), ['/worktrees/w1/'], 'the nested repo stays excluded');
    assert.equal(readFileSync(graph, 'utf8'), '{"nodes":[]}', 'the old graph was cleared first');
    assert.deepEqual(tree(s.repo), before);
  } finally { s.fx.cleanup(); }
});

test('worktree churn does not force a full rebuild; a configured exclude that matches a nested repo does not leave the graph stale', () => {
  const s = setup();
  try {
    mkdirSync(join(s.repo, 'worktrees', 'w1'), { recursive: true });
    writeFileSync(join(s.repo, 'worktrees', 'w1', '.git'), 'gitdir: /x\n');
    assert.match(cli(s, ['build']).out, /build ok/);
    // A second nested repo appears: a new pattern, so one fresh full build.
    mkdirSync(join(s.repo, 'worktrees', 'w2'), { recursive: true });
    writeFileSync(join(s.repo, 'worktrees', 'w2', '.git'), 'gitdir: /y\n');
    assert.match(cli(s, ['update']).out, /build ok/);
    assert.equal(runs(s).at(-1).args[0], 'extract');
    // A nested repo goes away: nothing new to exclude, so a plain update and the working graph kept.
    rmSync(join(s.repo, 'worktrees', 'w2'), { recursive: true, force: true });
    assert.match(cli(s, ['update']).out, /update ok/);
    assert.equal(runs(s).at(-1).args[0], 'update');
    // The same directory now also configured by hand: the patterns do not change, and the graph is not stale for good.
    const env = { CLAUDE_PLUGIN_OPTION_CODE_GRAPH_EXCLUDES: 'worktrees/w1' };
    assert.equal(JSON.parse(cli(s, ['status', '--json'], env).out).reason, 'excludes');
    assert.match(cli(s, ['update'], env).out, /update ok/);
    assert.equal(runs(s).at(-1).args[0], 'update');
    const st = JSON.parse(cli(s, ['status', '--json'], env).out);
    assert.equal(st.excludesChanged, false);
    assert.equal(st.reason, '');
  } finally { s.fx.cleanup(); }
});

test('graphCapBytes reads GRAPHIFY_MAX_GRAPH_BYTES the way graphify does', () => {
  const MIB = 1024 * 1024;
  assert.equal(cg.graphCapBytes({}), 512 * MIB);
  assert.equal(cg.graphCapBytes({ GRAPHIFY_MAX_GRAPH_BYTES: '640mb' }), 640 * MIB);
  assert.equal(cg.graphCapBytes({ GRAPHIFY_MAX_GRAPH_BYTES: '2GB' }), 2048 * MIB);
  assert.equal(cg.graphCapBytes({ GRAPHIFY_MAX_GRAPH_BYTES: '12345' }), 12345);
  for (const bad of ['', 'x', '0', '-5', '1.5GB']) assert.equal(cg.graphCapBytes({ GRAPHIFY_MAX_GRAPH_BYTES: bad }), 512 * MIB, bad);
});

test('a graph over the cap: status says so, query does not run graphify, update does not loop, new excludes rebuild', () => {
  const s = setup();
  try {
    const p = seedGraph(s);
    writeFileSync(p.graph, 'x'.repeat(5000));
    const big = { GRAPHIFY_MAX_GRAPH_BYTES: '1000' };
    const st = cli(s, ['status'], big);
    assert.match(st.out, /WARNING: graph too large .*graphify refuses graphs over .*add excludes/);
    const j = JSON.parse(cli(s, ['status', '--json'], big).out);
    assert.equal(j.overCap, true);
    assert.equal(j.bytes, 5000);
    assert.match(cli(s, ['query', 'anything'], big).out, /graph too large.*add excludes/);
    assert.match(cli(s, ['update'], big).out, /graph too large/);
    assert.equal(runs(s).length, 0, 'neither command ran graphify');
    assert.ok(telemetry(s).some((r) => r.action === 'query' && r.outcome === 'too-large'));
    assert.ok(telemetry(s).some((r) => r.action === 'update' && r.outcome === 'too-large'));
    // The same graph under a bigger cap is fine.
    assert.equal(JSON.parse(cli(s, ['status', '--json'], { GRAPHIFY_MAX_GRAPH_BYTES: '1MB' }).out).overCap, false);
    // Changing the excludes lets the next run rebuild.
    assert.match(cli(s, ['update'], { ...big, CLAUDE_PLUGIN_OPTION_CODE_GRAPH_EXCLUDES: 'gen' }).out, /build ok/);
    assert.equal(runs(s).at(-1).args[0], 'extract');
  } finally { s.fx.cleanup(); }
});

