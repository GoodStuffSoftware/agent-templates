// review_round_guard (0.31.90): one review per change, enforced at the spawn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { changeKey, reReviewReason } from '../hooks/lib/sg-review-rounds.mjs';

const XHIGH = 'agent-companion:ac-opus-xhigh';
const REVIEW = (target = 'release/0.31.90', extra = '') => `TYPE: code-review\nWRITER: opus/xhigh\n${extra}review the diff on ${target}`;
const bg = (o) => ({ run_in_background: false, ...o });

function harness(extraEnv = {}) {
  const fx = makeFixture();
  const env = {
    CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'),
    CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '50',
    ...extraEnv,
  };
  const sid = 'sess-review-rounds';
  const projDir = join(fx.dir, 'projects', 'proj');
  mkdirSync(projDir, { recursive: true });
  const leadTranscript = join(projDir, `${sid}.jsonl`);
  writeFileSync(leadTranscript, '');
  const subDir = join(projDir, sid, 'subagents');
  mkdirSync(subDir, { recursive: true });
  function run(payload) {
    const res = runHook('hooks/spawn-guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Agent', ...payload }, { env });
    assert.equal(res.status, 0, res.stderr);
    return {
      decision: decisionOf(res.json),
      reason: res.json?.hookSpecificOutput?.permissionDecisionReason || '',
      msg: res.json?.systemMessage || '',
      ctx: res.json?.hookSpecificOutput?.additionalContext || '',
    };
  }
  const lead = (prompt) => run({ session_id: sid, cwd: fx.dir, transcript_path: leadTranscript, tool_input: bg({ subagent_type: XHIGH, prompt }) });
  const sub = (agentId, prompt) => run({
    session_id: sid, cwd: fx.dir, transcript_path: leadTranscript, agent_id: agentId, agent_type: XHIGH,
    tool_input: bg({ subagent_type: XHIGH, prompt }),
  });
  const fixerBrief = (agentId, text) => writeFileSync(join(subDir, `agent-${agentId}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  const rows = () => readJsonl(join(fx.stateDir, 'telemetry', 'review-rounds.jsonl'));
  const denials = () => readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).filter((d) => d.guard === 'review-round');
  return { ...fx, lead, sub, fixerBrief, rows, denials };
}

test('changeKey and reReviewReason read the brief', () => {
  assert.equal(changeKey('review release/0.31.90 please'), 'branch:release/0.31.90');
  assert.equal(changeKey('BRANCH: feat/x-y\nreview'), 'branch:feat/x-y');
  assert.equal(changeKey('review PR #62 now'), 'pr:62');
  assert.equal(changeKey('see https://github.com/o/r/pull/77'), 'pr:77');
  assert.equal(changeKey('review the diff'), null);
  assert.equal(reReviewReason('x\nRE-REVIEW: a new diff the first review did not see\n'), 'a new diff the first review did not see');
  assert.equal(reReviewReason('RE-REVIEW: again'), null, 'too short');
  assert.equal(reReviewReason('no line'), null);
});

test('subagent: first review allowed, second denied', () => {
  const h = harness();
  try {
    const a = h.sub('w1', REVIEW());
    assert.equal(a.decision, 'proceed', a.reason);
    const b = h.sub('w1', REVIEW('release/0.31.91'));
    assert.equal(b.decision, 'deny');
    assert.match(b.reason, /already spawned its one review/);
    assert.match(b.reason, /follow-ups for the next release/);
    assert.match(b.reason, /lead's call/);
    // another subagent has its own one review
    assert.equal(h.sub('w2', REVIEW()).decision, 'proceed');
    assert.equal(h.denials().length, 1);
    assert.equal(h.rows().filter((r) => r.action === 'denied').length, 1);
  } finally { h.cleanup(); }
});

test('subagent on a fix round: its first review is denied', () => {
  const h = harness();
  try {
    h.fixerBrief('fx1', 'TYPE: bounded-feature\nROLE: writer\nThis is the fix round: fix the review findings on release/0.31.90.');
    const r = h.sub('fx1', REVIEW());
    assert.equal(r.decision, 'deny');
    assert.match(r.reason, /fix round spawns no review/);
    // a plain writer brief is not a fix round
    h.fixerBrief('wr1', 'TYPE: bounded-feature\nbuild the thing');
    assert.equal(h.sub('wr1', REVIEW()).decision, 'proceed');
  } finally { h.cleanup(); }
});

test('lead: second review of the same change denied; RE-REVIEW, other key and no key allowed', () => {
  const h = harness();
  try {
    assert.equal(h.lead(REVIEW('release/0.31.90')).decision, 'proceed');
    const d = h.lead(REVIEW('release/0.31.90'));
    assert.equal(d.decision, 'deny');
    assert.match(d.reason, /One review per change: a review of release\/0.31.90 was already spawned/);
    assert.match(d.reason, /RE-REVIEW: <why this needs another review/);
    assert.equal(h.lead(REVIEW('release/0.31.90', 'RE-REVIEW: a new diff the first review did not see\n')).decision, 'proceed');
    assert.equal(h.lead(REVIEW('release/0.31.90', 'RE-REVIEW: again\n')).decision, 'deny', 'reason too short');
    assert.equal(h.lead(REVIEW('release/0.31.91')).decision, 'proceed', 'different key');
    assert.equal(h.lead('TYPE: code-review\nWRITER: opus/xhigh\nreview the diff').decision, 'proceed', 'no key');
    assert.equal(h.lead('TYPE: code-review\nWRITER: opus/xhigh\nreview the diff').decision, 'proceed', 'no key again');
    const rows = h.rows();
    assert.equal(rows.filter((r) => r.action === 're-review-allowed').length, 1);
    assert.equal(rows.find((r) => r.action === 're-review-allowed').re_review_reason, 'a new diff the first review did not see');
    assert.equal(rows.filter((r) => r.action === 'denied').length, 2);
    assert.equal(h.denials().length, 2);
  } finally { h.cleanup(); }
});

test('warn mode allows with a note; off mode records nothing', () => {
  const w = harness({ CLAUDE_PLUGIN_OPTION_REVIEW_ROUND_GUARD: 'warn' });
  try {
    assert.equal(w.lead(REVIEW()).decision, 'proceed');
    const r = w.lead(REVIEW());
    assert.equal(r.decision, 'proceed', r.reason);
    assert.match(r.msg + r.ctx, /review_round_guard: warn/);
    assert.equal(w.rows().filter((x) => x.action === 'warned').length, 1);
    assert.equal(w.denials()[0].outcome, 'warn');
  } finally { w.cleanup(); }
  const o = harness({ CLAUDE_PLUGIN_OPTION_REVIEW_ROUND_GUARD: 'off' });
  try {
    assert.equal(o.lead(REVIEW()).decision, 'proceed');
    assert.equal(o.lead(REVIEW()).decision, 'proceed');
    assert.equal(o.sub('w1', REVIEW()).decision, 'proceed');
    assert.equal(o.sub('w1', REVIEW()).decision, 'proceed');
    assert.deepEqual(o.rows(), []);
  } finally { o.cleanup(); }
});
