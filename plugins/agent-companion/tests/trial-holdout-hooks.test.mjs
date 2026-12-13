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
