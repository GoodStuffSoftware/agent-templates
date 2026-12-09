// A hook script that runs in a dispatcher worker thread must not reproduce a V8 bug that kills the whole dispatcher process
// (nodejs/node#67550, docs/adr/0013-hook-dispatcher.md, "Worker entry modules"): a worker aborts the process when it is stopped
// (process.exit, terminate) while the body of an entry module runs, if that entry has no top-level await of its own and imports,
// directly or through other modules, a module that does. No JS guard can catch that abort, so this file is the guard:
//   1. a static scan of every script in hooks/handlers.json (V8's own parse, tests/helpers/tla-graph.cjs): a script with a
//      top-level-await module under it needs top-level await itself, or `isolate: "process"` on every one of its rows;
//   2. fixture handlers with the safe shapes run through the dispatcher in threads mode, and the real session-delta rows too.
// The unsafe shape is never run through the dispatcher here, except in one child whose abort is the expected result.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync, cpSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture, childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { isolatesProcess } from '../hooks/lib/dispatch-run.mjs';

const HOOKS = join(PLUGIN_ROOT, 'hooks');
const DISPATCH = join(HOOKS, 'dispatch.mjs');
const SCAN = join(PLUGIN_ROOT, 'tests', 'helpers', 'tla-graph.cjs');

