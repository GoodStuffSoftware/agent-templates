// 0.36.6: a shell loop (or a Monitor command) that re-checks a file, a log, CI or a process is refused at any sleep length,
// and the refusal names the one alternative that fits what the loop waits on. Loops that are no wait stay allowed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf, readJsonl } from './helpers.mjs';
import { waitLoopDeny } from '../hooks/lib/busy-loop.mjs';
import { loopDenyReason, LOOP_KINDS } from '../hooks/lib/loop-alternatives.mjs';
import { isDesignedDeny } from '../hooks/lib/designed-denies.mjs';

const SLEEPS = [null, 1, 5, 30]; // null: no pause at all

// What each kind's reason must name (its own alternative, and nothing of the others).
const NAMES = {
  output: [/run_in_background/, /timeout <s> <cmd>/, /notifies when it exits/, /never reads a task output file/],
  ci: [/pr-wait\.mjs/, /run_in_background/, /exit 2/],
  process: [/Wait-Process -Id <pid> -Timeout <s>/, /no loop around it/],
  file: [/WaitForChanged/, /timeoutMs/, /no loop around it/],
  agent: [/Spawn the subagent in the background/, /task notification/],
  generic: [/run_in_background and a timeout/, /end the turn/, /SendMessage/],
};

// [kind, tool, build(sleepLine) -> command]. sleepLine is '' (no pause) or the shell's own sleep for 1, 5 or 30 seconds.
const bashSleep = (n) => (n ? ` sleep ${n};` : '');
const psSleep = (n) => (n ? ` Start-Sleep -Seconds ${n};` : '');
const BASH_SHAPES = [
  ['output', (n) => `until grep -q "ALL DONE" /work/job/tasks/bq81x2.output; do${bashSleep(n) || ' :;'} done`],
  ['output', (n) => `while true; do tail -5 /work/job/tasks/bq81x2.output;${bashSleep(n)} done`],
  ['output', (n) => `until [ -s /work/job/build.log ]; do${bashSleep(n) || ' :;'} done`],
  ['output', (n) => `while ! cat /work/job/out.txt | grep -q ok; do${bashSleep(n) || ' :;'} done`],
  ['output', (n) => `until head -c 1 /work/job/out.log >/dev/null; do${bashSleep(n) || ' :;'} done`],
  ['output', (n) => `while [ "$(wc -l < /work/job/out.log)" -lt 5 ]; do${bashSleep(n) || ' :;'} done`],
  ['file', (n) => `while [ ! -f /work/job/.lock-done ]; do${bashSleep(n) || ' :;'} done`],
  ['file', (n) => `until test -f /work/job/marker; do${bashSleep(n) || ' :;'} done`],
  ['file', (n) => `while ls /work/job/lock >/dev/null 2>&1; do${bashSleep(n) || ' :;'} done`],
  ['file', (n) => `until [[ -e /work/job/ready ]]; do${bashSleep(n) || ' :;'} done`],
  ['file', (n) => `while stat /work/job/lock >/dev/null; do${bashSleep(n) || ' :;'} done`],
  ['ci', (n) => `until gh run view 123 --json status | grep -q completed; do${bashSleep(n) || ' :;'} done`],
  ['ci', (n) => `while gh pr checks 7 | grep -q pending; do${bashSleep(n) || ' :;'} done`],
  ['process', (n) => `while kill -0 4242 2>/dev/null; do${bashSleep(n) || ' :;'} done`],
  ['process', (n) => `while ps -p 4242 >/dev/null; do${bashSleep(n) || ' :;'} done`],
  ['process', (n) => `until ! tasklist | grep -q node; do${bashSleep(n) || ' :;'} done`],
  ['agent', (n) => `until grep -q done /work/job/subagents/agent-one.jsonl; do${bashSleep(n) || ' :;'} done`],
  ['output', (n) => `for ((;;)); do tail -2 /work/job/out.log;${bashSleep(n)} done`],
];
const PS_SHAPES = [
  ['output', (n) => `while ($true) { Get-Content C:\\work\\tasks\\b1.output -Tail 5;${psSleep(n)} }`],
  ['output', (n) => `while (-not (Select-String -Path C:\\work\\job.log -Pattern DONE -Quiet)) {${psSleep(n) || ' '} }`],
  ['output', (n) => `do {${psSleep(n)} $t = Get-Content C:\\work\\job.log } until ($t -match 'DONE')`],
  ['file', (n) => `while (-not (Test-Path C:\\work\\job.lock)) {${psSleep(n)} }`],
  ['file', (n) => `while (Test-Path C:\\work\\job.lock) {${psSleep(n)} }`],
  ['file', (n) => `do {${psSleep(n)} } while (Get-Item C:\\work\\marker -ErrorAction SilentlyContinue)`],
  ['file', (n) => `for (;;) { if (Test-Path C:\\work\\ready) { break };${psSleep(n)} }`],
  ['ci', (n) => `while ((gh run view 123 --json status | Out-String) -notmatch 'completed') {${psSleep(n)} }`],
  ['process', (n) => `while (Get-Process -Id 4242 -ErrorAction SilentlyContinue) {${psSleep(n)} }`],
  ['process', (n) => `while (tasklist | Select-String node) {${psSleep(n)} }`],
  ['agent', (n) => `while (-not (Select-String -Path C:\\work\\subagents\\agent-one.jsonl -Pattern done)) {${psSleep(n)} }`],
];

