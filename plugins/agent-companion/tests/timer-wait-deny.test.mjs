// 0.36.13: a command that only waits for the clock is refused (sleep infinity, a background whole-command sleep, a follow of /dev/null
// or nul with no --pid); the sanctioned waits and pacing sleeps stay allowed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf, readJsonl } from './helpers.mjs';
import { followWaitDeny, followEndsOnItsOwn } from '../hooks/lib/follow-wait.mjs';
import { timerWaitDeny, waitLoopDeny } from '../hooks/lib/busy-loop.mjs';
import { timerDenyReason } from '../hooks/lib/loop-alternatives.mjs';

test('timer: a follow of the null device with no --pid is refused, with or without timeout', () => {
  const bash = [
    'timeout 590 tail -f /dev/null; true',
    'tail -f /dev/null',
    'timeout 590 tail -n 1 -f /dev/null',
    'timeout 60 tail -F /dev/null | grep -m1 X',
    'tail -f "/dev/null"',
  ];
  for (const c of bash) {
    const d = followWaitDeny(c);
    assert.equal(d?.kind, 'follow', c);
    assert.equal(d.nullSource, true, c);
  }
  for (const c of ['Get-Content NUL -Wait', 'timeout /t 5 | Out-Null; Get-Content nul -Wait', 'Get-Content -Path $null -Wait -Tail 1']) {
    assert.equal(followWaitDeny(c, 'powershell')?.nullSource, true, c);
  }
});

test('timer: --pid beats the null-source rule, with and without timeout', () => {
  for (const c of [
    'tail --pid=1234 -f /dev/null',
    'timeout 590 tail --pid=1234 -f /dev/null',
    'timeout 280 tail --pid=$(pgrep -n grep) -f /dev/null; cat out',
    'timeout 200 tail --pid 24792 -f /dev/null 2>/dev/null; cat run.out',
  ]) {
    assert.equal(followWaitDeny(c), null, c);
    assert.equal(timerWaitDeny(c, 'bash', { background: true }), null, c);
  }
  assert.equal(followEndsOnItsOwn('timeout 590 tail --pid=1234 -f /dev/null'), true);
});

test('timer: sleep infinity and a whole-command background sleep are refused', () => {
  for (const c of ['sleep infinity', 'sleep inf', 'timeout 600 sleep infinity', 'echo go; sleep infinity']) {
    assert.deepEqual(timerWaitDeny(c, 'bash'), { kind: 'timer', count: 1 }, c);
  }
  for (const c of ['sleep 590', 'sleep 30', 'sleep 430; echo "wave check due $(date)"', 'sleep 5m', 'sleep 300 && cat /w/out.log']) {
    assert.equal(timerWaitDeny(c, 'bash', { background: true })?.kind, 'timer', c);
  }
  for (const c of ['Start-Sleep 600', 'Start-Sleep -Seconds 120', 'Start-Sleep 60; Write-Host done', 'sleep 90; Get-Content C:\\w\\o.log']) {
    assert.equal(timerWaitDeny(c, 'powershell', { background: true })?.kind, 'timer', c);
  }
});

test('timer: foreground sleeps, short and pacing sleeps, and sleeps inside scripts stay allowed', () => {
  assert.equal(timerWaitDeny('sleep 590', 'bash'), null, 'foreground belongs to the one-wait notice');
  for (const c of [
    'sleep 5', 'sleep 29', 'Start-Sleep 1', 'Start-Sleep -Milliseconds 500', 'sleep 2; echo ok',
    'git push && sleep 60 && gh run list',
    'taskkill /PID 12 /F; Start-Sleep -Seconds 40; node run.mjs',
    'sleep 60; node check.mjs',
    'echo "sleep infinity"',
    'node build.mjs\nsleep 120\nnode test.mjs',
  ]) {
    assert.equal(timerWaitDeny(c, 'bash', { background: true }), null, c);
  }
});

