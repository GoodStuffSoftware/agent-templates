// A hook input that names `model` (Claude Code 2.1.345+) is used as is, with no transcript read; one that does not
// falls back to the transcript exactly as before (hooks/lib/payload-model.mjs and its three callers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { payloadModel, modelMeta } from '../hooks/lib/payload-model.mjs';
import { lastAssistantMeta } from '../hooks/lib/context.mjs';

const transcriptLine = (model, effort) => `${JSON.stringify({ type: 'assistant', effort, message: { role: 'assistant', model } })}\n`;

// A read that counts its calls and does what lastAssistantMeta does.
function counted() {
  const calls = [];
  return { calls, read: (path, o) => { calls.push({ path, ...o }); return lastAssistantMeta(path, o); } };
}

test('payloadModel: the id without its [1m] suffix, null for anything else', () => {
  assert.equal(payloadModel({ model: 'claude-opus-5-5[1m]' }), 'claude-opus-5-5');
  assert.equal(payloadModel({ model: 'claude-sonnet-5-5' }), 'claude-sonnet-5-5');
  for (const p of [null, {}, { model: '' }, { model: '[1m]' }, { model: { id: 'claude-opus-5-5' } }]) assert.equal(payloadModel(p), null);
});

test('modelMeta: a payload model means no transcript read', () => {
  const c = counted();
  assert.deepEqual(modelMeta({ model: 'claude-opus-5-5', effort: { level: 'high' } }, '/none.jsonl', { deep: true, read: c.read }),
    { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(modelMeta({ model: 'claude-haiku-4-5' }, '/none.jsonl', { read: c.read }), { model: 'claude-haiku-4-5', effort: null });
  assert.equal(c.calls.length, 0);
});

test('modelMeta: without a payload model the result is lastAssistantMeta\'s own', () => {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 't.jsonl');
    writeFileSync(f, transcriptLine('claude-sonnet-5-5', 'medium'));
    const c = counted();
    assert.deepEqual(modelMeta({ effort: { level: 'high' } }, f, { deep: true, read: c.read }), lastAssistantMeta(f, { deep: true }));
    assert.deepEqual(c.calls, [{ path: f, deep: true }]);
    assert.equal(modelMeta({}, null, { read: c.read }), null);
    assert.equal(c.calls.length, 1);
  } finally { fx.cleanup(); }
});

// The spawn guard on an inherited writer spawn whose lead transcript says `seen` and whose payload says `model`.
function spawn({ seen, model }) {
  const fx = makeFixture();
  try {
    const f = join(fx.dir, 'lead.jsonl');
    writeFileSync(f, transcriptLine(seen, 'medium'));
    const payload = {
      session_id: 'sess-pm-1', agent_type: 'main', cwd: fx.dir, transcript_path: f, effort: { level: 'high' },
      ...(model ? { model } : {}),
      tool_input: { run_in_background: true, name: 'w', prompt: 'TYPE: bounded-feature\nROLE: writer\n\nbuild it' },
    };
    const res = runHook('hooks/spawn-guard.mjs', payload, { env: { CLAUDE_PLUGIN_OPTION_OPUS_WRITER_POLICY: 'sonnet' } });
    const rows = readJsonl(join(fx.stateDir, 'telemetry', 'spawns.jsonl'));
    return { upd: res.json?.hookSpecificOutput?.updatedInput || null, row: rows[rows.length - 1] };
  } finally { fx.cleanup(); }
}

test('spawn guard: the payload model decides over the transcript, and the transcript decides without it', () => {
  const named = spawn({ seen: 'claude-sonnet-5-5', model: 'claude-opus-5-5[1m]' });
  assert.equal(named.row.caller_model, 'claude-opus-5-5');
  assert.equal(named.upd?.model, 'sonnet', 'an inherited Opus writer is rewritten');
  const read = spawn({ seen: 'claude-opus-5-5' });
  assert.equal(read.row.caller_model, 'claude-opus-5-5');
  assert.equal(read.upd?.model, 'sonnet');
  const sonnet = spawn({ seen: 'claude-opus-5-5', model: 'claude-sonnet-5-5' });
  assert.equal(sonnet.row.caller_model, 'claude-sonnet-5-5');
});

// A Write by a subagent whose own transcript says `seen`.
function subagentEdit({ seen, model }) {
  const fx = makeFixture();
  try {
    const sub = join(fx.dir, 'p', 'lead-pm-1', 'subagents');
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(fx.dir, 'repo', '.git'), { recursive: true });
    writeFileSync(join(sub, 'agent-a1.jsonl'),
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'ROLE: operate\n\nrun it' } })}\n${transcriptLine(seen)}`);
    const res = runHook('hooks/opus-code-edit.mjs', {
      session_id: 'lead-pm-1', agent_id: 'a1', agent_type: 'general-purpose', cwd: fx.dir, tool_name: 'Write',
      transcript_path: join(fx.dir, 'p', 'lead-pm-1.jsonl'), ...(model ? { model } : {}),
      tool_input: { file_path: join(fx.dir, 'repo', 'a.mjs'), content: 'x' },
    }, { env: { CLAUDE_PLUGIN_OPTION_OPUS_WRITER_POLICY: 'sonnet' } });
    return decisionOf(res.json);
  } finally { fx.cleanup(); }
}

test('opus-code-edit: the payload model decides over the transcript, and the transcript decides without it', () => {
  assert.equal(subagentEdit({ seen: 'claude-sonnet-5-5', model: 'claude-opus-5-5' }), 'deny');
  assert.equal(subagentEdit({ seen: 'claude-opus-5-5', model: 'claude-sonnet-5-5' }), null);
  assert.equal(subagentEdit({ seen: 'claude-opus-5-5' }), 'deny');
  assert.equal(subagentEdit({ seen: 'claude-sonnet-5-5' }), null);
});
