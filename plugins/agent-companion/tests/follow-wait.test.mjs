// 0.36.11: a follow that nothing ends (tail -f, Get-Content -Wait, docker logs -f) is refused like a wait loop; a follow that ends on
// its own is the one completion wait. Existing busy-loop and poll-guard verdicts are covered by wait-loop-deny.test.mjs and poll-guard.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf, readJsonl } from './helpers.mjs';
import { followScan, followWaitDeny, followEndsOnItsOwn } from '../hooks/lib/follow-wait.mjs';
import { followDenyReason } from '../hooks/lib/loop-alternatives.mjs';
import { isDesignedDeny } from '../hooks/lib/designed-denies.mjs';
import { waitLoopDeny } from '../hooks/lib/busy-loop.mjs';
import { workerWaitPattern } from '../hooks/lib/poll-guard.mjs';

// The command the 0.36.6 post-release check found a worker running right after a refused wait loop (foreground, bounded, stops at the first match).
const EVIDENCE = 'timeout 590 tail -n +1 -f /tmp/tasks/b5ikqhg20.output | grep -m1 -A8 "^exit "';

const NL = String.fromCharCode(10);

// Follows with nothing that ends them: refused, foreground or background.
const WATCHERS = [
  ['bash', 'tail -f /work/job/out.log'],
  ['bash', 'tail -F /work/job/out.log'],
  ['bash', 'tail --follow /work/job/out.log'],
  ['bash', 'tail --follow=name --retry /work/job/out.log'],
  ['bash', 'tail -n 20 -f /work/job/out.log'],
  ['bash', 'tail -fn0 /work/job/out.log'],
  ['bash', 'tail -f /work/job/out.log | grep --line-buffered ERROR'],
  ['bash', 'tail -f /work/job/out.log | grep ERROR | cut -c1-80'],
  ['bash', 'tail -f /work/job/out.log | awk \'/ERROR/ {print}\''],
  ['bash', "tail -f /work/job/out.log | sed -n '/ERROR/p'"],
  ['bash', 'tail -f /work/job/out.log | tee /work/copy.log'],
  ['bash', 'tail -f /work/job/out.log > /work/copy.log'],
  ['bash', 'cd /work && tail -f job/out.log'],
  ['bash', 'bash -c "tail -f /work/job/out.log | grep ERROR"'],
  ['bash', 'docker logs -f web'],
  ['bash', 'docker compose -f stack.yml logs --follow api'],
  ['bash', 'kubectl logs -f pod/api'],
  ['bash', 'journalctl -fu myservice'],
  ['powershell', 'Get-Content C:\\work\\job.log -Wait'],
  ['powershell', 'Get-Content C:\\work\\job.log -Tail 5 -Wait'],
  ['powershell', 'gc C:\\work\\job.log -Wait | Select-String ERROR'],
  ['powershell', 'pwsh -Command "Get-Content C:\\work\\job.log -Wait"'],
];

// Follows that end on their own: the one completion wait.
const ENDS = [
  ['bash', EVIDENCE],
  ['bash', 'tail -f /work/job/out.log | grep -m1 DONE'],
  ['bash', 'tail -f /work/job/out.log | grep -q DONE'],
  ['bash', 'tail -F /work/job/out.log | grep -qE "DONE|FAILED"'],
  ['bash', 'tail -f /work/job/out.log | grep --max-count=1 DONE'],
  ['bash', 'tail -f /work/job/out.log | head -n 1'],
  ['bash', "tail -f /work/job/out.log | sed -n '/DONE/q'"],
  ['bash', "tail -f /work/job/out.log | awk '/DONE/ {print; exit}'"],
  ['bash', 'timeout 300 tail -f /work/job/out.log'],
  ['bash', 'timeout 100 bash -c "tail -f /work/job/out.log | grep ERROR"'],
  ['bash', 'timeout 60 tail --pid=4242 -f /dev/null'],
  ['bash', 'kubectl logs -f pod/api | grep -m1 ready'],
  ['powershell', 'Get-Content C:\\work\\job.log -Tail 1 -Wait | Select-Object -First 1'],
  ['powershell', 'Get-Content C:\\work\\job.log -Wait | Select-String DONE -Quiet'],
  ['powershell', 'Get-Content C:\\work\\job.log -Wait | ForEach-Object { if ($_ -match "DONE") { break } }'],
];

