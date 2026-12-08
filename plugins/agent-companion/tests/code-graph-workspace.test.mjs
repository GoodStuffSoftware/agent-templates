// Code graph in a workspace folder: a session cwd that is not in a git repo but holds repos (<workspace>/repos/<repo>).
// Fake graphify (a node script) in a temp home; nothing here runs the real graphify or touches the real ~/.claude.

import './isolate.mjs';
import { makeFixture, assertNotRealHome, runHook, PLUGIN_ROOT } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const cg = await import('../scripts/code-graph.mjs');
const nudge = await import('../hooks/lib/code-graph-nudge.mjs');

const SCRIPT = join(PLUGIN_ROOT, 'scripts', 'code-graph.mjs');
const SHA_A = 'a'.repeat(40);

const FAKE = `
import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
appendFileSync(join(here, 'calls.log'), JSON.stringify({ args, out: process.env.GRAPHIFY_OUT || '', at: Date.now() }) + '\\n');
if (args[0] === '--version') { console.log('graphify 9.9.9'); process.exit(0); }
if (args[0] === 'extract' || args[0] === 'update') {
  mkdirSync(process.env.GRAPHIFY_OUT, { recursive: true });
  writeFileSync(join(process.env.GRAPHIFY_OUT, 'graph.json'), '{"nodes":[]}');
  process.exit(0);
}
if (args[0] === 'query') { console.log('NODE answer for ' + args[1]); process.exit(0); }
process.exit(1);
`;

