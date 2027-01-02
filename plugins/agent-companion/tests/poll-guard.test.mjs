// Guard (b) — polling wakes (cache-advisor deliverable 7).
//
// Two layers, tested separately: the pure detection logic in
// hooks/lib/poll-guard.mjs (no I/O), and the PreToolUse hook wrapper
// (hooks/poll-guard.mjs) as a child process against a synthetic transcript
// fixture — never a real one (BRIEF.md rule 3: real transcripts are
// read-only and never committed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf, readJsonl } from './helpers.mjs';
import {
  evaluate, priorCallsOf, trailingNoopStreak, trailingSameDescriptionStreak,
  hasInFlightLaunch, gatedMonitorStreak,
  POLL_TOOLS, DEFAULT_NOOP_STREAK, DEFAULT_SHORT_DELAY_S, DEFAULT_MONITOR_REARM_STREAK,
  DEFAULT_MONITOR_SHORT_TIMEOUT_MS,
} from '../hooks/lib/poll-guard.mjs';

// --- pure logic --------------------------------------------------------------

test('poll-guard exports the two tools it watches', () => {
  assert.deepEqual([...POLL_TOOLS].sort(), ['Monitor', 'ScheduleWakeup']);
});

function assistantToolUse(name, input, ts) {
  return {
    type: 'assistant',
    timestamp: ts,
    message: { content: [{ type: 'tool_use', name, input }] },
  };
}

test('priorCallsOf pulls only the named tool, in file order, and ignores malformed records', () => {
  const records = [
    assistantToolUse('ScheduleWakeup', { delaySeconds: 300, noop: true }, 't1'),
    { type: 'assistant', message: {} }, // no content array
    null,
    { type: 'user' }, // wrong type
    assistantToolUse('Monitor', { description: 'watch x' }, 't2'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 300, noop: false }, 't3'),
  ];
  const wakes = priorCallsOf(records, 'ScheduleWakeup');
  assert.equal(wakes.length, 2);
  assert.equal(wakes[0].input.noop, true);
  assert.equal(wakes[1].input.noop, false);
});

test('trailingNoopStreak counts only the trailing run of noop:true, stops at the first non-noop', () => {
  const calls = (noops) => noops.map((noop) => ({ input: { noop } }));
  assert.equal(trailingNoopStreak(calls([true, true, true])), 3);
  assert.equal(trailingNoopStreak(calls([false, true, true])), 2);
  assert.equal(trailingNoopStreak(calls([true, false, true, true])), 2);
  assert.equal(trailingNoopStreak(calls([false, false])), 0);
  assert.equal(trailingNoopStreak([]), 0);
});

test('trailingNoopStreak treats a stop:true call as breaking the streak without counting it', () => {
  const calls = [{ input: { noop: true } }, { input: { noop: true } }, { input: { stop: true } }];
  assert.equal(trailingNoopStreak(calls), 0);
});

test('trailingSameDescriptionStreak is case/whitespace-insensitive and stops at a different description', () => {
  const calls = [
    { input: { description: 'watch CI run' } },
    { input: { description: '  Watch CI Run  ' } },
    { input: { description: 'watch ci run' } },
  ];
  assert.equal(trailingSameDescriptionStreak(calls, 'Watch CI run'), 3);
  assert.equal(trailingSameDescriptionStreak(calls, 'something else'), 0);
  assert.equal(trailingSameDescriptionStreak([], 'x'), 0);
  assert.equal(trailingSameDescriptionStreak(calls, ''), 0);
});

// A background launch the harness will notify on completion, per the
// review-b fix: this is the corroborating evidence that turns a short-delay
// noop streak into an actual banned poll of harness-tracked work, rather
// than a sanctioned watch on external state (findings 1/2,
// tests/poll-guard-review-findings.test.mjs).
function backgroundAgentLaunch(ts, name) {
  return assistantToolUse('Agent', { subagent_type: 'general-purpose', run_in_background: true, ...(name ? { name } : {}) }, ts);
}

// The harness's own completion signal for a backgrounded Agent — verified
// shape (scripts/lib/transcripts.mjs origin.kind === 'task-notification';
// tests/standing-rules.test.mjs, tests/transcripts-fix.test.mjs):
// `type:"user"`, `isMeta:true`, text wrapped as
// `<task-notification><summary>Agent "NAME" completed</summary></task-notification>`.
function taskNotification(name, ts) {
  return {
    type: 'user',
    timestamp: ts,
    isMeta: true,
    origin: { kind: 'task-notification' },
    message: { content: [{ type: 'text', text: `<task-notification>\n<summary>Agent "${name}" completed</summary>\n</task-notification>` }] },
  };
}

test('evaluate: ScheduleWakeup with stop:true is never a poll, whatever the history', () => {
  const records = Array(5).fill(0).map((_, i) => assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, `t${i}`));
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { stop: true }, records });
  assert.equal(result, null);
});

test('evaluate: ScheduleWakeup below the noop-streak threshold does not hint', () => {
  const records = [assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1')];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true }, records });
  assert.equal(result, null, `1 prior noop should be below the default streak of ${DEFAULT_NOOP_STREAK}`);
});

test('evaluate: ScheduleWakeup at the noop-streak threshold AND a short delay, with an in-flight background launch, hints with a concrete streak count', () => {
  const records = [
    backgroundAgentLaunch('t0'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't2'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' }, records });
  assert.ok(result, 'expected a hint at the threshold with harness-tracked work in flight');
  assert.equal(result.kind, 'schedule-wakeup-noop-streak');
  assert.equal(result.streak, DEFAULT_NOOP_STREAK);
  assert.match(result.hint, /one completion/i);
  assert.match(result.hint, /2 consecutive no-op wakes/);
});

test('evaluate: the SAME noop streak with no in-flight background launch anywhere in the tail does not hint (FIX: finding 1, external-state polling)', () => {
  const records = [
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't2'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' }, records });
  assert.equal(result, null, 'no corroborating harness-tracked launch: this must not fire the banned-poll hint');
});

test('evaluate: a backgrounded Bash task in flight is corroborating evidence too (not just Agent)', () => {
  const records = [
    assistantToolUse('Bash', { command: 'npm run build', run_in_background: true }, 't0'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't2'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true }, records });
  assert.ok(result, 'a backgrounded Bash launch is harness-tracked work in flight');
});

test('evaluate: a FOREGROUND Agent call (no run_in_background) is not in-flight evidence', () => {
  const records = [
    assistantToolUse('Agent', { subagent_type: 'general-purpose' }, 't0'), // no run_in_background: true
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't2'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true }, records });
  assert.equal(result, null, 'a foreground spawn already returned before this loop started; it is not in-flight work');
});

test('evaluate: a single 1200s+ idle-hold ScheduleWakeup never hints, even with in-flight background work (long fallback, not a poll)', () => {
  const records = [
    backgroundAgentLaunch('t0'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 1200, noop: true }, 't1'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 1200, noop: true }, records });
  assert.equal(result, null, 'a 1200s+ fallback delay is the tool\'s own long-wait guidance, not a poll cadence');
});

