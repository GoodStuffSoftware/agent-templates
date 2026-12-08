// 0.36.0 keeps the code graph for its trial. A repo not listed in code_index_projects gets the code graph exactly as in 0.35.1;
// a listed repo gets the code index and no code-graph output at either entry point (session start in advisory-b.mjs, before-tool in
// subagent-context.mjs). Uses a fake graphify in a temp home; nothing here runs the real graphify or touches the real ~/.claude.

import { makeFixture, assertNotRealHome, runHook, runScript } from './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const cg = await import('../scripts/code-graph.mjs');
const SHA = 'b'.repeat(40);
const FAKE = "import { appendFileSync } from 'node:fs'; import { dirname, join } from 'node:path'; import { fileURLToPath } from 'node:url';\n"
  + "appendFileSync(join(dirname(fileURLToPath(import.meta.url)), 'calls.log'), JSON.stringify(process.argv.slice(2)) + '\\n');\n"
  + "console.log(process.argv[2] === '--version' ? 'graphify 9.9.9' : '');\n";

function setup(extra = {}) {
  const fx = makeFixture();
  const tools = join(fx.dir, 'tools');
  mkdirSync(tools, { recursive: true });
  const bin = join(tools, 'fake-graphify.mjs');
  writeFileSync(bin, FAKE);
  const repo = join(fx.dir, 'trialapp');
  mkdirSync(join(repo, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), `${SHA}\n`);
  const env = {
    AGENT_COMPANION_HOME_OVERRIDE: fx.dir, AGENT_COMPANION_STATE_DIR: fx.stateDir, HOME: fx.dir, USERPROFILE: fx.dir,
    APPDATA: join(fx.dir, 'roaming'), LOCALAPPDATA: join(fx.dir, 'local'), CLAUDE_CONFIG_DIR: join(fx.dir, '.claude'), RESOURCE_QUEUE: '0',
    CLAUDE_PLUGIN_OPTION_CODE_GRAPH: 'nudge', CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'trialapp', CLAUDE_PLUGIN_OPTION_CODE_GRAPH_BIN: bin,
    ...extra,
  };
  assertNotRealHome(fx.stateDir, 'state dir');
  const s = { fx, repo, env, tools };
  // Seed a built, fresh graph, the way the nudge tests do (in-process reads options from process.env).
  const keys = Object.keys(env).filter((k) => /^CLAUDE_PLUGIN_OPTION_|^APPDATA$|^LOCALAPPDATA$|^AGENT_COMPANION_STATE_DIR$/.test(k));
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = env[k];
  try {
    const p = cg.graphPaths(cg.graphInfo(repo).key);
    mkdirSync(p.out, { recursive: true });
    writeFileSync(p.graph, '{}');
    writeFileSync(p.state, JSON.stringify({ builtAt: Date.now(), builtHead: SHA }));
  } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  return s;
}

