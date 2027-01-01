// The hook I/O seam (hooks/lib/hook-io.mjs, re-exported by hooks/lib/context.mjs): a hook script gives the same stdout bytes and the
// same exit code run as its own process (stdin is fd 0) and run as a worker thread of the hook dispatcher (stdin arrives in
// workerData.acDispatch.stdin). Part one drives generated fixture scripts through every I/O path of the seam; part two drives seven
// real hooks on real payloads; part three reads the hook-timing rows the two ways leave.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { makeFixture, childEnv, readJsonl, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { WORKTREE_MARKER } from '../hooks/lib/writer-brief.mjs';
import { readStdinRaw, inDispatchWorker, dispatchInfo, writeAndExit } from '../hooks/lib/context.mjs';

// These cases are written against a 300 line cap; the shipped default is covered in shipped-defaults.test.mjs.
process.env.CLAUDE_PLUGIN_OPTION_READ_CAP_LINES = '300';

// ---- the two ways to run a hook script on the same input -------------------------------------------------------------------------

// Standalone: its own process, stdin piped, exactly as Claude Code starts a hook.
function runStandalone(script, { args = [], stdin = '', env = {}, cwd = process.cwd() } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { windowsHide: true, input: stdin, encoding: 'utf8', cwd, env: childEnv(env), timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Dispatched: a worker thread of this process with the stdin text handed over, as the dispatcher starts a handler.
function runWorker(script, { args = [], stdin = '', env = {}, handlerId = 'h1', event = 'PreToolUse', timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(script, { argv: args, workerData: { acDispatch: { stdin, handlerId, event } }, stdout: true, stderr: true, env: childEnv(env) });
    const out = []; const err = [];
    w.stdout.on('data', (c) => out.push(c));
    w.stderr.on('data', (c) => err.push(c));
    const timer = setTimeout(() => { w.terminate(); reject(new Error(`worker ${script} did not end`)); }, timeoutMs);
    w.on('error', (e) => { err.push(Buffer.from(String(e && e.stack || e))); });
    w.on('exit', (code) => {
      clearTimeout(timer);
      // The stdout stream has delivered everything written before exit by now; give the last 'data' events a turn.
      setImmediate(() => resolve({ status: code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    });
  });
}

// ---- part one: fixture scripts through every path of the seam --------------------------------------------------------------------

const CTX = pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'context.mjs')).href;
const dir = mkdtempSync(join(realTmpdir(), `ac-seam-${process.pid}-`));
const hooksDir = join(dir, 'hooks'); // the timing listener arms only for a script directly under a hooks/ directory
mkdirSync(hooksDir, { recursive: true });
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });

const FIXTURES = {
  'seam-echo': `import { readStdin, writeAndExit } from '${CTX}';\nconst p = readStdin();\nwriteAndExit(JSON.stringify({ got: p, argv: process.argv.slice(2) }));\n`,
  'seam-raw': `import { readStdinRaw, writeAndExit } from '${CTX}';\nwriteAndExit(JSON.stringify(readStdinRaw()));\n`,
  'seam-deny': `import { readStdin, deny } from '${CTX}';\nreadStdin();\ndeny('not here');\n`,
  'seam-pass': `import { readStdin, passthrough } from '${CTX}';\nreadStdin();\npassthrough();\n`,
  'seam-direct': `import { readStdin } from '${CTX}';\nconst p = readStdin();\nprocess.stdout.write(JSON.stringify({ direct: true, keys: Object.keys(p) }));\nprocess.exit(0);\n`,
  'seam-big': `import { readStdin, writeAndExit } from '${CTX}';\nreadStdin();\nwriteAndExit('{"pad":"' + 'x'.repeat(200 * 1024) + '"}');\n`,
  'seam-exit3': `import { readStdin } from '${CTX}';\nreadStdin();\nprocess.stdout.write('before');\nprocess.exit(3);\n`,
  'seam-stderr': `import { readStdin } from '${CTX}';\nreadStdin();\nprocess.stderr.write('warn line');\nprocess.exit(0);\n`,
  'seam-where': `import { readStdin, writeAndExit, inDispatchWorker, dispatchInfo } from '${CTX}';\nreadStdin();\nwriteAndExit(JSON.stringify({ worker: inDispatchWorker(), info: dispatchInfo() && { handlerId: dispatchInfo().handlerId, event: dispatchInfo().event } }));\n`,
};
const script = (name) => join(hooksDir, `${name}.mjs`);
for (const [name, src] of Object.entries(FIXTURES)) writeFileSync(script(name), src);

