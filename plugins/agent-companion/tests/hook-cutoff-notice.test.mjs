// 0.36.16: Claude Code kills a command hook at its timeout and tells only the transcript; a timed-out PreToolUse hook does not block, so the
// call ran without the dispatcher's checks and nobody told the model. The dispatcher's sweep now queues one notice for the orphaned
// marker, and the next PostToolUse of the same session and agent delivers it once.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import { markStart, sweepAborted, inflightDir, commandHead, MARKER_CMD_HEAD } from '../hooks/lib/dispatch-run.mjs';
import { redact } from '../hooks/lib/redact.mjs';
import { redact as handoffRedact } from '../hooks/lib/auto-handoff.mjs';

const HOOKS = join(PLUGIN_ROOT, 'hooks');
const root = mkdtempSync(join(realTmpdir(), `ac-cutoff-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

const DEAD_PID = 2147483000;
const SECRET = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
const stateFor = (name) => { const d = join(root, name); mkdirSync(d, { recursive: true }); return d; };
const preBash = (sid, extra = {}) => ({ session_id: sid, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'git ls-remote origin | head' }, ...extra });

// What the dispatcher does after its reply: sweep and queue. Same code path as hooks/dispatch.mjs (queueNotice through its notify hook).
async function sweepAndQueue(state, nowMs) {
  const env = { AGENT_COMPANION_STATE_DIR: state };
  const { queueNotice, cutoffNoticeText } = await import('../hooks/lib/runaway.mjs');
  const orphans = [];
  const prev = process.env.AGENT_COMPANION_STATE_DIR; // queueNotice resolves the state root from the environment, like the dispatcher does
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    const rows = sweepAborted({ env, nowMs, notify: (o) => orphans.push(o) });
    for (const o of orphans) queueNotice(o.session_id, cutoffNoticeText(o, { timeoutS: 30 }), o.agent_id);
    return { rows, orphans };
  } finally { if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev; }
}
const orphan = (state, payload, ago = 31000) => markStart({ event: 'PreToolUse', payload, rows: [{ id: 'h1' }], mode: 'threads', env: { AGENT_COMPANION_STATE_DIR: state }, pid: DEAD_PID, now: Date.now() - ago });

function tick(state, payload) {
  const r = spawnSync(process.execPath, [join(HOOKS, 'advisory-b.mjs'), '--event', 'tick'], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'toolu_2', tool_input: { command: 'ls' }, tool_response: { stdout: 'x' }, cwd: root, ...payload }),
    env: childEnv({ AGENT_COMPANION_STATE_DIR: state, AGENT_COMPANION_HOME_OVERRIDE: state }), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
}
const timingRows = (state) => { try { return readFileSync(join(state, 'telemetry', 'hook-timing.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

test('markStart records agent_id, the tool and a redacted command head of at most 60 characters', () => {
  const state = stateFor('marker');
  const f = markStart({
    event: 'PreToolUse', rows: [{ id: 'h' }], mode: 'threads', env: { AGENT_COMPANION_STATE_DIR: state },
    payload: { session_id: 's', tool_name: 'Bash', tool_use_id: 'c1', agent_id: 'agent-abc', tool_input: { command: `curl -s https://x.test/${'a'.repeat(100)}` } },
  });
  const m = JSON.parse(readFileSync(f, 'utf8'));
  assert.equal(m.agent_id, 'agent-abc');
  assert.equal(m.tool, 'Bash');
  assert.ok(m.cmd.startsWith('curl -s https://x.test/'));
  assert.ok(m.cmd.length <= MARKER_CMD_HEAD, `${m.cmd.length}`);
  const lead = JSON.parse(readFileSync(markStart({ event: 'PreToolUse', rows: [], mode: 'threads', env: { AGENT_COMPANION_STATE_DIR: state }, pid: 4242, payload: { session_id: 's', tool_name: 'Read', tool_input: { file_path: 'x' } } }), 'utf8'));
  assert.ok(!('agent_id' in lead) && !('cmd' in lead), 'no agent_id and no command: neither field is written');
  const post = JSON.parse(readFileSync(markStart({ event: 'PostToolUse', rows: [], mode: 'threads', env: { AGENT_COMPANION_STATE_DIR: state }, pid: 4343, payload: { session_id: 's', tool_name: 'Bash', tool_input: { command: 'ls' } } }), 'utf8'));
  assert.ok(!('cmd' in post), 'only PreToolUse keeps a command head');
});

