// The hook dispatcher's runner and entry point (hooks/lib/dispatch-run.mjs, hooks/dispatch.mjs): handlers in worker threads (or child
// processes), per-handler timeouts, the isolation of one handler's failure from the others, the reviewer skip, the self-deadline,
// the `hook_dispatch_mode` option, the dispatcher's timing rows, the fail-open entry point, and the real hooks/handlers.json.
// Handlers here are fixture scripts in a temp hooks/ directory; the real hooks are not started (tests/dispatch-seam.test.mjs
// covers real hooks in workers, tests/dispatch-handlers.test.mjs the registry against hooks.json).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeFixture, childEnv, readJsonl, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import {
  dispatch, runHandlers, planHandlers, loadRegistry, dispatchMode, timingRows, childNodeArgs, isolatesProcess, MAX_OUT_BYTES, REVIEWER_OFF_HOOKS as RUN_REVIEWER_OFF,
} from '../hooks/lib/dispatch-run.mjs';
import { REVIEWER_OFF_HOOKS as CTX_REVIEWER_OFF } from '../hooks/lib/context.mjs';

const HOOK_IO = pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'hook-io.mjs')).href;
const CTX = pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'context.mjs')).href;
const LOCK = pathToFileURL(join(PLUGIN_ROOT, 'hooks', 'lib', 'file-lock.mjs')).href;
const DISPATCH = join(PLUGIN_ROOT, 'hooks', 'dispatch.mjs');

// ---- fixture handlers ------------------------------------------------------------------------------------------------------------
const ctxJson = (text) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });
const FIXTURES = {
  'ok-a': `process.stdout.write(${JSON.stringify(ctxJson('A'))});\nprocess.exit(0);\n`,
  'ok-b': `process.stdout.write(${JSON.stringify(ctxJson('B'))});\nprocess.exit(0);\n`,
  'silent': 'process.exit(0);\n',
  'throws': "throw new Error('boom');\n",
  'throws-late': "await new Promise((r) => setTimeout(r, 30));\nthrow new Error('late boom');\n",
  'hangs': 'setInterval(() => {}, 1000);\n',
  'hangs-sync': 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);\n',
  'exit1': "process.stdout.write('ignored');\nprocess.exit(1);\n",
  'exit2': "process.stderr.write('blocked by fixture');\nprocess.exit(2);\n",
  'big': "process.stdout.write('x'.repeat(3 * 1024 * 1024 + 1024));\nprocess.exit(0);\n",
  'big-ok': `process.stdout.write('{"pad":"' + 'y'.repeat(2 * 1024 * 1024) + '"}');\nprocess.exit(0);\n`,
  'timer-leak': `process.stdout.write(${JSON.stringify(ctxJson('LEAK'))});\nsetInterval(() => {}, 1000);\n`,
  'execargv': "process.stdout.write(JSON.stringify(process.execArgv));\nprocess.exit(0);\n",
  'exit-quiet':'process.exit(0);\n',
  'echo': `import { readStdinRaw } from '${HOOK_IO}';\nprocess.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: JSON.stringify({ raw: readStdinRaw(), argv: process.argv.slice(2) }) } }));\nprocess.exit(0);\n`,
  'owner': `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'rewritten' } } }));\nprocess.exit(0);\n`,
  'denier': `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'fixture deny' } }));\nprocess.exit(0);\n`,
  // hooks that load the real context.mjs, so they write their own hook-timing row
  'ctx-ok': `import { readStdin, writeAndExit } from '${CTX}';\nreadStdin();\nwriteAndExit(${JSON.stringify(ctxJson('CTX'))});\n`,
  'ctx-throws': `import { readStdin } from '${CTX}';\nreadStdin();\nthrow new Error('ctx boom');\n`,
  'ctx-hangs': `import { readStdin } from '${CTX}';\nreadStdin();\nsetInterval(() => {}, 1000);\n`,
  // two of these share one state file through the lock helper: the counter must end at 2 x N
  'locker': `import { readFileSync, writeFileSync, existsSync } from 'node:fs';\nimport { withFileLock } from '${LOCK}';\nconst [file, label] = process.argv.slice(2);\nfor (let i = 0; i < 25; i += 1) {\n  withFileLock(file + '.lock', () => {\n    const n = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;\n    writeFileSync(file, String(n + 1));\n  }, { waitMs: 10000 });\n}\nprocess.exit(0);\n`,
  // the reviewer skip is by script name: this one is named like a lead-only hook
  'spawn-guard': `process.stdout.write(${JSON.stringify(ctxJson('LEAD'))});\nprocess.exit(0);\n`,
};

