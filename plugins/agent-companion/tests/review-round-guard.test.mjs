// review_round_guard (0.31.90): one review per change, enforced at the spawn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { changeKey, reReviewReason } from '../hooks/lib/sg-review-rounds.mjs';
import { retryBriefHash } from '../hooks/lib/sg-review-route.mjs';

const XHIGH = 'agent-companion:ac-opus-xhigh';
const REVIEW = (target = 'release/0.31.90', extra = '', writer = 'opus/xhigh') => `TYPE: code-review\nWRITER: ${writer}\n${extra}review the diff on ${target}`;
// A writer-less opus review with only a WARRANT counts toward the premium cap (a reviewer matching its writer does not).
const CAPPED = (target) => `TYPE: code-review
WARRANT: weight 2 — deep review
review the diff on ${target}`;
const GP = { subagent_type: 'general-purpose', model: 'opus' };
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
  let envNow = env;
  const withEnv = (over) => { envNow = { ...env, ...over }; };
  function run(payload) {
    const res = runHook('hooks/spawn-guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Agent', ...payload }, { env: envNow });
    assert.equal(res.status, 0, res.stderr);
    return {
      decision: decisionOf(res.json),
      reason: res.json?.hookSpecificOutput?.permissionDecisionReason || '',
      msg: res.json?.systemMessage || '',
      ctx: res.json?.hookSpecificOutput?.additionalContext || '',
    };
  }
  const lead = (prompt, spec = {}) => run({ session_id: sid, cwd: fx.dir, transcript_path: leadTranscript, tool_input: bg({ subagent_type: XHIGH, prompt, ...spec }) });
  const sub = (agentId, prompt, spec = {}) => run({
    session_id: sid, cwd: fx.dir, transcript_path: leadTranscript, agent_id: agentId, agent_type: XHIGH,
    tool_input: bg({ subagent_type: XHIGH, prompt, ...spec }),
  });
  const fixerBrief = (agentId, text) => writeFileSync(join(subDir, `agent-${agentId}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  const rows = () => readJsonl(join(fx.stateDir, 'telemetry', 'review-rounds.jsonl'));
  const denials = () => readJsonl(join(fx.stateDir, 'telemetry', 'denials.jsonl')).filter((d) => d.guard === 'review-round');
  return { ...fx, lead, sub, fixerBrief, rows, denials, withEnv };
}

test('changeKey and reReviewReason read the brief', () => {
  assert.equal(changeKey('review release/0.31.90 please'), 'branch:release/0.31.90');
  assert.equal(changeKey('BRANCH: feat/x-y\nreview'), 'branch:feat/x-y');
  assert.equal(changeKey('review PR #62 now'), 'pr:62');
  assert.equal(changeKey('see https://github.com/o/r/pull/77'), 'pr:77');
  assert.equal(changeKey('review the diff'), null);
  // explicit key line wins
  assert.equal(changeKey('REVIEW-OF: rel-0-31-90-legs\nreview release/0.31.90'), 'branch:rel-0-31-90-legs');
  assert.equal(changeKey('REVIEW-OF: PR 64\nreview release/0.31.90'), 'pr:64');
  assert.equal(changeKey('REVIEW-OF: #64'), 'pr:64');
  assert.equal(changeKey('REVIEW-OF: origin/release/0.31.90'), 'branch:release/0.31.90');
  // diff ranges resolve to their right-hand side
  assert.equal(changeKey('diff: origin/main...origin/release/0.31.90'), 'branch:release/0.31.90');
  assert.equal(changeKey('git diff v0-31-89..release/0.31.90'), 'branch:release/0.31.90');
  assert.equal(changeKey('review main..rel-0-31-90-legs'), 'branch:rel-0-31-90-legs');
  assert.equal(changeKey('wait...then go'), null, 'prose ellipsis is no range');
  // the branch next to the review wording beats one named as a base
  assert.equal(changeKey('Rebased on release/0.31.89. Please review the leg on fix/spawn-guard.'), 'branch:fix/spawn-guard');
  assert.equal(changeKey('Rebased on release/0.31.89, review the diff'), null, 'only a base named: no confident key');
  assert.equal(changeKey('compare release/0.31.89 and release/0.31.90'), null, 'two candidates: no confident key');
  assert.equal(changeKey('review the branch rel-0-31-90-legs please'), 'branch:rel-0-31-90-legs');
  assert.equal(reReviewReason('x\nRE-REVIEW: a new diff the first review did not see\n'), 'a new diff the first review did not see');
  assert.equal(reReviewReason('RE-REVIEW: again'), null, 'too short');
  assert.equal(reReviewReason('no line'), null);
});

test('subagent: first review allowed, second denied', () => {
  const h = harness();
  try {
    const a = h.sub('w1', REVIEW());
    assert.equal(a.decision, 'proceed', a.reason);
    const b = h.sub('w1', REVIEW());
    assert.equal(b.decision, 'deny');
    assert.match(b.reason, /already spawned its one review/);
    assert.match(b.reason, /follow-ups for the next release/);
    assert.match(b.reason, /lead's call/);
    // another subagent has its own one review
    assert.equal(h.sub('w2', REVIEW()).decision, 'proceed');
    assert.equal(h.denials().length, 1);
    assert.equal(h.denials()[0].rule, h.denials()[0].detail.split(':')[0], 'the rule is the violation');
    assert.equal(h.rows().filter((r) => r.action === 'denied').length, 1);
  } finally { h.cleanup(); }
});

test('fix-round status comes only from an explicit declaration, never from prose', () => {
  const h = harness();
  try {
    // ROLE: fixer header line in the caller's own brief: denied
    h.fixerBrief('fx1', 'TYPE: integration\nROLE: fixer\nFix the review findings on release/0.31.90.');
    const r = h.sub('fx1', REVIEW());
    assert.equal(r.decision, 'deny');
    assert.match(r.reason, /fix round \(ROLE: fixer\)/);
    // the self-review clause the spawn hook appends to a writer brief says "Do one fix round": still a writer, first review allowed
    h.fixerBrief('wr1', 'TYPE: bounded-feature\nbuild the thing\n\n## Self-review before you return\n5. Do one fix round on the blocker and should-fix findings; a finding you disagree with stays unfixed, listed as disputed with your reason. Never re-review: do not spawn a second full reviewer.');
    assert.equal(h.sub('wr1', REVIEW()).decision, 'proceed');
    // a brief that talks about findings and fixes (and a fix round) is not a fixer either
    h.fixerBrief('wr2', 'TYPE: bounded-feature\nROLE: writer\nReview findings from the last pass: fix tests and docs. This is not the fix round, it is the build.');
    assert.equal(h.sub('wr2', REVIEW()).decision, 'proceed');
    assert.equal(h.sub('wr3', REVIEW()).decision, 'proceed', 'no readable brief: a writer');
  } finally { h.cleanup(); }
});

test('subagent: one review per (caller, change); a different change is a second allowance; no key falls back to one per life', () => {
  const h = harness();
  try {
    assert.equal(h.sub('w1', REVIEW('release/0.31.90')).decision, 'proceed');
    assert.equal(h.sub('w1', REVIEW('release/0.31.91')).decision, 'proceed', 'second change');
    assert.equal(h.sub('w1', REVIEW('release/0.31.90')).decision, 'deny', 'same key twice');
    const noKey = 'TYPE: code-review\nWRITER: opus/xhigh\nreview the diff';
    assert.equal(h.sub('w2', noKey).decision, 'proceed');
    assert.equal(h.sub('w2', noKey).decision, 'deny', 'no key: one per life');
    assert.equal(h.sub('w2', REVIEW('release/0.31.90')).decision, 'proceed', 'a keyed review after an unkeyed one is another change');
    assert.equal(h.sub('w3', REVIEW('release/0.31.90')).decision, 'proceed');
    assert.equal(h.sub('w3', noKey).decision, 'deny', 'unkeyed after a keyed review: one per life');
    // a subagent never gets the RE-REVIEW escape
    assert.equal(h.sub('w1', REVIEW('release/0.31.90', 'RE-REVIEW: a new diff the first review did not see\n')).decision, 'deny');
  } finally { h.cleanup(); }
});

test('only an allowed review counts: a review denied later in the hook (premium cap) does not burn the allowance', () => {
  const h = harness({ CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '1' });
  try {
    assert.equal(h.lead(CAPPED('release/0.31.90'), GP).decision, 'proceed');
    const capped = h.lead(CAPPED('release/0.31.91'), GP);
    assert.equal(capped.decision, 'deny');
    assert.match(capped.reason, /Premium fan-out cap/);
    assert.equal(h.rows().filter((r) => r.change_key === 'branch:release/0.31.91').length, 0, 'the cap-denied review left no counted row');
    h.withEnv({ CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '50' });
    assert.equal(h.lead(CAPPED('release/0.31.91'), GP).decision, 'proceed', 'the same review, retried after the cap clears, is the first one');
    assert.equal(h.lead(CAPPED('release/0.31.91'), GP).decision, 'deny', 'now it is the second');
  } finally { h.cleanup(); }
});

test('the API route\'s own retry (API: no after a recorded API failure) neither is denied nor burns the allowance', () => {
  const h = harness({ CLAUDE_PLUGIN_OPTION_API_REVIEW_ROUTE: 'all' });
  try {
    const range = 'main..release/0.31.90';
    const brief = (extra = '') => `TYPE: code-review\nWRITER: opus/xhigh\n${extra}review the diff ${range}`;
    assert.equal(h.sub('w1', brief()).decision, 'proceed');
    // no recorded API failure: `API: no` is not honoured, so this is a second review
    assert.equal(h.sub('w1', brief('API: no\n')).decision, 'deny');
    mkdirSync(join(h.stateDir, 'telemetry'), { recursive: true });
    writeFileSync(join(h.stateDir, 'telemetry', 'review-verdicts.jsonl'), JSON.stringify({ at: new Date().toISOString(), source: 'api-review', ok: false, diff_ref: range, brief_hash: 'x' }) + '\n');
    const retry = h.sub('w1', brief('API: no\n'));
    assert.equal(retry.decision, 'proceed', retry.reason);
    assert.equal(h.rows().filter((r) => r.action === 'allowed').length, 1, 'the retry is not counted');
    assert.equal(h.sub('w1', brief('API: no\n')).decision, 'proceed', 'and may be asked for again');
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

test('0.31.91: a denied review spawn writes a spawns.jsonl row, so telemetry and the release watch see the attempt', () => {
  const h = harness();
  try {
    assert.equal(h.sub('w1', REVIEW()).decision, 'proceed');
    const spawns = () => readJsonl(join(h.stateDir, 'telemetry', 'spawns.jsonl')).filter((r) => r.denied_by === 'review-round');
    assert.deepEqual(spawns(), [], 'an allowed review is not a denial row');
    assert.equal(h.sub('w1', REVIEW()).decision, 'deny');
    const rows = spawns();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].denied, true);
    assert.equal(rows[0].denied_reason, 'second-subagent-review');
    assert.equal(rows[0].subagent_type, XHIGH);
    assert.equal(rows[0].caller_agent_id, 'w1');
    assert.equal(rows[0].tool_use_id, undefined, 'nothing ran: no tool_use_id to attribute a worker to');
    assert.ok(!('change_key' in rows[0]), 'change_key is brief-derived and spawns.jsonl is uploaded with telemetry: it stays in review-rounds.jsonl');
  } finally { h.cleanup(); }
});

test('0.31.91: lead caller: denied second review (lead-second-review) writes the same spawns.jsonl row, with no change_key', () => {
  const h = harness();
  try {
    assert.equal(h.lead(REVIEW('release/0.31.91')).decision, 'proceed');
    const spawns = () => readJsonl(join(h.stateDir, 'telemetry', 'spawns.jsonl')).filter((r) => r.denied_by === 'review-round');
    assert.deepEqual(spawns(), [], 'an allowed review is not a denial row');
    assert.equal(h.lead(REVIEW('release/0.31.91')).decision, 'deny');
    const rows = spawns();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].denied, true);
    assert.equal(rows[0].denied_reason, 'lead-second-review');
    assert.equal(rows[0].subagent_type, XHIGH);
    assert.equal(rows[0].caller_is_subagent, false);
    assert.equal(rows[0].tool_use_id, undefined);
    assert.ok(!('change_key' in rows[0]));
    assert.equal(h.rows().filter((r) => r.action === 'denied')[0].change_key, 'branch:release/0.31.91', 'review-rounds.jsonl still keeps the key');
  } finally { h.cleanup(); }
});

test('0.36.18: a first API: no (no recorded failure) is a counted review; the next review of the change is denied', () => {
  const h = harness({ CLAUDE_PLUGIN_OPTION_API_REVIEW_ROUTE: 'all' });
  try {
    const range = 'main..release/0.36.18';
    const brief = (extra = '') => `TYPE: code-review\nWRITER: opus/xhigh\n${extra}review the diff ${range}`;
    assert.equal(h.sub('w1', brief('API: no\n')).decision, 'proceed', 'honoured (caller-no-first), not routed to the API');
    assert.equal(h.rows().filter((r) => r.action === 'allowed').length, 1, 'it counts, unlike the retry after a failed run');
    assert.equal(h.sub('w1', brief()).decision, 'deny', 'so a second review of the same change is the guard\'s to deny');
  } finally { h.cleanup(); }
});

test('0.36.21: the one retry after a range failure is not a second review; a second failure, or no failure, is refused as before (lead and subagent)', () => {
  const range = 'main..release/0.36.21';
  const brief = `TYPE: code-review\nWRITER: sonnet/high\nreview the diff ${range}`;
  const SON = { subagent_type: 'agent-companion:ac-sonnet-high' };
  const failure = () => JSON.stringify({ source: 'api-review', ok: false, reason: 'range_head', diff_ref: range, cwd: '/zz/old', brief_hash_r: retryBriefHash(brief), at: new Date().toISOString() }) + '\n';
  for (const who of ['sub', 'lead']) {
    const h = harness({ CLAUDE_PLUGIN_OPTION_API_REVIEW_ROUTE: 'all' });
    try {
      const go = () => (who === 'sub' ? h.sub('w1', brief, SON) : h.lead(brief, SON));
      const vfile = join(h.stateDir, 'telemetry', 'review-verdicts.jsonl');
      mkdirSync(join(h.stateDir, 'telemetry'), { recursive: true });
      assert.equal(go().decision, 'proceed', `${who}: the first review`);
      writeFileSync(vfile, failure());
      assert.equal(go().decision, 'proceed', `${who}: the retry after the first range failure is let through`);
      assert.equal(h.rows().filter((r) => r.counted).length, 1, `${who}: and not counted`);
      assert.ok(h.rows().some((r) => r.action === 'api-retry'));
      writeFileSync(vfile, failure().replace(/"brief_hash_r":"[0-9a-f]+",/, ''));
      assert.equal(go().decision, 'deny', `${who}: a failure row without the retry hash (written before it existed) marks no retry`);
      writeFileSync(vfile, failure() + failure());
      assert.equal(go().decision, 'deny', `${who}: after a second failure it is a second review again`);
    } finally { h.cleanup(); }
  }
  const h = harness({ CLAUDE_PLUGIN_OPTION_API_REVIEW_ROUTE: 'all' });
  try {
    assert.equal(h.sub('w1', brief, SON).decision, 'proceed');
    assert.equal(h.sub('w1', brief, SON).decision, 'deny', 'with no failure recorded a second review is refused');
  } finally { h.cleanup(); }
});
