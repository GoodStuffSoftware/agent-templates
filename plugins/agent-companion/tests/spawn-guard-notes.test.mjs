// The TYPE line rule notes and lets the spawn through by default (it measured no real
// catch). Every other spawn refusal stays: one test per rule, named after it, on the
// shipped type_line_required default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, decisionOf, PLUGIN_ROOT } from './helpers.mjs';

const RUNG = 'agent-companion:ac-sonnet-medium';
const XHIGH = 'agent-companion:ac-opus-xhigh';
const SID = 'sess-notes';

function harness(extraEnv = {}) {
  const fx = makeFixture();
  const projDir = join(fx.dir, 'projects', 'proj');
  const subDir = join(projDir, SID, 'subagents');
  mkdirSync(subDir, { recursive: true });
  const transcript = join(projDir, `${SID}.jsonl`);
  writeFileSync(transcript, '');
  const env = {
    // undefined: helpers.mjs turns the rule off for other tests; here the shipped default applies.
    CLAUDE_PLUGIN_OPTION_TYPE_LINE_REQUIRED: undefined,
    CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
    ...extraEnv,
  };
  function spawn(toolInput, extra = {}) {
    const res = runHook('hooks/spawn-guard.mjs', {
      hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: SID, cwd: fx.dir, transcript_path: transcript,
      ...extra, tool_input: { run_in_background: true, name: 'w', isolation: 'worktree', ...toolInput },
    }, { env });
    assert.equal(res.status, 0, res.stderr);
    const h = res.json?.hookSpecificOutput || {};
    return { decision: decisionOf(res.json), reason: h.permissionDecisionReason || '', msg: `${res.json?.systemMessage || ''}${h.additionalContext || ''}` };
  }
  return { ...fx, subDir, spawn };
}

function withHarness(env, fn) {
  const h = harness(env);
  try { fn(h); } finally { h.cleanup(); }
}

const denied = (r, re) => {
  assert.equal(r.decision, 'deny', r.msg);
  assert.match(r.reason, re);
};

test('type_line_required: ships as warn', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.userConfig.type_line_required.default, 'warn');
});

test('type_line_required: by default an untyped rung gets a note and runs, lead or worker', () => withHarness({}, (h) => {
  for (const extra of [{}, { agent_id: 'a1', agent_type: RUNG }]) {
    const r = h.spawn({ subagent_type: RUNG, prompt: 'ROLE: writer\ndo the thing' }, extra);
    assert.notEqual(r.decision, 'deny', r.reason);
    assert.match(r.msg, /no `TYPE:` line/);
    assert.match(r.msg, /Add `TYPE: <task type>`/);
  }
}));

test('type_line_required: an untyped Opus rung is still refused by default', () => withHarness({}, (h) => {
  denied(h.spawn({ subagent_type: XHIGH, prompt: 'do the thing' }), /no TYPE: line[\s\S]*Opus rung without a task type/);
}));

test('type_line_required: an untyped spawn by a reviewer is still refused by default', () => withHarness({ CLAUDE_PLUGIN_OPTION_REVIEW_ROUND_GUARD: 'off' }, (h) => {
  h.spawn({ subagent_type: XHIGH, prompt: 'TYPE: code-review\nWRITER: opus/xhigh\nreview the diff on wip/x' }, { tool_use_id: 'toolu_R' });
  writeFileSync(join(h.subDir, 'agent-rev.meta.json'), JSON.stringify({ agentType: XHIGH, toolUseId: 'toolu_R' }));
  denied(h.spawn({ subagent_type: RUNG, prompt: 'look at it again' }, { agent_id: 'rev', agent_type: XHIGH }), /spawned to review/);
}));

test('foreground guard still refuses', () => withHarness({ CLAUDE_PLUGIN_OPTION_FOREGROUND_GUARD: 'block' }, (h) => {
  denied(h.spawn({ subagent_type: RUNG, prompt: 'do it', run_in_background: false }, { agent_type: 'main' }), /Foreground guard/);
}));

