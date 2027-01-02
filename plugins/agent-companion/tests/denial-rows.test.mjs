// denials.jsonl rows carry the call's tool_use_id and the rule that refused, so a catch can be judged from the transcript.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';

function rowsFor(payload, env = {}) {
  const fx = makeFixture();
  try {
    runHook('hooks/poll-guard.mjs', { session_id: 's-dr', ...payload }, { env });
    return readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl'));
  } finally { fx.cleanup(); }
}
const bash = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command }, ...extra });

test('a row records the tool_use_id of the refused call, and null when the CLI sends none', () => {
  const push = 'git push origin :refs/heads/topic';
  assert.equal(rowsFor(bash(push, { tool_use_id: 'toolu_1' }))[0].tool_use_id, 'toolu_1');
  for (const extra of [{}, { tool_use_id: '' }, { tool_use_id: 7 }]) {
    const [row] = rowsFor(bash(push, extra));
    assert.equal(row.tool_use_id, null, JSON.stringify(extra));
    assert.ok('tool_use_id' in row, 'the field is written, not dropped');
  }
});

test('each guard row names the rule that refused', () => {
  const cases = [
    [bash('git push origin :topic'), 'push-delete', 'empty-source'],
    [bash('git push origin --delete topic'), 'push-delete', '--delete'],
    [bash('git push -d origin topic'), 'push-delete', '-d'],
    [bash('git push --prune origin'), 'push-delete', '--prune'],
    [bash('git push --mirror origin'), 'push-delete', '--mirror'],
    [bash('M=; git push origin $M:refs/heads/topic'), 'push-delete', 'empty-variable-source'],
    [bash('pkill node'), 'kill-by-name', 'pkill'],
    [bash('claude plugin uninstall x'), 'plugin-uninstall', 'plugin-uninstall'],
    [bash('env'), 'env-dump', 'dump'],
    [{ tool_name: 'Monitor', tool_input: { command: 'while true; do sleep 5; done' } }, 'poll-guard', /^monitor-loop-/],
  ];
  for (const [payload, guard, rule] of cases) {
    const what = JSON.stringify(payload.tool_input);
    const [row] = rowsFor(payload);
    assert.equal(row?.guard, guard, what);
    if (rule instanceof RegExp) assert.match(row.rule, rule, what);
    else assert.equal(row.rule, rule, what);
  }
});

test('only push-delete rows carry tip_merged; with no working directory it is null', () => {
  const [pd] = rowsFor(bash('git push origin --delete topic'));
  assert.equal(pd.tip_merged, null);
  assert.equal('tip_merged' in rowsFor(bash('pkill node'))[0], false);
});