const root = mkdtempSync(join(realTmpdir(), `ac-dsprun-${process.pid}-`));
const hooksDir = join(root, 'hooks'); // timing listener and dispatcher registry directory: the parent must be named hooks/
mkdirSync(hooksDir, { recursive: true });
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
for (const [name, src] of Object.entries(FIXTURES)) writeFileSync(join(hooksDir, `${name}.mjs`), src);

let rowSeq = 0;
function row(name, over = {}) {
  rowSeq += 1;
  return { id: `${over.event || 'PreToolUse'}.${name}.${rowSeq}`, event: 'PreToolUse', matcher: '', args: [`${name}.mjs`], timeout: 5, ...over };
}
const PAYLOAD = { session_id: 'sess-dsprun', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command: 'echo hi' } };
const stdinOf = (p = PAYLOAD) => JSON.stringify(p);
const byId = (res) => Object.fromEntries(res.results.map((r) => [r.id, r]));

async function run(rows, opts = {}) {
  return runHandlers({ rows, stdin: stdinOf(), event: 'PreToolUse', hooksDir, ...opts });
}

// ---- the isolation cases ---------------------------------------------------------------------------------------------------------
// Each bad handler runs beside a good one; the good one's result is whole, the bad one's carries its own outcome.
for (const mode of ['threads', 'processes']) {
  const MS = mode === 'processes' ? 1500 : 500; // a child process starts slower than a worker
  const T = MS / 1000;

  test(`[${mode}] a handler that throws affects only its own result`, async () => {
    const good = row('ok-a'); const bad = row('throws', { timeout: 5 });
    const r = byId(await run([good, bad, row('ok-b')], { mode }));
    assert.equal(r[good.id].outcome, 'ok');
    assert.equal(r[good.id].stdout, ctxJson('A'));
    assert.equal(r[bad.id].crashed, mode === 'threads', 'a worker that throws is a crash; a child process that throws is a plain exit 1');
    assert.equal(r[bad.id].outcome, mode === 'threads' ? 'crash' : 'exit:1');
    assert.equal(r[bad.id].exit, 1);
    assert.equal(r[bad.id].stdout, '');
    assert.match(r[bad.id].stderr, /boom/);
    assert.equal(Object.values(r).filter((x) => x.outcome === 'ok').length, 2);
  });

  test(`[${mode}] a handler that hangs is cut at its own timeout; the others finish early`, async () => {
    const good = row('ok-a'); const hung = row('hangs', { timeout: T });
    const t0 = Date.now();
    const res = await run([good, hung], { mode });
    const wall = Date.now() - t0;
    const r = byId(res);
    assert.equal(r[hung.id].timedOut, true);
    assert.equal(r[hung.id].outcome, 'timeout');
    assert.ok(r[hung.id].ms >= MS - 20 && r[hung.id].ms < MS + 1500, `hung handler ms ${r[hung.id].ms}`);
    assert.equal(r[good.id].outcome, 'ok');
    assert.ok(r[good.id].ms < r[hung.id].ms, 'the good handler did not wait for the hung one');
    assert.equal(res.deadlineHit, false, 'the per-handler timeout fired before the self-deadline');
    assert.ok(wall < MS + 2000, `whole run ${wall} ms`);
  });

  test(`[${mode}] a handler per own timeout: a short one is cut while a long-timeout sibling keeps running`, async () => {
    const short = row('hangs', { timeout: T }); const long = row('ok-b', { timeout: 30 });
    const r = byId(await run([short, long], { mode }));
    assert.equal(r[short.id].outcome, 'timeout');
    assert.equal(r[long.id].outcome, 'ok');
  });

  test(`[${mode}] a handler that exits 1 is its own non-zero result; one that exits 2 blocks and the others' output still prints`, async () => {
    const e1 = row('exit1'); const e2 = row('exit2'); const good = row('ok-a');
    const res = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: [e1, e2, good], hooksDir, mode });
    const r = byId(res);
    assert.equal(r[e1.id].outcome, 'exit:1');
    assert.equal(r[e1.id].exit, 1);
    assert.equal(r[e2.id].outcome, 'exit:2');
    assert.equal(r[good.id].outcome, 'ok');
    assert.equal(res.exit, 2, 'the dispatcher exits 2');
    assert.match(res.stderr, /blocked by fixture/);
    assert.equal(res.stdout, ctxJson('A'), 'the other handler output is still printed (leg 3 departure 1)');
  });

  test(`[${mode}] a handler that writes more than 3 MB is ended; only its own result is a crash`, async () => {
    const big = row('big'); const good = row('ok-a');
    const r = byId(await run([big, good], { mode }));
    assert.equal(r[big.id].crashed, true);
    assert.equal(r[big.id].reason, 'output-cap');
    assert.equal(r[big.id].outcome, 'crash');
    assert.equal(r[big.id].stdout, '');
    assert.equal(r[good.id].stdout, ctxJson('A'));
  });

  test(`[${mode}] a 2 MB reply under the cap arrives whole`, async () => {
    const ok = row('big-ok');
    const r = byId(await run([ok], { mode }));
    assert.equal(r[ok.id].outcome, 'ok');
    assert.equal(r[ok.id].stdout.length, 2 * 1024 * 1024 + '{"pad":""}'.length);
    assert.ok(r[ok.id].stdout.endsWith('y"}'));
  });

  test(`[${mode}] a handler that calls process.exit before it prints ends only itself`, async () => {
    const q = row('exit-quiet'); const good = row('ok-a');
    const r = byId(await run([q, good], { mode }));
    assert.equal(r[q.id].outcome, 'ok');
    assert.equal(r[q.id].stdout, '');
    assert.equal(r[good.id].stdout, ctxJson('A'));
  });

  test(`[${mode}] a handler that prints and then leaves a timer running counts as timed out, like a hook Claude Code kills`, async () => {
    const leak = row('timer-leak', { timeout: T }); const good = row('ok-a');
    const res = await run([leak, good], { mode });
    const r = byId(res);
    assert.equal(r[leak.id].timedOut, true);
    assert.equal(r[leak.id].stdout, '', 'a timed-out handler has no output');
    assert.equal(r[good.id].outcome, 'ok');
  });

  test(`[${mode}] a handler that blocks its whole thread is still cut at its timeout`, async () => {
    const hung = row('hangs-sync', { timeout: T }); const good = row('ok-a');
    const t0 = Date.now();
    const r = byId(await run([hung, good], { mode }));
    assert.equal(r[hung.id].outcome, 'timeout');
    assert.equal(r[good.id].outcome, 'ok');
    assert.ok(Date.now() - t0 < MS + 3000);
  });
}