for (const [kind, build] of BASH_SHAPES) {
  for (const n of SLEEPS) {
    const cmd = build(n);
    test(`wait-loop deny: bash ${kind} loop, sleep ${n ?? 'none'}: ${cmd.slice(0, 60)}`, () => {
      const r = waitLoopDeny(cmd, 'bash');
      assert.ok(r, cmd);
      assert.equal(r.kind, kind, cmd);
      for (const re of NAMES[kind]) assert.match(loopDenyReason(r.kind, 'C:/plug'), re);
      // Monitor takes the same command: refused too.
      const m = waitLoopDeny(cmd, 'bash', { monitor: true });
      assert.equal(m?.kind, kind, `Monitor: ${cmd}`);
    });
  }
}

for (const [kind, build] of PS_SHAPES) {
  for (const n of SLEEPS) {
    const cmd = build(n);
    test(`wait-loop deny: PowerShell ${kind} loop, sleep ${n ?? 'none'}: ${cmd.slice(0, 60)}`, () => {
      const r = waitLoopDeny(cmd, 'powershell');
      assert.ok(r, cmd);
      assert.equal(r.kind, kind, cmd);
      for (const re of NAMES[kind]) assert.match(loopDenyReason(r.kind, 'C:/plug', { tool: 'PowerShell' }), re);
    });
  }
}

test('wait-loop deny: every reason is two lines or so, names its own alternative only, and carries the plugin path for CI', () => {
  for (const kind of LOOP_KINDS) {
    const why = loopDenyReason(kind, 'C:\\Users\\x\\plug\\');
    assert.ok(why.length < 700, `${kind}: ${why.length} chars`);
    assert.match(why, /^\[agent-companion\] Refused: a shell loop that re-checks /);
    assert.match(why, /never in a loop/);
    assert.ok(isDesignedDeny(why), `${kind}: a designed deny, not a hook error`);
    for (const re of NAMES[kind]) assert.match(why, re, kind);
    // No alternative is itself a watcher or a poll.
    assert.doesNotMatch(why, /every \d+ ?s|interval|fs\.watch|Monitor with/i, kind);
  }
  assert.match(loopDenyReason('ci', 'C:\\Users\\x\\plug\\'), /node "C:\/Users\/x\/plug\/scripts\/pr-wait\.mjs" <pr\|branch\|sha>/);
  const mon = loopDenyReason('generic', '', { tool: 'Monitor' });
  assert.match(mon, /^\[agent-companion\] Refused: Monitor with a loop that re-checks/);
  assert.ok(isDesignedDeny(mon));
});