function makeRepo(parent, ...segs) {
  const root = join(parent, ...segs);
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${SHA_A}\n`);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'm.py'), 'def a():\n    return 1\n');
  return root;
}

// A workspace folder that is not a git repo, with one matching repo at depth 2 (repos/trialapp-core), one at depth 1
// (trialapp-tools) and two that must never match.
function setup(extra = {}) {
  const fx = makeFixture();
  const toolDir = join(fx.dir, 'tools');
  mkdirSync(toolDir, { recursive: true });
  const bin = join(toolDir, 'fake-graphify.mjs');
  writeFileSync(bin, FAKE);
  const ws = join(fx.dir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const core = makeRepo(ws, 'repos', 'trialapp-core');
  const tools = makeRepo(ws, 'trialapp-tools');
  makeRepo(ws, 'repos', 'unrelated');
  makeRepo(core, 'vendor', 'trialapp-nested'); // inside a repo: never entered
  makeRepo(ws, '.claude', 'worktrees', 'trialapp-hidden'); // hidden folder: never entered
  const env = {
    AGENT_COMPANION_HOME_OVERRIDE: fx.dir,
    AGENT_COMPANION_STATE_DIR: fx.stateDir,
    HOME: fx.dir,
    USERPROFILE: fx.dir,
    APPDATA: join(fx.dir, 'roaming'),
    LOCALAPPDATA: join(fx.dir, 'local'),
    CLAUDE_CONFIG_DIR: join(fx.dir, '.claude'),
    RESOURCE_QUEUE: '0',
    CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'nudge',
    CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'trialapp',
    CLAUDE_PLUGIN_OPTION_CODE_GRAPH_BIN: bin,
    ...extra,
  };
  assertNotRealHome(fx.stateDir, 'state dir');
  return { fx, ws, core, tools, env, toolDir };
}

function withEnv(s, fn) {
  const saved = {};
  const keys = Object.keys(s.env).filter((k) => /^CLAUDE_PLUGIN_OPTION_|^APPDATA$|^LOCALAPPDATA$|^RESOURCE_QUEUE$/.test(k));
  for (const k of keys) { saved[k] = process.env[k]; process.env[k] = s.env[k]; }
  try { return fn(); } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

function seedGraph(s, root, bytes = 2) {
  const info = withEnv(s, () => cg.graphInfo(root));
  const p = cg.graphPaths(info.key);
  mkdirSync(p.out, { recursive: true });
  writeFileSync(p.graph, '{}'.padEnd(bytes, ' '));
  writeFileSync(p.state, JSON.stringify({ builtAt: Date.now(), builtHead: SHA_A }));
  return p;
}

const calls = (s) => { try { return readFileSync(join(s.toolDir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const pre = (s, tool, input, extra = {}) => runHook('hooks/subagent-context.mjs', { session_id: 'sess-ws-1', cwd: s.ws, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, ...extra }, { env: s.env });
const sessionStart = (s, extra = {}) => runHook('hooks/advisory-b.mjs', { session_id: 'sess-ws-1', cwd: s.ws, hook_event_name: 'SessionStart', ...extra }, { env: s.env, args: ['--event', 'session-start'] });
const ctxOf = (r) => (r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext) || '';
const fwd = (p) => p.replace(/\\/g, '/');

test('workspace: finds matching repos at depth 1 and 2, never inside a repo or a hidden folder, not unmatched names', () => {
  const s = setup();
  try {
    const r = withEnv(s, () => cg.workspaceRepos(s.ws));
    assert.deepEqual(r.repos.map((x) => fwd(x.root)).sort(), [fwd(s.core), fwd(s.tools)].sort());
    assert.equal(r.cached, false);
    assert.equal(r.capped, false);
    assert.deepEqual(withEnv(s, () => cg.workspaceRepos(join(s.ws, 'repos', 'unrelated'))).repos, [], 'inside a repo: not a workspace');
    assert.deepEqual(withEnv(s, () => cg.workspaceRepos(s.core)).repos, [], 'inside a repo: not a workspace');
  } finally { s.fx.cleanup(); }
});

test('workspace: a folder with no matching repo is silent: no nudge, no session line, nothing started', () => {
  const s = setup({ CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'nothingmatches' });
  try {
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings' })), '');
    assert.equal(ctxOf(sessionStart(s)), '');
    assert.deepEqual(calls(s), []);
    assert.deepEqual(withEnv(s, () => cg.workspaceRepos(s.ws)).repos, []);
  } finally { s.fx.cleanup(); }
});

test('workspace: off is silent and writes nothing, even with repos below', () => {
  const s = setup({ CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'off' });
  try {
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings' })), '');
    assert.equal(ctxOf(sessionStart(s)), '');
    assert.equal(existsSync(withEnv(s, () => cg.workspacePaths(s.ws).dir)), false);
  } finally { s.fx.cleanup(); }
});

test('workspace: the walk is capped (directories examined), and says so', () => {
  const s = setup();
  try {
    const r = withEnv(s, () => cg.scanWorkspace(s.ws, ['trialapp'], { maxDirs: 2 }));
    assert.equal(r.capped, true);
    assert.ok(r.scanned <= 2, `scanned ${r.scanned}`);
    const full = withEnv(s, () => cg.scanWorkspace(s.ws, ['trialapp']));
    assert.equal(full.capped, false);
    assert.ok(full.scanned < cg.WS_SCAN_MAX_DIRS);
    assert.equal(full.repos.length, 2);
    // depth 1 only: the depth-2 repo is not found
    assert.deepEqual(withEnv(s, () => cg.scanWorkspace(s.ws, ['trialapp'], { maxDepth: 1 })).repos.map((x) => x.name), ['trialapp-tools']);
  } finally { s.fx.cleanup(); }
});

test('workspace: the resolution is cached per folder, refreshed after the TTL, and when the projects option changes', () => {
  const s = setup();
  try {
    const t0 = 1_700_000_000_000;
    const first = withEnv(s, () => cg.workspaceRepos(s.ws, { now: t0 }));
    assert.equal(first.repos.length, 2);
    assert.equal(first.cached, false);
    makeRepo(s.ws, 'repos', 'trialapp-late');
    const again = withEnv(s, () => cg.workspaceRepos(s.ws, { now: t0 + 60 * 1000 }));
    assert.equal(again.cached, true);
    assert.equal(again.repos.length, 2, 'the cached answer does not see a repo cloned a minute ago');
    const later = withEnv(s, () => cg.workspaceRepos(s.ws, { now: t0 + cg.WS_CACHE_MS + 1 }));
    assert.equal(later.cached, false);
    assert.equal(later.repos.length, 3, 'after the TTL the folder is scanned again');
    assert.equal(withEnv(s, () => cg.workspaceRepos(s.ws, { now: t0 + cg.WS_CACHE_MS + 2 })).cached, true);
    s.env.CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS = 'trialapp-core';
    const narrowed = withEnv(s, () => cg.workspaceRepos(s.ws, { now: t0 + cg.WS_CACHE_MS + 3 }));
    assert.equal(narrowed.cached, false, 'a changed code_graph_projects is not served from the cache');
    assert.deepEqual(narrowed.repos.map((x) => x.name), ['trialapp-core']);
    assert.equal(readdirSync(withEnv(s, () => cg.workspacePaths(s.ws).dir)).filter((f) => /^workspace-.*\.json$/.test(f)).length, 1, 'one small cache file per folder');
  } finally { s.fx.cleanup(); }
});

// removed with graphify (L17)
test.skip('workspace nudge: a search with no target names every matching repo with its own --repo query command', () => {
  const s = setup();
  try {
    seedGraph(s, s.core); seedGraph(s, s.tools);
    const out = ctxOf(pre(s, 'Grep', { pattern: 'function saveSettings' }));
    assert.match(out, /^\[code-graph\] Code graphs are built for 2 repos in this workspace/);
    assert.ok(out.includes(`--repo "${fwd(s.core)}"`), out);
    assert.ok(out.includes(`--repo "${fwd(s.tools)}"`), out);
    assert.match(out, /query "saveSettings"/);
  } finally { s.fx.cleanup(); }
});

// removed with graphify (L17)
test.skip('workspace nudge: one matching repo at depth 2 is named, and a search inside it points at that repo only', () => {
  const s = setup({ CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'trialapp-core' });
  try {
    seedGraph(s, s.core);
    const out = ctxOf(pre(s, 'Grep', { pattern: 'saveSettings', path: join(s.core, 'src') }));
    assert.match(out, /^\[code-graph\] A code graph of trialapp-core is built/);
    assert.ok(out.includes(`query "saveSettings" --repo "${fwd(s.core)}"`), out);
  } finally { s.fx.cleanup(); }
});

// removed with graphify (L17)
test.skip('workspace nudge: a Grep, Glob, Read or Bash search targeting one child repo points at that repo\'s graph only', () => {
  const s = setup();
  try {
    seedGraph(s, s.core); seedGraph(s, s.tools);
    const only = (out, root, other) => { assert.ok(out.includes(`--repo "${fwd(root)}"`), out); assert.ok(!out.includes(fwd(other)), out); assert.match(out, /A code graph of /); };
    only(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings', path: s.tools }, { agent_id: 'a1' })), s.tools, s.core);
    only(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings', path: 'repos/trialapp-core/src' }, { agent_id: 'a2' })), s.core, s.tools);
    only(ctxOf(pre(s, 'Glob', { pattern: '**/*Settings*.py', path: s.core }, { agent_id: 'a3' })), s.core, s.tools);
    only(ctxOf(pre(s, 'Glob', { pattern: `${fwd(s.tools)}/**/*Settings*.py` }, { agent_id: 'a4' })), s.tools, s.core);
    only(ctxOf(pre(s, 'Bash', { command: `grep -rn "saveSettings" "${fwd(s.core)}/src"` }, { agent_id: 'a5' })), s.core, s.tools);
    only(ctxOf(pre(s, 'Bash', { command: 'cd trialapp-tools && rg saveSettings src' }, { agent_id: 'a6' })), s.tools, s.core);
    only(ctxOf(pre(s, 'Bash', { command: `git -C "${fwd(s.core)}" grep -n saveSettings` }, { agent_id: 'a7' })), s.core, s.tools);
    // a target outside every repo keeps the full list
    const wide = ctxOf(pre(s, 'Grep', { pattern: 'saveSettings', path: join(s.ws, 'docs') }, { agent_id: 'a8' }));
    assert.ok(wide.includes(fwd(s.core)) && wide.includes(fwd(s.tools)), wide);
  } finally { s.fx.cleanup(); }
});

// removed with graphify (L17)
test.skip('workspace nudge: the cap and per-agent counting still hold, and a subagent has its own count', () => {
  const s = setup({ CLAUDE_PLUGIN_OPTION_CODE_GRAPH_NUDGE_CAP: '2' });
  try {
    seedGraph(s, s.core); seedGraph(s, s.tools);
    const lead = [0, 1, 2, 3].map((i) => ctxOf(pre(s, 'Grep', { pattern: `term${i}abc` })));
    assert.deepEqual(lead.map((x) => x !== ''), [true, true, false, false]);
    assert.notEqual(ctxOf(pre(s, 'Grep', { pattern: 'termzzz' }, { agent_id: 'sub-1' })), '');
  } finally { s.fx.cleanup(); }
});

// removed with graphify (L17)
test.skip('workspace nudge: an over-cap graph gets the "too large" line, never a query hint; the other repo still gets one', () => {
  const s = setup({ GRAPHIFY_MAX_GRAPH_BYTES: '10' });
  try {
    seedGraph(s, s.core, 50); // over the 10-byte cap
    seedGraph(s, s.tools, 2); // under it
    const first = ctxOf(pre(s, 'Grep', { pattern: 'saveSettings' }));
    assert.match(first, /\[code-graph\] Graph too large for trialapp-core; add excludes/);
    assert.ok(first.includes(`--repo "${fwd(s.tools)}"`), first);
    assert.ok(!first.includes(`--repo "${fwd(s.core)}"`), 'no query command for the over-cap repo');
    const onlyBig = ctxOf(pre(s, 'Grep', { pattern: 'saveSettings', path: s.core }, { agent_id: 'b1' }));
    assert.match(onlyBig, /^\[code-graph\] Graph too large for trialapp-core/);
    assert.doesNotMatch(onlyBig, /query "/);
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings', path: s.core }, { agent_id: 'b1' })), '', 'said once per agent, then silent');
  } finally { s.fx.cleanup(); }
});

test('workspace session start: one worker builds the matching repos one after another, never in parallel, without blocking', async () => {
  const s = setup();
  try {
    const t0 = Date.now();
    const a = sessionStart(s);
    assert.ok(Date.now() - t0 < 10 * 1000, 'returns at once');
    const b = sessionStart(s); // a second session start inside the cooldown starts nothing more
    // The first start sees nothing built. The second may run after the worker finished a repo, so it may say ready.
    for (const [out, state] of [[ctxOf(a), 'building in the background'], [ctxOf(b), '(?:building in the background|ready)']]) {
      assert.match(out, /^\[code-graph\] Code graphs for repos in this workspace/);
      assert.match(out, new RegExp(`trialapp-core: ${state}`));
      assert.match(out, new RegExp(`trialapp-tools: ${state}`));
      assert.ok(out.includes(`--repo "${fwd(s.core)}"`));
    }
    const wp = withEnv(s, () => cg.workspacePaths(s.ws));
    const keys = withEnv(s, () => [cg.graphInfo(s.core), cg.graphInfo(s.tools)]);
    const deadline = Date.now() + 40 * 1000;
    const done = () => keys.every((k) => existsSync(join(k.dir, 'state.json')) && !existsSync(join(k.dir, 'lock.json'))) && !existsSync(wp.lock);
    while (Date.now() < deadline && !done()) await new Promise((r) => setTimeout(r, 100));
    assert.equal(done(), true, 'both builds finished and the locks are gone');
    const builds = calls(s).filter((c) => c.args[0] === 'extract');
    assert.equal(builds.length, 2, 'one build per repo, not four');
    assert.deepEqual(builds.map((c) => fwd(c.args[1])).sort(), [fwd(s.core), fwd(s.tools)].sort());
    const ready = ctxOf(sessionStart(s, { session_id: 'sess-ws-2' }));
    assert.match(ready, /trialapp-core: ready \(built \d+ min ago\)/);
    assert.match(ready, /trialapp-tools: ready/);
  } finally { s.fx.cleanup(); }
});

test('workspace CLI: status lists each repo; query --repo asks one repo; query --all asks each; a bare query names the choices', () => {
  const s = setup();
  try {
    seedGraph(s, s.core); seedGraph(s, s.tools);
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: s.ws, env: { ...process.env, ...s.env }, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const st = run('status');
    assert.match(st.stdout, /enabled for trialapp-core/);
    assert.match(st.stdout, /enabled for trialapp-tools/);
    const q1 = run('query', 'saveSettings', '--repo', s.core);
    assert.equal(q1.status, 0, q1.stderr);
    assert.match(q1.stdout, /NODE answer for saveSettings/);
    const all = run('query', 'saveSettings', '--all');
    assert.equal(all.status, 0, all.stderr);
    assert.match(all.stdout, /## trialapp-core\nNODE answer/);
    assert.match(all.stdout, /## trialapp-tools\nNODE answer/);
    const bare = run('query', 'saveSettings');
    assert.equal(bare.status, 2);
    assert.match(bare.stderr, /holds 2 repos; pick one with --repo/);
    const stRepo = run('status', '--repo', s.tools);
    assert.match(stRepo.stdout, /enabled for trialapp-tools/);
    assert.doesNotMatch(stRepo.stdout, /trialapp-core/);
  } finally { s.fx.cleanup(); }
});

test('searchPaths: resolves the targets of a search against the cwd', () => {
  const cwd = fwd(join(process.cwd(), 'ws'));
  const rel = (x) => fwd(x).replace(`${cwd}/`, '');
  assert.deepEqual(nudge.searchPaths('Grep', { pattern: 'x', path: 'a/b' }, cwd).map(rel), ['a/b']);
  assert.deepEqual(nudge.searchPaths('Read', { file_path: 'a/b.py' }, cwd).map(rel), ['a/b.py']);
  const got = nudge.searchPaths('Bash', { command: 'cd a && grep -rn foo src' }, cwd).map(rel);
  assert.ok(got.includes('a') && got.includes('a/src'), `a cd target and a path after it resolve against it: ${got}`);
  assert.deepEqual(nudge.searchPaths('Bash', { command: 'npm test' }, cwd), []);
  assert.deepEqual(nudge.searchPaths('Edit', { file_path: 'a.py' }, cwd), []);
});