const PAYLOAD = JSON.stringify({ session_id: 'sess-seam', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call-seam', tool_input: { command: 'echo "ü ✓"' } });
const INPUTS = {
  'plain JSON': PAYLOAD,
  'JSON with a BOM': '﻿' + PAYLOAD,
  'JSON with a trailing newline': PAYLOAD + '\n',
  'empty input': '',
  'whitespace only': '  \n',
  'not JSON': 'this is not json',
};

async function same(name, input, args = []) {
  const fx = makeFixture();
  try {
    const a = runStandalone(script(name), { stdin: input, args });
    const b = await runWorker(script(name), { stdin: input, args });
    assert.equal(b.stdout, a.stdout, `${name}: stdout`);
    assert.equal(b.status, a.status, `${name}: exit code`);
    assert.equal(b.stderr, a.stderr, `${name}: stderr`);
    return a;
  } finally { fx.cleanup(); }
}

for (const name of ['seam-echo', 'seam-raw', 'seam-deny', 'seam-pass', 'seam-direct']) {
  for (const [label, input] of Object.entries(INPUTS)) {
    test(`${name}: ${label}, same stdout and exit code standalone and in a worker`, async () => { await same(name, input); });
  }
}

test('seam-echo: argv reaches the script the same way (--event x)', async () => {
  const a = await same('seam-echo', PAYLOAD, ['--event', 'pre']);
  assert.deepEqual(JSON.parse(a.stdout).argv, ['--event', 'pre']);
});

test('writeAndExit: a 200 KB reply arrives whole and equal', async () => {
  const a = await same('seam-big', PAYLOAD);
  assert.equal(a.stdout.length, 200 * 1024 + '{"pad":""}'.length);
  assert.equal(JSON.parse(a.stdout).pad.length, 200 * 1024);
});

test('exit code and stderr pass through unchanged', async () => {
  const a = await same('seam-exit3', PAYLOAD);
  assert.equal(a.status, 3);
  assert.equal(a.stdout, 'before');
  const b = await same('seam-stderr', PAYLOAD);
  assert.equal(b.stderr, 'warn line');
});

test('deny() prints the PreToolUse deny JSON in both places', async () => {
  const a = await same('seam-deny', PAYLOAD);
  assert.equal(JSON.parse(a.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(JSON.parse(a.stdout).hookSpecificOutput.permissionDecisionReason, 'not here');
});

test('readStdinRaw is the text as sent: a BOM and whitespace are the caller\'s to strip', async () => {
  const a = await same('seam-raw', '﻿' + PAYLOAD + '\n');
  assert.equal(JSON.parse(a.stdout), '﻿' + PAYLOAD + '\n');
});

test('a handler tells where it runs: inDispatchWorker() and dispatchInfo()', async () => {
  const fx = makeFixture();
  try {
    const a = runStandalone(script('seam-where'), { stdin: PAYLOAD });
    assert.deepEqual(JSON.parse(a.stdout), { worker: false, info: null });
    const b = await runWorker(script('seam-where'), { stdin: PAYLOAD, handlerId: 'bash-tail', event: 'PreToolUse' });
    assert.deepEqual(JSON.parse(b.stdout), { worker: true, info: { handlerId: 'bash-tail', event: 'PreToolUse' } });
  } finally { fx.cleanup(); }
});

test('imported into a test (main thread, no worker): not a dispatch worker, writeAndExit is the real one', () => {
  assert.equal(inDispatchWorker(), false);
  assert.equal(dispatchInfo(), null);
  assert.equal(typeof readStdinRaw, 'function');
  assert.equal(typeof writeAndExit, 'function');
});

// ---- part two: the seven real hooks on real payloads -----------------------------------------------------------------------------

// Each side gets a fixture of its own (same layout, different temp dir; the dir is masked in what the hook printed), so a hook that
// keeps state sees the same history in both runs.
const mask = (s, fx) => {
  let t = s;
  for (const v of [fx.dir, fx.dir.replace(/\\/g, '/'), fx.dir.replace(/\\/g, '\\\\')]) t = t.split(v).join('<DIR>');
  // run ids and stamps that differ from one run to the next
  return t.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<ISO>').replace(/\b1[67]\d{11}\b/g, '<MS>').replace(/\b[a-z0-9]{7,9}-[0-9a-f]{6}\b/g, '<RUNID>');
};

async function both({ hook, args = [], setup = () => ({}), payload, env = {}, expect }) {
  const result = {};
  for (const mode of ['standalone', 'worker']) {
    const fx = makeFixture();
    try {
      const ctx = setup(fx) || {};
      const e = typeof env === 'function' ? env(fx, ctx) : env;
      const stdin = JSON.stringify(payload(fx, ctx));
      const opts = { args, stdin, env: e, cwd: fx.dir };
      const r = mode === 'standalone' ? runStandalone(join(PLUGIN_ROOT, hook), opts) : await runWorker(join(PLUGIN_ROOT, hook), { ...opts, handlerId: hook });
      result[mode] = { status: r.status, stdout: mask(r.stdout, fx), stderr: mask(r.stderr, fx) };
    } finally { fx.cleanup(); }
  }
  assert.equal(result.worker.status, result.standalone.status, `${hook}: exit code`);
  assert.equal(result.worker.stdout, result.standalone.stdout, `${hook}: stdout`);
  assert.equal(result.worker.stderr, result.standalone.stderr, `${hook}: stderr`);
  if (expect) expect(result.standalone.stdout.trim() ? JSON.parse(result.standalone.stdout) : null, result.standalone);
  return result.standalone;
}

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

test('read-cap: a subagent Read of a 1000-line file is capped (updatedInput + additionalContext), same in both', async () => {
  await both({
    hook: 'hooks/read-cap.mjs',
    setup: (fx) => { writeFileSync(join(fx.dir, 'big.txt'), lines(1000)); },
    payload: (fx) => ({ session_id: 'sess-cap', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'big.txt' }, agent_id: 'agent-cap-1', agent_type: 'general-purpose' }),
    expect: (j) => { assert.deepEqual(j.hookSpecificOutput.updatedInput, { file_path: 'big.txt', limit: 300 }); },
  });
});

test('bash-read: a subagent cat of a 1000-line file is denied (read_cap), same in both', async () => {
  await both({
    hook: 'hooks/bash-read.mjs',
    setup: (fx) => { writeFileSync(join(fx.dir, 'big.txt'), lines(1000)); },
    payload: (fx) => ({ session_id: 'sess-br', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat big.txt' }, agent_id: 'agent-br-1', agent_type: 'x' }),
    expect: (j) => { assert.equal(j.hookSpecificOutput.permissionDecision, 'deny'); },
  });
});

test('bash-read: the main thread (no agent_id) passes with no output, same in both', async () => {
  const r = await both({
    hook: 'hooks/bash-read.mjs',
    payload: (fx) => ({ session_id: 'sess-br', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cat big.txt' } }),
  });
  assert.equal(r.stdout, '');
});

test('hold-message post: a release-watch clear adds the local-message instruction, same in both', async () => {
  const L_A = 'local_aaaa1111-0000-4000-8000-000000000001';
  await both({
    hook: 'hooks/hold-message.mjs',
    args: ['--event', 'post'],
    setup: (fx) => { const tp = join(fx.dir, 't.jsonl'); writeFileSync(tp, 'x\n'); return { tp }; },
    payload: (fx, { tp }) => ({ hook_event_name: 'PostToolUse', session_id: 'lead-self', transcript_path: tp, tool_name: 'Bash', tool_input: { command: 'node /p/scripts/release-watch.mjs clear --by operator' }, tool_response: { stdout: `cleared (flag true, hold true)\nheld sessions: 1 lead, 0 subagent\nSend each of these sessions a local message now: ${L_A}\n` } }),
    expect: (j) => { assert.match(j.hookSpecificOutput.additionalContext, new RegExp(`local message now: ${L_A}`)); },
  });
});

test('hold-message pre with no hold file: reads its input, prints nothing, same in both', async () => {
  const r = await both({
    hook: 'hooks/hold-message.mjs',
    args: ['--event', 'pre'],
    payload: (fx) => ({ hook_event_name: 'PreToolUse', session_id: 'lead-self', cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'git push origin release/1.0.0' } }),
  });
  assert.equal(r.stdout, '');
});

function mainRepo(fx) {
  const d = join(fx.dir, 'repo');
  mkdirSync(d, { recursive: true });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: d, windowsHide: true, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(d, 'tracked.txt'), 'a\n');
  git('add', 'tracked.txt');
  git('commit', '-q', '-m', 'init');
  const proj = join(fx.dir, 'projects', 'p');
  const sub = join(proj, 'lead-mcg-1', 'subagents');
  mkdirSync(sub, { recursive: true });
  const brief = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `do it\n\n${WORKTREE_MARKER} Commands already run in your worktree.` }] } });
  writeFileSync(join(sub, 'agent-a1.jsonl'), brief + '\n');
  return { main: d, tp: join(proj, 'lead-mcg-1.jsonl') };
}

