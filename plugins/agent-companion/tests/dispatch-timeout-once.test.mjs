// A handler stuck in a sync native call in threads mode gives up once, about TERMINATE_WAIT_MS after its row timeout. The self-deadline's
// abort calls stop() a second time a few ms later; that must not push the armed give-up out another wait (it once made the reply come at
// row timeout + 2.15 s, past the margin the hook entry timeout leaves: largest row timeout + 3 s). docs/adr/0013-hook-dispatcher.md.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { runHandlers, TERMINATE_WAIT_MS, SELF_DEADLINE_MARGIN_MS } from '../hooks/lib/dispatch-run.mjs';

const DISPATCH = join(PLUGIN_ROOT, 'hooks', 'dispatch.mjs');
const root = mkdtempSync(join(realTmpdir(), `ac-dtonce-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

const STUCK = "import { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { windowsHide: true });\n";
const DENY = "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } }));\n";
const PAYLOAD = { session_id: 'test-dtonce', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'c1', tool_input: { command: 'x' } };
const row = (id, script, timeout) => ({ id, event: 'PreToolUse', matcher: '', args: [script], timeout });

function fixture(name, rows) {
  const dir = join(root, name, 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stuck.mjs'), STUCK);
  writeFileSync(join(dir, 'deny.mjs'), DENY);
  const file = join(dir, 'handlers.json');
  writeFileSync(file, JSON.stringify(rows));
  return { dir, file };
}

test('the give-up wait is shorter than the self-deadline margin', () => {
  assert.ok(TERMINATE_WAIT_MS <= SELF_DEADLINE_MARGIN_MS - 100, `${TERMINATE_WAIT_MS} ms vs ${SELF_DEADLINE_MARGIN_MS} ms`);
});

test('a second stop (the self-deadline abort) does not move an armed give-up', async () => {
  const { dir } = fixture('unit', []);
  // The row timer fires at 1000 ms and arms the give-up for 1000 + TERMINATE_WAIT_MS; the deadline at 1400 ms aborts the same row.
  const run = await runHandlers({
    rows: [row('a.stuck', 'stuck.mjs', 1)], stdin: JSON.stringify(PAYLOAD), event: 'PreToolUse', hooksDir: dir, mode: 'threads', deadlineMs: 1400,
  });
  assert.equal(run.deadlineHit, true);
  assert.equal(run.results[0].outcome, 'timeout');
  assert.ok(run.wallMs < 1000 + TERMINATE_WAIT_MS + 250, `gave up at ${run.wallMs} ms; a re-armed give-up would be at about ${1400 + TERMINATE_WAIT_MS} ms`);
  assert.ok(run.wallMs >= 1000 + TERMINATE_WAIT_MS - 50, `gave up at ${run.wallMs} ms, before the wait ran out`);
}, { timeout: 30000 });

test('threads mode, a 2 s row stuck in a sync call next to a deny: the reply comes within row timeout + 1.6 s', async () => {
  const { file } = fixture('e2e', [row('a.stuck', 'stuck.mjs', 2), row('b.deny', 'deny.mjs', 2)]);
  const state = join(root, 'e2e', 'state');
  mkdirSync(state, { recursive: true });
  const e = childEnv({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'threads', AGENT_COMPANION_STATE_DIR: state });
  e.AC_DISPATCH_REGISTRY = file;
  const t0 = Date.now();
  const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, [DISPATCH, '--event', 'PreToolUse'], { windowsHide: true, env: e, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let firstAt = 0;
    c.stdout.on('data', (d) => { if (!firstAt) firstAt = Date.now() - t0; chunks.push(d); });
    c.stderr.resume();
    const killer = setTimeout(() => c.kill(), 60000);
    c.on('close', () => { clearTimeout(killer); resolve({ stdout: Buffer.concat(chunks).toString('utf8'), firstAt }); });
    c.stdin.end(JSON.stringify(PAYLOAD));
  });
  const reply = JSON.parse(r.stdout);
  assert.equal(reply.hookSpecificOutput.permissionDecision, 'deny', 'the deny is kept');
  assert.ok(r.firstAt < 2000 + 1600, `the reply came at ${r.firstAt} ms, past row timeout + 1.6 s`);
}, { timeout: 90000 });

test('the stuck row is marked timeout (runHandlers, 2 s row next to a deny)', async () => {
  const { dir } = fixture('rows', []);
  const rows = [row('a.stuck', 'stuck.mjs', 2), row('b.deny', 'deny.mjs', 2)];
  const run = await runHandlers({ rows, stdin: JSON.stringify(PAYLOAD), event: 'PreToolUse', hooksDir: dir, mode: 'threads' });
  const by = Object.fromEntries(run.results.map((x) => [x.id, x]));
  assert.equal(by['a.stuck'].outcome, 'timeout');
  assert.match(by['b.deny'].stdout, /deny/);
  assert.ok(run.wallMs < 2000 + 1600, `runHandlers returned at ${run.wallMs} ms`);
}, { timeout: 30000 });
