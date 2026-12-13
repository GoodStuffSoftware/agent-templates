// 0.36.19: the second half of a split review (other file scope) and the one retry after the API runner declined for free
// need no RE-REVIEW line. A true repeat of the same review still does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, decisionOf } from './helpers.mjs';
import { scopeKey, scopeList, scopesOverlap } from '../hooks/lib/sg-review-rounds.mjs';
import { briefHash, stripMarkerLines } from '../hooks/lib/sg-review-route.mjs';

const XHIGH = 'agent-companion:ac-opus-xhigh';
const REVIEW = (extra = '', target = 'release/0.36.19') => `TYPE: code-review\nWRITER: opus/xhigh\n${extra}review the diff on ${target}`;

function harness(extraEnv = {}) {
  const fx = makeFixture();
  const env = { CLAUDE_PLUGIN_DATA: join(fx.dir, '.claude', 'plugins', 'data', 'agent-companion-x'), CLAUDE_PLUGIN_OPTION_PREMIUM_MAX_CONCURRENT: '50', ...extraEnv };
  const sid = 'sess-split';
  const projDir = join(fx.dir, 'projects', 'proj');
  mkdirSync(projDir, { recursive: true });
  const tr = join(projDir, `${sid}.jsonl`);
  writeFileSync(tr, '');
  const run = (payload) => {
    const res = runHook('hooks/spawn-guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Agent', ...payload }, { env });
    assert.equal(res.status, 0, res.stderr);
    return { decision: decisionOf(res.json), reason: res.json?.hookSpecificOutput?.permissionDecisionReason || '' };
  };
  const lead = (prompt) => run({ session_id: sid, cwd: fx.dir, transcript_path: tr, tool_input: { run_in_background: false, subagent_type: XHIGH, prompt } });
  const sub = (id, prompt) => run({ session_id: sid, cwd: fx.dir, transcript_path: tr, agent_id: id, agent_type: XHIGH, tool_input: { run_in_background: false, subagent_type: XHIGH, prompt } });
  const rows = () => readJsonl(join(fx.stateDir, 'telemetry', 'review-rounds.jsonl'));
  return { ...fx, lead, sub, rows };
}

test('scopeKey reads only FILES / SCOPE / PATHS lines and a git diff pathspec', () => {
  assert.equal(scopeKey('review the diff'), null);
  assert.equal(scopeKey('SCOPE: the hooks'), null, 'prose is no scope');
  const a = scopeKey('FILES: hooks/a.mjs, hooks/b.mjs');
  assert.ok(a);
  assert.equal(scopeKey('PATHS: hooks/b.mjs hooks/a.mjs'), a, 'order does not matter');
  assert.equal(scopeKey('run git diff main..x -- hooks/a.mjs hooks/b.mjs'), a);
  assert.notEqual(scopeKey('FILES: scripts/c.mjs'), a);
});

test('lead: the second half of a split review passes; the same half again and a whole-change review do not', () => {
  const h = harness();
  try {
    assert.equal(h.lead(REVIEW('FILES: hooks/a.mjs hooks/b.mjs\n')).decision, 'proceed');
    assert.equal(h.lead(REVIEW('FILES: scripts/c.mjs\n')).decision, 'proceed', 'other scope');
    assert.equal(h.rows().filter((r) => r.action === 'split-review-allowed').length, 1);
    assert.equal(h.lead(REVIEW('FILES: scripts/c.mjs\n')).decision, 'deny', 'same scope again is a repeat');
    assert.equal(h.lead(REVIEW()).decision, 'deny', 'a whole-change review repeats an earlier one');
    assert.equal(h.lead(REVIEW('RE-REVIEW: a new diff the first review did not see\n')).decision, 'proceed', 'RE-REVIEW still works');
  } finally { h.cleanup(); }
});

test('lead: an unscoped first review makes a later scoped one a repeat', () => {
  const h = harness();
  try {
    assert.equal(h.lead(REVIEW()).decision, 'proceed');
    assert.equal(h.lead(REVIEW('FILES: scripts/c.mjs\n')).decision, 'deny');
  } finally { h.cleanup(); }
});