const root = mkdtempSync(join(realTmpdir(), `ac-dsafe-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

function scan(hooksDir, registry) {
  const args = ['--experimental-vm-modules', '--no-warnings', SCAN, hooksDir, ...(registry ? [registry] : [])];
  const r = spawnSync(process.execPath, args, { windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `the scan failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

// The rule. Returns one message per script that would abort the dispatcher in a worker thread.
function violations(scanned) {
  return scanned
    .filter((s) => s.asyncDeps.length > 0 && !s.selfTla && !s.rows.every((r) => r.isolate === 'process'))
    .map((s) => `${s.script} has no top-level await of its own but imports ${s.asyncDeps.join(', ')}, which do: it aborts the hook dispatcher `
      + 'in threads mode. Add a top-level await (`await null;`, with the comment session-delta.mjs has) or `"isolate": "process"` on its handlers.json rows.');
}

// ---- 1. the static gate ----------------------------------------------------------------------------------------------------------
test('every script in hooks/handlers.json is safe to run in a worker thread', () => {
  const scanned = scan(HOOKS);
  assert.ok(scanned.length > 40, `the scan found ${scanned.length} scripts: it is not reading the registry`);
  assert.deepEqual(scanned.filter((s) => s.error).map((s) => `${s.script}: ${s.error}`), [], 'a script V8 could not parse');
  assert.deepEqual(violations(scanned), []);
});

test('the scan is not vacuous: session-delta.mjs is a script with top-level-await modules under it, and it has its own', () => {
  const s = scan(HOOKS).find((x) => x.script === 'session-delta.mjs');
  assert.ok(s, 'session-delta.mjs is in the registry');
  assert.ok(s.asyncDeps.length > 0, 'it reaches a module with top-level await (lib/rules.mjs, lib/knowledge-hook-mode.mjs)');
  assert.equal(s.selfTla, true, 'its own top-level await is what keeps it safe in a worker');
});

test('the rule flags the bare shape and accepts a top-level await or isolate: process (fixture registry)', () => {
  const dir = join(root, 'scan', 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'tla-dep.mjs'), 'export const x = 1;\nawait 0;\n');
  writeFileSync(join(dir, 'middle.mjs'), "import { x } from './tla-dep.mjs';\nexport const y = x;\n"); // no TLA of its own, async below it
  writeFileSync(join(dir, 'bare.mjs'), "import './middle.mjs';\nprocess.exit(0);\n");
  writeFileSync(join(dir, 'with-await.mjs'), "import './middle.mjs';\nawait null;\nprocess.exit(0);\n");
  writeFileSync(join(dir, 'isolated.mjs'), "import './tla-dep.mjs';\nprocess.exit(0);\n");
  writeFileSync(join(dir, 'half-isolated.mjs'), "import './tla-dep.mjs';\nprocess.exit(0);\n");
  writeFileSync(join(dir, 'plain.mjs'), 'process.exit(0);\n');
  const mk = (id, script, extra = {}) => ({ id, event: 'PreToolUse', matcher: '', args: [script], timeout: 5, ...extra });
  const registry = join(dir, 'handlers.json');
  writeFileSync(registry, JSON.stringify([
    mk('a', 'bare.mjs'), mk('b', 'with-await.mjs'), mk('c', 'isolated.mjs', { isolate: 'process' }), mk('d', 'plain.mjs'),
    mk('e', 'half-isolated.mjs', { isolate: 'process' }), mk('f', 'half-isolated.mjs'),
  ]));
  const scanned = scan(dir, registry);
  const v = violations(scanned);
  assert.equal(v.length, 2, v.join('\n'));
  assert.match(v[0], /^bare\.mjs has no top-level await of its own but imports tla-dep\.mjs\b/, 'a module reached through another module is named');
  assert.match(v[1], /^half-isolated\.mjs /, 'one unisolated row is enough to flag the script');
  assert.equal(scanned.find((s) => s.script === 'plain.mjs').asyncDeps.length, 0);
});

test('isolatesProcess reads only isolate: "process"', () => {
  assert.equal(isolatesProcess({ isolate: 'process' }), true);
  for (const r of [{}, { isolate: 'thread' }, { isolate: true }, { isolate: 'Process' }, null, undefined]) assert.equal(isolatesProcess(r), false);
});

// ---- 2. through the dispatcher, in threads mode ----------------------------------------------------------------------------------
function trace(registry, event, payload, { group, env = {} } = {}) {
  const e = childEnv({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'threads', ...env });
  e.AC_DISPATCH_REGISTRY = registry;
  const args = [DISPATCH, '--event', event, '--trace', ...(group ? ['--group', group] : [])];
  const r = spawnSync(process.execPath, args, { windowsHide: true, input: JSON.stringify(payload), encoding: 'utf8', env: e, timeout: 60000 });
  return { status: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '', json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() };
}

// Handlers that say where they run: a worker thread is not the main thread, a child process is.
const WHERE = "import { isMainThread } from 'node:worker_threads';\nprocess.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: isMainThread ? 'process' : 'thread' } }));\n";
function fixtureRegistry(name, files, rows) {
  const dir = join(root, name, 'hooks');
  mkdirSync(dir, { recursive: true });
  for (const [f, src] of Object.entries(files)) writeFileSync(join(dir, f), src);
  const file = join(dir, 'handlers.json');
  writeFileSync(file, JSON.stringify(rows));
  return file;
}
const PAYLOAD = { session_id: 'test-dsafe', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command: 'echo hi' } };
const frow = (id, script, extra = {}) => ({ id, event: 'PreToolUse', matcher: '', args: [script], timeout: 10, ...extra });

test('threads mode: a handler that imports a top-level-await module and exits is safe with its own await, or with isolate: "process"', () => {
  const reg = fixtureRegistry('fixture', {
    'tla-dep.mjs': 'export const x = 1;\nawait 0;\n',
    'with-await.mjs': `import './tla-dep.mjs';\nawait null;\n${WHERE}process.exit(0);\n`,
    'isolated.mjs': `import './tla-dep.mjs';\n${WHERE}process.exit(0);\n`,
  }, [frow('p.with-await', 'with-await.mjs'), frow('p.isolated', 'isolated.mjs', { isolate: 'process' })]);
  const r = trace(reg, 'PreToolUse', PAYLOAD);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.json.exit, 0);
  const by = Object.fromEntries(r.json.results.map((x) => [x.id, x]));
  assert.equal(by['p.with-await'].outcome, 'ok', 'own top-level await: runs in a worker and exits cleanly');
  assert.equal(by['p.isolated'].outcome, 'ok', 'isolate: process');
  assert.match(by['p.with-await'].stdout, /"thread"/, 'the first ran in a worker thread');
  assert.match(by['p.isolated'].stdout, /"process"/, 'the second ran in a child process');
});

