// Code-graph hook wiring (hooks/lib/code-graph-nudge.mjs through subagent-context.mjs and advisory-b.mjs), tested with a
// fake graphify (a node script) in a temp home. Nothing here runs the real graphify or touches the real ~/.claude.

import { makeFixture, assertNotRealHome, runHook, decisionOf, PLUGIN_ROOT } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import cp, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

// Record every process the in-process library starts, with its options, so "never spawns" and "always hidden" are measured.
const spawned = [];
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const real = cp[name];
  cp[name] = function recorded(...a) {
    const opts = [...a].reverse().find((x) => x && typeof x === 'object' && !Array.isArray(x));
    spawned.push({ name, windowsHide: opts ? opts.windowsHide : undefined });
    return real.apply(this, a);
  };
}
syncBuiltinESMExports();
const cg = await import('../scripts/code-graph.mjs');
const nudge = await import('../hooks/lib/code-graph-nudge.mjs');

const SHA_A = 'a'.repeat(40);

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
  mkdirSync(process.env.GRAPHIFY_OUT, { recursive: true });
  writeFileSync(join(process.env.GRAPHIFY_OUT, 'graph.json'), '{"nodes":[]}');
  process.exit(0);
}
process.exit(args[0] === 'query' ? 0 : 1);
`;

function makeRepo(parent, name) {
  const root = join(parent, name);
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${SHA_A}\n`);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'm.py'), 'def a():\n    return 1\n');
  return root;
}

function setup(extra = {}) {
  const fx = makeFixture();
  const toolDir = join(fx.dir, 'tools');
  mkdirSync(toolDir, { recursive: true });
  const bin = join(toolDir, 'fake-graphify.mjs');
  writeFileSync(bin, FAKE);
  const repo = makeRepo(fx.dir, 'trialapp-2');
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
  return { fx, bin, repo, env, toolDir, calls: () => callsOf(toolDir) };
}

