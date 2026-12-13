// Feature trials (ADR 0010): a session held out of a feature must get nothing from it. Every hook below runs as a real
// process (the way Claude Code runs it), with the holdout ON at its default rate, once for a session the hash assigns to the
// held-out arm and once for a control session. The held-out run prints nothing and leaves no trace of the feature; the control
// run shows the feature, so the held-out result cannot pass by the scenario being too weak to fire.
//
// The failure these guard against: a hook that asks opt('<feature>') BEFORE readStdin() does not know the session id yet, so the
// holdout never applies and the "held-out" arm runs the feature (hooks/git-brief.mjs, 0.35.0 to 0.36.19).
import test from 'node:test';
import './isolate.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';
import { cleanGitEnv } from '../scripts/lib/git-env.mjs';
import { holdoutFraction } from '../hooks/lib/holdout.mjs';

const RATE = 0.1;
const ENV = { CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: String(RATE) };

// A session id whose hash puts it in the held-out arm of `feature` (held) or well inside the control arm.
function sidFor(feature, held) {
  for (let i = 0; i < 5000; i++) {
    const sid = `trial-${feature}-${held ? 'held' : 'ctl'}-${i}`;
    const f = holdoutFraction(sid, feature);
    if (held ? f < RATE : f >= 0.5) return sid;
  }
  throw new Error(`no session id for ${feature}`);
}

test('the premise: the held-out ids really are held out at the default rate, the control ids are not', () => {
  for (const feature of ['git_brief', 'struggle_detector']) {
    assert.ok(holdoutFraction(sidFor(feature, true), feature) < RATE, feature);
    assert.ok(holdoutFraction(sidFor(feature, false), feature) >= RATE, feature);
  }
});

// ---- git_brief: hooks/git-brief.mjs (SessionStart, SubagentStart) ----------------------------------------------------
const IDENT = {
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...cleanGitEnv(), ...IDENT } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}
function makeRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'one');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'seed');
  return repo;
}

for (const [event, extra] of [['session-start', {}], ['subagent-start', { agent_id: 'ag-1', agent_type: 'general-purpose' }]]) {
  test(`git_brief ${event}: a control session gets the git line and a telemetry row`, () => {
    const fx = makeFixture();
    try {
      const repo = makeRepo(fx.dir);
      const sid = sidFor('git_brief', false);
      const r = runHook('hooks/git-brief.mjs', { session_id: sid, cwd: repo, ...extra }, { env: ENV, args: ['--event', event] });
      assert.equal(r.status, 0);
      assert.match(r.json?.hookSpecificOutput?.additionalContext || '', /^Git: main \|/);
      assert.equal(readJsonl(join(fx.stateDir, 'telemetry', 'git-brief.jsonl')).length, 1);
    } finally { fx.cleanup(); }
  });

  test(`git_brief ${event}: a held-out session gets no output, no git call, no telemetry row`, () => {
    const fx = makeFixture();
    try {
      const repo = makeRepo(fx.dir);
      const sid = sidFor('git_brief', true);
      const r = runHook('hooks/git-brief.mjs', { session_id: sid, cwd: repo, ...extra }, { env: ENV, args: ['--event', event] });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), '', 'a held-out session must not get the git line');
      assert.deepEqual(readJsonl(join(fx.stateDir, 'telemetry', 'git-brief.jsonl')), []);
    } finally { fx.cleanup(); }
  });
}

// ---- struggle_detector: hooks/struggle-detector.mjs (UserPromptSubmit) -----------------------------------------------
const CORRECTIONS = ['That is not true.', 'I meant the other one.', 'No, use the old one.'];

test('struggle_detector: a control session logs every prompt and, on the second correction, fires', () => {
  const fx = makeFixture();
  try {
    const sid = sidFor('struggle_detector', false);
    const out = CORRECTIONS.map((prompt) => runHook('hooks/struggle-detector.mjs', { session_id: sid, prompt }, { env: ENV }));
    assert.match(out[1].json?.systemMessage || '', /2 corrections/);
    assert.equal(readJsonl(join(fx.stateDir, 'telemetry', 'struggle.jsonl')).length, 3);
    assert.ok(existsSync(join(fx.stateDir, 'state', 'struggle')));
  } finally { fx.cleanup(); }
});