const ctxOf = (r) => (r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext) || '';
const startup = (s) => runHook('hooks/advisory-b.mjs', { session_id: 'sess-guard', cwd: s.repo, hook_event_name: 'SessionStart' }, { env: s.env, args: ['--event', 'session-start'] });
const grep = (s) => runHook('hooks/subagent-context.mjs', { session_id: 'sess-guard', cwd: s.repo, hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: 'saveSettings' } }, { env: s.env });
const rowsOf = (s) => { try { return readFileSync(join(s.fx.stateDir, 'telemetry', 'code-graph.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const cgLines = (t) => t.split('\n').filter((l) => l.startsWith('[code-graph]'));

test('a repo not in code_index_projects gets the code graph as in 0.35.1: session-start line, nudge, telemetry rows', () => {
  for (const extra of [{}, { CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'someotherrepo', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true' }]) {
    const s = setup(extra);
    try {
      const ss = ctxOf(startup(s));
      assert.equal(cgLines(ss).length, 1, ss);
      assert.match(ss, /graph of this repo is ready/);
      const g = ctxOf(grep(s));
      assert.match(g, /^\[code-graph\] .*code-graph\.mjs" query "saveSettings"/);
      const acts = rowsOf(s).map((r) => r.action).sort();
      assert.deepEqual(acts, ['nudge', 'session-start']);
    } finally { s.fx.cleanup(); }
  }
});

test('a repo in code_index_projects gets the code index and no code-graph output at either entry point', async () => {
  const s = setup({ CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'trialapp' });
  const keys = Object.keys(s.env).filter((k) => /^CLAUDE_PLUGIN_OPTION_|^AGENT_COMPANION_STATE_DIR$/.test(k));
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    // Session start (advisory-b.mjs) and a Grep (subagent-context.mjs): nothing from the code graph, no rows, graphify never started.
    assert.equal(cgLines(ctxOf(startup(s))).length, 0);
    assert.doesNotMatch(ctxOf(grep(s)), /\[code-graph\]/);
    assert.deepEqual(rowsOf(s), []);
    let calls = ''; try { calls = readFileSync(join(s.tools, 'calls.log'), 'utf8'); } catch { /* never run */ }
    assert.equal(calls, '', 'graphify was not started');
    // The same repo gets the code index: its one-line spawn addition is on.
    for (const k of keys) process.env[k] = s.env[k];
    const { codeIndexBriefAddition } = await import('../hooks/lib/sg-brief.mjs');
    assert.match(codeIndexBriefAddition({ cwd: s.repo, session_id: 'sess-guard' }, { isCanary: true }), /^\n\n\[code-index\] Search code first/);
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    s.fx.cleanup();
  }
});

const ON = { CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'true', CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'trialapp' };

test('a listed repo with a stale graph gets no background refresh either', () => {
  const s = setup(ON);
  try {
    // Make the graph stale: a moved HEAD would start a refresh for an unlisted repo.
    writeFileSync(join(s.repo, '.git', 'refs', 'heads', 'main'), `${'c'.repeat(40)}\n`);
    assert.equal(cgLines(ctxOf(startup(s))).length, 0);
    assert.deepEqual(rowsOf(s), [], 'no session-start row and no background start');
  } finally { s.fx.cleanup(); }
});

test('with code_index off a listed repo keeps the code graph: no repo ends up with neither', () => {
  for (const extra of [{ CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'trialapp' }, { ...ON, CLAUDE_PLUGIN_OPTION_CODE_INDEX: 'false' }]) {
    const s = setup(extra);
    try {
      assert.match(ctxOf(startup(s)), /graph of this repo is ready/);
      assert.match(ctxOf(grep(s)), /^\[code-graph\] /);
      assert.deepEqual(rowsOf(s).map((r) => r.action).sort(), ['nudge', 'session-start']);
    } finally { s.fx.cleanup(); }
  }
});

test('a session in a plain folder: a listed repo below it gets no code graph, an unlisted one does', () => {
  const s = setup({ ...ON, CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'trialapp,otherapp' });
  try {
    const other = join(s.fx.dir, 'otherapp');
    mkdirSync(join(other, '.git'), { recursive: true });
    writeFileSync(join(other, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const ws = runHook('hooks/advisory-b.mjs', { session_id: 'sess-guard', cwd: s.fx.dir, hook_event_name: 'SessionStart' }, { env: s.env, args: ['--event', 'session-start'] });
    const out = ctxOf(ws);
    assert.match(out, /otherapp/, out);
    assert.doesNotMatch(out, /trialapp/, out);
    assert.ok(rowsOf(s).every((r) => !/trialapp/.test(JSON.stringify(r))), 'no row names the listed repo');
    // With the index off, the same folder serves both repos.
    const s2 = setup({ CLAUDE_PLUGIN_OPTION_CODE_INDEX_PROJECTS: 'trialapp', CLAUDE_PLUGIN_OPTION_CODE_GRAPH_PROJECTS: 'trialapp' });
    try {
      assert.match(ctxOf(runHook('hooks/advisory-b.mjs', { session_id: 'sess-guard', cwd: s2.fx.dir, hook_event_name: 'SessionStart' }, { env: s2.env, args: ['--event', 'session-start'] })), /trialapp/);
    } finally { s2.fx.cleanup(); }
  } finally { s.fx.cleanup(); }
});

test('code-graph.mjs stats runs and reads the trial rows', () => {
  const s = setup();
  try {
    startup(s); grep(s); // two rows: session-start and nudge
    const r = runScript('scripts/code-graph.mjs', ['stats', '--since', '7d'], { env: s.env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nudge/i);
  } finally { s.fx.cleanup(); }
});