test('main-checkout-guard: a worktree-isolated subagent editing a tracked file in the main checkout is denied, same in both', async () => {
  await both({
    hook: 'hooks/main-checkout-guard.mjs',
    setup: mainRepo,
    payload: (fx, { main, tp }) => ({ session_id: 'lead-mcg-1', agent_id: 'a1', agent_type: 'x', transcript_path: tp, cwd: main, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(main, 'tracked.txt'), old_string: 'a', new_string: 'b' } }),
    expect: (j) => { assert.equal(j.hookSpecificOutput.permissionDecision, 'deny'); },
  });
});

test('main-checkout-guard: a read passes with no output (quickPass path), same in both', async () => {
  const r = await both({
    hook: 'hooks/main-checkout-guard.mjs',
    payload: (fx) => ({ session_id: 'lead-mcg-1', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(fx.dir, 'x.txt') } }),
  });
  assert.equal(r.stdout, '');
});

test('bash-tail: a known test runner is rewritten (updatedInput, no decision), same in both', async () => {
  await both({
    hook: 'hooks/bash-tail.mjs',
    env: (fx) => ({ AGENT_COMPANION_BASH_TAIL_DIR: join(fx.dir, 'tail-out') }),
    payload: (fx) => ({ hook_event_name: 'PreToolUse', session_id: 'sess-btail', cwd: fx.dir, tool_name: 'Bash', tool_input: { command: 'cd app && npm test', description: 'run tests', timeout: 90000 }, permission_mode: 'bypassPermissions' }),
    expect: (j) => { assert.ok(j.hookSpecificOutput.updatedInput.command.includes('npm test')); assert.equal(j.hookSpecificOutput.permissionDecision, undefined); },
  });
});

