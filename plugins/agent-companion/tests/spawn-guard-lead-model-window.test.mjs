// The spawn guard reads the lead's model from the end of the lead's transcript. A big attachment at the end
// (larger than the 128 KB window) used to hide the last assistant record, and the guard then failed open.
// The guard's lookup now reads further back (1 MB, then the 4 MB cap), but only when the first pass found
// nothing. Every other reader of the tail keeps the single 128 KB pass.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf } from './helpers.mjs';
import { lastAssistantMeta, tailRecords, DEEP_TAIL_WINDOWS } from '../hooks/lib/context.mjs';

const assistant = (model, effort) => JSON.stringify({
  type: 'assistant', effort, timestamp: '2026-12-21T10:00:00.000Z',
  message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok' }] },
});
const attachment = (bytes) => JSON.stringify({ type: 'attachment', attachment: { type: 'deferred_tools_record', blob: 'x'.repeat(bytes) } });

// A reader that records the window each call asks for, then reads for real.
function counting() {
  const windows = [];
  const tail = (path, opts) => { windows.push(opts.bytes ?? 131072); return tailRecords(path, opts); };
  return { tail, windows };
}

test('a normal transcript is read once, with the default window only', () => {
  const fx = makeFixture();
  try {
    const p = join(fx.dir, 'normal.jsonl');
    writeFileSync(p, `${assistant('claude-opus-5-5', 'xhigh')}\n${JSON.stringify({ type: 'user' })}\n`);
    const c = counting();
    const m = lastAssistantMeta(p, { deep: true, tail: c.tail });
    assert.equal(m.model, 'claude-opus-5-5');
    assert.equal(m.effort, 'xhigh');
    assert.deepEqual(c.windows, [131072]);
  } finally { fx.cleanup(); }
});

test('a 140 KB attachment at the end: the deep lookup reads the 1 MB window and finds the model', () => {
  const fx = makeFixture();
  try {
    const p = join(fx.dir, 'attach.jsonl');
    writeFileSync(p, `${assistant('claude-opus-5-5', 'xhigh')}\n${attachment(140 * 1024)}\n`);
    assert.equal(lastAssistantMeta(p), null, 'the plain lookup is unchanged: nothing in 128 KB');
    const c = counting();
    const m = lastAssistantMeta(p, { deep: true, tail: c.tail });
    assert.equal(m.model, 'claude-opus-5-5');
    assert.deepEqual(c.windows, [131072, 1024 * 1024]);
  } finally { fx.cleanup(); }
});

test('4 MB is the cap: a model further back than that is not found, and the lookup stops there', () => {
  const fx = makeFixture();
  try {
    const p = join(fx.dir, 'far.jsonl');
    const big = attachment(1024 * 1024 - 100);
    writeFileSync(p, `${assistant('claude-opus-5-5', 'xhigh')}\n${Array(5).fill(big).join('\n')}\n`);
    const c = counting();
    assert.equal(lastAssistantMeta(p, { deep: true, tail: c.tail }), null);
    assert.deepEqual(c.windows, [131072, ...DEEP_TAIL_WINDOWS]);
    assert.equal(DEEP_TAIL_WINDOWS.at(-1), 4 * 1024 * 1024);
  } finally { fx.cleanup(); }
});

test('the deep lookup is opt-in: other callers keep the single window', () => {
  const fx = makeFixture();
  try {
    const p = join(fx.dir, 'optin.jsonl');
    writeFileSync(p, `${assistant('claude-opus-5-5', 'xhigh')}\n${attachment(140 * 1024)}\n`);
    const c = counting();
    assert.equal(lastAssistantMeta(p, { tail: c.tail }), null);
    assert.deepEqual(c.windows, [131072]);
  } finally { fx.cleanup(); }
});

