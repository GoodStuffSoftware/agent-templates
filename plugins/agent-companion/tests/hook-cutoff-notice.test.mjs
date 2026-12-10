// 0.36.16: Claude Code kills a command hook at its timeout and tells only the transcript; a timed-out PreToolUse hook does not block, so the
// call ran without the dispatcher's checks and nobody told the model. The dispatcher's sweep now queues one notice for the orphaned
// marker, and the next PostToolUse of the same session and agent delivers it once.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { childEnv, realTmpdir, PLUGIN_ROOT } from './helpers.mjs';
import {
  markStart, sweepAborted, inflightDir, commandHead, MARKER_CMD_HEAD, cutoffQueueFile, queueCutoffNotice, cutoffNoticeText, hookTimeoutSeconds,
} from '../hooks/lib/dispatch-run.mjs';
import { redact } from '../hooks/lib/redact.mjs';
import { redact as handoffRedact } from '../hooks/lib/auto-handoff.mjs';

const HOOKS = join(PLUGIN_ROOT, 'hooks');
const root = mkdtempSync(join(realTmpdir(), `ac-cutoff-${process.pid}-`));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

const DEAD_PID = 2147483000;
const SECRET = 'ghp_0123456789abcdefghijABCDEFGHIJ012345';
const stateFor = (name) => { const d = join(root, name); mkdirSync(d, { recursive: true }); return d; };
const preBash = (sid, extra = {}) => ({ session_id: sid, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'git ls-remote origin | head' }, ...extra });