test('evaluate: a single long fallback wake (below the streak threshold) with in-flight work still does not hint', () => {
  const records = [backgroundAgentLaunch('t0'), assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1')];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true }, records });
  assert.equal(result, null, 'in-flight work alone is not sufficient without the streak too');
});

// FIX (main's follow-up on finding 1): "in flight" means launched AND NOT
// YET COMPLETED. A launch whose own completion notification already
// appears later in the tail is resolved -- it must not keep the hint alive
// just because it happened at some point in the history.
test('evaluate: a launch that already COMPLETED (its task-notification is in the tail) is not in-flight evidence -- no hint', () => {
  const records = [
    backgroundAgentLaunch('t0', 'worker-1'),
    taskNotification('worker-1', 't1'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't2'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't3'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true }, records });
  assert.equal(result, null, 'launched then completed: nothing is actually in flight any more, so this reads as external-state polling');
});

test('evaluate: a launch that is STILL in flight (no matching completion) does hint, even with an unrelated completion present', () => {
  const records = [
    backgroundAgentLaunch('t0', 'worker-1'),
    backgroundAgentLaunch('t1', 'worker-2'),
    taskNotification('worker-1', 't2'), // resolves worker-1 only
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't3'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't4'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true }, records });
  assert.ok(result, 'worker-2 is still outstanding: this is still harness-tracked work in flight');
});

test('hasInFlightLaunch: a named launch paired with its own completion resolves; an unrelated completion does not resolve a different name', () => {
  assert.equal(hasInFlightLaunch([backgroundAgentLaunch('t0', 'worker-1'), taskNotification('worker-1', 't1')]), false);
  assert.equal(hasInFlightLaunch([backgroundAgentLaunch('t0', 'worker-1'), taskNotification('worker-2', 't1')]), true);
  assert.equal(hasInFlightLaunch([backgroundAgentLaunch('t0', 'worker-1')]), true, 'no completion at all: still outstanding');
});

test('evaluate: ScheduleWakeup with the same noop streak but a long delay does not hint (it reads as a deliberate fallback)', () => {
  const records = [
    assistantToolUse('ScheduleWakeup', { delaySeconds: 1800, noop: true }, 't1'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 1800, noop: true }, 't2'),
  ];
  const result = evaluate({
    toolName: 'ScheduleWakeup',
    input: { delaySeconds: DEFAULT_SHORT_DELAY_S + 1, noop: true },
    records,
  });
  assert.equal(result, null);
});

test('evaluate: a real streak-breaking noop:false in the middle resets the count', () => {
  const records = [
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1'),
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: false }, 't2'), // did real work
    assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't3'),
  ];
  const result = evaluate({ toolName: 'ScheduleWakeup', input: { delaySeconds: 60, noop: true }, records });
  assert.equal(result, null, 'a noop:false in the middle must break the trailing streak');
});