test('subagent: the second half of a split review passes, the same half again is denied', () => {
  const h = harness();
  try {
    assert.equal(h.sub('w1', REVIEW('FILES: hooks/a.mjs\n')).decision, 'proceed');
    assert.equal(h.sub('w1', REVIEW('FILES: hooks/z.mjs\n')).decision, 'proceed');
    assert.equal(h.sub('w1', REVIEW('FILES: hooks/z.mjs\n')).decision, 'deny');
    assert.equal(h.sub('w2', REVIEW()).decision, 'proceed');
    assert.equal(h.sub('w2', REVIEW()).decision, 'deny');
  } finally { h.cleanup(); }
});

const decline = (h, brief, extra = {}) => {
  mkdirSync(join(h.stateDir, 'telemetry'), { recursive: true });
  const row = { at: new Date().toISOString(), source: 'api-review', ok: false, reason: 'too_large', diff_ref: 'main..release/0.36.19', brief_hash: briefHash(stripMarkerLines(brief)), ...extra };
  appendFileSync(join(h.stateDir, 'telemetry', 'review-verdicts.jsonl'), JSON.stringify(row) + '\n');
};

test('the one retry after a free API decline passes; a second retry and a review with no decline do not', () => {
  const h = harness();
  try {
    const range = 'main..release/0.36.19';
    const brief = `TYPE: code-review\nWRITER: opus/xhigh\nreview the diff ${range}`;
    assert.equal(h.sub('w1', brief).decision, 'proceed');
    assert.equal(h.sub('w1', brief).decision, 'deny', 'no decline recorded: a repeat');
    decline(h, brief);
    assert.equal(h.sub('w1', brief).decision, 'proceed', 'the one retry after the decline');
    assert.equal(h.rows().filter((r) => r.action === 'decline-retry-allowed').length, 1);
    assert.equal(h.sub('w1', brief).decision, 'deny', 'only one');
  } finally { h.cleanup(); }
});

test('a failure that is not a free decline is no exemption', () => {
  const h = harness();
  try {
    const range = 'main..release/0.36.19';
    const brief = `TYPE: code-review\nWRITER: opus/xhigh\nreview the diff ${range}`;
    assert.equal(h.lead(brief).decision, 'proceed');
    mkdirSync(join(h.stateDir, 'telemetry'), { recursive: true });
    writeFileSync(join(h.stateDir, 'telemetry', 'review-verdicts.jsonl'), JSON.stringify({ at: new Date().toISOString(), source: 'api-review', ok: false, reason: 'timeout', diff_ref: range, brief_hash: briefHash(stripMarkerLines(brief)) }) + '\n');
    assert.equal(h.lead(brief).decision, 'deny');
  } finally { h.cleanup(); }
});

test('lists: the same, a narrower, a wider and an overlapping list are repeats; folders and wildcards count', () => {
  const l = (t) => scopeList(t);
  assert.equal(scopesOverlap(l('FILES: a/x.mjs a/y.mjs'), l('FILES: a/x.mjs')), true, 'narrower');
  assert.equal(scopesOverlap(l('FILES: a/x.mjs'), l('FILES: a/x.mjs b/z.mjs')), true, 'wider');
  assert.equal(scopesOverlap(l('FILES: a/x.mjs a/y.mjs'), l('FILES: a/y.mjs c/q.mjs')), true, 'overlapping');
  assert.equal(scopesOverlap(l('FILES: a/x.mjs'), l('FILES: b/y.mjs')), false, 'disjoint');
  assert.equal(scopesOverlap(l('FILES: hooks/'), l('FILES: hooks/lib/x.mjs')), true, 'folder holds the file');
  assert.equal(scopesOverlap(l('FILES: hooks/lib'), l('FILES: hooks/lib/x.mjs')), true, 'folder without slash');
  assert.equal(scopesOverlap(l('FILES: hooks/lib/x.mjs'), l('FILES: hooks/other/')), false);
  assert.equal(scopesOverlap(l('FILES: hooks/*.mjs'), l('FILES: hooks/a.mjs')), true, 'wildcard matches the file');
  assert.equal(scopesOverlap(l('FILES: hooks/*.mjs'), l('FILES: scripts/a.mjs')), false);
  assert.equal(scopesOverlap(l('FILES: hooks/**'), l('FILES: hooks/lib/a.mjs')), true);
  assert.equal(scopeList('FILES: the hooks'), null, 'an unreadable list is the whole change');
});

