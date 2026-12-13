// hooks/hooks.json registers the hook dispatcher, one entry per event (SessionStart: one per group), plus the two events whose single
// handler stays a standalone registration. This file checks that the registration and the registry (hooks/handlers.json) agree:
// every handler is reachable through exactly one dispatcher entry, the timeouts follow the rule, the SessionStart groups stay small.

import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
const PREFIX = '${CLAUDE_PLUGIN_ROOT}/hooks/';
const DISPATCH = `${PREFIX}dispatch.mjs`;
const STANDALONE_EVENTS = ['Interrupt', 'PostToolUseFailure'];
const TIMEOUT_MARGIN = 3; // seconds above the slowest handler (the dispatcher's own deadline is the slowest handler + 1)
const EXPECTED_REGISTRATIONS = 12;
const SESSION_START_LIMIT = 8500; // characters per group: Claude Code caps one hook output at 10,000

// Measured per-handler maxima for the SessionStart handlers that print a lot (characters, from the dispatcher plan). A handler not
// listed prints little or nothing (the plan's figure for the rest: under 100 each). Adding a handler to a group means adding its
// figure here, so the sum stays an honest bound.
const MEASURED_MAX = {
  'standing-rules.mjs': 4195,
  'checkpoint-trigger.mjs': 3339,
  'git-brief.mjs': 471,
  'project-tier.mjs': 372,
  'scout-surface.mjs': 3447,
  'advisory-b.mjs': 2757,
  'code-store.mjs': 368,
  'artifact-watch-start.mjs': 200,
};
const QUIET_ALLOWANCE = 100; // per handler not listed above

const hooksJson = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8'));
const rows = JSON.parse(fs.readFileSync(path.join(HOOKS, 'handlers.json'), 'utf8'));

// Flat list of registrations: { event, matcher, handler } for every handler object in hooks.json.
const registrations = [];
for (const [event, groups] of Object.entries(hooksJson.hooks)) {
  for (const g of groups) for (const handler of g.hooks) registrations.push({ event, matcher: g.matcher, handler });
}

const argValue = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const isDispatcher = (r) => r.handler.args[0] === DISPATCH;
const dispatchers = registrations.filter(isDispatcher);

// The rows a dispatcher entry runs: its event, and for SessionStart its group (dispatch.mjs --event / --group).
function rowsOf(entry) {
  const event = argValue(entry.handler.args, '--event');
  const group = argValue(entry.handler.args, '--group');
  return rows.filter((r) => r.event === event && (group === undefined ? r.group === undefined : r.group === group));
}

test('hooks.json holds 12 registrations: 10 dispatcher entries and 2 standalone ones (two events)', () => {
  assert.equal(registrations.length, EXPECTED_REGISTRATIONS);
  assert.equal(dispatchers.length, 9 + 1); // nine events once, SessionStart twice
  assert.equal(registrations.length - dispatchers.length, 2); // Interrupt (1) and PostToolUseFailure (1: Bash)
});

test('every dispatcher entry is exec form, matcher-free, and carries only --event (and --group on SessionStart)', () => {
  for (const d of dispatchers) {
    const label = `${d.event} ${JSON.stringify(d.handler.args)}`;
    assert.equal(d.handler.type, 'command', label);
    assert.equal(d.handler.command, 'node', label);
    assert.equal(d.matcher, undefined, `${label}: matching happens inside the dispatcher`);
    assert.equal(d.handler.if, undefined, `${label}: no \`if\``);
    assert.equal(d.handler.async, undefined, `${label}: not async`);
    const rest = d.handler.args.slice(1);
    const want = d.event === 'SessionStart' ? ['--event', d.event, '--group', argValue(rest, '--group')] : ['--event', d.event];
    assert.deepEqual(rest, want, label);
    assert.equal(argValue(rest, '--event'), d.event, `${label}: --event names the event it is registered on`);
  }
});

test('every handlers.json row is reachable from exactly one hooks.json entry', () => {
  const reach = new Map(rows.map((r) => [r.id, []]));
  for (const d of dispatchers) for (const r of rowsOf(d)) reach.get(r.id).push(`${d.event} ${argValue(d.handler.args, '--group') || ''}`.trim());
  for (const reg of registrations.filter((r) => !isDispatcher(r))) {
    const script = reg.handler.args[0].slice(PREFIX.length);
    for (const r of rows) {
      if (r.event === reg.event && r.args[0] === script && r.matcher === reg.matcher) reach.get(r.id).push(`standalone ${reg.event}`);
    }
  }
  for (const [id, via] of reach) assert.equal(via.length, 1, `${id} is reachable ${via.length} times: ${via.join(', ')}`);
});

