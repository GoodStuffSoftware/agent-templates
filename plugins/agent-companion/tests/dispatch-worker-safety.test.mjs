// A hook script that runs in a dispatcher worker thread must not reproduce a V8 bug that kills the whole dispatcher process
// (nodejs/node#67550, docs/adr/0013-hook-dispatcher.md, "Worker entry modules"): a worker aborts the process when it is stopped
// (process.exit, terminate) while the body of an entry module runs, if that entry has no top-level await of its own and imports,
// directly or through other modules, a module that does. No JS guard can catch that abort, so this file is the guard:
//   1. a static scan of every script in hooks/handlers.json (V8's own parse, tests/helpers/tla-graph.cjs): a script with a
//      top-level-await module under it needs top-level await itself, or `isolate: "process"` on every one of its rows;
//   2. fixture handlers with the safe shapes run through the dispatcher in threads mode, and the real session-delta rows too.
//   3. a stuck worker (a sync native call that outlives its row timeout) must not hold the dispatcher open: the reply arrives whole and
//      the process ends right after it (forced exit, code 1); the in-flight marker is written and cleared; a marker left by a dispatcher
//      that was killed becomes an `aborted` row on the next run; no dispatcher entry in hooks.json can turn that exit code into a block;
//      no library module a handler imports has a top-level process.exit.
// The unsafe shape is never run through the dispatcher here, except in one child whose abort is the expected result.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync, cpSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeFixture, childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { isolatesProcess, inflightDir, markStart, sweepAborted, INFLIGHT_STALE_MS } from '../hooks/lib/dispatch-run.mjs';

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
  // Windows reports 0x80000003 as an unsigned 2147483651 here. A POSIX shell reports the abort as exit status 134 (128 + SIGABRT) or
  // 3; spawnSync reports it as status null with the signal: SIGABRT, or SIGTRAP (V8's breakpoint trap, measured on Linux CI).
  const posixSignal = r.status === null && (r.signal === 'SIGABRT' || r.signal === 'SIGTRAP');
  assert.ok([3, 134, 0x80000003, -2147483645].includes(r.status) || posixSignal, `expected the V8 abort (0x80000003, 3, 134, SIGABRT or SIGTRAP), got status ${r.status} signal ${r.signal}`);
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

