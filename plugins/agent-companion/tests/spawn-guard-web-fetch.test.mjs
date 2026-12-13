// inherit_guard=block and the built-in web-fetch agent: a bare web-fetch spawn used to be refused on every
// first use (it has no model or effort of its own). The guard now fills in the lookup route's model through
// updatedInput and lets it run. Every other spawn without a model keeps its verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { resolveRoute } from '../hooks/lib/context.mjs';

function harness(extraEnv = {}) {
  const fx = makeFixture();
  const env = { ...extraEnv };
  let n = 0;
  const spawn = (toolInput, { transcript = null } = {}) => {
    n += 1;
    const res = runHook('hooks/spawn-guard.mjs', {
      session_id: 'sess-webfetch', agent_type: 'main', cwd: fx.dir,
      ...(transcript ? { transcript_path: transcript } : {}),
      tool_input: { run_in_background: true, name: `w${n}`, isolation: 'worktree', ...toolInput },
    }, { env });
    assert.equal(res.status, 0, res.stderr);
    return {
      decision: decisionOf(res.json),
      reason: res.json?.hookSpecificOutput?.permissionDecisionReason || '',
      msg: res.json?.systemMessage || '',
      updated: res.json?.hookSpecificOutput?.updatedInput || null,
    };
  };
  const denials = () => readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).map((d) => d.guard);
  const lead = (model, effort) => {
    const p = join(fx.dir, `lead-${model}-${effort}.jsonl`);
    writeFileSync(p, `${JSON.stringify({
      type: 'assistant', effort, timestamp: '2026-12-13T10:00:00.000Z',
      message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok' }] },
    })}\n`);
    return p;
  };
  return { ...fx, spawn, denials, lead };
}

test('block mode: a web-fetch spawn with no model runs on the lookup route model, set through updatedInput', () => {
  const lookupModel = resolveRoute({ type: 'lookup' }).model;
  assert.ok(lookupModel, 'the table has a lookup route');
  const h = harness({ CLAUDE_PLUGIN_OPTION_INHERIT_GUARD: 'block' });
  try {
    const t = h.lead('claude-opus-5-5', 'xhigh');
    const r = h.spawn({ subagent_type: 'web-fetch', prompt: 'read https://example.com and summarise' }, { transcript: t });
    assert.equal(r.decision, 'proceed', r.reason);
    assert.equal(r.updated?.model, lookupModel);
    assert.equal(r.updated?.subagent_type, 'web-fetch');
    assert.deepEqual(h.denials(), []);
  } finally { h.cleanup(); }
});

test('block mode: the neighbouring verdicts did not change', () => {
  const h = harness({ CLAUDE_PLUGIN_OPTION_INHERIT_GUARD: 'block' });
  try {
    const t = h.lead('claude-opus-5-5', 'xhigh');
    // Every other spawn without a model is still refused.
    for (const type of ['general-purpose', 'Explore', 'Plan', 'agent-companion:web-fetch', 'web-fetcher']) {
      const r = h.spawn({ subagent_type: type, prompt: 'look around' }, { transcript: t });
      assert.equal(r.decision, 'deny', `${type}: ${r.reason}`);
      assert.match(r.reason, /Inherit guard/);
    }
    assert.equal(h.denials().length, 5);
    // A web-fetch that names its own model keeps it.
    const own = h.spawn({ subagent_type: 'web-fetch', model: 'sonnet', prompt: 'read it' }, { transcript: t });
    assert.equal(own.decision, 'proceed', own.reason);
    assert.notEqual(own.updated?.model, resolveRoute({ type: 'lookup' }).model, 'a named model is not overwritten');
    assert.equal(own.updated?.model ?? 'sonnet', 'sonnet');
  } finally { h.cleanup(); }
});

test('warn mode and a sonnet lead: web-fetch is not rewritten', () => {
  const warn = harness();
  try {
    const t = warn.lead('claude-opus-5-5', 'xhigh');
    const r = warn.spawn({ subagent_type: 'web-fetch', prompt: 'read it' }, { transcript: t });
    assert.equal(r.decision, 'proceed', r.reason);
    assert.equal(r.updated?.model, undefined);
    assert.match(r.msg, /SPAWNING RULE 1/);
  } finally { warn.cleanup(); }
  const block = harness({ CLAUDE_PLUGIN_OPTION_INHERIT_GUARD: 'block' });
  try {
    const t = block.lead('claude-sonnet-5', 'high');
    const r = block.spawn({ subagent_type: 'web-fetch', prompt: 'read it' }, { transcript: t });
    assert.equal(r.decision, 'proceed', r.reason);
    assert.equal(r.updated?.model, undefined);
  } finally { block.cleanup(); }
});
