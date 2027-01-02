// 0.36.1: API review failover between the two orgs (main = primary, overflow = "ov" here). A budget, cap, credit or quota
// exhaustion on one org moves the review to the other org (also when the brief pins the exhausted one); only when both are
// exhausted does the review fall back to the subagent reviewer, and the message says both are exhausted. The network is mocked.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { loadConfig, resolveTargets, decide, record, failoverCode, PRIMARY } from '../scripts/lib/api-credits.mjs';
import { main as reviewMain } from '../scripts/api-review.mjs';
import { routeReview, runnerPrompt } from '../hooks/lib/sg-review-route.mjs';
import { briefDeclarations } from '../hooks/lib/brief-directives.mjs';
import { spawnSyncHidden } from '../scripts/lib/proc.mjs';

const K0 = 'sk-ant-api03-MAINORG-testkeytestkey';
const KO = 'sk-ant-api03-OVERFLOW-testkeytestkey';
const ENV = { AC_API_KEY: K0, AC_KEY_OV: KO };
const mk = (opts = {}) => loadConfig((k, d) => (k in opts ? opts[k] : d));
const CFG = mk({ api_targets: JSON.stringify({ ov: { key: 'env:AC_KEY_OV', budget: 50 } }), api_category_targets: 'review=primary,ov' });
const msg = (t) => ({ status: 200, body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: t }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 200 } } });
const err = (status, message, type = 'invalid_request_error') => ({ status, body: { type: 'error', error: { type, message } } });
const OK = msg('VERDICT: PASS');
const SPEND400 = err(400, 'You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC');
const CREDIT = err(400, 'Your credit balance is too low to access the Anthropic API.');

function keyed(byKey) {
  const calls = {};
  const f = async (url, init) => {
    const k = init.headers['x-api-key'];
    calls[k] = (calls[k] || 0) + 1;
    const r = byKey[k] || OK;
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  };
  f.calls = calls;
  return f;
}