test('no dispatcher entry runs zero rows, and each dispatched event is one the registry has', () => {
  for (const d of dispatchers) assert.ok(rowsOf(d).length > 0, `${d.event} ${JSON.stringify(d.handler.args)} dispatches nothing`);
  const events = new Set(rows.map((r) => r.event));
  for (const d of dispatchers) assert.ok(events.has(d.event), d.event);
});

// 0.36.16: PreToolUse alone carries a longer limit (30 s). Claude Code kills a timed-out hook, the tool call then runs unchecked, and the
// model is never told, so the limit leaves room for a machine stall of 15 to 20 s on top of the handlers' own 10 s.
const LONGER_ENTRY_TIMEOUT = { PreToolUse: 30 };
// Named exception (0.36.18): the SessionStart "start" entry keeps 18 s although its slowest handler timeout is now 10 s (the 15 s
// memory-budget row is gone, which would have made it 13). Measured on hook-timing telemetry, 2026-12-12 21:55 to 2026-12-13 00:17 UTC (about
// 2.4 hours; the log keeps no more, so this is not a 14-day figure): 49 start-group runs, the whole entry (first handler start to last handler end)
// took p50 2.0 s, p90 10.1 s, p99 10.2 s, max 10.2 s; 4 of 49 ran past 10 s because scout-surface ran into its own 10 s cap. The task allowed 13 s only if no run
// went over 9 s, so 18 stays. Reduce it only after a longer log shows the entry staying under 9 s.
const ENTRY_TIMEOUT_EXCEPTIONS = { 'SessionStart:start': 18 };
test('each registration timeout is the largest handler timeout in its entry plus 3 (PreToolUse: 30, still above that sum)', () => {
  for (const d of dispatchers) {
    const slowest = Math.max(...rowsOf(d).map((r) => r.timeout));
    const entryName = `${d.event}:${argValue(d.handler.args, '--group') || ''}`;
    const want = ENTRY_TIMEOUT_EXCEPTIONS[entryName] ?? LONGER_ENTRY_TIMEOUT[d.event] ?? slowest + TIMEOUT_MARGIN;
    assert.ok(want >= slowest + TIMEOUT_MARGIN, `${d.event}: the longer limit must still cover the slowest handler`);
    assert.equal(d.handler.timeout, want, `${d.event} ${argValue(d.handler.args, '--group') || ''}`.trim());
  }
});

test('SessionStart has two dispatcher entries, one per group, and every row is in one of them', () => {
  const ss = dispatchers.filter((d) => d.event === 'SessionStart');
  assert.deepEqual(ss.map((d) => argValue(d.handler.args, '--group')).sort(), ['rules', 'start']);
  assert.equal(registrations.filter((r) => r.event === 'SessionStart').length, 2);
  const covered = ss.flatMap((d) => rowsOf(d)).map((r) => r.id).sort();
  assert.deepEqual(covered, rows.filter((r) => r.event === 'SessionStart').map((r) => r.id).sort());
});

test(`each SessionStart group's measured maxima sum to under ${SESSION_START_LIMIT} characters`, () => {
  for (const d of dispatchers.filter((x) => x.event === 'SessionStart')) {
    const group = argValue(d.handler.args, '--group');
    const sum = rowsOf(d).reduce((n, r) => n + (MEASURED_MAX[r.args[0]] ?? QUIET_ALLOWANCE), 0);
    assert.ok(sum < SESSION_START_LIMIT, `group ${group}: ${sum} characters, limit ${SESSION_START_LIMIT}`);
  }
});

test('Interrupt and PostToolUseFailure stay standalone registrations that match their registry rows', () => {
  for (const event of STANDALONE_EVENTS) {
    const regs = registrations.filter((r) => r.event === event);
    const evRows = rows.filter((r) => r.event === event);
    assert.equal(regs.length, evRows.length, `${event}: one registration per row`);
    assert.ok(regs.every((r) => !isDispatcher(r)), `${event} must not use the dispatcher`);
    regs.forEach((reg, i) => {
      const row = evRows[i];
      assert.equal(reg.matcher, row.matcher, `${row.id} matcher`);
      assert.deepEqual(reg.handler.args.map((a) => a.slice(PREFIX.length)), row.args, `${row.id} args`);
      assert.equal(reg.handler.timeout, row.timeout, `${row.id} timeout`);
      assert.equal(reg.handler.type, 'command');
      assert.equal(reg.handler.command, 'node');
    });
  }
  // and no other event keeps a standalone registration
  for (const reg of registrations) {
    if (!STANDALONE_EVENTS.includes(reg.event)) assert.ok(isDispatcher(reg), `${reg.event} has a standalone registration: ${JSON.stringify(reg.handler.args)}`);
  }
});

test('the modules list holds the prompt-cache bridge', () => {
  assert.deepEqual(hooksJson.modules, ['./prompt-cache-bridge.mjs']);
  assert.ok(fs.existsSync(path.join(HOOKS, 'prompt-cache-bridge.mjs')));
});