test('a marker whose command holds a token-like string stores it redacted, whole, even when the token straddles the 60-character cut', () => {
  const state = stateFor('redacted');
  const cases = [
    `curl -H "Authorization: Bearer ${SECRET}" https://api.test/x`,
    `export GITHUB_TOKEN=${SECRET} && git push`,
    `echo ${'z'.repeat(40)}${'Q1'.repeat(10)}A9 and then some more words to pass sixty`,
    `git clone https://user:hunter2pass@host.test/r.git`,
    `gh api -H 'X-Auth-Token: abcdef' x`,
    `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ${SECRET}`,
  ];
  for (const command of cases) {
    const m = JSON.parse(readFileSync(markStart({ event: 'PreToolUse', rows: [], mode: 'threads', env: { AGENT_COMPANION_STATE_DIR: state }, payload: { session_id: 's', tool_name: 'Bash', tool_input: { command } } }), 'utf8'));
    assert.ok(!m.cmd.includes(SECRET) && !m.cmd.includes(SECRET.slice(0, 20)), m.cmd);
    assert.ok(!/hunter2|abcdef\b|Q1Q1Q1/.test(m.cmd), m.cmd);
    assert.ok(m.cmd.length <= MARKER_CMD_HEAD, m.cmd);
  }
  assert.equal(commandHead(`token=${SECRET}`), 'token=[redacted]');
  assert.equal(commandHead('a\n  b\t`c`'), "a b '" + "c'");
  assert.equal(commandHead(''), '');
  assert.equal(commandHead(undefined), '');
});

test('redact() moved to its own module: the handoff record still exports the same function', () => {
  assert.equal(handoffRedact, redact);
  assert.equal(redact(`x ${SECRET} y`), 'x [redacted] y');
});