test('evaluate: caller-supplied thresholds are honoured (opts override defaults)', () => {
  const records = [backgroundAgentLaunch('t0'), assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1')];
  const result = evaluate({
    toolName: 'ScheduleWakeup',
    input: { delaySeconds: 60, noop: true },
    records,
    opts: { noopStreak: 1 },
  });
  assert.ok(result, 'a lowered threshold of 1 must fire on a single prior noop, with harness-tracked work in flight');
});

test('evaluate: Monitor re-arming the identical description hits the default streak and hints', () => {
  const records = [
    assistantToolUse('Monitor', { description: 'watch cleanup worker', timeout_ms: 60000 }, 't1'),
    assistantToolUse('Monitor', { description: 'watch cleanup worker', timeout_ms: 60000 }, 't2'),
  ];
  const result = evaluate({
    toolName: 'Monitor',
    input: { description: 'watch cleanup worker', timeout_ms: 60000 },
    records,
  });
  assert.ok(result, 'expected a hint on the 3rd identical-description arm');
  assert.equal(result.kind, 'monitor-rearm-streak');
  assert.equal(result.streak, DEFAULT_MONITOR_REARM_STREAK);
  assert.match(result.hint, /3rd time in a row/);
});

test('evaluate: Monitor with a genuinely different description each time never hints', () => {
  const records = [
    assistantToolUse('Monitor', { description: 'watch build A' }, 't1'),
    assistantToolUse('Monitor', { description: 'watch build B' }, 't2'),
  ];
  const result = evaluate({ toolName: 'Monitor', input: { description: 'watch build C' }, records });
  assert.equal(result, null);
});

test('evaluate: a LONG-timeout Monitor re-armed genuinely early (elapsed < its own timeout_ms) still hints (FIX finding 2, positive branch)', () => {
  const t0 = Date.parse('2026-08-25T00:00:00.000Z');
  const t1 = t0 + 60000; // re-armed 60s later
  const nowTs = t1 + 60000; // about to re-arm again 60s after that
  const records = [
    assistantToolUse('Monitor', { description: 'watch deploy', timeout_ms: 3600000 }, new Date(t0).toISOString()),
    assistantToolUse('Monitor', { description: 'watch deploy', timeout_ms: 3600000 }, new Date(t1).toISOString()),
  ];
  const result = evaluate({
    toolName: 'Monitor',
    input: { description: 'watch deploy', timeout_ms: 3600000 },
    records,
    opts: { now: nowTs },
  });
  assert.ok(result, 'each rearm landed 60s after the prior one, far inside its 1h timeout: a real short-interval poll even though timeout_ms is long');
  assert.equal(result.kind, 'monitor-rearm-streak');
});

test('evaluate: a LONG-timeout Monitor re-armed only after its own timeout naturally expired never hints (FIX finding 2, negative branch)', () => {
  const HOUR_MS = 3600000;
  const t0 = Date.parse('2026-08-25T00:00:00.000Z');
  const t1 = t0 + HOUR_MS; // re-armed exactly when the prior watch's own timeout expired
  const nowTs = t1 + HOUR_MS;
  const records = [
    assistantToolUse('Monitor', { description: 'watch deploy', persistent: true, timeout_ms: HOUR_MS }, new Date(t0).toISOString()),
    assistantToolUse('Monitor', { description: 'watch deploy', persistent: true, timeout_ms: HOUR_MS }, new Date(t1).toISOString()),
  ];
  const result = evaluate({
    toolName: 'Monitor',
    input: { description: 'watch deploy', persistent: true, timeout_ms: HOUR_MS },
    records,
    opts: { now: nowTs },
  });
  assert.equal(result, null, 'each rearm only followed the prior watch\'s own long timeout naturally expiring: not a poll');
});

test('gatedMonitorStreak: a short timeout_ms counts as a short watch regardless of the measured gap', () => {
  const calls = [{ input: { timeout_ms: 60000 }, ts: '2026-01-01T00:00:00.000Z' }];
  const streak = gatedMonitorStreak(calls, Date.parse('2026-06-01T00:00:00.000Z'), { shortTimeoutMs: DEFAULT_MONITOR_SHORT_TIMEOUT_MS });
  assert.equal(streak, 1);
});

test('gatedMonitorStreak: an unparseable timestamp with a long timeout fails open (does not count)', () => {
  const calls = [{ input: { timeout_ms: 3600000 }, ts: 'not-a-date' }];
  const streak = gatedMonitorStreak(calls, Date.now(), { shortTimeoutMs: DEFAULT_MONITOR_SHORT_TIMEOUT_MS });
  assert.equal(streak, 0, 'no timestamp evidence and a non-short timeout: cannot show it was early, so it must not count');
});

test('hasInFlightLaunch: true for a backgrounded Agent, Bash, or Monitor call; false for none of those', () => {
  assert.equal(hasInFlightLaunch([]), false);
  assert.equal(hasInFlightLaunch([assistantToolUse('Agent', { run_in_background: true }, 't1')]), true);
  assert.equal(hasInFlightLaunch([assistantToolUse('Agent', {}, 't1')]), false, 'no run_in_background: true is a foreground (already-returned) call');
  assert.equal(hasInFlightLaunch([assistantToolUse('Bash', { run_in_background: true }, 't1')]), true);
  assert.equal(hasInFlightLaunch([assistantToolUse('Bash', {}, 't1')]), false);
  assert.equal(hasInFlightLaunch([assistantToolUse('Monitor', { description: 'x' }, 't1')]), true);
  assert.equal(hasInFlightLaunch([assistantToolUse('ScheduleWakeup', { delaySeconds: 60 }, 't1')]), false);
});

test('evaluate: an unrecognised tool name is never evaluated', () => {
  assert.equal(evaluate({ toolName: 'Bash', input: {}, records: [] }), null);
});

// --- the hook, as a child process, against a synthetic fixture ---------------

function writeTranscript(dir, lines) {
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

test('hook: fires a systemMessage hint and still allows, on a noop-streak ScheduleWakeup poll', () => {
  const { dir, cleanup } = makeFixture();
  try {
    mkdirSync(dir, { recursive: true });
    const transcriptPath = writeTranscript(dir, [
      backgroundAgentLaunch('2026-01-01T00:00:00Z'),
      assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' }, '2026-01-01T00:00:05Z'),
      assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' }, '2026-01-01T00:01:05Z'),
    ]);
    const payload = {
      session_id: 'poll-guard-hook-1',
      tool_name: 'ScheduleWakeup',
      tool_input: { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' },
      transcript_path: transcriptPath,
    };
    const res = runHook('hooks/poll-guard.mjs', payload, {
      env: { CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x') },
    });
    assert.equal(res.status, 0, `hook must exit 0: stderr=${res.stderr}`);
    assert.ok(res.json, `expected a JSON decision: stdout=${res.stdout}`);
    assert.equal(res.json.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(decisionOf(res.json), 'proceed', 'this guard is advisory: it must never deny');
    assert.equal('permissionDecision' in res.json.hookSpecificOutput, false,
      'a hint carries no permissionDecision: "allow" would also skip the permission prompt');
    assert.match(res.json.systemMessage || '', /one completion/i);
  } finally {
    cleanup();
  }
});

test('hook: no hint (silent allow, empty stdout) on the very first ScheduleWakeup call — no history yet', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const transcriptPath = writeTranscript(dir, []);
    const payload = {
      session_id: 'poll-guard-hook-2',
      tool_name: 'ScheduleWakeup',
      tool_input: { delaySeconds: 60, noop: true, reason: 'first check', prompt: 'x' },
      transcript_path: transcriptPath,
    };
    const res = runHook('hooks/poll-guard.mjs', payload, {
      env: { CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x') },
    });
    assert.equal(res.status, 0);
    assert.equal((res.stdout || '').trim(), '', 'no hint yet: the hook should exit silently (passthrough)');
  } finally {
    cleanup();
  }
});

test('hook: the kill switch (poll_guard=false) suppresses the hint even on a real streak', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const transcriptPath = writeTranscript(dir, [
      assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't1'),
      assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, 't2'),
    ]);
    const payload = {
      session_id: 'poll-guard-hook-3',
      tool_name: 'ScheduleWakeup',
      tool_input: { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' },
      transcript_path: transcriptPath,
    };
    const res = runHook('hooks/poll-guard.mjs', payload, {
      env: {
        CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
        CLAUDE_PLUGIN_OPTION_POLL_GUARD: 'false',
      },
    });
    assert.equal(res.status, 0);
    assert.equal((res.stdout || '').trim(), '', 'the kill switch must fully suppress the hint');
  } finally {
    cleanup();
  }
});

test('hook: a missing transcript file fails open (no hint, exit 0) rather than erroring', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const payload = {
      session_id: 'poll-guard-hook-4',
      tool_name: 'ScheduleWakeup',
      tool_input: { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' },
      transcript_path: join(dir, 'does-not-exist.jsonl'),
    };
    const res = runHook('hooks/poll-guard.mjs', payload, {
      env: { CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x') },
    });
    assert.equal(res.status, 0, `must fail open: stderr=${res.stderr}`);
    assert.equal((res.stdout || '').trim(), '');
  } finally {
    cleanup();
  }
});

test('hook: an unrelated tool_name is passed straight through', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const payload = { session_id: 'poll-guard-hook-5', tool_name: 'Bash', tool_input: { command: 'ls' } };
    const res = runHook('hooks/poll-guard.mjs', payload, {
      env: { CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x') },
    });
    assert.equal(res.status, 0);
    assert.equal((res.stdout || '').trim(), '');
  } finally {
    cleanup();
  }
});