test('struggle_detector: a held-out session gets no message, no telemetry row and no state file', () => {
  const fx = makeFixture();
  try {
    const sid = sidFor('struggle_detector', true);
    for (const prompt of CORRECTIONS) {
      const r = runHook('hooks/struggle-detector.mjs', { session_id: sid, prompt }, { env: ENV });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), '');
    }
    assert.deepEqual(readJsonl(join(fx.stateDir, 'telemetry', 'struggle.jsonl')), []);
    const dir = join(fx.stateDir, 'state', 'struggle');
    assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
  } finally { fx.cleanup(); }
});

// ---- the other trial hooks that already read their payload first: a held-out session is silent, a control session is not ----
// Each row: a feature, the hook that applies it, one payload that makes it speak, what the speech looks like, extra env.
const OPUS = (sid) => ({ session_id: sid, agent_id: 'agent-1', agent_type: 'general-purpose', agent_prompt: 'Do the thing.' });
const CASES = [
  {
    feature: 'checkpoint', hook: 'hooks/checkpoint-trigger.mjs', args: ['--event', 'prompt'],
    payload: (sid) => ({ session_id: sid, prompt: 'CHECKPOINT: account switch (session-sync)' }),
    speaks: (r) => /CHECKPOINT requested/.test(r.json?.hookSpecificOutput?.additionalContext || ''),
  },
  {
    feature: 'knowledge_capture', hook: 'hooks/knowledge-capture.mjs', args: ['--event', 'prompt'], env: { CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS: 'active' }, // knowledge hook: tested, not changed
    payload: (sid) => ({ session_id: sid, prompt: 'Remember that the queue is mandatory.' }),
    speaks: (r) => /additionalContext/.test(r.stdout || ''),
  },
  {
    feature: 'question_dialog', hook: 'hooks/question-dialog.mjs', args: [],
    env: { CLAUDE_PLUGIN_OPTION_QUESTION_DIALOG: 'end-turn', CLAUDE_PLUGIN_OPTION_HOLDOUT_OVERRIDE_EXPLICIT: 'question_dialog' },
    payload: (sid) => ({ session_id: sid, hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: 'a' }, { label: 'Blue', description: 'b' }], multiSelect: false }] }, permission_mode: 'default' }),
    speaks: (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny',
  },
  {
    feature: 'standing_rules', hook: 'hooks/standing-rules.mjs', args: ['--event', 'session-start'],
    payload: (sid) => ({ session_id: sid, source: 'startup' }),
    speaks: (r) => (r.json?.hookSpecificOutput?.additionalContext || '').length > 0,
  },
  {
    feature: 'brevity', hook: 'hooks/subagent-brevity.mjs', args: ['--event', 'start'],
    payload: OPUS,
    speaks: (r) => (r.json?.hookSpecificOutput?.additionalContext || '').length > 0,
  },
];

for (const c of CASES) {
  test(`${c.feature} (${c.hook}): a control session gets the feature`, () => {
    const fx = makeFixture();
    try {
      const r = runHook(c.hook, c.payload(sidFor(c.feature, false)), { env: { ...ENV, ...(c.env || {}) }, args: c.args });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(c.speaks(r), `a control session should hear it: ${r.stdout}`);
    } finally { fx.cleanup(); }
  });
  test(`${c.feature} (${c.hook}): a held-out session gets nothing`, () => {
    const fx = makeFixture();
    try {
      const r = runHook(c.hook, c.payload(sidFor(c.feature, true)), { env: { ...ENV, ...(c.env || {}) }, args: c.args });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), '', 'a held-out session must hear nothing');
    } finally { fx.cleanup(); }
  });
}

// delegation_guard steps down one level (warn to off): the third counted call warns a control session and never a held-out one.
test('delegation_guard (hooks/delegation-guard.mjs): control warns at the threshold, held-out never does', () => {
  const fx = makeFixture();
  try {
    const env = { ...ENV, CLAUDE_PLUGIN_OPTION_DELEGATION_THRESHOLD: '2', CLAUDE_CODE_SESSION_ATTENDED: '1' };
    const call = (sid) => runHook('hooks/delegation-guard.mjs', { session_id: sid, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, { env });
    const ctl = sidFor('delegation_guard', false);
    call(ctl);
    assert.ok(/additionalContext/.test(call(ctl).stdout), 'the control session is warned at the threshold');
    const held = sidFor('delegation_guard', true);
    for (let i = 0; i < 4; i++) assert.equal(call(held).stdout.trim(), '', `held-out call ${i}`);
  } finally { fx.cleanup(); }
});