test('an orphaned marker leads, after a sweep, to exactly one additionalContext line at the next PostToolUse of that session, then nothing', async () => {
  const state = stateFor('lead');
  assert.ok(orphan(state, preBash('real-cut-lead', { tool_input: { command: `git push https://u:p@h.test/r ${SECRET}` } })));
  const { rows, orphans } = await sweepAndQueue(state, Date.now());
  assert.equal(rows.length, 1);
  assert.equal(orphans.length, 1);
  assert.deepEqual(readdirSync(inflightDir({ AGENT_COMPANION_STATE_DIR: state })), [], 'the marker is consumed');
  const out = tick(state, { session_id: 'real-cut-lead' });
  assert.ok(out, 'the notice is delivered');
  assert.equal(out.hookEventName, 'PostToolUse');
  assert.equal(out.additionalContext.split('\n').length, 1, 'one line');
  assert.match(out.additionalContext, /^Your Bash call at \d\d:\d\d:\d\dZ \(`git push /);
  assert.match(out.additionalContext, /ran without agent-companion's safety checks: the check was stopped after 30 s, most likely a machine stall\. Check that it did what you meant\.$/);
  assert.ok(!out.additionalContext.includes(SECRET), 'no token in the notice');
  assert.equal(tick(state, { session_id: 'real-cut-lead' }), null, 'not delivered twice');
  // One telemetry row per notice delivered, in the hook-timing shape.
  const delivered = timingRows(state).filter((r) => r.hook === 'cutoff-notice');
  assert.deepEqual(delivered.map((r) => [r.outcome, r.event, r.session_id]), [['delivered', 'PostToolUse', 'real-cut-lead']]);
});

test('a subagent orphan goes to that subagent: another agent, and the lead, do not get it; it is not delivered twice', async () => {
  const state = stateFor('agent');
  orphan(state, preBash('real-cut-agent', { agent_id: 'agent-aaa' }));
  await sweepAndQueue(state, Date.now());
  assert.equal(tick(state, { session_id: 'real-cut-agent', agent_id: 'agent-bbb', agent_type: 'x' }), null, 'a different agent_id');
  assert.equal(tick(state, { session_id: 'real-cut-agent' }), null, 'the lead');
  assert.equal(tick(state, { session_id: 'real-cut-other', agent_id: 'agent-aaa', agent_type: 'x' }), null, 'the same agent id in another session');
  const out = tick(state, { session_id: 'real-cut-agent', agent_id: 'agent-aaa', agent_type: 'x' });
  assert.ok(out && /^Your Bash call at /.test(out.additionalContext), JSON.stringify(out));
  assert.equal(tick(state, { session_id: 'real-cut-agent', agent_id: 'agent-aaa', agent_type: 'x' }), null, 'once');
});

test('only a PreToolUse orphan is told (a cut-off PostToolUse had nothing to check before the call)', async () => {
  const state = stateFor('post');
  markStart({ event: 'PostToolUse', payload: { session_id: 'real-cut-post', tool_name: 'Bash', tool_input: { command: 'ls' } }, rows: [], mode: 'threads', env: { AGENT_COMPANION_STATE_DIR: state }, pid: DEAD_PID, now: Date.now() - 31000 });
  const { rows, orphans } = await sweepAndQueue(state, Date.now());
  assert.equal(rows.length, 1, 'still an aborted row');
  assert.equal(orphans.length, 0);
  assert.equal(tick(state, { session_id: 'real-cut-post' }), null);
});

test('the real dispatcher queues the notice after its reply, with one queued row, and the next PostToolUse delivers it', async () => {
  const state = stateFor('e2e');
  const dir = join(root, 'e2e-hooks', 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'noop.mjs'), 'process.exit(0);\n');
  writeFileSync(join(dir, 'handlers.json'), JSON.stringify([{ id: 'p.noop', event: 'PreToolUse', matcher: '', args: ['noop.mjs'], timeout: 10 }]));
  orphan(state, preBash('real-cut-e2e', { agent_id: 'agent-e2e' }), 5000);
  const env = childEnv({ CLAUDE_PLUGIN_OPTION_HOOK_DISPATCH_MODE: 'threads', AGENT_COMPANION_STATE_DIR: state, AC_DISPATCH_REGISTRY: join(dir, 'handlers.json') });
  await new Promise((resolve) => {
    const c = spawn(process.execPath, [join(HOOKS, 'dispatch.mjs'), '--event', 'PreToolUse'], { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    c.stdout.resume(); c.stderr.resume();
    c.on('close', resolve);
    c.stdin.end(JSON.stringify(preBash('real-cut-e2e-next')));
  });
  const queued = timingRows(state).filter((r) => r.hook === 'cutoff-notice');
  assert.deepEqual(queued.map((r) => [r.outcome, r.session_id, r.agent_id]), [['queued', 'real-cut-e2e', 'agent-e2e']]);
  const out = tick(state, { session_id: 'real-cut-e2e', agent_id: 'agent-e2e', agent_type: 'x' });
  assert.ok(out && /^Your Bash call at .*stopped after (30|[0-9]) s/.test(out.additionalContext), JSON.stringify(out));
});

test('a PostToolUse with nothing queued costs one existence check, well under a millisecond a call', async () => {
  const state = stateFor('fast');
  const src = readFileSync(join(HOOKS, 'lib', 'runaway.mjs'), 'utf8');
  const drain = src.slice(src.indexOf('export function drainNotices'));
  const at = (s) => drain.indexOf(s);
  assert.ok(at('existsSync(f)') > 0 && at('existsSync(f)') < at('renameSync'), 'the existence check comes before any claim or read');
  assert.ok(!/await import\(/.test(drain.slice(0, drain.indexOf('export function renderNotices'))), 'no dynamic import in the drain path');
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    const { cutoffNotices } = await import('../hooks/lib/advisory-b.mjs');
    const p = { session_id: 'real-cut-fast', tool_name: 'Bash', agent_id: 'agent-fast' };
    cutoffNotices(p);
    const N = 2000;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) cutoffNotices(p);
    const per = (performance.now() - t0) / N;
    assert.ok(per < 1, `${per.toFixed(3)} ms per empty check`);
    assert.deepEqual(cutoffNotices(p), []);
  } finally { if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev; }
  // And the whole hook, with nothing queued, answers inside its 5 s budget (the budget is the handler's own timeout in handlers.json).
  const t1 = Date.now();
  assert.equal(tick(state, { session_id: 'real-cut-fast2' }), null);
  assert.ok(Date.now() - t1 < 5000, `${Date.now() - t1} ms`);
});

test('hooks.json: the PreToolUse dispatcher timeout is 30 s and no entry blocks on failure; the other events keep theirs', () => {
  const cfg = JSON.parse(readFileSync(join(HOOKS, 'hooks.json'), 'utf8'));
  const pre = cfg.hooks.PreToolUse.flatMap((g) => g.hooks);
  assert.equal(pre.length, 1);
  assert.equal(pre[0].timeout, 30);
  assert.ok(!Object.hasOwn(pre[0], 'onFailure'));
  assert.equal(cfg.hooks.PostToolUse.flatMap((g) => g.hooks)[0].timeout, 13);
  assert.equal(cfg.hooks.UserPromptSubmit.flatMap((g) => g.hooks)[0].timeout, 13);
});

test('hookTimeoutSeconds reads the dispatcher entry of an event; the notice names the shorter of the marker age and that limit', async () => {
  const { hookTimeoutSeconds, cutoffNoticeText } = await import('../hooks/lib/runaway.mjs');
  assert.equal(hookTimeoutSeconds('PreToolUse'), 30);
  assert.equal(hookTimeoutSeconds('NoSuchEvent'), 0);
  const base = { tool: 'PowerShell', cmd: '', at: Date.UTC(2026, 11, 10, 20, 17, 5) };
  assert.match(cutoffNoticeText({ ...base, nowMs: base.at + 120000 }, { timeoutS: 30 }), /^Your PowerShell call at 20:17:05Z ran without .* stopped after 30 s/);
  assert.match(cutoffNoticeText({ ...base, nowMs: base.at + 8000 }, { timeoutS: 30 }), /stopped after 8 s/);
});

test('the queue files of a lead and of an agent never collide, and the existence check path equals the queue path', async () => {
  const state = stateFor('names');
  const { noticeQueueFile } = await import('../hooks/lib/context.mjs');
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    const { queueNotice } = await import('../hooks/lib/runaway.mjs');
    assert.ok(queueNotice('real-n', 'lead line'));
    assert.ok(queueNotice('real-n', 'agent line', 'ag1'));
    assert.notEqual(noticeQueueFile('real-n'), noticeQueueFile('real-n', 'ag1'));
    assert.ok(existsSync(noticeQueueFile('real-n')) && existsSync(noticeQueueFile('real-n', 'ag1')));
  } finally { if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev; }
});