test('wait-loop deny: Monitor refuses any loop that re-checks, named or not; a stream is not a loop', () => {
  assert.equal(waitLoopDeny('until curl -sf localhost:8080/health; do sleep 2; done', 'bash', { monitor: true })?.kind, 'generic');
  assert.equal(waitLoopDeny('while true; do curl -s localhost/x; sleep 30; done', 'bash', { monitor: true })?.kind, 'generic');
  assert.equal(waitLoopDeny('while true; do sleep 60; done', 'bash', { monitor: true })?.kind, 'generic');
  for (const stream of [
    'tail -f /work/job/out.log | grep --line-buffered ERROR',
    'tail -f /work/job/out.log | while read -r l; do echo "$l"; done',
    'journalctl -f | grep --line-buffered fail',
    'echo hi',
    'for f in a b c; do echo $f; done',
    'i=0; while [ $i -lt 3 ]; do echo $i; i=$((i+1)); done',
  ]) assert.equal(waitLoopDeny(stream, 'bash', { monitor: true }), null, stream);
});

// ---- loops that are no wait: never denied ----------------------------------------------------------------------------
const FINE_BASH = [
  'for f in a.log b.log c.log; do tail -5 "$f"; done',
  'for f in $(ls /work/job); do cat "$f"; done',
  'for f in /work/job/*.txt; do grep -c x "$f"; done',
  'for ((i=0; i<3; i++)); do cat f$i; done',
  'while read -r f; do tail -1 "$f"; done < /work/job/list',
  'cat /work/job/list | while IFS= read -r f; do ls "$f"; done',
  'i=0; while [ $i -lt 3 ]; do i=$((i+1)); done',
  'while [ $i -lt 3 ]; do cat f$i; i=$((i+1)); done',
  'p=$$; while [ -n "$p" ] && [ "$p" != 1 ]; do echo $p; p=$(ps -o ppid= -p $p | tr -d " "); done',
  'while [ $# -gt 0 ]; do case "$1" in -f) shift;; *) break;; esac; done',
  'n=0; while true; do n=$((n+1)); [ $n -ge 3 ] && break; done',
  'while getopts "ab:" o; do echo $o; done',
  'echo "until [ -f x ]; do :; done"',
  "echo 'while true; do tail f; done'",
  'git commit -m "wait until the file is there; loop done"',
  'tail -5 /work/job/out.log',
  'ls /work/job',
  'sleep 5; cat /work/job/out.log',
  ['cat <<EOF', 'until [ -f x ]; do :; done', 'EOF'].join('\n'),
];
const FINE_PS = [
  'foreach ($f in Get-ChildItem C:\\work) { Get-Content $f.FullName -Tail 5 }',
  'Get-ChildItem C:\\work | ForEach-Object { Get-Content $_.FullName }',
  'for ($i = 0; $i -lt 3; $i++) { Get-Content C:\\work\\f$i.txt }',
  'while ($p) { Write-Host $p; $p = (Get-CimInstance Win32_Process -Filter "ProcessId=$p").ParentProcessId }',
  'while ($p -and $p -ne 0) { $proc = Get-Process -Id $p; $p = (Get-CimInstance Win32_Process -Filter "ProcessId=$p").ParentProcessId }',
  'while ($i -lt 5) { $i++ }',
  'while ($i -lt 5) { $f = Get-Item "a$i.txt"; $i++ }',
  'do { $dir = Split-Path $dir } until (Test-Path (Join-Path $dir ".git"))',
  'while ($true) { $l = $r.ReadLine(); if ($null -eq $l) { break } }',
  'Get-Content C:\\work\\job.log -Tail 5',
  'Write-Output "while ($true) { Test-Path x }"',
  "@'\nit's a script\nwhile ($true) { Test-Path x }\n'@ | Set-Content f.ps1",
];