test('the same input and argv reach a handler in a worker as in a child process', async () => {
  const echo = row('echo', { args: ['echo.mjs', '--event', 'pre', 'x y'] });
  const stdin = '﻿' + stdinOf();
  const a = byId(await runHandlers({ rows: [echo], stdin, event: 'PreToolUse', hooksDir, mode: 'threads' }));
  const b = byId(await runHandlers({ rows: [echo], stdin, event: 'PreToolUse', hooksDir, mode: 'processes' }));
  assert.equal(a[echo.id].stdout, b[echo.id].stdout);
  const got = JSON.parse(JSON.parse(a[echo.id].stdout).hookSpecificOutput.additionalContext);
  assert.equal(got.raw, stdin, 'raw text, BOM kept');
  assert.deepEqual(got.argv, ['--event', 'pre', 'x y']);
});

test('the dispatcher self-deadline answers with what it has, handlers it had to cut count as timed out', async () => {
  const slow = row('hangs', { timeout: 30 }); const good = row('ok-a', { timeout: 30 });
  const t0 = Date.now();
  const res = await run([slow, good], { deadlineMs: 600 });
  const wall = Date.now() - t0;
  assert.equal(res.deadlineHit, true);
  assert.ok(wall >= 580 && wall < 3500, `deadline run took ${wall} ms`);
  const r = byId(res);
  assert.equal(r[slow.id].timedOut, true);
  assert.equal(r[slow.id].reason, 'deadline');
  assert.equal(r[good.id].outcome, 'ok', 'a handler that finished before the deadline keeps its result');
});

test('the default self-deadline is the largest handler timeout of the event plus one second', async () => {
  const a = row('hangs', { timeout: 0.3 }); const b = row('ok-a', { timeout: 0.2 });
  const t0 = Date.now();
  const res = await run([a, b]);
  assert.equal(res.deadlineHit, false);
  assert.ok(Date.now() - t0 < 300 + 1000 + 500);
});

