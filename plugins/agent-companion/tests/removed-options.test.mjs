// A config that still sets an option of a removed feature is harmless: no problem, no deny, no note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { makeFixture, runHook } from './helpers.mjs';
import { RETIRED_OPTIONS, settingsHomeProblems, settingsHomePath } from '../hooks/lib/context.mjs';

const OLD_STEP = ['step_budget', 'step_budget_warn', 'step_budget_stop', 'step_budget_lookup_warn', 'step_budget_lookup_stop', 'step_budget_deny', 'step_budget_compaction_stop'];

test('the removed step limit options are retired: a home file holding them raises no problem', () => {
  const fx = makeFixture();
  try {
    for (const k of OLD_STEP) assert.ok(RETIRED_OPTIONS.includes(k), k);
    mkdirSync(dirname(settingsHomePath()), { recursive: true });
    writeFileSync(settingsHomePath(), JSON.stringify(Object.fromEntries(OLD_STEP.map((k) => [k, 1]))));
    assert.deepEqual(settingsHomeProblems(), []);
  } finally { fx.cleanup(); }
});

test('a worker with the old cap switched on is never warned or denied, however long it runs', () => {
  const fx = makeFixture();
  try {
    const sid = 'sess-old-options';
    const proj = join(fx.dir, 'projects', 'proj-old');
    const sub = join(proj, sid, 'subagents');
    mkdirSync(sub, { recursive: true });
    const lead = join(proj, sid + '.jsonl');
    writeFileSync(lead, '');
    const agent = join(sub, 'agent-w1.jsonl');
    appendFileSync(agent, JSON.stringify({ type: 'user', message: { role: 'user', content: 'TYPE: lookup\nBUDGET: 10\nfind it' } }) + '\n');
    const payload = { hook_event_name: 'PreToolUse', session_id: sid, transcript_path: lead, cwd: fx.dir, agent_id: 'w1', agent_type: 'ac-sonnet-low', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't1' };
    const env = { CLAUDE_PLUGIN_OPTION_STEP_BUDGET: 'true', CLAUDE_PLUGIN_OPTION_STEP_BUDGET_DENY: 'true', CLAUDE_PLUGIN_OPTION_STEP_BUDGET_STOP: '2', CLAUDE_PLUGIN_OPTION_STEP_BUDGET_LOOKUP_STOP: '2' };
    for (let i = 0; i < 12; i++) {
      const r = runHook('hooks/subagent-context.mjs', payload, { env });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), '', 'call ' + (i + 1));
    }
  } finally { fx.cleanup(); }
});

test('the removed lesson recall is retired: a config still switching it on changes nothing', () => {
  const fx = makeFixture();
  try {
    assert.ok(RETIRED_OPTIONS.includes('lesson_recall'));
    mkdirSync(dirname(settingsHomePath()), { recursive: true });
    writeFileSync(settingsHomePath(), JSON.stringify({ lesson_recall: true }));
    assert.deepEqual(settingsHomeProblems(), []);
    const env = { CLAUDE_PLUGIN_OPTION_LESSON_RECALL: 'true', CLAUDE_PLUGIN_OPTION_CODE_STORE: 'true', CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: '1', CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES: 'lesson_recall' };
    const payload = { hook_event_name: 'PreToolUse', session_id: 'sess-old-recall', cwd: fx.dir, tool_name: 'Edit', tool_input: { file_path: join(fx.dir, 'a.js'), old_string: 'a', new_string: 'b' }, tool_use_id: 't1' };
    const r = runHook('hooks/subagent-context.mjs', payload, { env });
    assert.equal(r.status, 0);
    assert.equal(r.stderr.trim(), '');
    assert.equal(r.stdout.trim(), '');
    const log = join(fx.stateDir, 'telemetry', 'holdout.jsonl');
    assert.ok(!existsSync(log) || !readFileSync(log, 'utf8').includes('lesson_recall'), 'no trial row for a removed feature');
  } finally { fx.cleanup(); }
});