test('hook: Monitor re-arm streak on the same description also hints and still allows', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const transcriptPath = writeTranscript(dir, [
      assistantToolUse('Monitor', { description: 'watch cleanup worker', timeout_ms: 60000 }, 't1'),
      assistantToolUse('Monitor', { description: 'watch cleanup worker', timeout_ms: 60000 }, 't2'),
    ]);
    const payload = {
      session_id: 'poll-guard-hook-6',
      tool_name: 'Monitor',
      tool_input: { description: 'watch cleanup worker', timeout_ms: 60000 },
      transcript_path: transcriptPath,
    };
    const res = runHook('hooks/poll-guard.mjs', payload, {
      env: { CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x') },
    });
    assert.equal(res.status, 0);
    assert.equal(decisionOf(res.json), 'proceed');
    assert.equal('permissionDecision' in res.json.hookSpecificOutput, false,
      'a hint carries no permissionDecision: "allow" would also skip the permission prompt');
    assert.match(res.json?.systemMessage || '', /one completion/i);
  } finally {
    cleanup();
  }
});

test('hook: thresholds are configurable via plugin options', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const transcriptPath = writeTranscript(dir, [
      backgroundAgentLaunch('2026-01-01T00:00:00Z'),
      assistantToolUse('ScheduleWakeup', { delaySeconds: 60, noop: true }, '2026-01-01T00:00:05Z'),
    ]);
    const payload = {
      session_id: 'poll-guard-hook-7',
      tool_name: 'ScheduleWakeup',
      tool_input: { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' },
      transcript_path: transcriptPath,
    };
    const res = runHook('hooks/poll-guard.mjs', payload, {
      env: {
        CLAUDE_PLUGIN_DATA: join(dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
        CLAUDE_PLUGIN_OPTION_POLL_GUARD_NOOP_STREAK: '1',
      },
    });
    assert.equal(res.status, 0);
    assert.match(res.json?.systemMessage || '', /one completion/i, 'a lowered streak threshold must fire on 1 prior noop');
  } finally {
    cleanup();
  }
});

test('hook: a hint is logged to denials.jsonl as guard poll-guard, outcome warn; a silent pass writes nothing', () => {
  const fx = makeFixture();
  try {
    const dir = fx.dir;
    const call = { delaySeconds: 60, noop: true, reason: 'poll', prompt: 'x' };
    const fireT = writeTranscript(dir, [
      backgroundAgentLaunch('2026-01-01T00:00:00Z'),
      assistantToolUse('ScheduleWakeup', call, '2026-01-01T00:00:05Z'),
      assistantToolUse('ScheduleWakeup', call, '2026-01-01T00:01:05Z'),
    ]);
    const res = runHook('hooks/poll-guard.mjs', {
      session_id: 'poll-guard-log-1', tool_name: 'ScheduleWakeup', tool_input: call, transcript_path: fireT,
    });
    assert.match(res.json?.systemMessage || '', /one completion/i);
    const file = join(fx.stateDir, 'telemetry', 'denials.jsonl');
    const rows = readJsonl(file);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].guard, 'poll-guard');
    assert.equal(rows[0].outcome, 'warn');
    assert.equal(rows[0].tool_name, 'ScheduleWakeup');
    assert.equal(rows[0].session_id, 'poll-guard-log-1');
    assert.match(rows[0].detail, /^schedule-wakeup-noop-streak: ScheduleWakeup$/);
    assert.equal(rows[0].monitor_hash, null, 'no Monitor command to hash');
    // no history: no hint, no row
    const quiet = writeTranscript(dir, []);
    runHook('hooks/poll-guard.mjs', { session_id: 'poll-guard-log-2', tool_name: 'ScheduleWakeup', tool_input: call, transcript_path: quiet });
    assert.equal(readJsonl(file).length, 1);
  } finally {
    fx.cleanup();
  }
});

test('hook: Monitor warning rows carry the call id and a command hash, so a re-armed loop can be told from a new one', () => {
  const fx = makeFixture();
  try {
    const watch = { description: 'watch cleanup worker', timeout_ms: 60000 };
    const transcriptPath = writeTranscript(fx.dir, [
      backgroundAgentLaunch('2026-01-01T00:00:00Z'),
      assistantToolUse('Monitor', watch, '2026-01-01T00:00:05Z'),
      assistantToolUse('Monitor', watch, '2026-01-01T00:01:05Z'),
    ]);
    const fire = (id, command) => runHook('hooks/poll-guard.mjs', {
      session_id: 'poll-guard-hash', tool_name: 'Monitor', tool_use_id: id,
      tool_input: { ...watch, command }, transcript_path: transcriptPath,
    });
    fire('toolu_a', 'tail -f a.log');
    fire('toolu_b', 'tail -f a.log');
    fire('toolu_c', 'tail -f b.log');
    // a loop that re-checks is refused, and its row is hashed the same way
    fire('toolu_d', SPIN);
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
    assert.deepEqual(rows.map((r) => r.tool_use_id), ['toolu_a', 'toolu_b', 'toolu_c', 'toolu_d']);
    assert.deepEqual(rows.map((r) => r.outcome), ['warn', 'warn', 'warn', 'deny']);
    for (const r of rows) assert.match(r.monitor_hash, /^[0-9a-f]{16}$/);
    assert.equal(rows[0].monitor_hash, rows[1].monitor_hash);
    assert.notEqual(rows[0].monitor_hash, rows[2].monitor_hash);
    assert.equal(JSON.stringify(rows).includes('a.log'), false, 'the command is not stored');
  } finally {
    fx.cleanup();
  }
});