for (const cmd of FINE_BASH) {
  test(`wait-loop deny: bash is not denied: ${cmd.split('\n')[0].slice(0, 70)}`, () => {
    assert.equal(waitLoopDeny(cmd, 'bash'), null, cmd);
  });
}
for (const cmd of FINE_PS) {
  test(`wait-loop deny: PowerShell is not denied: ${cmd.split('\n')[0].slice(0, 70)}`, () => {
    assert.equal(waitLoopDeny(cmd, 'powershell'), null, cmd);
  });
}

test('wait-loop deny: a chain walk is no poll, so it is never denied (the 0.36.4 pause fix used to add a Start-Sleep to it)', () => {
  const walk = 'while ($p) { Write-Host $p; $p = (Get-CimInstance Win32_Process -Filter "ProcessId=$p").ParentProcessId }';
  assert.equal(waitLoopDeny(walk, 'powershell'), null);
  const bashWalk = 'p=$$; while [ -n "$p" ]; do echo $p; p=$(ps -o ppid= -p $p); done';
  assert.equal(waitLoopDeny(bashWalk, 'bash'), null);
  // A real poll that assigns from outside state without reading its own value is still a poll.
  const poll = 'while ($st -ne "done") { $st = (gh run view 1 --json status).status }';
  assert.equal(waitLoopDeny(poll, 'powershell')?.kind, 'ci');
});

// ---- the hooks: bash-tail for Bash and PowerShell, poll-guard for Monitor ---------------------------------------------
const payload = (tool, input) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-wld', tool_name: tool,
  tool_input: input, permission_mode: 'bypassPermissions', cwd: process.env.AGENT_COMPANION_HOME_OVERRIDE,
});

test('wait-loop deny hook: Bash, PowerShell and Monitor each refuse a polling loop with the alternative, and log the outcome in the existing rows', () => {
  const fx = makeFixture();
  try {
    const cases = [
      ['Bash', 'hooks/bash-tail.mjs', 'until [ -f /work/job/lock ]; do sleep 1; done', 'file'],
      ['Bash', 'hooks/bash-tail.mjs', 'while gh pr checks 9 | grep -q pending; do sleep 30; done', 'ci'],
      ['Bash', 'hooks/bash-tail.mjs', 'while true; do tail -5 /work/job/tasks/b1.output; done', 'output'],
      ['PowerShell', 'hooks/bash-tail.mjs', 'while (Get-Process -Id 4242 -EA 0) { Start-Sleep 5 }', 'process'],
      ['PowerShell', 'hooks/bash-tail.mjs', 'while ($true) { Get-Content C:\\w\\o.log -Tail 3 }', 'output'],
      ['Monitor', 'hooks/poll-guard.mjs', 'until grep -q DONE /work/job/tasks/b1.output; do sleep 5; done', 'output'],
      ['Monitor', 'hooks/poll-guard.mjs', 'while [ ! -f /work/job/lock ]; do sleep 30; done', 'file'],
      ['Monitor', 'hooks/poll-guard.mjs', 'until curl -sf localhost:8080/health; do sleep 2; done', 'generic'],
    ];
    for (const [tool, hook, command, kind] of cases) {
      const input = tool === 'Monitor' ? { command, description: 'watch it', timeout_ms: 60000, persistent: false } : { command };
      const r = runHook(hook, payload(tool, input));
      assert.equal(decisionOf(r.json), 'deny', `${tool}: ${command}`);
      const why = r.json.hookSpecificOutput.permissionDecisionReason;
      for (const re of NAMES[kind]) assert.match(why, re, `${tool} ${kind}: ${command}`);
      assert.equal(r.json.hookSpecificOutput.updatedInput, undefined);
    }
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
    assert.equal(rows.filter((x) => x.guard === 'busy-loop' && x.outcome === 'deny').length, 5, 'one deny row per refused shell call');
    assert.equal(rows.filter((x) => x.guard === 'poll-guard' && x.outcome === 'deny' && /^monitor-loop /.test(x.detail)).length, 3, 'one deny row per refused Monitor call');
    const gate = readJsonl(join(fx.stateDir, 'telemetry', 'resource-gate.jsonl')).filter((x) => x.event === 'busy-loop-denied');
    assert.deepEqual(gate.map((x) => x.kind), ['loop-file', 'loop-ci', 'loop-output', 'loop-process', 'loop-output']);
  } finally { fx.cleanup(); }
});

