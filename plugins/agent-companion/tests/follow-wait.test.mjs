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
    assert.equal(followEndsOnItsOwn(cmd), false, cmd);
  });
}

for (const [shell, cmd] of ENDS) {
  test(`follow-wait: a follow that ends on its own is the one wait, not refused (${shell}): ${cmd.slice(0, 70)}`, () => {
    assert.equal(followWaitDeny(cmd, shell), null, cmd);
    assert.equal(followEndsOnItsOwn(cmd), true, cmd);
    assert.equal(followScan(cmd, shell)?.watchers, 0, cmd);
  });
}

for (const [shell, cmd] of FINE) {
  test(`follow-wait: not refused (${shell}): ${cmd.split('\n')[0].slice(0, 70)}`, () => {
    assert.equal(followWaitDeny(cmd, shell), null, cmd);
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

// ---- 0.36.11 fix round: substitutions, wrappers, sleep kind, awk, timeout, PowerShell sinks, deny text, size guard ----------
test('follow-wait: a follow inside a command substitution is read, not hidden by its pipe', () => {
  assert.equal(followWaitDeny('tail -f $(ls -t logs/* | head -1)')?.kind, 'follow');
  assert.equal(followWaitDeny('tail -f `ls -t logs/* | head -1`')?.kind, 'follow');
  assert.equal(followWaitDeny('echo $(tail -f x)')?.kind, 'follow', 'a follow inside a substitution is still a follow');
  assert.equal(followWaitDeny('tail -n 5 $(ls -t logs/* | head -1)'), null, 'no follow flag, nothing to refuse');
});

test('follow-wait: wrappers around an unbounded follow are refused; the bounded form is allowed', () => {
  const unbounded = [
    'sudo tail -f /var/log/x',
    'sudo -u u tail -f /var/log/x',
    "ssh host 'tail -f x'",
    'docker exec c tail -f x',
    'podman exec c tail -f x',
    'kubectl exec p -- tail -f x',
    'ls *.log | xargs tail -f',
  ];
  for (const cmd of unbounded) assert.equal(followWaitDeny(cmd)?.kind, 'follow', cmd);
  const bounded = [
    'sudo -u u timeout 60 tail -f x',
    "ssh host 'tail -f x | grep -m1 y'",
    'docker exec c timeout 60 tail -f x',
    'kubectl exec p -- tail -f x | grep -m1 y',
    'ls *.log | xargs timeout 60 tail -f',
    'sudo -u u tail -n 5 x',
    'docker exec c ls /x',
  ];
  for (const cmd of bounded) assert.equal(followWaitDeny(cmd), null, cmd);
});

test('follow-wait: a mixed sleep and bounded follow keeps the sleep kind', () => {
  assert.equal(workerWaitPattern('sleep 60; tail -f x | grep -m1 y')?.kind, 'sleep');
  assert.equal(workerWaitPattern('tail -f x | grep -m1 y')?.kind, 'follow');
});

test('follow-wait: awk counts as a stop only when exit is a statement', () => {
  assert.equal(followWaitDeny("tail -f x | awk '/exit code/ {print}'")?.kind, 'follow', 'exit inside a pattern is text');
  assert.equal(followWaitDeny("tail -f x | awk '/x/{exit}'"), null);
  assert.equal(followWaitDeny("tail -f x | awk '/x/ {print; exit}'"), null);
});

test('follow-wait: a timeout in front of a later pipe stage bounds the follow', () => {
  assert.equal(followWaitDeny('tail -f x | timeout 5 grep E'), null);
  assert.equal(followWaitDeny('tail -f x | grep E')?.kind, 'follow');
});

test('follow-wait: PowerShell -Wait:$false is no follow; a follow into a file sink is still unbounded', () => {
  assert.equal(followWaitDeny('Get-Content x -Wait:$false', 'powershell'), null);
  assert.equal(followWaitDeny('Get-Content x -Wait', 'powershell')?.kind, 'follow');
  for (const sink of ['Out-File y', 'Set-Content y', 'Add-Content y', 'Tee-Object y']) {
    assert.equal(followWaitDeny(`Get-Content x -Wait | ${sink}`, 'powershell')?.kind, 'follow', sink);
  }
});

test('follow-wait: a backgrounded unbounded follow is refused, a bounded one is not', () => {
  assert.equal(followWaitDeny('tail -f x &')?.kind, 'follow');
  assert.equal(followWaitDeny('timeout 60 tail -f x &'), null);
});

test('follow-wait: the deny text does not claim a load it does not cause, never suggests Monitor, and gives PowerShell its own form', () => {
  const bash = followDenyReason('C:/p');
  const ps = followDenyReason('C:/p', { tool: 'PowerShell' });
  for (const why of [bash, ps]) {
    assert.doesNotMatch(why, /loads the whole PC/);
    assert.doesNotMatch(why, /Monitor/);
  }
  assert.match(bash, /timeout <s> tail -f <file> \| grep -m1 <marker>/);
  assert.doesNotMatch(bash, /Select-Object/);
  assert.match(ps, /Get-Content <file> -Wait \| Select-Object -First 1/);
  assert.doesNotMatch(ps, /tail -f <file> \| grep/);
});

test('follow-wait hook: a PowerShell caller gets the PowerShell replacement, the denial row says follow, and a backgrounded follow is refused', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', payload('PowerShell', { command: 'Get-Content C:\\w\\o.log -Wait' }));
    assert.equal(decisionOf(r.json), 'deny');
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /Select-Object -First 1/);
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).filter((x) => x.guard === 'busy-loop');
    assert.equal(rows.length, 1);
    const text = JSON.stringify(rows[0]);
    assert.match(text, /unbounded follow/);
    assert.doesNotMatch(text, /wait loop/);
    const bg = runHook('hooks/bash-tail.mjs', payload('Bash', { command: 'tail -f x &' }));
    assert.equal(decisionOf(bg.json), 'deny');
  } finally { fx.cleanup(); }
});

test('follow-wait: an input over the scan size guard returns quickly and fails open', () => {
  const huge = 'tail -f ' + 'x '.repeat(40000);
  assert.ok(huge.length > 60000);
  const t0 = Date.now();
  assert.equal(followScan(huge), null);
  assert.equal(followWaitDeny(huge), null);
  assert.ok(Date.now() - t0 < 500, `${Date.now() - t0} ms`);
  assert.equal(followWaitDeny('tail -f ' + 'x '.repeat(100))?.kind, 'follow', 'a long but under-guard command is still judged');
});