// --- wait-loop guard (0.36.4 pause fix, 0.36.6 deny) -----------------------------------------------------------------
// hooks/lib/busy-loop.mjs (detection) is wired as step 0a-busy of hooks/bash-tail.mjs, the one hook whose updatedInput survives a Bash
// or PowerShell call (hooks/lib/dispatch-merge.mjs), and as the Monitor check of hooks/poll-guard.mjs. A loop that waits and re-checks is
// refused at any sleep length; nothing is rewritten. The per-kind deny texts and the Monitor cases are in tests/wait-loop-deny.test.mjs.
import { waitLoopDeny, busyLoopMode } from '../hooks/lib/busy-loop.mjs';
import { mergeResults } from '../hooks/lib/dispatch-merge.mjs';

const INCIDENT = 'until grep -q "ALL DONE" /work/job/tasks/bq81x2.output; do :; done';
const verdict = (cmd, shell = 'bash') => waitLoopDeny(cmd, shell)?.kind ?? null;

// Denied: every loop that waits and re-checks, whatever it checks.
for (const [name, cmd] of [
  ['until', 'until [ -f /tmp/x ]; do :; done'],
  ['while !', 'while ! [ -f /tmp/x ]; do echo waiting; done; echo ok'],
  ['while true', 'while true; do curl -s localhost:80 && break; done'],
  ['while :', 'while :; do ls /tmp/x; done'],
  ['multi-line', 'until [ -f /tmp/x ]\ndo\n  :\ndone'],
  ['curl probe', 'until curl -sf http://localhost:8080/health; do :; done'],
  ['while with a file test', 'while [ ! -f /tmp/x ]; do :; done'],
  ['while kill -0', 'while kill -0 $pid; do :; done'],
  ['while pgrep', 'while pgrep foo; do :; done'],
  ['[[ file test ]]', 'until [[ -f /tmp/x && -s /tmp/y ]]; do :; done'],
  ['command substitution in the condition', 'until [ "$(cat /tmp/f)" = done ]; do :; done'],
  ['variable re-read from outside', 'until [ "$s" = done ]; do s=$(cat /tmp/f); done'],
  ['retry loop that does not advance its condition', 'n=0; until curl -sf URL; do n=$((n+1)); done'],
  ['loop in a compound command', 'cd /work/job && until [ -f out.txt ]; do :; done && echo ok'],
  ['a body that reads $?', 'until grep -q x /tmp/f; do if [ $? -eq 1 ]; then echo no; fi; done'],
  ['a body that reads PIPESTATUS', 'until [ -f /tmp/x ]; do ls /nope | cat; echo ${PIPESTATUS[0]}; done'],
  // a sleep of any length or form, whatever the loop tests
  ['until with sleep 2', 'until [ -f /tmp/x ]; do sleep 2; done'],
  ['until with sleep 1', 'until [ -f /tmp/x ]; do sleep 1; done'],
  ['while true with a sleep variable', 'while true; do sleep "$n"; done'],
  ['sub-second sleep', 'until [ -f x ]; do sleep 0.5; done'],
  ['sleep with a unit', 'until [ -f x ]; do sleep 1m; done'],
  ['/bin/sleep', 'until [ -f x ]; do /bin/sleep 2; done'],
  ['sleep infinity', 'until [ -f x ]; do sleep infinity; done'],
  ['usleep', 'until [ -f x ]; do usleep 100000; done'],
  ['time.sleep', 'until [ -f x ]; do python3 -c "import time; time.sleep(1)"; done'],
  ['ping delay', 'while true; do ping -n 3 127.0.0.1 > /dev/null; done'],
  ['timeout /t', 'while true; do timeout /t 3; done'],
  ['a countdown with a sleep', 'i=0; while [ $i -lt 5 ]; do echo $i; sleep 1; i=$((i+1)); done'],
  ['a sleep around a compute test', 'until [ "$x" = done ]; do x=$(compute); sleep 2; done'],
  ['a loop that blocks on a read of a file', 'until tail -f log | grep -q done; do :; done'],
  ['a CI watch in a loop', 'until gh run watch 1 --exit-status; do :; done'],
]) {
  test(`wait-loop guard: denies ${name}`, () => assert.ok(verdict(cmd), cmd));
}

// Passed: not a wait that re-checks.
for (const [name, cmd] of [
  ['for over a list', 'for f in a b c; do echo $f; done'],
  ['for over a list with a pacing sleep', 'for f in a b c; do echo $f; sleep 1; done'],
  ['C-style for', 'for ((i=0;i<3;i++)); do echo $i; done'],
  ['for over a seq with a pacing sleep and no check', 'for i in $(seq 1 5); do echo $i; sleep 1; done'],
  ['while read over a file', 'while read line; do echo "$line"; done < /tmp/list'],
  ['while IFS= read -r over a pipe', 'cat /tmp/list | while IFS= read -r line; do echo "$line"; done'],
  ['while read with a pacing sleep', 'while read -r l; do echo "$l"; sleep 1; done < list'],
  ['no loop', 'echo "until the end"; grep until f'],
  ['loop words in a quoted string', 'echo "while true; do :; done"'],
  ['wait on a pid', 'until wait $pid; do :; done'],
  ['an event watcher that blocks per pass', 'while true; do inotifywait -e modify f && echo changed; done'],
  ['nc -l', 'while true; do nc -l 8080 < resp; done'],
  ['a read loop', 'while true; do read -r line || break; echo "$line"; done < /work/job/in.txt'],
  ['a negated read', 'until ! read -r line; do echo "$line"; done < /work/job/in.txt'],
  ['a counter', 'i=0; until [ $i -ge 3 ]; do echo $i; i=$((i+1)); done'],
  ['a counter that breaks', 'n=0; while true; do n=$((n+1)); [ $n -ge 3 ] && break; done'],
  ['an arithmetic condition', 'while ((n<3)); do ls; n=$((n+1)); done'],
  ['a counter that reads a file per pass', 'while [ $i -lt 5 ]; do cat "f$i"; i=$((i+1)); done'],
  ['a walk up the tree', 'until [ -f "$dir/.git" ]; do dir=$(dirname "$dir"); done'],
  ['argument shifting', 'while [ $# -gt 0 ]; do shift; done'],
  ['a compute loop with no wait', 'x=1; while [ $x -lt 1000 ]; do x=$((x*2+1)); done'],
  ['an empty constant loop', 'while true; do :; done'],
  ['a body that reads $? and only counts', 'n=0; until [ $n -ge 2 ]; do echo "rc=$?"; n=$((n+1)); done'],
]) {
  test(`wait-loop guard: passes ${name}`, () => assert.equal(verdict(cmd), null, cmd));
}

