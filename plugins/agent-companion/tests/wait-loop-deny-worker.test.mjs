// A refused wait loop from a subagent gets one instruction that works for a worker: the foreground call with a timeout of at most
// 600 s, and what to do when the job takes longer. The old text said to run the command in the background and read the output once,
// and in the same breath that a worker never reads a task output file. The main session keeps the text it had.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture, runHook, decisionOf } from './helpers.mjs';
import { loopDenyReason, LOOP_KINDS } from '../hooks/lib/loop-alternatives.mjs';
import { isDesignedDeny } from '../hooks/lib/designed-denies.mjs';

const payload = (tool, input, extra = {}) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-wld-worker', tool_name: tool,
  tool_input: input, permission_mode: 'bypassPermissions', cwd: process.env.AGENT_COMPANION_HOME_OVERRIDE, ...extra,
});

test('worker text: every kind says to set the call timeout (2 minutes default, 600000 at most), sends longer waits to one background run with its notice, and keeps the designed-deny head', () => {
  for (const kind of LOOP_KINDS) {
    for (const tool of ['Bash', 'PowerShell', 'Monitor']) {
      const why = loopDenyReason(kind, 'C:/plug', { tool, worker: true });
      assert.ok(isDesignedDeny(why), `${kind}/${tool}: a designed deny`);
      assert.match(why, /never in a loop/, kind);
      if (kind === 'agent') continue; // a subagent's result is waited on as a notification, as before
      assert.match(why, /foreground/, `${kind}/${tool}`);
      assert.match(why, /2 minutes unless the call sets its `timeout` parameter/, `${kind}/${tool}`);
      assert.match(why, /at most 600000 \(10 minutes\)/, `${kind}/${tool}`);
      assert.match(why, /longer than 10 minutes, run it as ONE command with run_in_background and a bound and act on its completion notice/, `${kind}/${tool}`);
      // It does not both say to read an output file and that a worker never does.
      assert.doesNotMatch(why, /Read the output once|notifies when it exits/, `${kind}/${tool}`);
      assert.match(why, /never read a task output file/, `${kind}/${tool}`);
    }
  }
  assert.match(loopDenyReason('ci', 'C:\\Users\\x\\plug\\', { worker: true }), /node "C:\/Users\/x\/plug\/scripts\/pr-wait\.mjs" <pr\|branch\|sha> --timeout 9m in the foreground with the call's `timeout` parameter set to 600000/);
  assert.match(loopDenyReason('output', '', { worker: true }), /timeout <s> <cmd>/);
});

test('main-session text is unchanged: same string with and without the worker flag off', () => {
  for (const kind of LOOP_KINDS) {
    for (const tool of ['Bash', 'Monitor']) {
      assert.equal(loopDenyReason(kind, 'C:/plug', { tool, worker: false }), loopDenyReason(kind, 'C:/plug', { tool }), kind);
    }
  }
  const out = loopDenyReason('output', 'C:/plug');
  assert.match(out, /run_in_background and a bound \(`timeout <s> <cmd>`\); the harness notifies when it exits\. Read the output once, after that notice/);
  assert.match(out, /a worker never reads a task output file/);
  assert.match(loopDenyReason('ci', 'C:/plug'), /with run_in_background and act on its completion notice; it ends on its own timeout \(exit 2\)/);
});

test('hooks: Bash, PowerShell and Monitor give a subagent the worker text and the main session the old text', () => {
  const fx = makeFixture();
  try {
    const cases = [
      ['Bash', 'hooks/bash-tail.mjs', 'while true; do tail -5 /work/job/tasks/b1.output; done'],
      ['PowerShell', 'hooks/bash-tail.mjs', 'while ($true) { Get-Content C:\\w\\o.log -Tail 3 }'],
      ['Monitor', 'hooks/poll-guard.mjs', 'until grep -q DONE /work/job/tasks/b1.output; do sleep 5; done'],
    ];
    for (const [tool, hook, command] of cases) {
      const input = tool === 'Monitor' ? { command, description: 'watch it', timeout_ms: 60000, persistent: false } : { command };
      const worker = runHook(hook, payload(tool, input, { agent_id: 'agent-w1', agent_type: 'general-purpose' }));
      assert.equal(decisionOf(worker.json), 'deny', `${tool} worker`);
      const w = worker.json.hookSpecificOutput.permissionDecisionReason;
      assert.match(w, /in the foreground/, tool);
      assert.match(w, /600000/, tool);
      assert.doesNotMatch(w, /Read the output once/, tool);
      const lead = runHook(hook, payload(tool, input));
      assert.equal(decisionOf(lead.json), 'deny', `${tool} lead`);
      const l = lead.json.hookSpecificOutput.permissionDecisionReason;
      assert.match(l, /run_in_background/, tool);
      assert.match(l, /Read the output once, after that notice/, tool);
    }
  } finally { fx.cleanup(); }
});