// ---- selection, reviewer skip, groups, merge wiring --------------------------------------------------------------------------------
test('reviewer session: a handler on REVIEWER_OFF_HOOKS is not started; the others are', async () => {
  const lead = row('spawn-guard'); const neutral = row('ok-a');
  const plan = planHandlers({ rows: [lead, neutral], event: 'PreToolUse', payload: PAYLOAD, env: { AC_REVIEWER_SESSION: '1' } });
  assert.deepEqual(plan.run.map((r) => r.id), [neutral.id]);
  assert.deepEqual(plan.skipped.map((r) => r.id), [lead.id]);
  const res = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: [lead, neutral], hooksDir, env: { ...process.env, AC_REVIEWER_SESSION: '1' } });
  assert.deepEqual(res.results.map((r) => r.id), [neutral.id], 'no worker, no result for the skipped handler');
  assert.equal(res.stdout, ctxJson('A'));
  assert.equal(res.skipped.length, 1);
  // not a reviewer session: both run, both emit, the contexts are merged in registry order
  const both = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: [lead, neutral], hooksDir, env: { ...process.env, AC_REVIEWER_SESSION: '0' } });
  assert.equal(both.results.length, 2);
  assert.equal(JSON.parse(both.stdout).hookSpecificOutput.additionalContext, 'LEAD\n\nA');
});

test('the reviewer skip list equals REVIEWER_OFF_HOOKS in context.mjs', () => {
  assert.deepEqual([...RUN_REVIEWER_OFF], [...CTX_REVIEWER_OFF]);
});

test('matcher: a row runs only for the tools it matches', async () => {
  const bashOnly = row('ok-a', { matcher: '^Bash$' }); const readOnly = row('ok-b', { matcher: '^Read$' });
  const res = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: [bashOnly, readOnly], hooksDir });
  assert.deepEqual(res.results.map((r) => r.id), [bashOnly.id]);
  assert.equal(res.stdout, ctxJson('A'), 'one emitter: its stdout byte for byte');
});

test('SessionStart: --group selects only that group, a row without a group is not run in a grouped call', async () => {
  const mk = (name, group) => ({ id: `ss.${name}`, event: 'SessionStart', matcher: '', args: [`${name}.mjs`], timeout: 5, ...(group ? { group } : {}) });
  const rows = [mk('ok-a', 'rules'), mk('ok-b', 'start'), mk('silent')];
  const stdin = stdinOf({ session_id: 'sess-dsprun', hook_event_name: 'SessionStart', source: 'startup' });
  const rules = await dispatch({ event: 'SessionStart', group: 'rules', stdin, rows, hooksDir });
  assert.deepEqual(rules.results.map((r) => r.id), ['ss.ok-a']);
  const start = await dispatch({ event: 'SessionStart', group: 'start', stdin, rows, hooksDir });
  assert.deepEqual(start.results.map((r) => r.id), ['ss.ok-b']);
});

test('updatedInput survives only from the registry owner; a deny drops it (merge wired to the runner)', async () => {
  const owner = row('owner', { updatesInputFor: '^Bash$' }); const ctxer = row('ok-a');
  const merged = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: [owner, ctxer], hooksDir });
  const j = JSON.parse(merged.stdout);
  assert.deepEqual(j.hookSpecificOutput.updatedInput, { command: 'rewritten' });
  assert.equal(j.hookSpecificOutput.additionalContext, 'A');
  const notOwner = row('owner'); // no updatesInputFor: nobody owns the rewrite
  const dropped = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: [notOwner, ctxer], hooksDir });
  assert.equal(JSON.parse(dropped.stdout).hookSpecificOutput.updatedInput, undefined);
  assert.equal(dropped.meta.conflicts.length, 1);
  const denied = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: [owner, row('denier')], hooksDir });
  const d = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.equal(d.permissionDecision, 'deny');
  assert.equal(d.updatedInput, undefined);
});

test('processes mode gives the same merged output and exit as threads mode on a mixed corpus', async () => {
  const corpus = [row('ok-a'), row('throws'), row('exit1'), row('ok-b'), row('silent'), row('owner', { updatesInputFor: '^Bash$' }), row('big')];
  const t = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: corpus, hooksDir, mode: 'threads' });
  const p = await dispatch({ event: 'PreToolUse', stdin: stdinOf(), rows: corpus, hooksDir, mode: 'processes' });
  assert.equal(p.stdout, t.stdout);
  assert.equal(p.exit, t.exit);
  assert.deepEqual(p.meta.emitters, t.meta.emitters);
  assert.deepEqual(p.results.map((r) => [r.id, r.exit === 0, r.timedOut]), t.results.map((r) => [r.id, r.exit === 0, r.timedOut]));
});

