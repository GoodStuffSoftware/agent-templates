// Hooks removed in 0.36.18 (memory_budget, status_checks notes, mcp_failure, compact_floor): a session that started
// on an earlier version has its hook list fixed at start and may still call them. Each must be a clean no-op
// (exit 0, no output) and nothing in the registration may reference them any more.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';

const HOOKS = join(PLUGIN_ROOT, 'hooks');
const STUBS = ['memory-budget', 'chip-check', 'publish-check', 'mcp-failure'];
const ALL = [...STUBS, 'compact-floor'];

const PAYLOADS = {
  'memory-budget': { session_id: 'old-1', source: 'startup', hook_event_name: 'SessionStart' },
  'chip-check': { session_id: 'old-1', hook_event_name: 'PreToolUse', tool_name: 'mcp__ccd_session__spawn_task', tool_input: { title: 't' } },
  'publish-check': { session_id: 'old-1', hook_event_name: 'PreToolUse', tool_name: 'Artifact', tool_input: { id: 'a1' } },
  // a failure the old hook answered with reconnect advice
  'mcp-failure': { session_id: 'old-1', hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__acme_bus__do_thing', tool_input: {}, error: 'Error POSTing to endpoint: Error 502: Bad gateway', is_interrupt: false },
};

for (const name of STUBS) {
  test(`${name}: an old session that still calls the removed hook gets exit 0 and no output`, () => {
    const fx = makeFixture();
    try {
      for (const payload of [PAYLOADS[name], PAYLOADS[name], undefined]) { // twice: the old hook limited repeats
        const r = runHook(`hooks/${name}.mjs`, payload && { cwd: fx.dir, ...payload });
        assert.equal(r.status, 0, r.stderr);
        assert.equal((r.stdout || '').trim(), '');
      }
    } finally { fx.cleanup(); }
  });
}

test('the removed mcp-failure hook leaves no telemetry row and no state behind', () => {
  const fx = makeFixture();
  try {
    runHook('hooks/mcp-failure.mjs', { cwd: fx.dir, ...PAYLOADS['mcp-failure'] });
    assert.equal(existsSync(join(fx.stateDir, 'telemetry', 'mcp-failure.jsonl')), false);
  } finally { fx.cleanup(); }
});

test('compact-floor module: loads, registers no handler, so main compaction is never vetoed', async () => {
  const mod = await import(pathToFileURL(join(HOOKS, 'compact-floor.mjs')).href);
  const seen = [];
  mod.register((event) => seen.push(event), { main_compact_floor_tokens: 367000 });
  assert.deepEqual(seen, []);
});

test('no hooks.json entry and no handlers.json row names a removed hook; the module entry is the prompt-cache bridge', () => {
  const hooksJson = readFileSync(join(HOOKS, 'hooks.json'), 'utf8');
  const handlers = readFileSync(join(HOOKS, 'handlers.json'), 'utf8');
  for (const name of ALL) {
    assert.ok(!hooksJson.includes(`${name}.mjs`), `hooks.json still names ${name}`);
    assert.ok(!handlers.includes(`${name}.mjs`), `handlers.json still names ${name}`);
  }
  assert.deepEqual(JSON.parse(hooksJson).modules, ['./prompt-cache-bridge.mjs']);
});