test('threads mode: the bare shape aborts the dispatcher (the bug the gate exists for; skipped on a Node that has the V8 fix)', (t) => {
  const reg = fixtureRegistry('bare', {
    'tla-dep.mjs': 'export const x = 1;\nawait 0;\n',
    'bare.mjs': "import './tla-dep.mjs';\nprocess.exit(0);\n",
  }, [frow('p.bare', 'bare.mjs')]);
  const r = trace(reg, 'PreToolUse', PAYLOAD);
  if (r.status === 0 && r.json && r.json.results[0].outcome === 'ok') { t.skip(`this Node (${process.version}) does not abort`); return; }
  // Windows reports 0x80000003 as an unsigned 2147483651 here, others as 3 or 134 (SIGABRT).
  assert.ok([3, 134, 0x80000003, -2147483645].includes(r.status) || r.signal === 'SIGABRT', `expected the V8 abort (0x80000003, 3 or 134), got status ${r.status} signal ${r.signal}`);
});

// The real session-delta rows, run from a temp copy of the plugin (the handlers import ../scripts and read files beside hooks/, so
// the registry must sit in a hooks/ directory with the plugin around it). The real hooks/ directory is never written to: parallel
// runs and a crash cannot leave a stray registry in the repo. Tests, benchmarks and evals are left out of the copy.
let pluginCopy = null;
function copiedPlugin() {
  if (pluginCopy) return pluginCopy;
  const dest = join(root, 'plugin-copy');
  mkdirSync(dest, { recursive: true });
  const skip = new Set(['tests', 'bench', 'evals', 'node_modules']);
  for (const e of readdirSync(PLUGIN_ROOT, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    cpSync(join(PLUGIN_ROOT, e.name), join(dest, e.name), { recursive: true });
  }
  pluginCopy = dest;
  return dest;
}

function realRegistry(ids) {
  const rows = JSON.parse(readFileSync(join(HOOKS, 'handlers.json'), 'utf8')).filter((r) => ids.includes(r.id));
  assert.equal(rows.length, ids.length, 'the rows are in handlers.json');
  const file = join(copiedPlugin(), 'hooks', 'handlers.json');
  writeFileSync(file, JSON.stringify(rows));
  return file;
}

test('threads mode: the real session-delta rows (SessionStart snapshot, UserPromptSubmit diff) exit 0 with outcome ok', () => {
  const fx = makeFixture();
  const sid = `test-dsafe-${process.pid}`;
  const reg = realRegistry(['sessionstart.session-delta.snapshot', 'userpromptsubmit.session-delta.diff']);
  try {
    const env = { AGENT_COMPANION_STATE_DIR: fx.stateDir, AGENT_COMPANION_HOME_OVERRIDE: fx.dir };
    const start = trace(reg, 'SessionStart', { session_id: sid, transcript_path: join(fx.dir, 'x.jsonl'), cwd: fx.dir, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-sonnet-5-5' }, { group: 'start', env });
    assert.equal(start.status, 0, start.stderr + start.stdout.slice(0, 500));
    assert.equal(start.json.exit, 0);
    assert.deepEqual(start.json.results.map((x) => [x.id, x.outcome]), [['sessionstart.session-delta.snapshot', 'ok']]);
    assert.ok(existsSync(join(fx.stateDir, 'state', 'session-delta', `${sid}.json`)), 'the snapshot handler ran to its end');
    const prompt = trace(reg, 'UserPromptSubmit', { session_id: sid, transcript_path: join(fx.dir, 'x.jsonl'), cwd: fx.dir, hook_event_name: 'UserPromptSubmit', prompt: 'fix the failing test in src/a.js' }, { env });
    assert.equal(prompt.status, 0, prompt.stderr + prompt.stdout.slice(0, 500));
    assert.equal(prompt.json.exit, 0);
    assert.deepEqual(prompt.json.results.map((x) => [x.id, x.outcome]), [['userpromptsubmit.session-delta.diff', 'ok']]);
  } finally { fx.cleanup(); }
});