test('spawn-guard: a ladder rung spawned with no TYPE line is denied, same in both', async () => {
  await both({
    hook: 'hooks/spawn-guard.mjs',
    env: { CLAUDE_PLUGIN_OPTION_TYPE_LINE_REQUIRED: 'deny' },
    payload: (fx) => ({
      session_id: 'sess-sg', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'call-2', agent_type: 'main',
      tool_input: { subagent_type: 'agent-companion:ac-sonnet-medium', run_in_background: true, name: 'w', isolation: 'worktree', prompt: 'ROLE: writer\ndo the thing' },
    }),
    expect: (j) => { assert.equal(j.hookSpecificOutput.permissionDecision, 'deny'); },
  });
});

test('advisory-b: F10 warns once about a message to another session while own subagents run, same in both', async () => {
  const SID = 'lead-sess-1';
  await both({
    hook: 'hooks/advisory-b.mjs',
    args: ['--event', 'send'],
    setup: (fx) => {
      const proj = join(fx.dir, '.claude', 'projects', 'slug');
      const transcript = join(proj, `${SID}.jsonl`);
      const subDir = join(proj, SID, 'subagents');
      mkdirSync(subDir, { recursive: true });
      writeFileSync(transcript, '{}\n');
      writeFileSync(join(subDir, 'agent-a1.meta.json'), JSON.stringify({ name: 'worker-one', agentType: 'general-purpose' }));
      // a running subagent: a start through the hook itself, standalone, in this fixture
      const r = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'hooks', 'advisory-b.mjs'), '--event', 'worker-start'], {
        windowsHide: true, encoding: 'utf8', cwd: fx.dir, env: childEnv({}),
        input: JSON.stringify({ session_id: SID, agent_id: 'a1', agent_type: 'general-purpose' }),
      });
      assert.equal(r.status, 0);
      return { transcript };
    },
    payload: (fx, { transcript }) => ({ session_id: SID, transcript_path: transcript, tool_name: 'SendMessage', tool_input: { to: 'peer-session' } }),
    expect: (j) => { assert.match(j.hookSpecificOutput.additionalContext, /another session \("peer-session"\)/); },
  });
});