function rig() {
  const fx = makeFixture();
  const repo = join(fx.dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...a) => { const r = spawnSyncHidden('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\n'); git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'first');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n'); git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'second');
  const brief = join(fx.dir, 'brief.txt');
  writeFileSync(brief, 'TYPE: bounded-feature\nthe lead brief, verbatim\n');
  const run = async (fetchImpl, extra = []) => {
    const lines = []; const errs = [];
    const code = await reviewMain(['run', '--brief-file', brief, '--diff-ref', 'HEAD~1..HEAD', '--model', 'sonnet', '--cwd', repo, '--runner', 'fetch', ...extra],
      { out: (s) => lines.push(s), err: (s) => errs.push(s), env: ENV, fetchImpl, sleep: async () => {}, cfg: CFG });
    return { code, out: lines.join('\n'), err: errs.join('\n') };
  };
  const rows = () => {
    const f = join(fx.stateDir, 'telemetry', 'review-verdicts.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { fx, run, rows };
}

test('main exhausted locally: the governor answers api via the overflow org and names the failover', () => {
  const t = makeFixture();
  try {
    const path = join(t.dir, 'ledger', 'api-credits.json');
    record('review', 1000, 'big', { cfg: CFG, path, apiKeySource: 'ANTHROPIC_API_KEY' }); // main far over its own budget
    const d = decide('review', { cfg: CFG, env: ENV, path });
    assert.equal(d.decision, 'api');
    assert.equal(d.target, 'ov');
    assert.match(d.reason, /failing over to ov: primary /);
    assert.equal(d.failover.from, PRIMARY);
    assert.ok(d.failover.why);
  } finally { t.cleanup(); }
});

test('main API credit error: the runner fails over to the overflow org and the row records tried, used and the reason', async () => {
  const r = rig();
  try {
    const f = keyed({ [K0]: CREDIT });
    const res = await r.run(f);
    assert.equal(res.code, 0, res.out);
    assert.equal(f.calls[K0], 1);
    assert.equal(f.calls[KO], 1);
    assert.match(res.out, /target ov after primary was capped/);
    const row = r.rows().filter((x) => x.source === 'api-review').pop();
    assert.equal(row.ok, true);
    assert.equal(row.target_tried, PRIMARY);
    assert.equal(row.target_used, 'ov');
    assert.equal(row.failover_reason, 'credit');
    const text = readFileSync(join(r.fx.stateDir, 'telemetry', 'api-reviews.jsonl'), 'utf8');
    const priced = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(priced.length, 1);
    assert.equal(priced[0].target_tried, PRIMARY);
    assert.equal(priced[0].target_used, 'ov');
    assert.ok(!text.includes(K0) && !text.includes(KO), 'target names only, never a key');
  } finally { r.fx.cleanup(); }
});

test('overflow exhausted: a review pinned to the overflow org fails over to the main org', async () => {
  const r = rig();
  try {
    const f = keyed({ [KO]: SPEND400 });
    const res = await r.run(f, ['--target', 'ov']);
    assert.equal(res.code, 0, res.out);
    assert.equal(f.calls[KO], 1);
    assert.equal(f.calls[K0], 1);
    const row = r.rows().filter((x) => x.source === 'api-review').pop();
    assert.equal(row.target_tried, 'ov');
    assert.equal(row.target_used, PRIMARY);
    assert.equal(row.failover_reason, 'workspace_limit');
  } finally { r.fx.cleanup(); }
});

test('both orgs exhausted: exit 3 says both are exhausted and the row keeps the orgs tried', async () => {
  const r = rig();
  try {
    const f = keyed({ [K0]: CREDIT, [KO]: SPEND400 });
    const res = await r.run(f);
    assert.equal(res.code, 3, res.out);
    assert.match(res.out, /^API review unavailable: both API orgs are exhausted \(primary, ov\)/);
    assert.equal(f.calls[K0], 1);
    assert.equal(f.calls[KO], 1);
    const row = r.rows().filter((x) => x.source === 'api-review').pop();
    assert.equal(row.ok, false);
    assert.equal(row.target_tried, PRIMARY);
    assert.equal(row.target_used, 'ov');
    assert.ok(row.failover_reason);
  } finally { r.fx.cleanup(); }
});

test('both orgs exhausted at decision time: the governor and the spawn guard fall back to the subagent with the both message', async () => {
  const t = makeFixture();
  try {
    const path = join(t.dir, 'ledger', 'api-credits.json');
    record('review', 1000, 'big', { cfg: CFG, path, apiKeySource: 'ANTHROPIC_API_KEY' });
    record('review', 60, 'big ov', { cfg: CFG, path, apiKeySource: 'ANTHROPIC_API_KEY', target: 'ov' });
    const d = decide('review', { cfg: CFG, env: ENV, path });
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /^both API orgs are exhausted \(primary, ov\)/);
    const brief = `TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nRISK: mid\nBranch fix/zz, diff range main..fix/zz in WORKTREE: ${t.dir}\n`;
    const out = await routeReview({
      typeIsParity: true, declaredType: 'code-review', brief, decls: briefDeclarations(brief), p: { tool_use_id: 'toolu_f1', cwd: t.dir },
      input: { subagent_type: 'agent-companion:ac-sonnet-high', prompt: brief }, subagentCaller: true, model: 'sonnet', isCanary: false, sid: 's1', recursionDeny: false, updatedInput: null,
      deps: { opt: (k, v) => (k === 'api_review_route' ? 'all' : v), decide: () => d, stateDir: () => t.dir, telemetryDir: () => t.dir },
    });
    assert.equal(out.route, 'subagent');
    assert.equal(out.route_reason, 'plan-cap');
    assert.match(out.notice, /both API orgs are exhausted/);
  } finally { t.cleanup(); }
});

test('a pinned target that is exhausted fails over (governor and spawn guard), and the runner is told which org was skipped', async () => {
  const t = makeFixture();
  try {
    const path = join(t.dir, 'ledger', 'api-credits.json');
    record('review', 60, 'big ov', { cfg: CFG, path, apiKeySource: 'ANTHROPIC_API_KEY', target: 'ov' }); // the pinned overflow org is over its own budget
    assert.deepEqual(resolveTargets('review', CFG, 'ov').map((x) => x.name), ['ov', PRIMARY]);
    const d = decide('review', { cfg: CFG, env: ENV, path, target: 'ov' });
    assert.equal(d.decision, 'api');
    assert.equal(d.target, 'primary', 'the answer names the main org (the pin started the list)');
    assert.equal(d.failover.from, 'ov');
    assert.match(d.reason, /failing over to primary: ov /);
    const brief = `TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nRISK: mid\nAPI: target=ov\nBranch fix/zz, diff range main..fix/zz in WORKTREE: ${t.dir}\n`;
    const out = await routeReview({
      typeIsParity: true, declaredType: 'code-review', brief, decls: briefDeclarations(brief), p: { tool_use_id: 'toolu_f2', cwd: t.dir },
      input: { subagent_type: 'agent-companion:ac-sonnet-high', prompt: brief }, subagentCaller: true, model: 'sonnet', isCanary: false, sid: 's1', recursionDeny: false, updatedInput: null,
      deps: { opt: (k, v) => (k === 'api_review_route' ? 'all' : k === 'api_targets' ? JSON.stringify({ ov: { key: 'env:AC_KEY_OV', budget: 50 } }) : k === 'api_category_targets' ? 'review=primary,ov' : v), decide: (cat, o) => decide(cat, { ...o, path, env: ENV }), stateDir: () => t.dir, telemetryDir: () => t.dir },
    });
    assert.equal(out.route, 'api', JSON.stringify(out));
    assert.match(out.updatedInput.prompt, /--failover-from ov --failover-why \w+/);
    assert.doesNotMatch(out.updatedInput.prompt, /--target ov/);
  } finally { t.cleanup(); }
});

test('failoverCode maps the governor and run texts to short codes and carries no key or value', () => {
  assert.equal(failoverCode('HTTP 400: Your credit balance is too low'), 'credit');
  assert.equal(failoverCode('the reviewers workspace hit its limit this cycle (workspace limit: x)'), 'workspace_limit');
  assert.equal(failoverCode('org spend cap: enforced_spend_limit_reached'), 'org_spend_cap');
  assert.equal(failoverCode('balance: $0.00 left of $50 (booked)'), 'budget');
  assert.equal(failoverCode('API runs failed 3 times in a row this cycle'), 'tripped');
  assert.equal(failoverCode('something else'), 'capped');
  assert.match(runnerPrompt({ briefFile: 'b', reviewFile: 'r', range: 'a..b', cwd: '.', failover: { from: 'ov; rm -rf', why: 'x y' } }), /api-review\.mjs/);
  assert.doesNotMatch(runnerPrompt({ briefFile: 'b', reviewFile: 'r', range: 'a..b', cwd: '.', failover: { from: 'ov; rm -rf', why: 'x y' } }), /failover-from/);
});