test('wait-loop guard: no loop is found inside quotes, heredocs, here-strings or comments', () => {
  for (const cmd of [
    'echo "until [ -f x ]; do :; done"',
    "echo 'while true; do ls; done'",
    ['cat <<EOF', 'until [ -f x ]; do :; done', 'EOF'].join('\n'),
    "cat <<'EOF' > run.sh\nwhile true; do ls; done\nEOF",
    'cat <<< "until [ -f x ]; do :; done"',
    'git commit -m "wait until the do loop is done"',
    'echo $(echo "until [ -f x ]; do :; done")',
    '# until [ -f x ]; do :; done\necho hi',
  ]) assert.equal(verdict(cmd), null, cmd);
  for (const cmd of [
    "@'\nit's a script\nwhile ($true) { Test-Path x }\n'@ | Set-Content f.ps1",
    "@'\nwhile ($true) { Test-Path x }\n'@ | Set-Content f.ps1",
    '@"\nsay "hi" and it\'s fine\nwhile ($true) { Test-Path x }\n"@ | Set-Content f.ps1',
    'Write-Output "while ($true) { Test-Path x }"',
    "Write-Output 'do { Test-Path x } while ($true)'",
    '<# while ($true) { Test-Path x } #> Get-Date',
    '# while ($true) { Test-Path x }\nGet-Date',
  ]) assert.equal(verdict(cmd, 'powershell'), null, cmd);
  // The program quoted for `bash -c` is a command, not text: its loop is found (0.36.6 review fix).
  assert.ok(verdict('bash -c \'until [ -f x ]; do :; done\''));
  // A loop after a here-string is still found.
  assert.ok(verdict("@'\nit's here\nwhile ($true) { Test-Path x }\n'@ | Set-Content f.ps1\nwhile ($true) { Test-Path y }", 'powershell'));
});

test('wait-loop guard: a command with one waiting loop and one finite loop counts one', () => {
  assert.equal(waitLoopDeny('for f in a b; do echo $f; done; until [ -f b ]; do sleep 3; done')?.count, 1);
  assert.equal(waitLoopDeny('until a; do sleep 3; done; until b; do :; done')?.count, 2);
});

// PowerShell: while, do-until, do-while and for(;;) deny; counters, lists and the finite walks pass.
for (const [name, cmd] of [
  ['while with a file test', 'while (-not (Test-Path C:\\x\\done.txt)) { }'],
  ['while true with a break on a test', 'while ($true) { if (Test-Path x) { break } }'],
  ['do-until reading a task output', 'do { $r = Get-Content C:\\t\\tasks\\b1.output } until ($r -match "done")'],
  ['do-while on an exit code', 'do { gh run view 1 } while ($LASTEXITCODE -ne 0)'],
  ['a sleep around a request', 'while ($true) { Start-Sleep -Seconds 2; Invoke-RestMethod http://localhost:8080 }'],
  ['do-until with a sleep', 'do { Start-Sleep 5; Test-Path x } until ($?)'],
  ['a sub-second sleep', 'while ($true) { Start-Sleep -Milliseconds 200; Test-Path x }'],
  ['the sleep alias', 'while ($true) { sleep -Seconds 2; Test-Path x }'],
  ['a counter with a sleep', 'while ($i -lt 5) { $i++; Start-Sleep 1 }'],
  ['Get-Item per pass', 'while ($true) { Get-Item C:\\x\\out.txt }'],
  ['a request until ok', 'do { $r = Invoke-RestMethod http://localhost:8080/health } until ($r.ok)'],
  ['a body that reads $?', 'while ($true) { Test-Path x; if ($?) { break } }'],
  ['a process check next to a blocking call', 'while ($true) { Get-Process | Out-Null; $p.WaitForExit() }'],
  ['git fetch until it works', 'do { git fetch } while ($LASTEXITCODE -ne 0)'],
]) {
  test(`wait-loop guard: PowerShell denies ${name}`, () => assert.ok(verdict(cmd, 'powershell'), cmd));
}

// The review's false positives (default mode is a deny, so each one refused a correct command once).
for (const cmd of [
  'while ($i -lt 10) { $i++ }',
  'foreach ($f in $files) { Write-Output $f }',
  'Write-Output "while ($true) { }"',
  'while ($i -lt 5) { $f = Get-Item "a$i.txt"; $i++ }',
  'do { $dir = Split-Path $dir } until (Test-Path (Join-Path $dir ".git"))',
  'do { $n++; gh pr view 1 } while ($n -lt 3 -and $LASTEXITCODE -ne 0)',
  'while (-not $found) { $i++; if ($i -gt 3) { $found = $true } }',
  'while ($true) { $l = $r.ReadLine(); if ($null -eq $l) { break } }',
  'while ($true) { $x = Read-Host "again"; if ($x) { break } }',
  'while ($true) { $p = Start-Process notepad -PassThru -Wait; break }',
]) {
  test(`wait-loop guard: PowerShell passes ${cmd.slice(0, 50)}`, () => assert.equal(verdict(cmd, 'powershell'), null, cmd));
}

