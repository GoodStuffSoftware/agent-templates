// The four defaults changed in 0.36.29: unset gives the new value, and a value someone already set is kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, PLUGIN_ROOT } from './helpers.mjs';
import { matchRules } from '../hooks/lib/rules.mjs';
import { knowledgeCheckOn } from '../hooks/lib/knowledge-check.mjs';

const declared = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig;

// Run `fn` in a fresh fixture with the option's env variable unset (null) or set to `value`.
function withOption(key, value, fn) {
  const name = `CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`;
  const prior = process.env[name];
  if (value === null) delete process.env[name];
  else process.env[name] = value;
  const fx = makeFixture();
  try { return fn(fx); } finally {
    fx.cleanup();
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  }
}

test('the manifest declares the new defaults', () => {
  assert.deepEqual(
    ['keep_warm', 'coordinator_message_gate', 'knowledge_check', 'read_cap_lines'].map((k) => declared[k].default),
    [false, 'off', false, 700],
  );
});

test('keep_warm: unset arms nothing; an explicit true still arms', () => {
  const tick = () => runHook('hooks/advisory-b.mjs', {
    session_id: 'kw-default', hook_event_name: 'PostToolUse', tool_name: 'Agent',
    tool_input: { name: 'helper', run_in_background: true, prompt: 'x' },
    tool_response: { isAsync: true, status: 'async_launched', agentId: 'a1' },
  }, { args: ['--event', 'tick'] }).json?.hookSpecificOutput?.additionalContext || '';
  withOption('keep_warm', null, () => assert.equal(tick(), ''));
  withOption('keep_warm', 'true', () => assert.match(tick(), /wakeup 55 min out/));
});

test('coordinator_message_gate: unset adds no rule; an explicit warn keeps it', () => {
  const ids = () => matchRules({ scope: 'session-start', sessionId: 'gate-default', assumeChild: true }).map((r) => r.id);
  withOption('coordinator_message_gate', null, () => assert.ok(!ids().includes('child-coordinator-messages')));
  withOption('coordinator_message_gate', 'warn', () => assert.ok(ids().includes('child-coordinator-messages')));
});

test('knowledge_check: unset is off; an explicit true stays on', () => {
  withOption('knowledge_check', null, () => assert.equal(knowledgeCheckOn(), false));
  withOption('knowledge_check', 'true', () => assert.equal(knowledgeCheckOn(), true));
});

test('read_cap_lines: unset caps at 700; an explicit 300 still caps at 300', () => {
  const cap = (fx) => {
    writeFileSync(join(fx.dir, 'big.txt'), 'line\n'.repeat(1000));
    return runHook('hooks/read-cap.mjs', {
      session_id: 'cap-default', cwd: fx.dir, hook_event_name: 'PreToolUse', tool_name: 'Read',
      tool_input: { file_path: 'big.txt' }, agent_id: 'agent-cap', agent_type: 'general-purpose',
    }).json.hookSpecificOutput.updatedInput.limit;
  };
  withOption('read_cap_lines', null, (fx) => assert.equal(cap(fx), 700));
  withOption('read_cap_lines', '300', (fx) => assert.equal(cap(fx), 300));
});
