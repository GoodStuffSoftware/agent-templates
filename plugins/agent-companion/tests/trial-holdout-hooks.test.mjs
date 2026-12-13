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
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeFixture, runHook, readJsonl, PLUGIN_ROOT } from './helpers.mjs';
import { cleanGitEnv } from '../scripts/lib/git-env.mjs';
import { holdoutFraction } from '../hooks/lib/holdout.mjs';
import { KC_MARKER, KC_LEAD_NOTICE } from '../hooks/lib/knowledge-check.mjs';
import { REDO_NOTE } from '../hooks/lib/redo-alert.mjs';

const RATE = 0.1;
const ENV = { CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE: String(RATE) };

// A session id whose hash puts it in the held-out arm of `feature` (held) or well inside the control arm.
// `others`: features that must be in the control arm for this id too, so a hook that serves several features speaks for the one under test only.
function sidFor(feature, held, others = []) {
  for (let i = 0; i < 20000; i++) {
    const sid = `trial-${feature}-${held ? 'held' : 'ctl'}-${i}`;
    const f = holdoutFraction(sid, feature);
    if (!(held ? f < RATE : f >= 0.5)) continue;
    if (others.every((o) => o === feature || holdoutFraction(sid, o) >= 0.5)) return sid;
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

// ---- the features applied at a spawn: hooks/spawn-guard.mjs ----------------------------------------------------------
// One hook serves several features, so each spawn session id is in the control arm of every other spawn feature: only the
// feature under test differs between the held-out run and the control run.
const SPAWN_FEATURES = ['self_review_parity', 'brevity', 'writer_split', 'redo_alert', 'knowledge_check', 'code_index'];
const spawnSid = (feature, held) => sidFor(feature, held, SPAWN_FEATURES);
const RUNG = 'agent-companion:ac-sonnet-medium'; // a rung whose definition does not carry the self-review protocol
const BUILD_BRIEF = 'TYPE: bounded-feature\nadd the flag';

function runSpawn(fx, sid, prompt, { agent = RUNG, cwd = fx.dir, env = {} } = {}) {
  const projDir = join(fx.dir, 'projects', 'proj');
  mkdirSync(projDir, { recursive: true });
  const transcript = join(projDir, `${sid}.jsonl`);
  writeFileSync(transcript, '');
  const res = runHook('hooks/spawn-guard.mjs', {
    hook_event_name: 'PreToolUse', tool_name: 'Agent', session_id: sid, cwd, transcript_path: transcript,
    tool_input: { subagent_type: agent, run_in_background: false, prompt },
  }, {
    env: {
      CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
      CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '50', CLAUDE_PLUGIN_OPTION_REVIEW_ROUND_GUARD: 'off', ...ENV, ...env,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const out = res.json?.hookSpecificOutput || {};
  const spawnsFile = join(fx.stateDir, 'telemetry', 'spawns.jsonl');
  const rows = existsSync(spawnsFile) ? readJsonl(spawnsFile) : [];
  return { res, prompt: out.updatedInput?.prompt ?? '', ctx: out.additionalContext ?? '', row: rows[rows.length - 1] || null };
}
const filesIn = (fx, ...parts) => { const d = join(fx.stateDir, 'state', ...parts); return existsSync(d) ? readdirSync(d) : []; };
const tele = (fx, name) => { const f = join(fx.stateDir, 'telemetry', name); return existsSync(f) ? readJsonl(f) : []; };

test('self_review_parity (hooks/spawn-guard.mjs): a control writer gets the protocol, a held-out one does not and its lead reviews', () => {
  const fx = makeFixture();
  try {
    const ctl = runSpawn(fx, spawnSid('self_review_parity', false), BUILD_BRIEF);
    assert.match(ctl.prompt, /Self-review before you return/);
    assert.equal(ctl.row.self_review_injected, true);
    assert.equal(ctl.row.self_review_expected, true);
    const held = runSpawn(fx, spawnSid('self_review_parity', true), BUILD_BRIEF);
    assert.doesNotMatch(held.prompt, /Self-review before you return/);
    assert.doesNotMatch(held.prompt, /spawn exactly one/);
    assert.equal(held.row.self_review_injected, false);
    assert.equal(held.row.self_review_expected, false);
  } finally { fx.cleanup(); }
});

test('brevity at a spawn (hooks/spawn-guard.mjs): a control spawn gets the reporting contract and a pending record, a held-out one neither', () => {
  const fx = makeFixture();
  try {
    const ctl = runSpawn(fx, spawnSid('brevity', false), BUILD_BRIEF);
    assert.match(ctl.prompt, /\[agent-companion: reporting contract\]/);
    assert.equal(filesIn(fx, 'contract-pending').length, 1);
  } finally { fx.cleanup(); }
  const fx2 = makeFixture();
  try {
    const held = runSpawn(fx2, spawnSid('brevity', true), BUILD_BRIEF);
    assert.doesNotMatch(held.prompt, /reporting contract/);
    assert.doesNotMatch(held.prompt, /Messages to other agents/, 'the peer line is part of the same feature');
    assert.deepEqual(filesIn(fx2, 'contract-pending'), []);
  } finally { fx2.cleanup(); }
});

test('knowledge_check at a spawn (hooks/spawn-guard.mjs): a control builder gets the clause and the lead notice, a held-out one neither', () => {
  const fx = makeFixture();
  try {
    const ctl = runSpawn(fx, spawnSid('knowledge_check', false), BUILD_BRIEF);
    assert.ok(ctl.prompt.includes(KC_MARKER), 'the clause');
    assert.ok(ctl.ctx.includes(KC_LEAD_NOTICE), 'the one-time lead notice');
    assert.equal(filesIn(fx, 'knowledge-check-notice').length, 1);
  } finally { fx.cleanup(); }
  const fx2 = makeFixture();
  try {
    const held = runSpawn(fx2, spawnSid('knowledge_check', true), BUILD_BRIEF);
    assert.ok(!held.prompt.includes(KC_MARKER));
    assert.ok(!held.ctx.includes(KC_LEAD_NOTICE));
    assert.deepEqual(filesIn(fx2, 'knowledge-check-notice'), []);
  } finally { fx2.cleanup(); }
});

// The manifest's shipped holdout_features list, which the hook gets only when it is set explicitly (a default is not exported to the hook).
const MANIFEST_LIST = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).userConfig?.holdout_features?.default
  ?? JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).options.holdout_features.default;

test('writer_split (hooks/spawn-guard.mjs), with the shipped list set: a control writer with a brief of six deliverables is warned and logged, a held-out one is not', () => {
  const SIX = 'TYPE: bounded-feature\nROLE: writer\n\nDeliverables\n1. One.\n2. Two.\n3. Three.\n4. Four.\n5. Five.\n6. Six.\n';
  const MARK = /agent-companion \(writer split\)/;
  const LIST_ENV = { CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES: MANIFEST_LIST };
  const fx = makeFixture();
  try {
    const repo = join(fx.dir, 'demo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const ctl = runSpawn(fx, spawnSid('writer_split', false), SIX, { cwd: repo, env: LIST_ENV });
    assert.match(ctl.ctx, MARK);
    assert.equal(tele(fx, 'writer-split.jsonl').filter((r) => r.flagged).length, 1);
  } finally { fx.cleanup(); }
  const fx2 = makeFixture();
  try {
    const repo = join(fx2.dir, 'demo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const held = runSpawn(fx2, spawnSid('writer_split', true), SIX, { cwd: repo, env: LIST_ENV });
    assert.doesNotMatch(held.ctx, MARK);
    assert.doesNotMatch(held.prompt, MARK);
    assert.deepEqual(tele(fx2, 'writer-split.jsonl'), []);
  } finally { fx2.cleanup(); }
});

// Known fault, reported to the lead, not fixed here: hooks/lib/context.mjs falls back to a holdout_features list that lacks
// writer_split, so a session that gets no explicit holdout_features is never held out of it, though the manifest default lists it.
// The smallest fix is to add writer_split to that fallback. todo: it fails today and does not fail the run.
test('writer_split (hooks/spawn-guard.mjs), with no list set: a session the hash holds out is held out', { todo: 'context.mjs fallback list lacks writer_split' }, () => {
  const fx = makeFixture();
  try {
    const repo = join(fx.dir, 'demo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const SIX = 'TYPE: bounded-feature\nROLE: writer\n\nDeliverables\n1. One.\n2. Two.\n3. Three.\n4. Four.\n5. Five.\n6. Six.\n';
    const held = runSpawn(fx, spawnSid('writer_split', true), SIX, { cwd: repo });
    assert.doesNotMatch(held.ctx, /agent-companion \(writer split\)/);
  } finally { fx.cleanup(); }
});

// redo_alert: two earlier runs of the same brief (SubagentStop ledger rows), then a third spawn of it.
const REDO_BRIEF = 'TYPE: bounded-feature\nROLE: writer\n\nThe upload client in src/net/uploader.ts gives up on the first network error. Add retry with exponential backoff (base 200 ms, factor 2, at most 5 attempts, jitter up to 20 percent) for connection resets and 502, 503 and 504 responses only; a 4xx must never be retried. Expose the attempt count in the returned result and log each retry at debug level through the existing logger. Cover the schedule, the 4xx case and the give-up case in tests/uploader.retry.test.mjs with a fake clock.';
function seedEarlierRuns(fx) {
  for (const agentId of ['h1', 'h2']) {
    const sub = join(fx.dir, 'projects', 'p', 'earlier-lead', 'subagents');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, `agent-${agentId}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: REDO_BRIEF }] } }) + '\n');
    const r = runHook('hooks/advisory-b.mjs', {
      session_id: 'earlier-lead', agent_id: agentId, agent_type: RUNG, transcript_path: join(fx.dir, 'projects', 'p', 'earlier-lead.jsonl'),
      last_assistant_message: 'STATUS: partial\nthe rest',
    }, { args: ['--event', 'worker-stop'] });
    assert.equal(r.status, 0, r.stderr);
  }
}
test('redo_alert (hooks/spawn-guard.mjs): a control spawn of a brief run twice before gets the note and a row, a held-out one does not', () => {
  const fx = makeFixture();
  try {
    seedEarlierRuns(fx);
    const ctl = runSpawn(fx, spawnSid('redo_alert', false), REDO_BRIEF);
    assert.ok(ctl.ctx.includes(REDO_NOTE), ctl.ctx);
    assert.equal(tele(fx, 'denials.jsonl').filter((d) => d.guard === 'redo-alert').length, 1);
  } finally { fx.cleanup(); }
  const fx2 = makeFixture();
  try {
    seedEarlierRuns(fx2);
    const held = runSpawn(fx2, spawnSid('redo_alert', true), REDO_BRIEF);
    assert.ok(!held.ctx.includes(REDO_NOTE));
    assert.deepEqual(tele(fx2, 'denials.jsonl').filter((d) => d.guard === 'redo-alert'), []);
  } finally { fx2.cleanup(); }
});