test('wait-loop guard: option mode parses, default is deny', () => {
  assert.equal(busyLoopMode(undefined), 'deny');
  assert.equal(busyLoopMode('rewrite'), 'deny', 'the 0.36.4 value maps to the deny');
  assert.equal(busyLoopMode('WARN'), 'warn');
  assert.equal(busyLoopMode('off'), 'off');
  assert.equal(busyLoopMode('nonsense'), 'deny');
  for (const v of ['false', '0', 'no', 'none', 'disabled', false, 0]) assert.equal(busyLoopMode(v), 'off', String(v));
});

const blPayload = (command, extra = {}, tool = 'Bash', input = {}) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-bl', tool_name: tool,
  tool_input: { command, ...input }, permission_mode: 'bypassPermissions', cwd: process.env.AGENT_COMPANION_HOME_OVERRIDE, ...extra,
});

// A loop that names no file, CI or process is the generic kind: refused too, with the generic alternative.
const SPIN = 'until curl -sf localhost:8080/health; do :; done';

test('wait-loop hook: the incident command (a task output file) is denied, naming run_in_background and the completion notice', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', blPayload(INCIDENT));
    assert.equal(decisionOf(r.json), 'deny');
    const why = r.json.hookSpecificOutput.permissionDecisionReason;
    assert.match(why, /run_in_background/);
    assert.match(why, /notifies when it exits/);
    assert.match(why, /never reads a task output file/);
    assert.equal(r.json.hookSpecificOutput.updatedInput, undefined, 'no pause is inserted: the loop is refused');
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
    assert.ok(rows.some((x) => x.guard === 'busy-loop' && x.outcome === 'deny' && /output/.test(x.detail)));
    const gate = readJsonl(join(fx.stateDir, 'telemetry', 'resource-gate.jsonl'));
    assert.ok(gate.some((x) => x.event === 'busy-loop-denied' && x.kind === 'loop-output'), 'the existing busy-loop row carries the outcome');
  } finally { fx.cleanup(); }
});

test('wait-loop hook: a loop that names no file, CI or process is denied with the generic alternative, whatever its sleep', () => {
  const fx = makeFixture();
  try {
    for (const cmd of [SPIN, 'until curl -sf localhost:8080/health; do sleep 2; done', 'while true; do echo hi; sleep 30; done']) {
      const r = runHook('hooks/bash-tail.mjs', blPayload(cmd));
      assert.equal(decisionOf(r.json), 'deny', cmd);
      const why = r.json.hookSpecificOutput.permissionDecisionReason;
      assert.match(why, /run_in_background and a timeout/);
      assert.match(why, /end the turn/);
      assert.equal(r.json.hookSpecificOutput.updatedInput, undefined);
    }
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
    assert.equal(rows.filter((x) => x.guard === 'busy-loop' && x.outcome === 'deny').length, 3);
    assert.ok(!rows.some((x) => x.outcome === 'rewrite'), 'nothing is rewritten any more');
  } finally { fx.cleanup(); }
});

test('wait-loop hook: poll_guard=false and poll_guard_busy_loop=off both turn the guard off; warn only notes', () => {
  const fx = makeFixture();
  try {
    for (const env of [{ CLAUDE_PLUGIN_OPTION_POLL_GUARD: 'false' }, { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'off' }]) {
      for (const cmd of [SPIN, 'until [ -f /tmp/x ]; do :; done']) {
        const r = runHook('hooks/bash-tail.mjs', blPayload(cmd), { env });
        assert.equal(r.json, null, JSON.stringify(env) + cmd);
      }
    }
    const w = runHook('hooks/bash-tail.mjs', blPayload(SPIN), { env: { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'warn' } });
    assert.equal(decisionOf(w.json), 'proceed', 'warn mode never denies');
    assert.equal(w.json.hookSpecificOutput.updatedInput, undefined);
    assert.match(w.json.hookSpecificOutput.additionalContext, /Refused: a shell loop that re-checks something outside the shell/);
    const wf = runHook('hooks/bash-tail.mjs', blPayload('until [ -f /tmp/x ]; do :; done'), { env: { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'warn' } });
    assert.equal(decisionOf(wf.json), 'proceed');
    assert.equal(wf.json.hookSpecificOutput.updatedInput, undefined);
    assert.match(wf.json.hookSpecificOutput.additionalContext, /Refused: a shell loop that re-checks a lock or marker file/);
    const old = runHook('hooks/bash-tail.mjs', blPayload(SPIN), { env: { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'rewrite' } });
    assert.equal(decisionOf(old.json), 'deny', 'the old value rewrite means deny');
  } finally { fx.cleanup(); }
});

test('wait-loop hook: PowerShell is denied for a file test and for a loop that names nothing; the rewrite option changes nothing', () => {
  const fx = makeFixture();
  try {
    const cmd = 'while ($true) { Test-Path C:\\x\\done.txt }';
    const d = runHook('hooks/bash-tail.mjs', blPayload(cmd, {}, 'PowerShell'));
    assert.equal(decisionOf(d.json), 'deny');
    assert.match(d.json.hookSpecificOutput.permissionDecisionReason, /WaitForChanged/);
    const ok = runHook('hooks/bash-tail.mjs', blPayload(cmd, {}, 'PowerShell'), { env: { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE_POWERSHELL_REWRITE: 'true' } });
    assert.equal(decisionOf(ok.json), 'deny', 'the rewrite option does not matter: the loop is refused, not fixed');
    const gen = runHook('hooks/bash-tail.mjs', blPayload('while ($true) { Invoke-RestMethod http://localhost:8080/health }', {}, 'PowerShell'), { env: { CLAUDE_PLUGIN_OPTION_RESOURCE_GATE_POWERSHELL_REWRITE: 'true' } });
    assert.equal(decisionOf(gen.json), 'deny');
    assert.doesNotMatch(gen.json.hookSpecificOutput.permissionDecisionReason, /Start-Sleep -Seconds 2;|Run this instead/);
    const none = runHook('hooks/bash-tail.mjs', blPayload('while ($i -lt 3) { $i++ }', {}, 'PowerShell'));
    assert.equal(none.json, null);
  } finally { fx.cleanup(); }
});