test('a child process gets the blocking-stdout preload on macOS and Linux, none on Windows', () => {
  assert.deepEqual(childNodeArgs('win32'), []);
  for (const p of ['linux', 'darwin']) {
    const a = childNodeArgs(p);
    assert.equal(a[0], '--require');
    assert.ok(existsSync(a[1]), 'the preload file exists');
  }
});

test('the blocking-stdout preload loads cleanly and a 2 MB write followed by process.exit arrives whole (every platform)', () => {
  const [flag, file] = childNodeArgs('linux');
  const r = spawnSync(process.execPath, [flag, file, '-e', "process.stdout.write('x'.repeat(2e6)); process.exit(0);"], {
    encoding: 'buffer', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(r.stdout.length, 2e6);
});

test('processes mode starts the child with the preload on macOS and Linux only', async () => {
  const w = row('execargv');
  const r = byId(await run([w], { mode: 'processes' }));
  const argv = JSON.parse(r[w.id].stdout);
  assert.deepEqual(argv, childNodeArgs());
});

// ---- the file-lock case ----------------------------------------------------------------------------------------------------------
test('two handlers of one event updating one state file through file-lock.mjs lose no update', async () => {
  for (const mode of ['threads', 'processes']) {
    const state = join(root, `counter-${mode}.txt`);
    const a = row('locker', { args: ['locker.mjs', state, 'a'], timeout: 20 });
    const b = row('locker', { args: ['locker.mjs', state, 'b'], timeout: 20 });
    const r = byId(await run([a, b], { mode }));
    assert.equal(r[a.id].outcome, 'ok', `${mode} a: ${r[a.id].stderr}`);
    assert.equal(r[b.id].outcome, 'ok', `${mode} b: ${r[b.id].stderr}`);
    assert.equal(Number(readFileSync(state, 'utf8')), 50, `${mode}: 2 handlers x 25 locked increments`);
  }
});

// ---- the hook_dispatch_mode option -----------------------------------------------------------------------------------------------
test('hook_dispatch_mode: threads by default, processes from the environment or the settings home, anything else threads', () => {
  const fx = makeFixture();
  try {
    assert.equal(dispatchMode({ AGENT_COMPANION_STATE_DIR: fx.stateDir }), 'threads');
    assert.equal(dispatchMode({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'processes' }), 'processes');
    assert.equal(dispatchMode({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: ' Processes ' }), 'processes');
    assert.equal(dispatchMode({ CLAUDE_PLUGIN_OPTION_hook_dispatch_mode: 'processes' }), 'processes');
    assert.equal(dispatchMode({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'threads' }), 'threads');
    assert.equal(dispatchMode({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'turbo' }), 'threads');
    assert.equal(dispatchMode({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: '' }), 'threads');
    mkdirSync(join(fx.stateDir, 'config'), { recursive: true });
    writeFileSync(join(fx.stateDir, 'config', 'settings.json'), JSON.stringify({ hook_dispatch_mode: 'processes' }));
    assert.equal(dispatchMode({ AGENT_COMPANION_STATE_DIR: fx.stateDir }), 'processes', 'the settings home');
    assert.equal(dispatchMode({ AGENT_COMPANION_STATE_DIR: fx.stateDir, CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'threads' }), 'threads', 'the environment wins');
    writeFileSync(join(fx.stateDir, 'config', 'settings.json'), '{not json');
    assert.equal(dispatchMode({ AGENT_COMPANION_STATE_DIR: fx.stateDir }), 'threads', 'a broken file is ignored');
  } finally { fx.cleanup(); }
});

// ---- the entry point: dispatch.mjs as Claude Code starts it ----------------------------------------------------------------------
function cli(args, { stdin = stdinOf(), env = {}, registry } = {}) {
  const e = childEnv(env);
  if (registry) e.AC_DISPATCH_REGISTRY = registry; else delete e.AC_DISPATCH_REGISTRY;
  const r = spawnSync(process.execPath, [DISPATCH, ...args], { windowsHide: true, input: stdin, encoding: 'utf8', env: e, timeout: 60000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
function writeRegistry(name, rows) {
  const dir = join(root, 'reg', name, 'hooks');
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(hooksDir)) writeFileSync(join(dir, f), readFileSync(join(hooksDir, f)));
  const file = join(dir, 'handlers.json');
  writeFileSync(file, typeof rows === 'string' ? rows : JSON.stringify(rows));
  return file;
}

test('handlers.json missing: nothing printed, exit 0', () => {
  const r = cli(['--event', 'PreToolUse'], { registry: join(root, 'reg', 'nope', 'handlers.json') });
  assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
});

test('handlers.json invalid (not JSON, not an array, no usable row, empty file): nothing printed, exit 0', () => {
  for (const [label, text] of [['not json', '{oops'], ['object', '{"rows":[]}'], ['empty array', '[]'], ['junk rows', '[1,"a",{"id":"x"}]'], ['empty file', '']]) {
    const file = writeRegistry(`bad-${label.replace(/\W/g, '')}`, text);
    const r = cli(['--event', 'PreToolUse'], { registry: file });
    assert.deepEqual(r, { status: 0, stdout: '', stderr: '' }, label);
  }
});

test('no --event, an unknown event, empty stdin and non-JSON stdin: nothing printed, exit 0', () => {
  const file = writeRegistry('fine', [row('ok-a')]);
  assert.deepEqual(cli([], { registry: file }), { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(cli(['--event', 'NoSuchEvent'], { registry: file }), { status: 0, stdout: '', stderr: '' });
  const empty = cli(['--event', 'PreToolUse'], { registry: file, stdin: '' });
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout, ctxJson('A'), 'an empty payload still runs the handlers (a tool matcher of "" matches anything)');
  assert.equal(cli(['--event', 'PreToolUse'], { registry: file, stdin: 'not json' }).status, 0);
});

test('one emitter: its stdout is printed byte for byte; several: the merge', () => {
  const one = cli(['--event', 'PreToolUse'], { registry: writeRegistry('one', [row('ok-a'), row('silent'), row('throws')]) });
  assert.deepEqual(one, { status: 0, stdout: ctxJson('A'), stderr: '' });
  const two = cli(['--event', 'PreToolUse'], { registry: writeRegistry('two', [row('ok-a'), row('ok-b')]) });
  assert.equal(two.status, 0);
  assert.equal(JSON.parse(two.stdout).hookSpecificOutput.additionalContext, 'A\n\nB');
});

test('a handler that exits 2: the dispatcher exits 2 with its stderr and still prints the others', () => {
  const r = cli(['--event', 'PreToolUse'], { registry: writeRegistry('blk', [row('exit2'), row('ok-a')]) });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /blocked by fixture/);
  assert.equal(r.stdout, ctxJson('A'));
});

test('a hanging handler: the dispatcher answers at that handler timeout, with the others result, exit 0', () => {
  const t0 = Date.now();
  const r = cli(['--event', 'PreToolUse'], { registry: writeRegistry('hang', [row('hangs', { timeout: 0.5 }), row('ok-a')]) });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, ctxJson('A'));
  assert.ok(Date.now() - t0 < 8000);
});

test('--trace prints the per-handler results next to the merged reply and exits 0', () => {
  const a = row('ok-a'); const t = row('throws');
  const r = cli(['--event', 'PreToolUse', '--trace'], { registry: writeRegistry('trace', [a, t]) });
  assert.equal(r.status, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.reply, ctxJson('A'));
  assert.equal(j.exit, 0);
  assert.deepEqual(j.results.map((x) => [x.id, x.outcome]), [[a.id, 'ok'], [t.id, 'crash']]);
  assert.equal(j.meta.mode, 'single');
});

test('processes mode through the entry point: same reply', () => {
  const reg = writeRegistry('procs', [row('ok-a'), row('ok-b')]);
  const t = cli(['--event', 'PreToolUse'], { registry: reg });
  const p = cli(['--event', 'PreToolUse'], { registry: reg, env: { CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'processes' } });
  assert.equal(p.status, 0);
  assert.equal(p.stdout, t.stdout);
});

// ---- the dispatcher's timing rows -------------------------------------------------------------------------------------------------
function timingRowsOf(fx) {
  return readJsonl(join(fx.stateDir, 'telemetry', 'hook-timing.jsonl'));
}

test('hook-timing: one dispatch row per process, one row per handler (via dispatch), timeout rows written by the dispatcher', () => {
  const fx = makeFixture();
  try {
    const ok = row('ctx-ok'); const hung = row('ctx-hangs', { timeout: 0.6 }); const quiet = row('silent');
    const reg = writeRegistry('timing', [ok, hung, quiet]);
    const r = cli(['--event', 'PreToolUse'], { registry: reg, stdin: stdinOf({ ...PAYLOAD, session_id: 'sess-timing' }) });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, ctxJson('CTX'));
    const rows = timingRowsOf(fx);
    const dispatchRows = rows.filter((x) => x.hook === 'dispatch');
    assert.equal(dispatchRows.length, 1, 'exactly one dispatch row (the dispatcher arms no standalone row of its own)');
    const d = dispatchRows[0];
    assert.equal(d.event, 'PreToolUse');
    assert.equal(d.session_id, 'sess-timing');
    assert.equal(d.tool, 'Bash');
    assert.equal(d.call, 'call-1');
    assert.equal(d.handlers, 3);
    assert.equal(d.emitters, 1);
    assert.equal(d.chars, ctxJson('CTX').length);
    assert.equal(d.over, false);
    assert.equal(d.conflict, 0);
    assert.equal(d.mode, 'threads');
    assert.equal(d.exit, 0);
    assert.equal(d.via, 'dispatch');
    const version = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    assert.equal(d.hook_version, version, 'the dispatcher row names the plugin version');
    assert.equal(d.group, null);
    assert.ok(typeof d.cpu_ms === 'number' && d.cpu_ms >= 0);
    assert.ok(typeof d.wall_ms === 'number' && d.wall_ms > 0 && d.t1 > d.t0);
    // the ok handler wrote its own row from the worker, with the dispatch fields
    const okRows = rows.filter((x) => x.hook === 'ctx-ok');
    assert.equal(okRows.length, 1);
    assert.equal(okRows[0].via, 'dispatch');
    assert.equal(okRows[0].handler, ok.id);
    assert.equal(okRows[0].outcome, 'ok');
    assert.equal(okRows[0].out, true);
    assert.equal(okRows[0].hook_version, version, 'a handler row carries it too');
    // the hung handler was terminated before any exit listener: the dispatcher wrote its row
    const hungRows = rows.filter((x) => x.hook === 'ctx-hangs');
    assert.equal(hungRows.length, 1);
    assert.equal(hungRows[0].outcome, 'timeout');
    assert.equal(hungRows[0].handler, hung.id);
    assert.equal(hungRows[0].via, 'dispatch');
    assert.equal(hungRows[0].hook_version, version, 'and so does a row the dispatcher wrote for a cut handler');
    assert.equal(hungRows[0].out, false);
    assert.ok(hungRows[0].wall_ms >= 580);
    assert.equal(hungRows[0].session_id, 'sess-timing');
  } finally { fx.cleanup(); }
});

test('hook-timing: a handler that throws leaves exactly one row (its own, exit:1); one the dispatcher cuts at the output cap gets a crash row from the dispatcher', () => {
  const fx = makeFixture();
  try {
    const bad = row('ctx-throws'); const big = row('big');
    const r = cli(['--event', 'PreToolUse'], { registry: writeRegistry('timing2', [bad, big]), stdin: stdinOf({ ...PAYLOAD, session_id: 'sess-timing2' }) });
    assert.equal(r.status, 0);
    const rows = timingRowsOf(fx);
    const mine = rows.filter((x) => x.hook === 'ctx-throws');
    assert.equal(mine.length, 1, `one row for the throwing handler: ${JSON.stringify(mine)}`);
    assert.equal(mine[0].outcome, 'exit:1');
    assert.equal(mine[0].via, 'dispatch');
    const cap = rows.filter((x) => x.hook === 'big');
    assert.equal(cap.length, 1);
    assert.equal(cap[0].outcome, 'crash');
    assert.equal(cap[0].handler, big.id);
    assert.equal(cap[0].out, false);
  } finally { fx.cleanup(); }
});

test('hook-timing: fixture sessions and hook_timing_telemetry=false write no dispatcher rows', () => {
  const fx = makeFixture();
  try {
    const reg = writeRegistry('timing3', [row('ctx-ok')]);
    cli(['--event', 'PreToolUse'], { registry: reg, stdin: stdinOf({ ...PAYLOAD, session_id: 'test-dispatch-run' }) });
    assert.deepEqual(timingRowsOf(fx), [], 'a test- session never reaches the production stream');
    cli(['--event', 'PreToolUse'], { registry: reg, stdin: stdinOf({ ...PAYLOAD, session_id: 'sess-off' }), env: { CLAUDE_PLUGIN_OPTION_HOOK_TIMING_TELEMETRY: 'false' } });
    assert.deepEqual(timingRowsOf(fx), []);
  } finally { fx.cleanup(); }
});

test('timingRows(): the dispatcher row names the SessionStart group and counts skipped handlers', () => {
  const started = [row('ok-a', { event: 'SessionStart', group: 'rules' })];
  const rows = timingRows({
    event: 'SessionStart', group: 'rules', run: { results: [], meta: { emitters: ['x'], chars: 12, over: true, conflicts: [1, 2] }, mode: 'processes', exit: 0, deadlineHit: true, skipped: [1] },
    payload: { session_id: 's' }, started, nowMs: Date.now(), t0: Date.now() - 50, cpuMs: 12345, wallMs: 50,
  });
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], at: undefined, t0: undefined, t1: undefined }, {
    at: undefined, hook: 'dispatch', event: 'SessionStart', tool: null, call: null, session_id: 's', group: 'rules', handlers: 1, emitters: 1, chars: 12, over: true,
    conflict: 2, cpu_ms: 12.3, wall_ms: 50, t0: undefined, t1: undefined, via: 'dispatch', mode: 'processes', exit: 0, deadline: true, skipped: 1,
  });
});