test('wait-loop deny hook: loops that are no wait pass the hooks untouched', () => {
  const fx = makeFixture();
  try {
    for (const command of ['for f in a b c; do tail -5 $f; done', 'while read -r l; do cat $l; done < list', 'echo hi']) {
      const r = runHook('hooks/bash-tail.mjs', payload('Bash', { command }));
      assert.notEqual(decisionOf(r.json), 'deny', command);
    }
    const walk = runHook('hooks/bash-tail.mjs', payload('PowerShell', { command: 'while ($p) { Write-Host $p; $p = (Get-CimInstance Win32_Process -Filter "ProcessId=$p").ParentProcessId }' }));
    assert.equal(walk.json, null, 'a parent walk is neither refused nor given a pause');
    for (const command of ['tail -f /work/job/out.log | grep --line-buffered ERROR', 'tail -f /work/job/out.log | while read -r l; do echo "$l"; done']) {
      const m = runHook('hooks/poll-guard.mjs', payload('Monitor', { command, description: 'stream', timeout_ms: 60000, persistent: false }));
      assert.notEqual(decisionOf(m.json), 'deny', command);
    }
  } finally { fx.cleanup(); }
});

test('wait-loop deny hook: poll_guard_busy_loop=warn only notes, off and poll_guard=false skip it, Monitor included', () => {
  const fx = makeFixture();
  try {
    const sh = payload('Bash', { command: 'until [ -f /work/job/lock ]; do sleep 5; done' });
    const mon = payload('Monitor', { command: 'until [ -f /work/job/lock ]; do sleep 5; done', description: 'w', timeout_ms: 60000, persistent: false });
    for (const [hook, p] of [['hooks/bash-tail.mjs', sh], ['hooks/poll-guard.mjs', mon]]) {
      for (const env of [{ CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'off' }, { CLAUDE_PLUGIN_OPTION_POLL_GUARD: 'false' }]) {
        const r = runHook(hook, p, { env });
        assert.notEqual(decisionOf(r.json), 'deny', `${hook} ${JSON.stringify(env)}`);
      }
      const w = runHook(hook, p, { env: { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'warn' } });
      assert.notEqual(decisionOf(w.json), 'deny', `${hook} warn`);
      assert.match(JSON.stringify(w.json), /Refused: (a shell loop|Monitor with a loop) that re-checks a lock or marker file/);
    }
  } finally { fx.cleanup(); }
});