test('ONLY these paths under <folder>: lists are read, with the folder in front', () => {
  const a = scopeList('ONLY these paths under plugins/ac/: hooks/a.mjs, hooks/b.mjs');
  assert.deepEqual(a, ['plugins/ac/hooks/a.mjs', 'plugins/ac/hooks/b.mjs']);
  assert.deepEqual(scopeList('ONLY these paths: a/x.mjs, b/y.mjs'), ['a/x.mjs', 'b/y.mjs']);
  assert.deepEqual(scopeList('ONLY these paths under `plugins/ac`:\n- hooks/a.mjs\n- hooks/b.mjs\n\nrest'), ['plugins/ac/hooks/a.mjs', 'plugins/ac/hooks/b.mjs']);
});

test('lead: three reviewers of one range with disjoint ONLY lists pass; a narrower repeat after fixes needs RE-REVIEW', () => {
  const h = harness();
  try {
    const range = 'main..release/0.36.19';
    const b = (l) => `TYPE: code-review\nWRITER: opus/xhigh\nreview the diff ${range}\nONLY these paths under plugins/ac/: ${l}\n`;
    assert.equal(h.lead(b('hooks/a.mjs, hooks/b.mjs')).decision, 'proceed');
    assert.equal(h.lead(b('scripts/c.mjs, scripts/d.mjs')).decision, 'proceed');
    assert.equal(h.lead(b('tests/e.test.mjs')).decision, 'proceed');
    assert.equal(h.lead(b('hooks/a.mjs')).decision, 'deny', 'the usual shape after fixes: a narrower list');
    assert.equal(h.lead(b('hooks/a.mjs, scripts/z.mjs')).decision, 'deny', 'an overlapping list');
    assert.equal(h.lead(b('hooks/a.mjs, hooks/b.mjs')).decision, 'deny', 'the same list');
    assert.equal(h.lead(b('hooks/a.mjs') + 'RE-REVIEW: the fixes after the first round\n').decision, 'proceed');
  } finally { h.cleanup(); }
});

test('a decline row for another brief, or older than the review it would excuse, gives no free retry', () => {
  const h = harness();
  try {
    const range = 'main..release/0.36.19';
    const brief = `TYPE: code-review\nWRITER: opus/xhigh\nreview the diff ${range}`;
    decline(h, brief, { at: new Date(Date.now() - 5000).toISOString() }); // before the first review: that review ran after it
    assert.equal(h.sub('w1', brief).decision, 'proceed');
    assert.equal(h.sub('w1', brief).decision, 'deny', 'the decline was before the review that ran');
    decline(h, 'another session\'s brief');
    assert.equal(h.sub('w1', brief).decision, 'deny', 'another brief\'s decline');
  } finally { h.cleanup(); }
});

test('a decline retry is spent once the retried review ran: a later repeat is denied', () => {
  const h = harness();
  try {
    const range = 'main..release/0.36.19';
    const brief = `TYPE: code-review\nWRITER: opus/xhigh\nreview the diff ${range}`;
    assert.equal(h.lead(brief).decision, 'proceed');
    decline(h, brief);
    assert.equal(h.lead(brief).decision, 'proceed', 'the retry of the declined review');
    assert.equal(h.lead(brief).decision, 'deny', 'a review of the fixed code is a repeat');
  } finally { h.cleanup(); }
});

test('the API: no retry runs the declined review; a later review of the fixed code is a repeat, not a free retry', () => {
  const h = harness({ CLAUDE_PLUGIN_OPTION_API_REVIEW_ROUTE: 'all' });
  try {
    const range = 'main..release/0.36.19';
    const brief = `TYPE: code-review\nWRITER: opus/xhigh\nreview the diff ${range}`;
    assert.equal(h.lead(brief).decision, 'proceed');
    decline(h, brief);
    assert.equal(h.lead('API: no\n' + brief).decision, 'proceed', 'the runner asked for this retry');
    assert.equal(h.rows().filter((r) => r.counted).length, 1, 'the retry is not counted');
    assert.equal(h.lead(brief).decision, 'deny', 'the decline was spent by the retry that ran');
  } finally { h.cleanup(); }
});