test('guard verdicts: a lead whose last line is a 140 KB attachment gets the verdict it gets without it', () => {
  const fx = makeFixture();
  try {
    let n = 0;
    const spawn = (transcript, toolInput) => {
      n += 1;
      const res = runHook('hooks/spawn-guard.mjs', {
        session_id: 'sess-window', agent_type: 'main', cwd: fx.dir, transcript_path: transcript,
        tool_input: { run_in_background: true, name: `w${n}`, isolation: 'worktree', ...toolInput },
      }, { env: { CLAUDE_PLUGIN_OPTION_INHERIT_GUARD: 'block' } });
      assert.equal(res.status, 0, res.stderr);
      return { decision: decisionOf(res.json), reason: res.json?.hookSpecificOutput?.permissionDecisionReason || '', updated: res.json?.hookSpecificOutput?.updatedInput?.model ?? null };
    };
    const plain = join(fx.dir, 'plain.jsonl');
    const heavy = join(fx.dir, 'heavy.jsonl');
    writeFileSync(plain, `${assistant('claude-opus-5-5', 'xhigh')}\n`);
    writeFileSync(heavy, `${assistant('claude-opus-5-5', 'xhigh')}\n${attachment(140 * 1024)}\n`);
    for (const toolInput of [
      { subagent_type: 'general-purpose', prompt: 'look around' },
      { subagent_type: 'web-fetch', prompt: 'read https://example.com' },
    ]) {
      const a = spawn(plain, toolInput);
      const b = spawn(heavy, toolInput);
      assert.deepEqual(b, a, toolInput.subagent_type);
    }
    assert.equal(spawn(heavy, { subagent_type: 'general-purpose', prompt: 'look around' }).decision, 'deny', 'the premium lead is still refused');
  } finally { fx.cleanup(); }
});

test('the 4 MB read finds a model about 2 MB back', () => {
  const fx = makeFixture();
  try {
    const p = join(fx.dir, 'twomb.jsonl');
    const big = attachment(1024 * 1024 - 100);
    writeFileSync(p, `${assistant('claude-opus-5-5', 'xhigh')}\n${Array(2).fill(big).join('\n')}\n`);
    const c = counting();
    const m = lastAssistantMeta(p, { deep: true, tail: c.tail });
    assert.equal(m.model, 'claude-opus-5-5');
    assert.equal(m.effort, 'xhigh');
    assert.deepEqual(c.windows, [131072, ...DEEP_TAIL_WINDOWS]);
  } finally { fx.cleanup(); }
});

test('a file smaller than the first window is read once', () => {
  const fx = makeFixture();
  try {
    const p = join(fx.dir, 'small.jsonl');
    writeFileSync(p, `${JSON.stringify({ type: 'user' })}\n`);
    const c = counting();
    assert.equal(lastAssistantMeta(p, { deep: true, tail: c.tail }), null);
    assert.deepEqual(c.windows, [131072]);
  } finally { fx.cleanup(); }
});

test('a last assistant record with no model starts the deep read, and an older record with a model is found', () => {
  const fx = makeFixture();
  try {
    const p = join(fx.dir, 'nomodel.jsonl');
    const bare = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [] } });
    writeFileSync(p, `${assistant('claude-opus-5-5', 'xhigh')}\n${attachment(140 * 1024)}\n${bare}\n`);
    assert.equal(lastAssistantMeta(p).model, null, 'the plain lookup is unchanged');
    const m = lastAssistantMeta(p, { deep: true });
    assert.equal(m.model, 'claude-opus-5-5');
  } finally { fx.cleanup(); }
});

test('guard verdicts: a SUBAGENT caller with a 140 KB final attachment gets the verdict it gets with no readable model', () => {
  const fx = makeFixture();
  try {
    let n = 0;
    const spawnFrom = (subTranscript) => {
      n += 1;
      const lead = join(fx.dir, `lead${n}.jsonl`);
      writeFileSync(lead, `${assistant('claude-sonnet-5-5', 'medium')}\n`);
      const dir = join(fx.dir, `lead${n}`, 'subagents');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'agent-sub1.jsonl'), subTranscript);
      const res = runHook('hooks/spawn-guard.mjs', {
        session_id: 'sess-window-sub', agent_id: 'sub1', agent_type: 'general-purpose', cwd: fx.dir, transcript_path: lead,
        tool_input: { run_in_background: true, name: `s${n}`, isolation: 'worktree', subagent_type: 'general-purpose', prompt: 'look around' },
      }, { env: { CLAUDE_PLUGIN_OPTION_INHERIT_GUARD: 'block' } });
      assert.equal(res.status, 0, res.stderr);
      return { decision: decisionOf(res.json), reason: res.json?.hookSpecificOutput?.permissionDecisionReason || '', updated: res.json?.hookSpecificOutput?.updatedInput?.model ?? null };
    };
    const unreadable = spawnFrom(`${attachment(140 * 1024)}\n`);
    const heavy = spawnFrom(`${assistant('claude-opus-5-5', 'xhigh')}\n${attachment(140 * 1024)}\n`);
    assert.deepEqual(heavy, unreadable);
  } finally { fx.cleanup(); }
});