// Not a follow, a follow inside text, or a follow into something this cannot read: never refused.
const FINE = [
  ['bash', 'tail -n 50 /work/job/out.log'],
  ['bash', 'tail /work/job/out.log'],
  ['bash', 'tail -n +1 /work/job/out.log | grep DONE'],
  ['bash', 'tail -c 200 /work/job/out.log'],
  ['bash', 'grep -m1 DONE /work/job/out.log'],
  ['bash', 'grep -c ERROR /work/job/build.log'],
  ['bash', 'cat /work/job/build.log | grep ERROR'],
  ['bash', 'echo "tail -f /work/job/out.log"'],
  ['bash', "echo 'run tail -f out.log later'"],
  ['bash', 'git log --grep="tail -f"'],
  ['bash', ['cat <<EOF', 'tail -f /work/job/out.log', 'docker logs -f web', 'EOF'].join(NL)],
  ['bash', ['cat > notes.md <<\'EOF\'', 'Use tail -f to watch.', 'EOF'].join(NL)],
  ['bash', '# tail -f /work/job/out.log'],
  ['bash', 'man tail'],
  ['bash', 'docker logs web'],
  ['bash', 'docker logs --tail 50 web'],
  ['bash', 'docker compose -f stack.yml logs api'],
  ['bash', 'kubectl logs pod/api'],
  ['bash', 'kubectl logs --follow=false pod/api'],
  ['bash', 'journalctl -F _SYSTEMD_UNIT'],
  ['bash', 'tail -f /work/job/out.log | python3 handler.py'],
  ['bash', 'tail -f /work/job/out.log | while read -r l; do echo "$l"; done'],
  ['powershell', 'Get-Content C:\\work\\job.log -Tail 20'],
  ['powershell', 'Get-Content C:\\work\\job.log'],
  ['powershell', 'Write-Host "Get-Content x.log -Wait"'],
  ['powershell', 'Start-Process notepad -Wait'],
  ['powershell', ['@\'', 'Get-Content x.log -Wait', '\'@ | Set-Content run.ps1'].join(NL)],
];

for (const [shell, cmd] of WATCHERS) {
  test(`follow-wait: refused (${shell}): ${cmd.slice(0, 70)}`, () => {
    const r = followWaitDeny(cmd, shell);
    assert.equal(r?.kind, 'follow', cmd);
    assert.equal(followWaitDeny(cmd, shell, { background: true })?.kind, 'follow', 'a watcher is refused in the background too');
    assert.equal(followEndsOnItsOwn(cmd), false, cmd);
  });
}

for (const [shell, cmd] of ENDS) {
  test(`follow-wait: a follow that ends on its own is the one wait, not refused (${shell}): ${cmd.slice(0, 70)}`, () => {
    for (const background of [false, true]) assert.equal(followWaitDeny(cmd, shell, { background }), null, `${background}: ${cmd}`);
    assert.equal(followEndsOnItsOwn(cmd), true, cmd);
    assert.equal(followScan(cmd, shell)?.watchers, 0, cmd);
  });
}

for (const [shell, cmd] of FINE) {
  test(`follow-wait: not refused (${shell}): ${cmd.split('\n')[0].slice(0, 70)}`, () => {
    for (const background of [false, true]) assert.equal(followWaitDeny(cmd, shell, { background }), null, cmd);
    assert.equal(followEndsOnItsOwn(cmd), false, cmd);
  });
}

test('follow-wait: a follow in a command that also loops is judged by the loop guard first; the loop kinds are unchanged', () => {
  assert.equal(waitLoopDeny('until tail -f log | grep -q done; do :; done', 'bash')?.kind, 'output');
  assert.equal(waitLoopDeny(EVIDENCE, 'bash'), null, 'the follow guard, not the loop guard, owns the evidence command');
});

test('follow-wait: the deny text names the loop table\'s replacements and is a designed deny', () => {
  const why = followDenyReason('C:\\Users\\x\\plug\\');
  assert.match(why, /^\[agent-companion\] Refused: following a log or output/);
  assert.match(why, /run_in_background/);
  assert.match(why, /timeout <s> tail -f <file> \| grep -m1 <marker>/);
  assert.match(why, /timeout <s> <cmd>/);
  assert.match(why, /node "C:\/Users\/x\/plug\/scripts\/pr-wait\.mjs" <pr\|branch\|sha>/);
  assert.ok(why.length < 900, `${why.length} chars`);
  assert.ok(isDesignedDeny(why), 'a designed deny, not a hook error');
  assert.doesNotMatch(why, /\u2014/);
});