test('inherit guard still refuses', () => withHarness({ CLAUDE_PLUGIN_OPTION_INHERIT_GUARD: 'block' }, (h) => {
  const lead = join(h.dir, 'lead.jsonl');
  writeFileSync(lead, `${JSON.stringify({ type: 'assistant', effort: 'xhigh', timestamp: '2026-09-27T10:00:00.000Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] } })}\n`);
  denied(h.spawn({ subagent_type: 'general-purpose', prompt: 'look around' }, { transcript_path: lead }), /Inherit guard/);
}));

test('review_recursion_guard still refuses', () => withHarness({ CLAUDE_PLUGIN_OPTION_REVIEW_ROUND_GUARD: 'off' }, (h) => {
  const review = { subagent_type: XHIGH, prompt: 'TYPE: code-review\nWRITER: opus/xhigh\nreview the diff on wip/x' };
  h.spawn(review, { tool_use_id: 'toolu_R' });
  writeFileSync(join(h.subDir, 'agent-rev.meta.json'), JSON.stringify({ agentType: XHIGH, toolUseId: 'toolu_R' }));
  denied(h.spawn(review, { agent_id: 'rev', agent_type: XHIGH }), /Reviewers never spawn reviewers/);
}));

test('review_round_guard still refuses', () => withHarness({ CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '50' }, (h) => {
  const review = { subagent_type: XHIGH, prompt: 'TYPE: code-review\nWRITER: opus/xhigh\nreview the diff on release/1.2.3' };
  assert.notEqual(h.spawn(review).decision, 'deny');
  denied(h.spawn(review), /One review per change/);
}));

test('fit_guard still refuses', () => withHarness({}, (h) => {
  denied(h.spawn({ subagent_type: 'general-purpose', model: 'opus', prompt: 'WEIGHT: 1\nread a file' }), /Best fit/);
}));

test('warrant_required still refuses', () => withHarness({}, (h) => {
  denied(h.spawn({ subagent_type: 'general-purpose', model: 'fable', prompt: 'do it' }), /Premium warrant/);
}));

test('premium_cap still refuses', () => withHarness({ CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '1' }, (h) => {
  const s = { subagent_type: 'general-purpose', model: 'fable', prompt: 'PREMIUM: hard design question\ndo it' };
  const first = h.spawn(s, { tool_use_id: 'toolu_1' });
  assert.notEqual(first.decision, 'deny', first.reason);
  denied(h.spawn(s, { tool_use_id: 'toolu_2' }), /Premium fan-out cap/);
}));

test('post-release hold still refuses', () => {
  const h = harness({ CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE: 'all' });
  try {
    const state = join(h.dir, 'ac-state');
    mkdirSync(join(state, 'state'), { recursive: true });
    const since = '2026-03-01T12:00:00.000Z';
    writeFileSync(join(state, 'state', 'release-hold.json'), JSON.stringify({ since, version: '9.9.9', reason: 'test', flags: [{ name: 'guard:demo/deny' }], workers: 'handoff', clearedAt: null, writtenBy: 'release-watch' }));
    writeFileSync(join(state, 'state', 'release-watch-checks.jsonl'), `${JSON.stringify({ at: since, event: 'hold', flags: ['guard:demo/deny'] })}\n`);
    const res = runHook('hooks/spawn-guard.mjs', {
      hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: SID, cwd: h.dir,
      tool_input: { subagent_type: RUNG, prompt: 'do it' },
    }, { env: { AGENT_COMPANION_STATE_DIR: state, CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_HOLD_SCOPE: 'all' } });
    assert.equal(decisionOf(res.json), 'deny', res.stdout);
    assert.match(res.json.hookSpecificOutput.permissionDecisionReason, /post-release hold/);
  } finally { h.cleanup(); }
});