// ---- the operator's scope (0.36.6, second cut): no loop watching, whatever the loop checks -----------------------------
// [kind, shell, command]. A loop that waits and re-checks is denied; a loop with a sleep and no named check is the generic kind.
const SCOPE_DENY = [
  // while / until that sleep, whatever they test
  ['generic', 'bash', 'while true; do echo hi; sleep 5; done'],
  ['generic', 'bash', 'i=0; while [ $i -lt 5 ]; do echo $i; sleep 1; i=$((i+1)); done'],
  ['generic', 'bash', 'until [ "$x" = done ]; do x=$(compute); sleep 2; done'],
  ['generic', 'bash', 'until curl -sf localhost:8080/health; do sleep 2; done'],
  ['generic', 'bash', 'while true; do timeout 5 echo x; done'],
  ['generic', 'powershell', 'while ($true) { Write-Host hi; Start-Sleep 5 }'],
  ['generic', 'powershell', 'do { Start-Sleep 5 } until ($done)'],
  ['generic', 'powershell', 'while ($i -lt 5) { $i++; Start-Sleep -Milliseconds 200 }'],
  // busy loops with no sleep that re-check
  ['generic', 'bash', 'until curl -sf localhost:8080/health; do :; done'],
  ['generic', 'bash', 'while true; do curl -s localhost/x && break; done'],
  ['file', 'bash', 'while [ ! -f /tmp/x ]; do :; done'],
  ['generic', 'powershell', 'do { $r = Invoke-RestMethod http://localhost:8080/health } until ($r.ok)'],
  ['file', 'powershell', 'while (-not (Test-Path C:\\x\\out.txt)) { }'],
  // counted for loops that sleep and re-check, or re-check and break
  ['file', 'bash', 'for i in $(seq 1 30); do [ -f /tmp/x ] && break; sleep 1; done'],
  ['generic', 'bash', 'for i in {1..30}; do curl -sf localhost && break; sleep 2; done'],
  ['output', 'bash', 'for ((i=0;i<30;i++)); do if [ -s out ]; then break; fi; sleep 1; done'],
  ['generic', 'bash', 'for i in 1 2 3 4 5; do sleep 1; if [ "$x" = done ]; then break; fi; done'],
  ['output', 'bash', 'for i in $(seq 1 100); do grep -q x f && break; done'],
  ['output', 'bash', 'for i in $(seq 1 10); do tail -1 /work/job/out.log; sleep 2; done'],
  ['file', 'bash', 'for ((;;)); do ls x; sleep 2; done'],
  ['file', 'powershell', 'for ($i=0; $i -lt 30; $i++) { if (Test-Path x) { break }; Start-Sleep 1 }'],
  ['file', 'powershell', 'for ($i = 0; $i -lt 3; $i++) { Test-Path C:\\work\\f$i.txt; Start-Sleep 1 }'],
  ['file', 'powershell', 'foreach ($i in 1..30) { if (Test-Path x) { break }; Start-Sleep 1 }'],
  ['generic', 'powershell', 'foreach ($i in 1..$n) { if ($ok) { break }; Start-Sleep 1 }'],
  ['file', 'powershell', '1..30 | ForEach-Object { if (Test-Path x) { break }; Start-Sleep 1 }'],
  ['file', 'powershell', 'for (;;) { Test-Path x; Start-Sleep 1 }'],
  // a list of items that sleeps and breaks on a re-check
  ['file', 'bash', 'for f in a b c; do [ -f $f ] && break; sleep 1; done'],
];
const SCOPE_PASS = [
  // a for loop over a list of work items, even with a pacing sleep, that does not break on a re-check
  ['bash', 'for f in a b c; do echo $f; sleep 1; done'],
  ['bash', 'for f in *.txt; do cat $f; sleep 1; done'],
  ['bash', 'for f in $(ls *.log); do wc -l $f; done'],
  ['bash', 'for f in a b c; do grep -q x $f && break; done'],
  ['bash', 'for i in $(seq 1 5); do echo $i; sleep 1; done'],
  ['bash', 'for i in $(seq 1 5); do echo $i; done'],
  ['bash', 'for i in 1 2 3; do cat f$i; done'],
  ['powershell', 'foreach ($f in $files) { Write-Output $f; Start-Sleep 1 }'],
  ['powershell', 'foreach ($f in Get-ChildItem *.log) { Get-Content $f; Start-Sleep 1 }'],
  ['powershell', 'foreach ($i in 1..3) { Write-Output $i }'],
  ['powershell', 'for ($i=0; $i -lt 3; $i++) { Write-Output $i }'],
  ['powershell', '1..3 | ForEach-Object { $_ * 2 }'],
  // streams, compute loops, the parent-chain walk
  ['bash', 'while read -r l; do echo "$l"; sleep 1; done < list'],
  ['bash', 'cat f | while IFS= read -r l; do echo $l; done'],
  ['bash', 'i=0; while [ $i -lt 5 ]; do i=$((i+1)); done'],
  ['bash', 'until [ -f "$dir/.git" ]; do dir=$(dirname "$dir"); done'],
  ['bash', 'while [ $# -gt 0 ]; do shift; done'],
  ['powershell', '$p = $PID; while ($p) { $p = (Get-CimInstance Win32_Process -Filter "ProcessId=$p").ParentProcessId }'],
  ['powershell', 'while ($i -lt 10) { $i++ }'],
  // review fixes: a list of ids is work items even when they are numbers, a gh call that changes something is not a re-check of CI,
  // an argument-parsing loop with an unknown helper in its body is a compute loop
  ['bash', 'for pr in 101 102 103; do gh pr merge $pr; sleep 2; done'],
  ['powershell', 'foreach ($pr in 101..103) { gh pr merge $pr; Start-Sleep 2 }'],
  ['bash', 'while true; do case "$1" in -h) usage;; *) break;; esac; shift; done'],
];