test('wait-loop hook: a background loop is refused too (the wait-loop cap never sees it)', () => {
  const fx = makeFixture();
  try {
    const r = runHook('hooks/bash-tail.mjs', blPayload(SPIN, {}, 'Bash', { run_in_background: true }));
    assert.equal(decisionOf(r.json), 'deny');
    assert.equal(r.json.hookSpecificOutput.updatedInput, undefined);
  } finally { fx.cleanup(); }
});

test('wait-loop guard and poll-guard on one command: only bash-tail refuses a shell loop, and the merge keeps its deny', () => {
  const fx = makeFixture();
  try {
    const pg = runHook('hooks/poll-guard.mjs', blPayload(SPIN));
    const bt = runHook('hooks/bash-tail.mjs', blPayload(SPIN));
    assert.notEqual(decisionOf(pg.json), 'deny', 'poll-guard.mjs does not refuse a Bash loop');
    const res = (id, r, own) => ({ id, exit: r.status, stdout: r.stdout || '', stderr: r.stderr || '', ...(own ? { updatesInputFor: '^(Bash|PowerShell)$' } : {}) });
    const m = mergeResults({ event: 'PreToolUse', toolName: 'Bash', results: [res('pretooluse.poll-guard', pg), res('pretooluse.bash-tail', bt, true)] });
    assert.equal(JSON.parse(m.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(m.meta.conflicts, []);
  } finally { fx.cleanup(); }
});

test('wait-loop hook: a PowerShell here-string with an apostrophe and a loop inside is not touched or denied', () => {
  const fx = makeFixture();
  try {
    const cmd = "@'\nit's a script\nwhile ($true) { Test-Path x }\n'@ | Set-Content C:\\x\\f.ps1";
    const r = runHook('hooks/bash-tail.mjs', blPayload(cmd, {}, 'PowerShell'));
    assert.notEqual(decisionOf(r.json), 'deny');
    assert.equal(r.json?.hookSpecificOutput?.updatedInput, undefined);
  } finally { fx.cleanup(); }
});

test('wait-loop hook: correct PowerShell loops are not refused', () => {
  const fx = makeFixture();
  try {
    for (const cmd of [
      'while ($i -lt 5) { $f = Get-Item "a$i.txt"; $i++ }',
      'do { $dir = Split-Path $dir } until (Test-Path (Join-Path $dir ".git"))',
      'while ($true) { $l = $r.ReadLine(); if ($null -eq $l) { break } }',
      'foreach ($f in $files) { Write-Output $f; Start-Sleep 1 }',
    ]) {
      const r = runHook('hooks/bash-tail.mjs', blPayload(cmd, {}, 'PowerShell'));
      assert.notEqual(decisionOf(r.json), 'deny', cmd);
    }
  } finally { fx.cleanup(); }
});

// Verdict invariance: a command with no waiting loop gets the same bytes from bash-tail with the wait-loop step on
// (the default) and off. Random ids in log lines and the temp tree path are masked.
test('wait-loop hook: commands with no waiting loop get byte-identical output with the step on and off', () => {
  const fx = makeFixture();
  try {
    const bash = [
      'echo hi', 'ls -la /work/job', 'git status --short', 'cat /work/job/notes.txt | head -5',
      'for f in a b c; do echo $f; done', 'for f in a b c; do echo $f; sleep 1; done', 'while read line; do echo "$line"; done < /work/job/list',
      'cat /work/job/list | while IFS= read -r line; do echo "$line"; done',
      'i=0; until [ $i -ge 3 ]; do echo $i; i=$((i+1)); done',
      'n=0; while true; do n=$((n+1)); [ $n -ge 3 ] && break; done',
      'until wait $pid; do :; done',
      'while true; do inotifywait -e modify /work/job/f; done',
      'echo "until [ -f x ]; do :; done"', "echo 'while true; do ls; done'",
      ['cat <<EOF', 'until [ -f x ]; do :; done', 'EOF'].join('\n'),
      'git commit -m "wait until the do loop is done"', 'bash -c \'echo hi; sleep 1\'',
      'node --test plugins/x/tests/a.test.mjs', 'npm run build', 'sleep 5; echo done',
      'if [ -f x ]; then echo yes; else echo no; fi', 'tasks=1; echo "tasks/1.output"',
    ];
    const ps = [
      'Get-ChildItem C:\\x', 'foreach ($f in $files) { Write-Output $f }', 'foreach ($f in $files) { Write-Output $f; Start-Sleep 1 }',
      'while ($i -lt 10) { $i++ }', 'while ($i -lt 5) { $f = Get-Item "a$i.txt"; $i++ }',
      'do { $dir = Split-Path $dir } until (Test-Path (Join-Path $dir ".git"))',
      "@'\nit's a script\nwhile ($true) { Test-Path x }\n'@ | Set-Content f.ps1",
      'Write-Output "while ($true) { Test-Path x }"',
    ];
    const mask = (t) => String(t ?? '').replace(/ac-bash-tail\/[\w-]+\.log/g, 'ac-bash-tail/#.log').replace(/\b[0-9a-z]{7,9}-[0-9a-f]{6}\b/g, '#id').replace(/[0-9a-f]{8,}/gi, '#').split(fx.dir).join('<tree>').split(fx.dir.replace(/\\/g, '/')).join('<tree>');
    let n = 0;
    for (const [tool, list] of [['Bash', bash], ['PowerShell', ps]]) {
      for (const cmd of list) {
        for (const extra of [{}, { run_in_background: true }]) {
          if (tool === 'PowerShell' && extra.run_in_background) continue;
          const p = blPayload(cmd, {}, tool, extra);
          const on = runHook('hooks/bash-tail.mjs', p);
          const off = runHook('hooks/bash-tail.mjs', p, { env: { CLAUDE_PLUGIN_OPTION_POLL_GUARD_BUSY_LOOP: 'off' } });
          assert.equal(mask(on.stdout), mask(off.stdout), `${tool} ${JSON.stringify(extra)} ${cmd}`);
          assert.equal(on.status, off.status, cmd);
          n += 1;
        }
      }
    }
    assert.ok(n >= 50, `${n} payloads compared`);
  } finally { fx.cleanup(); }
});