test('follow-wait: the worker one-wait rule gives a foreground follow that ends on its own its foreground treatment, and a background one none', () => {
  assert.equal(workerWaitPattern(EVIDENCE)?.kind, 'follow');
  assert.equal(workerWaitPattern(EVIDENCE, { background: true }), null, 'a background wait is the sanctioned one');
  assert.equal(workerWaitPattern('tail -f /work/job/out.log'), null, 'a watcher is refused by the busy-loop step, not noticed here');
  assert.equal(workerWaitPattern('tail -n 50 /work/job/out.log'), null);
  assert.equal(workerWaitPattern('echo "tail -f x | grep -m1 y"'), null);
});

// ---- the hooks ------------------------------------------------------------------------------------------------------------
const payload = (tool, input) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-fw', tool_name: tool,
  tool_input: input, permission_mode: 'bypassPermissions', cwd: process.env.AGENT_COMPANION_HOME_OVERRIDE,
});

test('follow-wait hook: bash-tail refuses a watcher (Bash and PowerShell, foreground and background) and logs it in the busy-loop rows', () => {
  const fx = makeFixture();
  try {
    const cases = [
      ['Bash', { command: 'tail -f /work/job/out.log' }],
      ['Bash', { command: 'tail -f /work/job/out.log', run_in_background: true }],
      ['Bash', { command: 'tail -f /work/job/out.log | grep --line-buffered ERROR', run_in_background: true }],
      ['Bash', { command: 'docker logs -f web' }],
      ['PowerShell', { command: 'Get-Content C:\\w\\o.log -Wait' }],
    ];
    for (const [tool, input] of cases) {
      const r = runHook('hooks/bash-tail.mjs', payload(tool, input));
      assert.equal(decisionOf(r.json), 'deny', `${tool}: ${JSON.stringify(input)}`);
      const why = r.json.hookSpecificOutput.permissionDecisionReason;
      assert.match(why, /^\[agent-companion\] Refused: following a log or output/);
      assert.match(why, /pr-wait\.mjs/);
      assert.equal(r.json.hookSpecificOutput.updatedInput, undefined);
    }
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
    assert.equal(rows.filter((x) => x.guard === 'busy-loop' && x.outcome === 'deny').length, cases.length);
    const gate = readJsonl(join(fx.stateDir, 'telemetry', 'resource-gate.jsonl')).filter((x) => x.event === 'busy-loop-denied');
    assert.deepEqual(gate.map((x) => x.kind), cases.map(() => 'loop-follow'));
  } finally { fx.cleanup(); }
});

test('follow-wait hook: the evidence command and a backgrounded single wait are not refused; neither are the false-positive shapes', () => {
  const fx = makeFixture();
  try {
    const inputs = [
      { command: EVIDENCE },
      { command: EVIDENCE, run_in_background: true },
      { command: 'tail -f /work/job/out.log | grep -m1 DONE', run_in_background: true },
      { command: 'timeout 300 tail -f /work/job/out.log', run_in_background: true },
      { command: 'tail -n 50 /work/job/out.log' },
      { command: 'tail /work/job/out.log' },
      { command: 'grep ERROR /work/job/build.log' },
      { command: 'echo "tail -f /work/job/out.log"' },
      { command: ['cat <<EOF', 'tail -f /work/job/out.log', 'EOF'].join(NL) },
    ];
    for (const input of inputs) {
      const r = runHook('hooks/bash-tail.mjs', payload('Bash', input));
      assert.notEqual(decisionOf(r.json), 'deny', JSON.stringify(input));
    }
    const ps = runHook('hooks/bash-tail.mjs', payload('PowerShell', { command: 'Get-Content C:\\w\\o.log -Tail 1 -Wait | Select-Object -First 1' }));
    assert.notEqual(decisionOf(ps.json), 'deny');
  } finally { fx.cleanup(); }
});

test('follow-wait hook: Monitor still accepts a stream; poll_guard_busy_loop=warn only notes, off and poll_guard=false skip the guard', () => {
  const fx = makeFixture();
  try {
    const mon = runHook('hooks/poll-guard.mjs', payload('Monitor', { command: 'tail -f /work/job/out.log | grep --line-buffered ERROR', description: 'stream', timeout_ms: 60000, persistent: false }));
    assert.notEqual(decisionOf(mon.json), 'deny', 'Monitor is for a stream of events');
    const sh = payload('Bash', { command: 'tail -f /work/job/out.log' });
    for (const env of [{ CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'off' }, { CLAUDE_PLUGIN_OPTION_POLL_GUARD: 'false' }, { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'warn' }]) {
      const r = runHook('hooks/bash-tail.mjs', sh, { env });
      assert.notEqual(decisionOf(r.json), 'deny', JSON.stringify(env));
    }
  } finally { fx.cleanup(); }
});