test('timer: sleep infinity inside a heredoc body is not judged, one outside it is', () => {
  const body = "cat > t.sh <<'EOF'\n#!/bin/sh\nserver &\nsleep infinity\nEOF\nchmod +x t.sh";
  assert.equal(timerWaitDeny(body, 'bash'), null);
  assert.equal(timerWaitDeny(body + '\nsleep infinity', 'bash')?.kind, 'timer');
});

test('timer: sanctioned waits and ordinary follows stay allowed', () => {
  for (const c of [
    'timeout 590 tail -f /work/job/out.log | grep -m1 X',
    'tail -f /work/job/out.log | head -1',
    'timeout 60 tail -f /work/job/out.log &',
    'tail -n 20 /work/job/out.log 2>/dev/null',
    'tail -n 20 -f /work/job/out.log 2>/dev/null | grep -m1 X',
    'cmd >/dev/null 2>&1 && tail -c 100 out.log',
  ]) {
    assert.equal(followWaitDeny(c), null, c);
    assert.equal(timerWaitDeny(c, 'bash', { background: true }), null, c);
  }
  for (const c of ['Wait-Process -Id 4242 -Timeout 300', 'node scripts/pr-wait.mjs 42', 'gh run watch 123 --exit-status']) {
    assert.equal(followWaitDeny(c, 'powershell'), null, c);
    assert.equal(timerWaitDeny(c, 'powershell', { background: true }), null, c);
    assert.equal(waitLoopDeny(c, 'powershell'), null, c);
  }
});

test('timer: the deny text names the sanctioned wait and never a Monitor loop', () => {
  const t = timerDenyReason('C:/p');
  assert.match(t, /run_in_background/);
  assert.match(t, /tail --pid/);
  assert.match(t, /Wait-Process/);
  assert.match(t, /pr-wait\.mjs/);
  assert.match(t, /never gh run watch/);
  assert.match(t, /end the turn/);
  assert.doesNotMatch(t, /monitor/i);
});

const payload = (tool, input) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-tw', tool_name: tool,
  tool_input: input, permission_mode: 'bypassPermissions', cwd: process.env.AGENT_COMPANION_HOME_OVERRIDE,
});

test('timer hook: bash-tail refuses the timers with the timer text, logs them, and lets the allowed shapes through', () => {
  const fx = makeFixture();
  try {
    const deny = [
      ['Bash', { command: 'timeout 590 tail -f /dev/null; true', run_in_background: true }, 'loop-timer'],
      ['Bash', { command: 'timeout 590 tail -f /dev/null; true' }, 'loop-timer'],
      ['PowerShell', { command: 'Get-Content NUL -Wait' }, 'loop-timer'],
      ['Bash', { command: 'sleep infinity' }, 'loop-timer'],
      ['Bash', { command: 'sleep 300', run_in_background: true }, 'loop-timer'],
      ['PowerShell', { command: 'Start-Sleep 600', run_in_background: true }, 'loop-timer'],
    ];
    for (const [tool, input] of deny) {
      const r = runHook('hooks/bash-tail.mjs', payload(tool, input));
      assert.equal(decisionOf(r.json), 'deny', JSON.stringify(input));
      const why = r.json.hookSpecificOutput.permissionDecisionReason;
      assert.match(why, /only waits for the clock/);
      assert.doesNotMatch(why, /monitor/i);
    }
    const gate = readJsonl(join(fx.stateDir, 'telemetry', 'resource-gate.jsonl')).filter((x) => x.event === 'busy-loop-denied');
    assert.deepEqual(gate.map((x) => x.kind), deny.map((d) => d[2]));
    const allow = [
      { command: 'timeout 590 tail --pid=1234 -f /dev/null', run_in_background: true },
      { command: 'timeout 590 tail --pid=1234 -f /dev/null' },
      { command: 'timeout 590 tail -f /work/job/out.log | grep -m1 X', run_in_background: true },
      { command: 'sleep 2; echo ok', run_in_background: true },
      { command: 'tail -n 5 out.log 2>/dev/null' },
    ];
    for (const input of allow) {
      const r = runHook('hooks/bash-tail.mjs', payload('Bash', input));
      assert.notEqual(decisionOf(r.json), 'deny', JSON.stringify(input));
    }
  } finally { fx.cleanup(); }
});