function callsOf(toolDir) {
  try { return readFileSync(join(toolDir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

function telemetry(s) {
  try { return readFileSync(join(s.fx.stateDir, 'telemetry', 'code-graph.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

// In-process calls read options from process.env.
function withEnv(s, fn) {
  const saved = {};
  const keys = Object.keys(s.env).filter((k) => /^CLAUDE_PLUGIN_OPTION_|^APPDATA$|^LOCALAPPDATA$|^RESOURCE_QUEUE$/.test(k));
  for (const k of keys) { saved[k] = process.env[k]; process.env[k] = s.env[k]; }
  const restore = () => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
  let out;
  try { out = fn(); } catch (e) { restore(); throw e; }
  if (out && typeof out.then === 'function') return out.finally(restore); // async body: restore when it settles
  restore();
  return out;
}

function seedGraph(s) {
  const info = withEnv(s, () => cg.graphInfo(s.repo));
  const p = cg.graphPaths(info.key);
  mkdirSync(p.out, { recursive: true });
  writeFileSync(p.graph, '{}');
  writeFileSync(p.state, JSON.stringify({ builtAt: Date.now(), builtHead: SHA_A }));
  return p;
}

const pre = (s, tool, input, extra = {}) => runHook('hooks/subagent-context.mjs', { session_id: 'sess-cgh-1', cwd: s.repo, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, ...extra }, { env: s.env });
const sessionStart = (s, env = {}, extra = {}) => runHook('hooks/advisory-b.mjs', { session_id: 'sess-cgh-1', cwd: s.repo, hook_event_name: 'SessionStart', ...extra }, { env: { ...s.env, ...env }, args: ['--event', 'session-start'] });
const ctxOf = (r) => (r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext) || '';
const graphLines = (text) => text.split('\n').filter((l) => l.startsWith('[code-graph]'));

test('off: silent, no spawn, no files', () => {
  const s = setup({ CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'off' });
  try {
    seedGraph({ ...s, env: { ...s.env, CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'nudge' } }); // a graph exists, but the option is off
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings' })), '');
    assert.equal(graphLines(ctxOf(sessionStart(s))).length, 0);
    assert.deepEqual(s.calls(), [], 'the graphify exe was never run');
    assert.deepEqual(telemetry(s), []);
    assert.equal(readdirSync(s.fx.stateDir).some((f) => f.startsWith('code-graph-nudge-')), false);
    // In process: both entry points return '' and start nothing.
    withEnv(s, () => {
      const marks = spawned.length;
      return Promise.all([nudge.codeGraphBeforeTool({ session_id: 'x', cwd: s.repo, tool_name: 'Grep', tool_input: { pattern: 'abc' } }), nudge.codeGraphSessionStart({ session_id: 'x', cwd: s.repo })])
        .then((r) => { assert.deepEqual(r, ['', '']); assert.equal(spawned.length, marks); });
    });
  } finally { s.fx.cleanup(); }
});

test('on but the repo is not listed: silent, no spawn', async () => {
  const s = setup({ CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'someother' });
  try {
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings' })), '');
    assert.equal(graphLines(ctxOf(sessionStart(s))).length, 0);
    assert.deepEqual(s.calls(), []);
    assert.deepEqual(telemetry(s), []);
  } finally { s.fx.cleanup(); }
});

// removed with graphify (L17)
test.skip('enabled with a graph: one session-start line, a nudge naming the term, no deny, no changed input', () => {
  const s = setup();
  try {
    seedGraph(s);
    const ss = sessionStart(s);
    const lines = graphLines(ctxOf(ss));
    assert.equal(lines.length, 1, ctxOf(ss));
    assert.match(lines[0], /graph of this repo is ready/);
    assert.match(lines[0], /code-graph\.mjs" query/);

    const g = pre(s, 'Grep', { pattern: 'saveSettings' });
    assert.equal(g.status, 0, g.stderr);
    assert.equal(decisionOf(g.json), 'proceed', 'context only: no permissionDecision');
    assert.equal(g.json.hookSpecificOutput.updatedInput, undefined);
    assert.equal(g.json.hookSpecificOutput.permissionDecision, undefined);
    assert.match(ctxOf(g), /^\[code-graph\] .*code-graph\.mjs" query "saveSettings"/);

    // The other kinds of search, and what is not a search.
    assert.match(ctxOf(pre(s, 'Bash', { command: 'rg -n "loadConfig" src' })), /query "loadConfig"/);
    assert.match(ctxOf(pre(s, 'Read', { file_path: join(s.repo, 'src', 'm.py') })), /\[code-graph\]/);
    assert.equal(ctxOf(pre(s, 'Edit', { file_path: 'x.py' })), '');
    assert.equal(ctxOf(pre(s, 'Bash', { command: 'npm test' })), '');

    const rows = telemetry(s);
    const ss1 = rows.filter((r) => r.action === 'session-start');
    assert.equal(ss1.length, 1);
    assert.equal(ss1[0].outcome, 'ready');
    const nudges = rows.filter((r) => r.action === 'nudge');
    assert.equal(nudges.length, 3);
    assert.deepEqual(nudges[0], { v: nudges[0].v, ts: nudges[0].ts, session_id: 'sess-cgh-1', action: 'nudge', repo: nudges[0].repo, outcome: 'shown', session: 'sess-cgh-1', agent: '', tool: 'Grep', term: 'saveSettings', n: 1 });
    assert.equal(typeof nudges[0].v, 'number', 'rows carry the telemetry schema version');
    assert.deepEqual(s.calls().filter((c) => c.args[0] !== '--version'), [], 'a nudge never runs the exe');
  } finally { s.fx.cleanup(); }
});

// removed with graphify (L17)
test.skip('the cap holds per agent: 3 for the lead, 3 more for a subagent, then silent', () => {
  const s = setup();
  try {
    seedGraph(s);
    const lead = [1, 2, 3, 4, 5].map((i) => ctxOf(pre(s, 'Grep', { pattern: `name${i}` })));
    assert.deepEqual(lead.map((c) => /\[code-graph\]/.test(c)), [true, true, true, false, false]);
    const sub = [1, 2, 3, 4].map((i) => pre(s, 'Grep', { pattern: `other${i}` }, { agent_id: 'agent-one', agent_type: 'general-purpose' }));
    assert.deepEqual(sub.map((r) => /\[code-graph\]/.test(ctxOf(r))), [true, true, true, false]);
    for (const r of sub) assert.notEqual(decisionOf(r.json), 'deny');
    // A second subagent has its own count; a new session starts over.
    assert.match(ctxOf(pre(s, 'Grep', { pattern: 'again' }, { agent_id: 'agent-two' })), /\[code-graph\]/);
    assert.match(ctxOf(pre(s, 'Grep', { pattern: 'again' }, { session_id: 'sess-cgh-2' })), /\[code-graph\]/);
    // A cap of 0 turns the nudge off but not the session-start line.
    const s0 = { ...s, env: { ...s.env, CLAUDE_PLUGIN_OPTION_CODE_GRAPH_NUDGE_CAP: '0' } };
    assert.equal(ctxOf(pre(s0, 'Grep', { pattern: 'zero' }, { session_id: 'sess-cgh-3' })), '');
    assert.equal(graphLines(ctxOf(sessionStart(s0))).length, 1);
    const agents = telemetry(s).filter((r) => r.action === 'nudge').map((r) => `${r.agent || 'main'}:${r.n}`);
    assert.deepEqual(agents.slice(0, 6), ['main:1', 'main:2', 'main:3', 'agent-one:1', 'agent-one:2', 'agent-one:3']);
  } finally { s.fx.cleanup(); }
});

test('enabled with no graph: exactly one background start across session starts, and no nudge yet', async () => {
  const s = setup();
  try {
    const slow = { FAKE_SLEEP_MS: String(2.5 * 1000) };
    const first = sessionStart(s, slow);
    const second = sessionStart(s, slow);
    assert.match(graphLines(ctxOf(first))[0], /building in the background/);
    assert.match(graphLines(ctxOf(second))[0], /building in the background/);
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'saveSettings' })), '', 'no graph yet: no nudge');
    const kicks = telemetry(s).filter((r) => r.outcome === 'started' && r.background);
    assert.equal(kicks.length, 1, JSON.stringify(telemetry(s)));
    const info = withEnv(s, () => cg.graphInfo(s.repo));
    const done = join(info.dir, 'state.json');
    const deadline = Date.now() + 30 * 1000;
    while (Date.now() < deadline && !(existsSync(done) && !existsSync(join(info.dir, 'lock.json')))) await new Promise((r) => setTimeout(r, 100));
    assert.equal(existsSync(done), true, 'the one background run finished');
    assert.equal(s.calls().filter((c) => c.args[0] === 'extract' || c.args[0] === 'update').length, 1, 'one build, not two');
    const rows = telemetry(s).filter((r) => r.action === 'session-start');
    assert.deepEqual(rows.map((r) => r.outcome), ['building', 'building']);
    assert.equal(rows[0].kicked, 'build');
  } finally { s.fx.cleanup(); }
});

test('classify: which tool calls are code searches, and the term taken from them', () => {
  const c = nudge.classify;
  assert.deepEqual(c('Grep', { pattern: 'function saveSettings\\(' }), { tool: 'Grep', term: 'saveSettings' });
  assert.deepEqual(c('Glob', { pattern: '**/*Controller*.ts' }), { tool: 'Glob', term: 'Controller' });
  assert.deepEqual(c('Read', { file_path: 'a/b/UserStore.ts' }), { tool: 'Read', term: 'UserStore' });
  assert.equal(c('Read', { file_path: 'a/README.md' }), null);
  assert.deepEqual(c('Bash', { command: 'git grep -n parseArgs -- src' }), { tool: 'Bash', term: 'parseArgs' });
  assert.deepEqual(c('Bash', { command: 'cd x && grep -rn "loadConfig" .' }), { tool: 'Bash', term: 'loadConfig' });
  assert.deepEqual(c('Bash', { command: 'find . -name "*.mjs" -path "*hooks*"' }).tool, 'Bash');
  assert.deepEqual(c('PowerShell', { command: 'Select-String -Pattern buildReport -Path src' }), { tool: 'PowerShell', term: 'buildReport' });
  assert.equal(c('Bash', { command: 'git status | grep modified' }), null, 'a grep after a pipe filters output, it is not a code search');
  assert.equal(c('Bash', { command: 'node scripts/code-graph.mjs query "x"' }), null, 'the graph query itself is never nudged');
  assert.equal(c('Bash', { command: 'npm test' }), null);
  assert.equal(c('Edit', { file_path: 'x.py' }), null);
  assert.equal(c('Grep', undefined).term, '');
});

test('the nudge path is fast: p95 under 30 ms in process, and it spawns nothing', async () => {
  const s = setup();
  try {
    seedGraph(s);
    await withEnv(s, async () => {
      const call = (i, agent) => nudge.codeGraphBeforeTool({ session_id: 'perf', agent_id: agent, cwd: s.repo, tool_name: 'Grep', tool_input: { pattern: `symbol${i}` } });
      assert.match(await call(0, 'warm'), /\[code-graph\]/); // loads the library once, like a hook process does
      const marks = spawned.length;
      const shown = []; const capped = []; const other = [];
      for (let i = 1; i <= 100; i++) {
        let t = process.hrtime.bigint();
        const out = await call(i, `a${i}`); // a fresh agent each time: writes its state file and a telemetry row
        shown.push(Number(process.hrtime.bigint() - t) / 1e6);
        assert.match(out, /\[code-graph\]/);
        for (let k = 0; k < 3; k++) await call(i, `a${i}`);
        t = process.hrtime.bigint();
        assert.equal(await call(i, `a${i}`), ''); // over the cap
        capped.push(Number(process.hrtime.bigint() - t) / 1e6);
        t = process.hrtime.bigint();
        await nudge.codeGraphBeforeTool({ session_id: 'perf', cwd: s.repo, tool_name: 'Edit', tool_input: { file_path: 'x.py' } });
        other.push(Number(process.hrtime.bigint() - t) / 1e6);
      }
      assert.equal(spawned.length, marks, 'no child process was started');
      const p95 = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.95)];
      console.log(`# nudge p95: shown ${p95(shown).toFixed(2)} ms, over the cap ${p95(capped).toFixed(2)} ms, not a search ${p95(other).toFixed(3)} ms (hook budget 30 ms)`);
      assert.ok(p95(shown) < 30, `shown p95 ${p95(shown)} ms`);
      assert.ok(p95(capped) < 30, `capped p95 ${p95(capped)} ms`);
      assert.ok(p95(other) < 30, `other p95 ${p95(other)} ms`);
    });
    // Whole hook process, a Grep over the cap (the library loads, nothing is written), option on against off. Informational:
    // process start dominates and is noisy, so this prints the medians and asserts nothing.
    const grep = (e) => { const t = process.hrtime.bigint(); pre({ ...s, env: { ...s.env, ...e } }, 'Grep', { pattern: 'saveSettings' }, { session_id: 'cold' }); return Number(process.hrtime.bigint() - t) / 1e6; };
    for (let i = 0; i < 3; i++) grep({}); // use up the cap
    const med = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
    const on = med([1, 2, 3, 4, 5].map(() => grep({}))); const off = med([1, 2, 3, 4, 5].map(() => grep({ CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'off' })));
    console.log(`# whole hook process, Grep over the cap: option on median ${on.toFixed(0)} ms, off ${off.toFixed(0)} ms, delta ${(on - off).toFixed(0)} ms`);
  } finally { s.fx.cleanup(); }
});

test('every process the hook library starts is hidden (windowsHide: true)', async () => {
  const s = setup();
  try {
    await withEnv(s, async () => {
      const marks = spawned.length;
      // No graph: the session start kicks the detached background run (spawn), and status reads the version (spawnSync).
      assert.match(await nudge.codeGraphSessionStart({ session_id: 'hide', cwd: s.repo }), /building/);
      cg.statusInfo(s.repo);
      const mine = spawned.slice(marks);
      assert.ok(mine.some((x) => x.name === 'spawn'), 'the kick used spawn');
      assert.ok(mine.some((x) => x.name === 'spawnSync'), 'statusInfo used spawnSync');
      for (const x of mine) assert.equal(x.windowsHide, true, `${x.name} sets windowsHide`);
    });
    const info = withEnv(s, () => cg.graphInfo(s.repo));
    const deadline = Date.now() + 30 * 1000;
    while (Date.now() < deadline && !(existsSync(join(info.dir, 'state.json')) && !existsSync(join(info.dir, 'lock.json')))) await new Promise((r) => setTimeout(r, 100));
  } finally { s.fx.cleanup(); }
});

test('stats: the follow-up rate is read from the lead and the subagent transcripts', () => {
  const s = setup();
  try {
    const sid = 'sess-stats-1';
    const T = Date.now() - 60 * 1000;
    const iso = (ms) => new Date(ms).toISOString();
    const row = (extra) => JSON.stringify({ ts: iso(T), action: 'nudge', repo: 'k', outcome: 'shown', session: sid, tool: 'Grep', term: 'x', n: 1, ...extra });
    mkdirSync(join(s.fx.stateDir, 'telemetry'), { recursive: true });
    writeFileSync(join(s.fx.stateDir, 'telemetry', 'code-graph.jsonl'), [row({}), row({ agent: 'ag1' }), row({ session: 'sess-gone' })].join('\n') + '\n');
    const proj = join(s.env.CLAUDE_CONFIG_DIR, 'projects', 'p1');
    mkdirSync(join(proj, sid, 'subagents'), { recursive: true });
    const use = (ms, name, input) => JSON.stringify({ timestamp: iso(ms), message: { content: [{ type: 'tool_use', name, input }] } });
    // Lead: the nudged Grep, then a code-graph query two calls later (followed).
    writeFileSync(join(proj, `${sid}.jsonl`), [use(T - 100, 'Grep', { pattern: 'x' }), use(T + 3 * 1000, 'Read', { file_path: 'a.py' }),
      use(T + 6 * 1000, 'Bash', { command: `node "${join(PLUGIN_ROOT, 'scripts', 'code-graph.mjs')}" query "x"` })].join('\n') + '\n');
    // Subagent: the nudged Grep, then eight ordinary calls (a query after the 5th is not a follow-up).
    const subCalls = [use(T - 100, 'Grep', { pattern: 'x' })];
    for (let i = 1; i <= 8; i++) subCalls.push(use(T + i * 1000, 'Read', { file_path: `f${i}.py` }));
    subCalls.push(use(T + 12 * 1000, 'Bash', { command: 'node scripts/code-graph.mjs query "x"' }));
    writeFileSync(join(proj, sid, 'subagents', 'agent-ag1.jsonl'), subCalls.join('\n') + '\n');
    const r = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'code-graph.mjs'), 'stats'], { env: { ...process.env, ...s.env }, cwd: s.repo, encoding: 'utf8', timeout: 30 * 1000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nudges\s+: 3 /);
    assert.match(r.stdout, /follow-up rate\s+: 50\.0% \(1 of 2 nudges/);
    assert.match(r.stdout, /1 more had no transcript/);
  } finally { s.fx.cleanup(); }
});

test('plugin.json declares code_graph_nudge_cap: a number, default 3, labelled as a starting guess', () => {
  const j = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const o = j.userConfig ? j.userConfig.code_graph_nudge_cap : j.options && j.options.code_graph_nudge_cap;
  assert.ok(o, 'option declared');
  assert.equal(o.type, 'number');
  assert.equal(o.default, 3);
  assert.match(o.description, /starting guess, not measured/i);
});

// removed with graphify (L17)
test.skip('a graph over graphify\'s cap: one "too large" session line, no refresh started, one nudge line per agent then silence', () => {
  const s = setup({ GRAPHIFY_MAX_GRAPH_BYTES: '1' });
  try {
    seedGraph(s); // 2 bytes, over a 1-byte cap
    const ss = sessionStart(s);
    const lines = graphLines(ctxOf(ss));
    assert.equal(lines.length, 1, ctxOf(ss));
    assert.match(lines[0], /too large.*add excludes.*Do not query/);
    assert.doesNotMatch(lines[0], /ready/);
    assert.deepEqual(s.calls().filter((c) => c.args[0] !== '--version'), [], 'nothing is rebuilt while the excludes are unchanged');
    assert.ok(telemetry(s).some((r) => r.action === 'session-start' && r.outcome === 'too-large'));

    const first = ctxOf(pre(s, 'Grep', { pattern: 'saveSettings' }));
    assert.match(first, /^\[code-graph\] Graph too large; add excludes/);
    assert.doesNotMatch(first, /code-graph\.mjs" query/, 'never names the query command');
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'loadConfig' })), '', 'said once, then silent');
    assert.equal(ctxOf(pre(s, 'Grep', { pattern: 'other' }, { agent_id: 'sub-1' })).startsWith('[code-graph] Graph too large'), true, 'a subagent gets its own one line');
    assert.equal(telemetry(s).filter((r) => r.action === 'nudge' && r.outcome === 'shown').length, 0, 'no nudge toward the graph');
  } finally { s.fx.cleanup(); }
});

test('a graph over the cap whose excludes option changed: a rebuild starts and the line does not call the graph ready', async () => {
  const s = setup({ GRAPHIFY_MAX_GRAPH_BYTES: '1', CLAUDE_PLUGIN_OPTION_CODE_GRAPH_EXCLUDES: 'gen' });
  try {
    seedGraph(s);
    const lines = graphLines(ctxOf(sessionStart(s)));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /too large to query; a rebuild with the new excludes is running/);
    assert.doesNotMatch(lines[0], /ready/);
    for (let i = 0; i < 60 && !s.calls().some((c) => c.args[0] === 'extract'); i++) await new Promise((r) => setTimeout(r, 250));
    const ex = s.calls().find((c) => c.args[0] === 'extract');
    assert.ok(ex, 'a full build was started');
    assert.deepEqual(ex.args.slice(ex.args.indexOf('--exclude')), ['--exclude', '/gen/']);
  } finally { s.fx.cleanup(); }
});