// ---- 3. a stuck worker, the in-flight marker, the exit scan ------------------------------------------------------------------------
// Runs the dispatcher (no --trace: the real reply and the real exit) and reports when the reply arrived, when it ended and how.
function runDispatcher(registry, payload, { env = {}, timeout = 90000 } = {}) {
  return new Promise((resolve) => {
    const e = childEnv({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'threads', ...env });
    e.AC_DISPATCH_REGISTRY = registry;
    const t0 = Date.now();
    const c = spawn(process.execPath, [DISPATCH, '--event', 'PreToolUse'], { windowsHide: true, env: e, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let lastDataAt = 0;
    c.stdout.on('data', (d) => { lastDataAt = Date.now() - t0; chunks.push(d); });
    c.stderr.resume();
    const killer = setTimeout(() => c.kill(), timeout);
    c.on('close', (status, signal) => {
      clearTimeout(killer);
      resolve({ status, signal, stdout: Buffer.concat(chunks).toString('utf8'), lastDataAt, exitAt: Date.now() - t0 });
    });
    c.stdin.end(JSON.stringify(payload));
  });
}
const timingRowsOf = (stateDir) => {
  try { return readFileSync(join(stateDir, 'telemetry', 'hook-timing.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const markerFiles = (stateDir) => { try { return readdirSync(inflightDir({ AGENT_COMPANION_STATE_DIR: stateDir })).filter((n) => n.endsWith('.json')); } catch { return []; } };
const stateFor = (name) => { const d = join(root, name, 'state'); mkdirSync(d, { recursive: true }); return d; };
const reqPayload = (sid) => ({ ...PAYLOAD, session_id: sid }); // test-* sessions are not written to hook-timing: real-* ones are

const DENY_BIG = "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'r'.repeat(300000) } }));\n";
const STUCK = "import { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { windowsHide: true });\n";

test('a handler stuck in a sync native call past its timeout: the reply arrives whole, the process ends right after it', async () => {
  const state = stateFor('stuck');
  const reg = fixtureRegistry('stuck', { 'stuck.mjs': STUCK, 'deny.mjs': DENY_BIG },
    [frow('a.stuck', 'stuck.mjs', { timeout: 1 }), frow('b.deny', 'deny.mjs', { timeout: 1 })]);
  const r = await runDispatcher(reg, reqPayload('real-dsafe-stuck'), { env: { AGENT_COMPANION_STATE_DIR: state } });
  const reply = JSON.parse(r.stdout); // a cut-off reply would not parse
  assert.equal(reply.hookSpecificOutput.permissionDecision, 'deny', 'the other handler\'s verdict survives');
  assert.equal(reply.hookSpecificOutput.permissionDecisionReason.length, 300000, 'the whole 300 KB reply arrived');
  // The child the stuck handler started runs 20 s: an exit that waits for it is the bug. The nominal gap after the reply is about
  // 0.8 s (a 150 ms check, the timing rows, the rest of a 700 ms grace); the bound has room for a loaded machine.
  assert.ok(r.exitAt - r.lastDataAt < 5000, `the process ended ${r.exitAt - r.lastDataAt} ms after the reply (reply at ${r.lastDataAt} ms)`);
  assert.ok(r.exitAt < 15000, `the process ended at ${r.exitAt} ms: it waited for the stuck thread`);
  assert.notEqual(r.status, 0, 'a forced exit has the kill code, never 0 or 2');
  assert.notEqual(r.status, 2);
  const d = timingRowsOf(state).find((x) => x.hook === 'dispatch');
  assert.ok(d, 'the dispatcher wrote its timing row before it ended');
  assert.equal(d.forced, true, 'the timing row says the run was forced');
  assert.ok(!timingRowsOf(state).some((x) => x.outcome === 'aborted'), 'a forced exit after the reply is not an abort');
});

test('an ordinary run exits 0 on its own: no forced exit, no marker left', async () => {
  const state = stateFor('ordinary');
  const reg = fixtureRegistry('ordinary', { 'where.mjs': WHERE }, [frow('p.where', 'where.mjs')]);
  const r = await runDispatcher(reg, reqPayload('real-dsafe-ordinary'), { env: { AGENT_COMPANION_STATE_DIR: state } });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /"thread"/);
  assert.deepEqual(markerFiles(state), [], 'the marker is cleared');
  const d = timingRowsOf(state).find((x) => x.hook === 'dispatch');
  assert.ok(d && !d.forced, 'not forced');
});

test('the in-flight marker exists while the handlers run and is gone when the reply is printed', async () => {
  const state = stateFor('marker');
  const reg = fixtureRegistry('marker', {
    'mark.mjs': "import { readdirSync, readFileSync } from 'node:fs';\nimport { join } from 'node:path';\n"
      + "const dir = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', 'dispatch-inflight');\nlet seen = [];\n"
      + "try { seen = readdirSync(dir).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))); } catch { /* none */ }\n"
      + "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: JSON.stringify(seen) } }));\n",
  }, [frow('p.mark', 'mark.mjs')]);
  const r = await runDispatcher(reg, reqPayload('real-dsafe-marker'), { env: { AGENT_COMPANION_STATE_DIR: state } });
  assert.equal(r.status, 0);
  const seen = JSON.parse(JSON.parse(r.stdout).hookSpecificOutput.additionalContext);
  assert.equal(seen.length, 1, 'the handler saw exactly one marker: its own dispatcher\'s');
  assert.equal(seen[0].event, 'PreToolUse');
  assert.equal(seen[0].session_id, 'real-dsafe-marker');
  assert.equal(seen[0].call, 'call-1');
  assert.deepEqual(seen[0].handlers, ['p.mark']);
  assert.ok(Number.isInteger(seen[0].pid) && seen[0].pid !== process.pid);
  assert.deepEqual(markerFiles(state), [], 'cleared once the reply was printed');
});

test('a dispatcher that is killed mid-run leaves a marker, and the next run turns it into an aborted row', async () => {
  const state = stateFor('killed');
  const killReg = fixtureRegistry('killed', { 'selfkill.mjs': "process.kill(process.pid, 'SIGKILL');\n" }, [frow('p.selfkill', 'selfkill.mjs')]);
  const k = await runDispatcher(killReg, reqPayload('real-dsafe-killed'), { env: { AGENT_COMPANION_STATE_DIR: state } });
  assert.notEqual(k.status, 0, 'the dispatcher did not end normally');
  assert.equal(markerFiles(state).length, 1, 'the killed run left its marker');
  // A marker younger than 2 s may belong to a process that is still exiting: the sweep leaves it alone.
  await sleep(2300);
  const okReg = fixtureRegistry('killed-next', { 'where.mjs': WHERE }, [frow('p.where', 'where.mjs')]);
  const r = await runDispatcher(okReg, reqPayload('real-dsafe-next'), { env: { AGENT_COMPANION_STATE_DIR: state } });
  assert.equal(r.status, 0);
  assert.deepEqual(markerFiles(state), [], 'the orphan marker was removed');
  const aborted = timingRowsOf(state).filter((x) => x.outcome === 'aborted');
  assert.equal(aborted.length, 1, JSON.stringify(timingRowsOf(state)));
  assert.equal(aborted[0].hook, 'dispatch-aborted');
  assert.equal(aborted[0].via, 'dispatch');
  assert.equal(aborted[0].event, 'PreToolUse');
  assert.equal(aborted[0].session_id, 'real-dsafe-killed');
  assert.equal(aborted[0].call, 'call-1');
  assert.deepEqual(timingRowsOf(state).filter((x) => x.hook === 'dispatch').map((x) => x.session_id), ['real-dsafe-next'], 'the ordinary run still writes its own row');
});

test('a stuck worker and nothing else to say: the reply is an empty JSON object, not an empty reply on a failing exit', async () => {
  const state = stateFor('stuck-alone');
  const reg = fixtureRegistry('stuck-alone', { 'stuck.mjs': STUCK }, [frow('a.stuck', 'stuck.mjs', { timeout: 1 })]);
  const r = await runDispatcher(reg, reqPayload('real-dsafe-stuck-alone'), { env: { AGENT_COMPANION_STATE_DIR: state } });
  assert.deepEqual(JSON.parse(r.stdout), {}, 'an empty reply on exit 1 is a hook error to Claude Code; {} decides nothing');
  assert.ok(r.exitAt < 15000, `the process ended at ${r.exitAt} ms`);
  assert.notEqual(r.status, 0);
});

test('inflightDir resolves the state root the way context.mjs stateRootPath() does', async () => {
  const { stateRootPath } = await import('../hooks/lib/context.mjs');
  const keys = ['AGENT_COMPANION_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'AGENT_COMPANION_HOME_OVERRIDE'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const set of [{}, { AGENT_COMPANION_STATE_DIR: join(root, 'a') }, { CLAUDE_CONFIG_DIR: join(root, 'b') }, { AGENT_COMPANION_HOME_OVERRIDE: join(root, 'c') },
      { CLAUDE_CONFIG_DIR: join(root, 'b'), AGENT_COMPANION_STATE_DIR: join(root, 'a') }]) {
      for (const k of keys) delete process.env[k];
      Object.assign(process.env, set);
      assert.equal(inflightDir(), join(stateRootPath(), 'telemetry', 'dispatch-inflight'), JSON.stringify(set));
    }
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('sweepAborted: a dead pid, a very old marker and a fresh one of a live process', () => {
  const dir = join(root, 'sweep-unit');
  const env = { AGENT_COMPANION_STATE_DIR: dir };
  const base = { event: 'PreToolUse', group: undefined, payload: { session_id: 'real-x', tool_name: 'Bash', tool_use_id: 'c9' }, rows: [{ id: 'h1' }, { id: 'h2' }], mode: 'threads', env };
  const now = Date.now();
  const dead = markStart({ ...base, pid: 2147483000, now: now - 5000 });
  const deadFresh = markStart({ ...base, pid: 2147482000, now: now - 500 }); // may still be being written: left alone
  const liveFresh = markStart({ ...base, now: now - 1000 });
  const liveOld = markStart({ ...base, pid: process.pid, now: now - INFLIGHT_STALE_MS - 1000 }); // a reused pid: stale by age
  const self = markStart({ ...base, pid: 2147481000, now: now - 9000 });
  assert.ok(dead && deadFresh && liveFresh && liveOld && self, 'markers written');
  const rows = sweepAborted({ self, env, nowMs: now });
  assert.equal(rows.length, 2, JSON.stringify(rows));
  for (const x of rows) {
    assert.equal(x.outcome, 'aborted');
    assert.equal(x.hook, 'dispatch-aborted');
    assert.equal(x.event, 'PreToolUse');
    assert.equal(x.handlers, 2);
    assert.equal(x.tool, 'Bash');
  }
  assert.deepEqual(markerFiles(dir).sort(), [deadFresh, liveFresh, self].map((f) => f.split(/[\\/]/).pop()).sort(), 'only the swept markers were removed');
  assert.deepEqual(sweepAborted({ self, env, nowMs: now }), [], 'a second sweep finds nothing new');
});

test('no dispatcher entry in hooks/hooks.json sets onFailure "block" (the forced exit has code 1, which would then block)', () => {
  const cfg = JSON.parse(readFileSync(join(HOOKS, 'hooks.json'), 'utf8'));
  let dispatcherEntries = 0;
  const offenders = [];
  for (const [event, groups] of Object.entries(cfg.hooks)) {
    for (const g of groups) {
      for (const h of g.hooks || []) {
        const isDispatcher = [h.command, ...(h.args || [])].some((s) => typeof s === 'string' && /hooks[\\/]dispatch\.mjs$/.test(s));
        if (!isDispatcher) continue;
        dispatcherEntries += 1;
        if (Object.hasOwn(h, 'onFailure') && h.onFailure !== 'continue') offenders.push(`${event}: onFailure ${JSON.stringify(h.onFailure)}`);
      }
    }
  }
  assert.ok(dispatcherEntries >= 5, `found ${dispatcherEntries} dispatcher entries: the test is not reading hooks.json`);
  assert.deepEqual(offenders, [], 'onFailure "block" turns the dispatcher\'s forced exit (code 1) into a blocked action: docs/adr/0013-hook-dispatcher.md, "A stuck worker"');
});

// A top-level process.exit in a library module a handler imports ends the worker thread while the module graph is still being
// evaluated: the same stop as a terminate (nodejs/node#67550). Today one module has one, behind a guard that is false in a handler.
const EXIT_ALLOWED = {
  'hooks/lib/context.mjs': /^if \(isHookProcess\(\) && isReviewerSession\(\) && REVIEWER_OFF_HOOKS\.includes\(basename\(process\.argv\[1\]\)\.replace\(\/\.mjs\$\/i, ''\)\)\) process\.exit\(0\);$/,
};

test('no library module under a handler has an unguarded top-level process.exit', () => {
  const scanned = scan(HOOKS);
  const hit = new Set(scanned.flatMap((s) => s.exitDeps));
  assert.deepEqual([...hit].filter((f) => !EXIT_ALLOWED[f]), [], 'a library module a handler imports runs process.exit at top level: remove it, or allow it here with the guard that keeps it out of handlers');
  for (const [f, guard] of Object.entries(EXIT_ALLOWED)) {
    assert.ok(hit.has(f), `${f} no longer has a top-level process.exit: drop it from the allow list`);
    const src = readFileSync(join(PLUGIN_ROOT, f), 'utf8');
    const lines = src.split(/\r?\n/).filter((l) => /^(?:(?:if|while)\s*\(.*\)\s*|else\s+)?process\s*\.\s*(?:exit|reallyExit|abort)\s*\(/.test(l));
    assert.deepEqual(lines.filter((l) => !guard.test(l)), [], `${f}: a top-level exit that is not the reviewer-session guard`);
  }
});

test('the exit scan is not vacuous: it names a library with a top-level exit, ignores one inside a function, a comment or the entry', () => {
  const dir = join(root, 'exitscan', 'hooks');
  mkdirSync(join(dir, 'lib'), { recursive: true });
  writeFileSync(join(dir, 'lib', 'bad.mjs'), 'export const a = 1;\nprocess.exit(0);\n');
  writeFileSync(join(dir, 'lib', 'guarded.mjs'), 'export const b = 1;\nif (a && b) process.exit(0);\n');
  writeFileSync(join(dir, 'lib', 'fine.mjs'), "export function done() {\n  process.exit(0);\n}\n// process.exit(1);\nexport const c = 'process.exit(1)';\n");
  writeFileSync(join(dir, 'lib', 'deep.mjs'), "export { x } from './bad.mjs';\n");
  writeFileSync(join(dir, 'h1.mjs'), "import './lib/fine.mjs';\nprocess.exit(0);\n");
  writeFileSync(join(dir, 'h2.mjs'), "import './lib/deep.mjs';\nimport('./lib/guarded.mjs');\n");
  const registry = join(dir, 'handlers.json');
  writeFileSync(registry, JSON.stringify([
    { id: 'h1', event: 'PreToolUse', matcher: '', args: ['h1.mjs'], timeout: 5 }, { id: 'h2', event: 'PreToolUse', matcher: '', args: ['h2.mjs'], timeout: 5 },
  ]));
  const by = Object.fromEntries(scan(dir, registry).map((s) => [s.script, s.exitDeps.sort()]));
  assert.deepEqual(by['h1.mjs'], [], 'the entry\'s own exit, a function body, a comment and a string are not top-level exits of a library');
  assert.deepEqual(by['h2.mjs'], ['hooks/lib/bad.mjs', 'hooks/lib/guarded.mjs'], 'found through a re-export and a dynamic import, guarded or not');
});