// ---- the dispatcher stays light and safe -----------------------------------------------------------------------------------------
test('dispatch.mjs and dispatch-run.mjs import only node: built-ins, hook-io, redact and dispatch-* libraries (context.mjs loads after the reply)', () => {
  for (const f of ['hooks/dispatch.mjs', 'hooks/lib/dispatch-run.mjs']) {
    const src = readFileSync(join(PLUGIN_ROOT, f), 'utf8');
    const statics = [...src.matchAll(/^import\s[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
    assert.ok(statics.length > 3, f);
    for (const spec of statics) assert.ok(/^node:/.test(spec) || /^\.\/(lib\/)?(hook-io|redact|dispatch-[a-z]+)\.mjs$/.test(spec), `${f} imports ${spec}`);
  }
  const main = readFileSync(DISPATCH, 'utf8');
  assert.ok(/await import\('\.\/lib\/context\.mjs'\)/.test(main), 'context.mjs is a dynamic import');
  assert.ok(!/^import .*context\.mjs/m.test(main));
});

test('every child_process call in the runner carries windowsHide (also checked by no-visible-windows.test.mjs)', () => {
  const src = readFileSync(join(PLUGIN_ROOT, 'hooks', 'lib', 'dispatch-run.mjs'), 'utf8');
  const call = src.slice(src.indexOf('spawn(process.execPath'));
  assert.match(call.slice(0, 400), /windowsHide: true/);
});

// ---- the real registry -----------------------------------------------------------------------------------------------------------
test('hooks/handlers.json loads through the runner; every row names a script that exists, has a timeout, and SessionStart rows have a group', () => {
  const file = join(PLUGIN_ROOT, 'hooks', 'handlers.json');
  const rows = loadRegistry(file);
  assert.ok(rows && rows.length === JSON.parse(readFileSync(file, 'utf8')).length, 'every row of the real file is usable');
  for (const r of rows) {
    assert.ok(existsSync(join(PLUGIN_ROOT, 'hooks', r.args[0])), `${r.id}: missing hooks/${r.args[0]}`);
    assert.ok(Number(r.timeout) > 0, `${r.id}: no timeout`);
    if (r.event === 'SessionStart') assert.ok(r.group, `${r.id}: SessionStart row without a group`);
  }
  assert.equal(MAX_OUT_BYTES, 3 * 1024 * 1024);
});

test('the advisory-b tick: the Agent tool runs in its own process, every other tool stays in threads', () => {
  const rows = loadRegistry(join(PLUGIN_ROOT, 'hooks', 'handlers.json'));
  const ticks = (tool) => planHandlers({ rows, event: 'PostToolUse', payload: { tool_name: tool }, env: {} }).run
    .filter((r) => r.args.includes('advisory-b.mjs') && r.args.includes('tick'));
  const agent = ticks('Agent');
  assert.equal(agent.length, 1, 'exactly one tick row for Agent');
  assert.ok(isolatesProcess(agent[0]), 'the Agent tick is isolated in a process');
  for (const tool of ['Bash', 'Read', 'Edit', 'SendMessage', 'TaskStop', 'AgentX', 'mcp__a__Agent', '']) {
    const t = ticks(tool);
    assert.equal(t.length, 1, `exactly one tick row for ${tool || '(empty)'}`);
    assert.ok(!isolatesProcess(t[0]), `${tool || '(empty)'} tick stays in threads`);
  }
});