// What the dispatcher does after its reply: sweep, with the notice queued by sweepAborted's notify (same calls as hooks/dispatch.mjs).
async function sweepAndQueue(state, nowMs) {
  const env = { AGENT_COMPANION_STATE_DIR: state };
  const orphans = [];
  const rows = sweepAborted({
    env, nowMs,
    notify: (o) => { orphans.push(o); return queueCutoffNotice(o.session_id, cutoffNoticeText(o, { timeoutS: 30 }), o.agent_id, env); },
  });
  return { rows, orphans };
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
  // A quoted secret value longer than any early clip is redacted whole: the command is redacted first, then cut to the head.
  const longQuoted = `export API_TOKEN="${'hunter two words '.repeat(40)}" && run`;
  assert.equal(commandHead(longQuoted), 'export API_TOKEN=[redacted] && run');
  const lq = JSON.parse(readFileSync(markStart({ event: 'PreToolUse', rows: [], mode: 'threads', env: { AGENT_COMPANION_STATE_DIR: stateFor('longq') }, payload: { session_id: 's', tool_name: 'Bash', tool_input: { command: longQuoted } } }), 'utf8'));
  assert.ok(!/hunter/.test(lq.cmd), lq.cmd);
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
  assert.match(out.additionalContext, /ran without agent-companion's safety checks: the check was stopped after 30 s, by a stall or an abort\. Check that it did what you meant\.$/);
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

test('a PostToolUse with nothing queued costs one existence check: it comes first, before any drain, read or import', async () => {
  const state = stateFor('fast');
  const src = readFileSync(join(HOOKS, 'lib', 'advisory-b.mjs'), 'utf8');
  const fn = src.slice(src.indexOf('export function cutoffNotices'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.ok(body.indexOf('existsSync(f)') > 0 && body.indexOf('existsSync(f)') < body.indexOf('drainQueueFile(f)'), 'the existence check comes before the drain');
  assert.ok(!/await |import\(/.test(body), 'no await or dynamic import in the delivery path');
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    const { cutoffNotices } = await import('../hooks/lib/advisory-b.mjs');
    const p = { session_id: 'real-cut-fast', tool_name: 'Bash', agent_id: 'agent-fast' };
    cutoffNotices(p);
    // A loose bound on purpose: it guards against a scan or a read sneaking into the empty path (a drain that read the queue
    // directory costs milliseconds a call), not against a slow or busy CI machine.
    const N = 300;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) cutoffNotices(p);
    const per = (performance.now() - t0) / N;
    assert.ok(per < 20, `${per.toFixed(3)} ms per empty check`);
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
  assert.equal(hookTimeoutSeconds('PreToolUse'), 30);
  assert.equal(hookTimeoutSeconds('NoSuchEvent'), 0);
  const base = { tool: 'PowerShell', cmd: '', at: Date.UTC(2026, 11, 10, 20, 17, 5) };
  assert.match(cutoffNoticeText({ ...base, nowMs: base.at + 120000 }, { timeoutS: 30 }), /^Your PowerShell call at 20:17:05Z ran without .* stopped after 30 s/);
  assert.match(cutoffNoticeText({ ...base, nowMs: base.at + 8000 }, { timeoutS: 30 }), /stopped after 8 s/);
});

test('the cutoff queue has its own files: they never collide with the runaway queue, and the dispatcher and the drain name them the same', async () => {
  const state = stateFor('names');
  const { noticeQueueFile } = await import('../hooks/lib/context.mjs');
  const { cutoffQueueFileOf } = await import('../hooks/lib/advisory-b.mjs');
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try {
    for (const [sid, ag] of [['real-n', ''], ['real-n', 'ag1'], ['a/b c', 'x:y'], ['', ''], ['s.cutoff', 'a']]) {
      assert.equal(cutoffQueueFile(sid, ag, { AGENT_COMPANION_STATE_DIR: state }), cutoffQueueFileOf(sid, ag), `${sid}|${ag}`);
      assert.notEqual(cutoffQueueFile(sid, ag), noticeQueueFile(sid), 'not the runaway queue file');
    }
    assert.notEqual(cutoffQueueFile('real-n'), cutoffQueueFile('real-n', 'ag1'));
    assert.equal(queueCutoffNotice('', 'x'), null, 'no session: nothing to queue');
  } finally { if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev; }
});

test('runaway and budget notices in the lead queue are not drained by the tick, and the delivered rows count cutoff notices only', async () => {
  const state = stateFor('iso');
  const { queueNotice } = await import('../hooks/lib/runaway.mjs');
  const prev = process.env.AGENT_COMPANION_STATE_DIR;
  process.env.AGENT_COMPANION_STATE_DIR = state;
  try { assert.ok(queueNotice('real-cut-iso', '[agent-companion] runaway spawn: a worker was at 400 turns')); } finally { if (prev === undefined) delete process.env.AGENT_COMPANION_STATE_DIR; else process.env.AGENT_COMPANION_STATE_DIR = prev; }
  orphan(state, preBash('real-cut-iso'));
  await sweepAndQueue(state, Date.now());
  const out = tick(state, { session_id: 'real-cut-iso' });
  assert.ok(out && /^Your Bash call at /.test(out.additionalContext), JSON.stringify(out));
  assert.ok(!/runaway/.test(out.additionalContext), 'the runaway line stays in its own queue');
  assert.equal(tick(state, { session_id: 'real-cut-iso', tool_name: 'PowerShell' }), null);
  assert.ok(existsSync(join(state, 'state', 'runaway-queue', 'real-cut-iso.jsonl')), 'the lead queue is untouched');
  const delivered = timingRows(state).filter((r) => r.hook === 'cutoff-notice' && r.outcome === 'delivered');
  assert.equal(delivered.length, 1, 'one cutoff notice delivered, one row');
});

test('sweepAborted: the notice is queued before the marker is removed; a failed queue keeps the marker for the next sweep', () => {
  const state = stateFor('order');
  const env = { AGENT_COMPANION_STATE_DIR: state };
  const dir = inflightDir(env);
  assert.ok(orphan(state, preBash('real-cut-order')));
  let seen = null;
  sweepAborted({ env, nowMs: Date.now(), notify: (o) => { seen = { claimed: readdirSync(dir), o }; return queueCutoffNotice(o.session_id, 'x', o.agent_id, env); } });
  assert.equal(seen.claimed.length, 1, 'the marker (claimed) is still on disk while the notice is queued');
  assert.ok(existsSync(cutoffQueueFile('real-cut-order', '', env)), 'queued');
  assert.deepEqual(readdirSync(dir), [], 'removed after');
  // The queue could not be written: the marker is put back, with no aborted row, and the next sweep queues it.
  assert.ok(orphan(state, preBash('real-cut-order2')));
  assert.deepEqual(sweepAborted({ env, nowMs: Date.now(), notify: () => false }), []);
  assert.equal(readdirSync(dir).filter((n) => n.endsWith('.json')).length, 1, 'marker kept');
  const rows = sweepAborted({ env, nowMs: Date.now(), notify: (o) => queueCutoffNotice(o.session_id, 'y', o.agent_id, env) });
  assert.equal(rows.length, 1);
  assert.deepEqual(readdirSync(dir), []);
  // A throw from notify does not keep the marker (best effort, as before).
  assert.ok(orphan(state, preBash('real-cut-order3')));
  assert.equal(sweepAborted({ env, nowMs: Date.now(), notify: () => { throw new Error('boom'); } }).length, 1);
  assert.deepEqual(readdirSync(dir), []);
});

test('the 4 s backstop ending the process at the first await after the sweep does not drop the notice', async () => {
  const state = stateFor('backstop');
  orphan(state, preBash('real-cut-backstop', { agent_id: 'agent-bs' }));
  // The shape of hooks/dispatch.mjs: the backstop timer is armed, the sweep runs, the next await lets the timer end the process.
  const script = `
    import { sweepAborted, queueCutoffNotice, cutoffNoticeText } from ${JSON.stringify(pathToFileURL(join(HOOKS, 'lib', 'dispatch-run.mjs')).href)};
    setTimeout(() => process.exit(0), 0);
    sweepAborted({ nowMs: Date.now(), notify: (o) => queueCutoffNotice(o.session_id, cutoffNoticeText(o, { timeoutS: 30 }), o.agent_id) });
    await new Promise((r) => setTimeout(r, 5000));
    process.exit(3);
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: childEnv({ AGENT_COMPANION_STATE_DIR: state }), encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(inflightDir({ AGENT_COMPANION_STATE_DIR: state })), []);
  const out = tick(state, { session_id: 'real-cut-backstop', agent_id: 'agent-bs', agent_type: 'x' });
  assert.ok(out && /^Your Bash call at /.test(out.additionalContext), 'the notice survived the early exit');
  // And hooks/dispatch.mjs has no await between its sweep and the end of the notice step.
  const main = readFileSync(join(HOOKS, 'dispatch.mjs'), 'utf8');
  const from = main.indexOf('sweepAborted({');
  const step = main.slice(from, main.indexOf('const { appendHookTimingRows }'));
  assert.ok(from > 0 && step.length > 100 && !/\bawait\b|import\(/.test(step), 'no await or import between the sweep and the queued rows');
});