// ---- part three: the hook-timing row --------------------------------------------------------------------------------------------

const rowsIn = (fx) => {
  const f = join(fx.stateDir, 'telemetry', 'hook-timing.jsonl');
  return existsSync(f) ? readJsonl(f) : [];
};

test('hook-timing: a standalone row has no dispatch fields; a worker row adds via, handler, out, outcome, chars and thread cpu', async () => {
  const a = makeFixture();
  let standalone;
  try {
    runStandalone(script('seam-direct'), { stdin: PAYLOAD });
    standalone = rowsIn(a);
  } finally { a.cleanup(); }
  assert.equal(standalone.length, 1);
  for (const k of ['via', 'handler', 'out', 'outcome', 'chars']) assert.equal(k in standalone[0], false, `standalone row has no ${k}`);
  assert.equal(standalone[0].hook, 'seam-direct');
  assert.equal(standalone[0].event, 'PreToolUse');

  const b = makeFixture();
  try {
    await runWorker(script('seam-direct'), { stdin: PAYLOAD, handlerId: 'seam-direct#1', event: 'PreToolUse' });
    const rows = rowsIn(b);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const row = rows[0];
    assert.equal(row.hook, 'seam-direct', 'same hook name as standalone');
    assert.equal(row.event, 'PreToolUse');
    assert.equal(row.tool, 'Bash');
    assert.equal(row.call, 'call-seam');
    assert.equal(row.session_id, 'sess-seam');
    assert.equal(row.via, 'dispatch');
    assert.equal(row.handler, 'seam-direct#1');
    assert.equal(row.out, true);
    assert.equal(row.outcome, 'ok');
    assert.equal(row.chars, JSON.stringify({ direct: true, keys: Object.keys(JSON.parse(PAYLOAD)) }).length);
    assert.ok(row.cpu_ms >= 0 && Number.isFinite(row.cpu_ms), `cpu_ms ${row.cpu_ms}`);
    // the worker's own span, not the test process's age (performance.now() in a worker counts from the process start)
    assert.ok(row.wall_ms > 0 && row.wall_ms < 5000, `wall_ms ${row.wall_ms}`);
    assert.ok(Number.isInteger(row.t0) && row.t1 >= row.t0);
    assert.ok(row.t0 > Date.now() - 60000 && row.t1 <= Date.now() + 1000, 'the worker start time, in epoch ms');
  } finally { b.cleanup(); }
});

test('hook-timing: writeAndExit counts its chars; a silent handler says out false; a non-zero exit is outcome exit:<n>', async () => {
  const fx = makeFixture();
  try {
    await runWorker(script('seam-echo'), { stdin: PAYLOAD, handlerId: 'echo' });
    await runWorker(script('seam-pass'), { stdin: PAYLOAD, handlerId: 'pass' });
    await runWorker(script('seam-exit3'), { stdin: PAYLOAD, handlerId: 'three' });
    const by = Object.fromEntries(rowsIn(fx).map((r) => [r.handler, r]));
    assert.equal(by.echo.out, true);
    assert.equal(by.echo.chars, JSON.stringify({ got: JSON.parse(PAYLOAD), argv: [] }).length);
    assert.equal(by.pass.out, false);
    assert.equal(by.pass.chars, 0);
    assert.equal(by.pass.outcome, 'ok');
    assert.equal(by.three.outcome, 'exit:3');
    assert.equal(by.three.chars, 'before'.length);
  } finally { fx.cleanup(); }
});

test('hook-timing: a worker with an empty stdin takes the event from the dispatcher\'s hand-over', async () => {
  const fx = makeFixture();
  try {
    await runWorker(script('seam-pass'), { stdin: '', handlerId: 'p', event: 'SessionStart' });
    const [row] = rowsIn(fx);
    assert.equal(row.event, 'SessionStart');
    assert.equal(row.session_id, '');
  } finally { fx.cleanup(); }
});

test('hook-timing: option off writes no row in a worker either', async () => {
  const fx = makeFixture();
  try {
    await runWorker(script('seam-direct'), { stdin: PAYLOAD, env: { CLAUDE_PLUGIN_OPTION_HOOK_TIMING_TELEMETRY: 'false' } });
    assert.equal(rowsIn(fx).length, 0);
  } finally { fx.cleanup(); }
});