// review fix: the loop inside bash -c / pwsh -Command is still a loop, so the advice to wrap the command in `timeout` is no way round
const SCOPE_WRAPPED = [
  ['file', 'bash', "timeout 600 bash -c 'until [ -f /tmp/ok ]; do sleep 1; done'"],
  ['generic', 'bash', 'nohup sh -c "while true; do echo hi; sleep 5; done" &'],
  ['process', 'powershell', 'pwsh -NoProfile -Command "while (Get-Process -Id 4242 -ErrorAction SilentlyContinue) { Start-Sleep 2 }"'],
];
for (const [kind, shell, cmd] of SCOPE_WRAPPED) {
  test(`wait-loop deny (wrapped in a shell -c): ${kind}: ${cmd.slice(0, 60)}`, () => {
    const r = waitLoopDeny(cmd, shell);
    assert.ok(r, cmd);
    assert.equal(r.kind, kind, cmd);
  });
}
test('wait-loop deny (wrapped in a shell -c): a program with no loop, and a loop that is no wait, still pass', () => {
  for (const cmd of ["bash -c 'echo hi; sleep 2'", 'bash -c "for f in a b c; do echo $f; done"', "sh -c 'tail -5 /tmp/x.log'"]) {
    assert.equal(waitLoopDeny(cmd, 'bash'), null, cmd);
  }
});

for (const [kind, shell, cmd] of SCOPE_DENY) {
  test(`wait-loop deny (no loop watching): ${shell} ${kind}: ${cmd.slice(0, 70)}`, () => {
    const r = waitLoopDeny(cmd, shell);
    assert.ok(r, cmd);
    assert.equal(r.kind, kind, cmd);
  });
}
for (const [shell, cmd] of SCOPE_PASS) {
  test(`wait-loop deny (no loop watching): ${shell} passes: ${cmd.slice(0, 70)}`, () => {
    assert.equal(waitLoopDeny(cmd, shell), null, cmd);
  });
}

test('wait-loop deny: the pause rewrite is gone, so a refused loop is never rewritten and a passing command is never changed', () => {
  const fx = makeFixture();
  try {
    for (const [tool, command] of [['Bash', 'until curl -sf localhost:8080/health; do :; done'], ['PowerShell', 'while ($true) { Write-Host hi; Start-Sleep 5 }'], ['Bash', 'for i in $(seq 1 30); do [ -f /tmp/x ] && break; sleep 1; done']]) {
      const r = runHook('hooks/bash-tail.mjs', payload(tool, { command }));
      assert.equal(decisionOf(r.json), 'deny', command);
      assert.equal(r.json.hookSpecificOutput.updatedInput, undefined, 'no rewrite');
      assert.doesNotMatch(r.json.hookSpecificOutput.permissionDecisionReason, /pause was added|Run this instead/);
    }
    const ok = runHook('hooks/bash-tail.mjs', payload('Bash', { command: 'for f in a b c; do echo $f; sleep 1; done' }));
    assert.notEqual(decisionOf(ok.json), 'deny');
    assert.equal(ok.json?.hookSpecificOutput?.updatedInput, undefined);
  } finally { fx.cleanup(); }
});
