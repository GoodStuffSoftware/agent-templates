// 0.36.6 live check: the wait-loop deny never fired in a real session. Cause: the deny read `poll_guard` through opt(), and the
// feature holdout (ADR 0010, holdout_rate 0.10) steps `poll_guard` off for a hash-chosen tenth of sessions and every subagent of
// them. The unit tests passed because tests/helpers.mjs childEnv() sets holdout_rate to 0 for every spawned hook.
//
// These tests go through the one entry Claude Code runs (hooks/dispatch.mjs --event PreToolUse) with the payload fields Claude
// Code sends (session_id, transcript_path, cwd, permission_mode, hook_event_name, tool_name, tool_input, tool_use_id; a subagent
// call adds agent_id and agent_type), with the holdout ON at its default rate, for a session in the control arm and one held out.
import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import { runHook } from './helpers.mjs';
import { SANDBOX_DIR } from './isolate.mjs';
import { holdoutFraction } from '../hooks/lib/holdout.mjs';

const RATE = 0.1;
const sidWhere = (pred) => {
  for (let i = 0; i < 5000; i++) {
    const sid = `session-pg-${i}`;
    if (pred(holdoutFraction(sid, 'poll_guard'))) return sid;
  }
  throw new Error('no session id found');
};
const HELD_OUT = sidWhere((f) => f < RATE);
const CONTROL = sidWhere((f) => f >= 0.5);

const LOOPS = {
  Bash: 'while true; do tail -n 5 out.log; sleep 5; done',
  PowerShell: 'while (-not (Test-Path C:\\work\\ready.txt)) { Start-Sleep -Seconds 5 }',
  Monitor: 'while true; do grep -q done status.txt && break; sleep 10; done',
};

// The fields Claude Code sends to a PreToolUse hook; `agent_id` and `agent_type` only inside a subagent.
function payload(tool, sid, { sub = false, command } = {}) {
  const tool_input = tool === 'Monitor'
    ? { command: command ?? LOOPS.Monitor, description: 'watch the job', timeout_ms: 300000, persistent: false }
    : { command: command ?? LOOPS[tool], description: 'wait for the job' };
  return {
    session_id: sid,
    transcript_path: 'C:/does/not/exist/transcript.jsonl',
    cwd: SANDBOX_DIR, // inside the sandbox: the settings walk up from the payload cwd must not reach the real ~/.claude
    permission_mode: 'bypassPermissions',
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_input,
    tool_use_id: 'toolu_01TESTPOLLGUARD',
    ...(sub ? { agent_id: 'agent-pg-worker', agent_type: 'general-purpose' } : {}),
  };
}

const ENV = { CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: String(RATE), CLAUDE_PLUGIN_OPTION_DELEGATION_GUARD: 'off' };
const run = (p, env = {}) => runHook('hooks/dispatch.mjs', p, { args: ['--event', 'PreToolUse'], env: { ...ENV, ...env }, timeout: 30000 });
const reasonOf = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny' ? String(r.json.hookSpecificOutput.permissionDecisionReason) : null;

test('the test premise: HELD_OUT really is held out for poll_guard at the default rate, CONTROL is not', () => {
  assert.ok(holdoutFraction(HELD_OUT, 'poll_guard') < RATE);
  assert.ok(holdoutFraction(CONTROL, 'poll_guard') >= RATE);
});

for (const [arm, sid] of [['control arm', CONTROL], ['held-out arm', HELD_OUT]]) {
  for (const tool of ['Bash', 'PowerShell', 'Monitor']) {
    for (const sub of [false, true]) {
      test(`dispatch PreToolUse: ${tool} wait loop is denied, ${sub ? 'in a subagent' : 'in the main session'}, ${arm}`, () => {
        const r = run(payload(tool, sid, { sub }));
        const why = reasonOf(r);
        assert.ok(why, `no deny; stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`);
        assert.match(why, /^\[agent-companion\] Refused: /);
      });
    }
  }
}

test('dispatch PreToolUse: a CI wait loop is denied in a held-out subagent (the check\'s second case)', () => {
  const r = run(payload('Bash', HELD_OUT, { sub: true, command: 'until gh pr checks 1 | grep -q pass; do sleep 30; done' }));
  assert.match(reasonOf(r) || '', /re-checks CI or a PR/);
});

test('dispatch PreToolUse: an ordinary command passes in the held-out arm, and a stream is no loop for Monitor', () => {
  assert.equal(run(payload('Bash', HELD_OUT, { command: 'git status' })).stdout.trim(), '');
  assert.equal(reasonOf(run(payload('Monitor', HELD_OUT, { command: 'tail -f /work/job/out.log | grep --line-buffered ERROR' }))), null);
});

test('dispatch PreToolUse: the operator\'s own poll_guard=false and poll_guard_busy_loop=off still turn the deny off, held out or not', () => {
  for (const env of [{ CLAUDE_PLUGIN_OPTION_POLL_GUARD: 'false' }, { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'off' }]) {
    for (const tool of ['Bash', 'Monitor']) {
      for (const sid of [CONTROL, HELD_OUT]) assert.equal(reasonOf(run(payload(tool, sid), env)), null, `${tool} ${sid} ${JSON.stringify(env)}`);
    }
  }
});
