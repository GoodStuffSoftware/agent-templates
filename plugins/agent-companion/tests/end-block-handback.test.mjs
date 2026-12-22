// 0.36.26: the `end-block` row says a worker was asked to write its handoff, so it is logged only when the ask can land.
// Claude Code 2.1.354 and later ignore a SubagentStop block on a worker that reports through SubagentHandback. The returned verdict never changes.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';

const SID = 'sess-handback';
const AGENT = 'worker-handback-1';
const ENV = { CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_HARD_TOKENS: '150000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_TOKENS: '110000', CLAUDE_PLUGIN_OPTION_SUBAGENT_CONTEXT_NOTICE_HIGH_TOKENS: '110000' };
const user = (version) => `${JSON.stringify({ type: 'user', ...(version ? { version } : {}), message: { role: 'user', content: 'go' } })}\n`;
const turn = (ctx, tool) => `${JSON.stringify({
  type: 'assistant', requestId: 'r1',
  message: { id: 'm1', model: 'claude-sonnet-5-6', ...(tool ? { content: [{ type: 'tool_use', id: 'toolu_1', name: tool, input: {} }] } : {}),
    usage: { input_tokens: 5, output_tokens: 20, cache_read_input_tokens: ctx - 1005, cache_creation_input_tokens: 1000 } },
})}\n`;

function stop({ version, tool }) {
  const fx = makeFixture();
  try {
    const sub = join(fx.dir, 'projects', 'p', SID, 'subagents');
    mkdirSync(sub, { recursive: true });
    const lead = join(fx.dir, 'projects', 'p', `${SID}.jsonl`);
    writeFileSync(lead, '');
    writeFileSync(join(sub, `agent-${AGENT}.jsonl`), user(version) + turn(120000, tool));
    const r = runHook('hooks/runaway-check.mjs', {
      hook_event_name: 'SubagentStop', session_id: SID, transcript_path: lead, agent_id: AGENT, agent_type: 'ac-sonnet-high', last_assistant_message: 'STATUS: partial\nnot finished',
    }, { env: ENV });
    const file = join(telemetryDir(), 'handoff-limit.jsonl');
    const rows = existsSync(file) ? readJsonl(file).filter((x) => x.action === 'end-block') : [];
    return { decision: r.json && r.json.decision, rows: rows.length };
  } finally { fx.cleanup(); }
}

test('build 2.1.353, handback worker: the block can land, so the row is logged', () => {
  assert.deepEqual(stop({ version: '2.1.353', tool: 'SubagentHandback' }), { decision: 'block', rows: 1 });
});

test('build 2.1.354, handback worker: the verdict stays a block, no end-block row', () => {
  assert.deepEqual(stop({ version: '2.1.354', tool: 'SubagentHandback' }), { decision: 'block', rows: 0 });
  assert.deepEqual(stop({ version: '2.2.0', tool: 'SubagentHandback' }), { decision: 'block', rows: 0 });
});

test('build 2.1.354, worker that ends in plain text: the block can land, row logged', () => {
  assert.deepEqual(stop({ version: '2.1.354', tool: null }), { decision: 'block', rows: 1 });
  assert.deepEqual(stop({ version: '2.1.354', tool: 'Read' }), { decision: 'block', rows: 1 });
});

test('no build in the transcript: row logged as before', () => {
  assert.deepEqual(stop({ version: null, tool: 'SubagentHandback' }), { decision: 'block', rows: 1 });
});
