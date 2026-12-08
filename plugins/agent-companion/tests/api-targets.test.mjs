// Named API targets (0.31.72): per-category ordered lists with failover, per-target lanes and booking, --target, per-target cost lines,
// and the `API: target=` brief line. The network is mocked (no live calls).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { loadConfig, resolveTargets, TargetError, decide, record, recordFailure, targetLines, writeAnchor, PRIMARY, clearTrips, recordSpend, status, groupPeriod, TRIP_AFTER } from '../scripts/lib/api-credits.mjs';
import { getTargetOrgs, loadSpendConfig } from '../scripts/lib/api-spend.mjs';
import { main as reviewMain } from '../scripts/api-review.mjs';
import { runWorker } from '../scripts/api-worker.mjs';
import { runApiSdk, SDK_TOOLS } from '../scripts/lib/api-sdk-run.mjs';
import { briefDeclarations } from '../hooks/lib/brief-directives.mjs';
import { routeReview, apiTarget, apiMarker, runnerPrompt } from '../hooks/lib/sg-review-route.mjs';
import { spawnSyncHidden } from '../scripts/lib/proc.mjs';

const K0 = 'sk-ant-api03-PRIMARY-testkeytestkey';
const KA = 'sk-ant-api03-TARGETA-testkeytestkey';
const KB = 'sk-ant-api03-TARGETB-testkeytestkey';
const ENV = { AC_API_KEY: K0, AC_KEY_A: KA, AC_KEY_B: KB };
const TARGETS = JSON.stringify({ a: { key: 'env:AC_KEY_A' }, b: { key: 'env:AC_KEY_B', budget: 50 } });
const mk = (opts = {}) => loadConfig((k, d) => (k in opts ? opts[k] : d));
const CFG_LIST = mk({ api_targets: TARGETS, api_category_targets: 'review=primary,a,b workers=a,b' });
const msg = (t) => ({ status: 200, body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: t }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 200 } } });
const err = (status, message, type = 'invalid_request_error', details) => ({ status, body: { type: 'error', error: { type, message, ...(details ? { details } : {}) } } });
const OK = msg('VERDICT: PASS');
const SPEND400 = err(400, 'You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC');
const ENF429 = err(429, 'cap', 'rate_limit_error', { error_code: 'enforced_spend_limit_reached' });
const CREDIT = err(400, 'Your credit balance is too low to access the Anthropic API.');

// fetch stub keyed by the x-api-key header: byKey[key] = response (repeats) ; records calls per key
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
  const run = async (fetchImpl, { cfg = CFG_LIST, extra = [] } = {}) => {
    const lines = []; const errs = [];
    const code = await reviewMain(['run', '--brief-file', brief, '--diff-ref', 'HEAD~1..HEAD', '--model', 'sonnet', '--cwd', repo, '--runner', 'fetch', ...extra],
      { out: (s) => lines.push(s), err: (s) => errs.push(s), env: ENV, fetchImpl, sleep: async () => {}, cfg });
    return { code, out: lines.join('\n'), err: errs.join('\n') };
  };
  const ledger = () => { const p = join(fx.stateDir, 'state', 'api-credits.json'); return existsSync(p) ? Object.values(JSON.parse(readFileSync(p, 'utf8')).cycles)[0] : null; };
  return { fx, run, ledger };
}

test('options unset: the only target is the primary, and a spend-limit 400 is today\'s unavailable result (no failover)', async () => {
  const cfg = mk();
  assert.deepEqual(resolveTargets('review', cfg).map((t) => t.name), [PRIMARY]);
  assert.deepEqual(resolveTargets('workers', cfg).map((t) => t.name), [PRIMARY]);
  const t = rig();
  try {
    const f = keyed({ [K0]: SPEND400 });
    const r = await t.run(f, { cfg });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /^API review unavailable/);
    assert.deepEqual(f.calls, { [K0]: 1 });
    assert.equal(decide('review', { cfg, env: ENV }).target, undefined);
  } finally { t.fx.cleanup(); }
});

for (const [name, resp, primaryCalls] of [['a spend-limit 400', SPEND400, 1], ['the enforced 429 (not retried)', ENF429, 1], ['credit exhausted', CREDIT, 1]]) {
  test(`failover: ${name} on the primary moves the review to target a, booked on a's lane`, async () => {
    const t = rig();
    try {
      const f = keyed({ [K0]: resp });
      const r = await t.run(f);
      assert.equal(r.code, 0, r.out);
      assert.match(r.err, /failing over to a/);
      assert.deepEqual(f.calls, { [K0]: primaryCalls, [KA]: 1 });
      const l = t.ledger();
      assert.equal(l.spent.review || 0, 0, 'nothing booked on the primary lane');
      assert.ok(l.lanes.a.spent.review > 0, 'booked on a');
      if (resp === SPEND400) assert.ok(l.wsTrips && Object.values(l.wsTrips).length === 1 && Object.values(l.wsTrips)[0].category === 'review' && !l.tripped, 'a workspace limit trips only the review workspace on the primary lane');
      else if (resp !== CREDIT) assert.ok(l.tripped, 'a wall trips the primary lane at once (credit exhausted counts toward the two-in-a-row breaker)');
      assert.equal(l.entries.filter((e) => e.target === 'a' && e.usd > 0).length, 1, 'the booked entry carries its target');
      if (resp !== CREDIT) assert.equal(decide('review', { cfg: CFG_LIST, env: ENV, target: 'primary' }).target, 'a');
    } finally { t.fx.cleanup(); }
  });
}

test('result line: names the target that ran; after a failover it gives the reason and says failover is configured, on one line', async () => {
  const t = rig();
  try {
    const plain = await t.run(keyed({}));
    assert.equal(plain.code, 0, plain.out);
    assert.match(plain.out, /\(review path: API credits, fetch, [^)]*, target primary\)$/);
    assert.doesNotMatch(plain.out, /failover is configured/);
    const over = await t.run(keyed({ [K0]: SPEND400 }));
    assert.equal(over.code, 0, over.out);
    const last = over.out.split('\n').pop();
    assert.match(last, /^\(review path: API credits, fetch, .*, target a after primary was capped \(.+\); failover is configured\)$/);
    assert.doesNotMatch(last, /regain access/);
  } finally { t.fx.cleanup(); }
});

test('an ordinary 429 is retried and does not fail over', async () => {
  const t = rig();
  try {
    const f = keyed({ [K0]: err(429, 'slow down', 'rate_limit_error') });
    const r = await t.run(f);
    assert.equal(r.code, 4, r.out);
    assert.equal(f.calls[K0], 3, 'one try and two retries');
    assert.equal(f.calls[KA], undefined);
  } finally { t.fx.cleanup(); }
});

test('explicit --target b: runs on b first, and fails over to the other targets of the review list (0.36.1)', async () => {
  const t = rig();
  try {
    const f = keyed({ [KB]: OK });
    const r = await t.run(f, { extra: ['--target', 'b'] });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(f.calls, { [KB]: 1 });
    assert.deepEqual(resolveTargets('review', CFG_LIST, 'a').map((x) => x.name), ['a', PRIMARY, 'b']);
    assert.deepEqual(resolveTargets('review', CFG_LIST, 'b').map((x) => x.name), ['b', PRIMARY, 'a']);
    assert.deepEqual(resolveTargets('workers', CFG_LIST, 'b').map((x) => x.name), ['b'], 'workers keep the old rule: only the targets after the pin');
  } finally { t.fx.cleanup(); }
});

test('an unknown target is an error (CLI usage error, TargetError, governor fails closed)', async () => {
  const t = rig();
  try {
    const f = keyed({});
    const r = await t.run(f, { extra: ['--target', 'nope'] });
    assert.equal(r.code, 2);
    assert.match(r.out, /unknown target "nope"/);
    assert.deepEqual(f.calls, {});
    assert.throws(() => resolveTargets('review', CFG_LIST, 'nope'), TargetError);
    const d = decide('review', { cfg: CFG_LIST, env: ENV, target: 'nope' });
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /^failed closed/);
  } finally { t.fx.cleanup(); }
});

test('the list exhausted: every target capped ends as the unavailable result and the governor then says plan', async () => {
  const t = rig();
  try {
    const f = keyed({ [K0]: SPEND400, [KA]: ENF429, [KB]: SPEND400 });
    const r = await t.run(f);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /^API review unavailable/);
    assert.deepEqual(f.calls, { [K0]: 1, [KA]: 1, [KB]: 1 });
    const d = decide('review', { cfg: CFG_LIST, env: ENV });
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /target a/);
  } finally { t.fx.cleanup(); }
});

test('governor: a primary over its cap answers api via the next target; per-target lanes keep separate breakers and booked spend', () => {
  const t = makeFixture();
  try {
    const path = join(t.dir, 'ledger', 'api-credits.json');
    const cfg = CFG_LIST;
    record('review', 1000, 'big', { cfg, path, apiKeySource: 'ANTHROPIC_API_KEY' }); // primary far over its budget
    const d = decide('review', { cfg, env: ENV, path });
    assert.equal(d.decision, 'api');
    assert.equal(d.target, 'a');
    record('review', 2, 'on a', { cfg, path, apiKeySource: 'ANTHROPIC_API_KEY', target: 'a' });
    recordFailure('wall', { cfg, path, hard: true, target: 'a' });
    const e = decide('review', { cfg, env: ENV, path, target: 'a' }); // an explicit target skips the review alternation
    assert.equal(e.target, 'b', 'a is tripped, so b takes the run');
    const c = Object.values(JSON.parse(readFileSync(path, 'utf8')).cycles)[0];
    assert.equal(c.lanes.a.spent.review, 2);
    assert.ok(c.lanes.a.tripped);
    assert.ok(!(c.lanes.b && c.lanes.b.tripped));
    assert.equal(c.spent.review, 1000);
  } finally { t.cleanup(); }
});

test('per-target cost lines are grouped by org id, with a failing admin key shown as no cost data', async () => {
  const cfg = loadSpendConfig((k, d) => ({
    api_targets: JSON.stringify({ a: { key: 'env:AC_KEY_A', admin: 'env:ADMIN_A' }, b: { key: 'env:AC_KEY_B', admin: 'env:ADMIN_B' }, c: { key: 'env:AC_KEY_B', admin: 'env:ADMIN_BAD' } }),
    api_category_targets: 'review=a,b', api_admin_key_source: 'env:ADMIN_A',
  }[k] ?? d), {});
  const ADMINS = { ADMIN_A: 'sk-ant-admin01-AAAA', ADMIN_B: 'sk-ant-admin01-BBBB' };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const k = init.headers['x-api-key'];
    const org = k === ADMINS.ADMIN_A ? { id: 'org_AAA', name: 'Same Name' } : { id: 'org_BBB', name: 'Same Name' };
    const body = u.pathname === '/v1/organizations/me' ? org : (u.pathname.endsWith('workspaces') || u.pathname.endsWith('api_keys')) ? { data: [], has_more: false, last_id: null } : { data: [], has_more: false, next_page: null };
    return { ok: true, status: 200, json: async () => body };
  };
  const dir = makeFixture();
  try {
    const orgs = await getTargetOrgs({ now: Date.parse('2026-11-10T12:00:00Z'), cfg, env: {}, fetchImpl, readKey: (src) => { const n = src.replace('env:', ''); if (!ADMINS[n]) throw new Error(`cannot read ${src} (${ADMINS.ADMIN_A})`); return ADMINS[n]; }, cachePath: join(dir.dir, 'billing.json') });
    const ids = orgs.map((g) => g.id);
    assert.ok(ids.includes('org_AAA') && ids.includes('org_BBB'), 'two orgs with one display name stay two groups');
    const lines = targetLines({ cfg, orgs, now: Date.parse('2026-11-10T12:00:00Z') }).join('\n');
    assert.match(lines, /org org_AAA \(Same Name\): billed \$0\.00/);
    assert.match(lines, /org org_BBB \(Same Name\): billed/);
    assert.match(lines, /no cost data/);
    assert.ok(!lines.includes('sk-ant-admin'), 'no key value in the report');
  } finally { dir.cleanup(); }
});

test('worker: --target flag is a usage error for an unknown name; the worker fails over like the review runner', async () => {
  const { main } = await import('../scripts/api-worker.mjs');
  const w = makeFixture();
  try {
    const bf = join(w.dir, 'b.txt'); writeFileSync(bf, 'do it');
    const lines = [];
    const code = await main(['run', '--brief-file', bf, '--cwd', w.dir, '--target', 'nope'], { write: (s) => lines.push(s), env: ENV, cfg: CFG_LIST });
    assert.equal(code, 2);
    assert.match(lines.join('\n'), /unknown target "nope"/);
    // a capped first target (error result, no spend) goes to the next; the booking carries the target that did the work
    const keysSeen = [];
    const sdk = { query: ({ options }) => { const k = options.env.ANTHROPIC_API_KEY; keysSeen.push(k); return (async function* () {
      yield { type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' };
      if (k === KA) yield { type: 'result', subtype: 'success', is_error: true, result: `API Error: 400 ${SPEND400.body.error.message}`, errors: [] };
      else { yield { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1000, output_tokens: 100 } } }; yield { type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.01, num_turns: 1 }; }
    })(); } };
    const booked = [];
    const credits = { decide: (c, t) => ({ decision: 'api', reason: 'ok', ...(t && t !== PRIMARY ? { target: t } : {}) }), record: (c, usd, m, t) => booked.push(t) };
    const cfg = mk({ api_targets: TARGETS, api_category_targets: 'workers=a,b' });
    const r = await runWorker({ prompt: 'x', cwd: w.dir, env: ENV, cfg, credits, sdk, configDir: '' });
    assert.equal(r.status, 'done', r.reason);
    assert.deepEqual(keysSeen, [KA, KB]);
    assert.equal(r.target, 'b');
    assert.deepEqual(booked, ['b']);
  } finally { w.cleanup(); }
});

test('hook: API: target=<name> is read and passed to the governor and to api-review; API: no and API: opus keep working', async () => {
  assert.equal(apiTarget('x\nAPI: target=second-org-reviewers\n'), 'second-org-reviewers');
  assert.equal(apiTarget('API: no'), null);
  assert.equal(apiMarker('API: target=a'), null);
  assert.equal(apiMarker('API: no'), 'no');
  assert.equal(apiMarker('API: opus'), 'opus');
  assert.match(runnerPrompt({ briefFile: 'b', reviewFile: 'r', range: 'a..b', cwd: '/x', target: 'a' }), /--model sonnet --effort high --target a /);
  assert.doesNotMatch(runnerPrompt({ briefFile: 'b', reviewFile: 'r', range: 'a..b', cwd: '/x' }), /--target/);
  const w = makeFixture();
  try {
    const seen = [];
    const brief = (x) => `TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nRISK: mid\n${x}\nBranch fix/zz, diff range main..fix/zz in WORKTREE: ${w.dir}\n`;
    const call = (b, decide) => routeReview({ typeIsParity: true, declaredType: 'code-review', brief: b, decls: briefDeclarations(b), p: { tool_use_id: 'toolu_t1', cwd: w.dir }, input: { subagent_type: 'agent-companion:ac-sonnet-high', description: 'r', prompt: b }, subagentCaller: true, model: 'sonnet', sid: 's', updatedInput: null, deps: { opt: (k, d) => (k === 'api_review_route' ? 'all' : k === 'api_targets' ? JSON.stringify({ a: { key: 'env:AC_KEY_A' } }) : d), stateDir: () => w.dir, telemetryDir: () => w.dir, decide } });
    const r = await call(brief('API: target=a'), (c, o) => { seen.push(o.target); return { decision: 'api', reason: 'ok', target: 'a' }; });
    assert.equal(r.route, 'api');
    assert.deepEqual(seen, ['a']);
    assert.match(r.updatedInput.prompt, /api-review\.mjs.* --target a /);
    const n = await call(brief('API: plan'), () => { throw new Error('not asked'); });
    assert.equal(n.route_reason, 'caller-plan');
    // an unknown name is caught in the hook before the governor (the same target list), with a notice for the lead
    const bad = await call(brief('API: target=nope'), () => { throw new Error('not asked'); });
    assert.deepEqual([bad.route, bad.route_reason], ['subagent', 'unknown-target']);
    assert.match(bad.notice, /nope.*known: primary, a\)/);
  } finally { w.cleanup(); }
});

test('credit mode with an anchored balance: a real spend-limit 400 is the unavailable result and the governor then answers plan', async () => {
  const cfg = mk({ api_credits_budget_mode: 'credit' });
  assert.equal(cfg.budgetMode, 'credit');
  const t = rig();
  try {
    writeAnchor(500, { asOf: Date.now() - 3600000 }); // plenty of credit; written into the isolated state dir
    assert.equal(decide('review', { cfg, env: ENV }).decision, 'api');
    const f = keyed({ [K0]: SPEND400 });
    const r = await t.run(f, { cfg });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /^API review unavailable/);
    const d = decide('review', { cfg, env: ENV });
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /workspace hit its limit/);
  } finally { t.fx.cleanup(); }
});

// ---- 0.31.83: target groups (api_target_groups) ----------------------------------------------
const GT = JSON.stringify({ a: { key: 'env:AC_KEY_A' }, b: { key: 'env:AC_KEY_B', budget: 20 }, c: { key: 'env:AC_KEY_A' } });
const GG = JSON.stringify({ orgb: { targets: ['a', 'b'], budget: 100, resetDay: 15 } });
const GCFG = mk({ api_targets: GT, api_target_groups: GG });
const AK = 'ANTHROPIC_API_KEY';
const D = (s) => Date.parse(s);
function gfx() { const t = makeFixture(); return { t, path: join(t.dir, 'ledger', 'api-credits.json') }; }
const book = (path, usd, target, now, cfg = GCFG) => record('review', usd, 'x', { cfg, path, apiKeySource: AK, target, now: D(now) });
const GENV = { AC_KEY_A: KA, AC_KEY_B: KB }; // no primary key: a pinned member that is exhausted has no org to fail over to (0.36.1), so these tests still see "plan"
const dec = (path, target, now, cfg = GCFG) => decide('review', { cfg, env: GENV, path, target, now: D(now) });

test('groups: option unset means no groups; bad config lands in targetErrors and is not applied', () => {
  assert.deepEqual(mk({ api_targets: GT }).groups, {});
  assert.deepEqual(mk({ api_targets: GT, api_target_groups: '' }).targetErrors, []);
  const bad = (raw) => mk({ api_targets: GT, api_target_groups: JSON.stringify(raw) });
  let c = bad({ g: { targets: ['a', 'nope'], budget: 100, resetDay: 15 } });
  assert.deepEqual(c.groups, {});
  assert.ok(c.targetErrors.some((e) => /group g/.test(e) && /nope/.test(e)), 'unknown target');
  c = bad({ g: { targets: ['a'], budget: 100, resetDay: 15 }, h: { targets: ['a', 'b'], budget: 50, resetDay: 1 } });
  assert.deepEqual(Object.keys(c.groups), ['g']);
  assert.ok(c.targetErrors.some((e) => /group h/.test(e) && /already in another group/.test(e)), 'a target in two groups');
  c = bad({ g: { targets: ['primary', 'a'], budget: 100, resetDay: 15 } });
  assert.deepEqual(c.groups, {});
  assert.ok(c.targetErrors.some((e) => /group g/.test(e)), 'primary cannot be grouped');
  assert.ok(mk({ api_targets: GT, api_target_groups: '{nope' }).targetErrors.some((e) => /not valid JSON/.test(e)));
  assert.ok(bad({ g: { targets: ['a'], budget: 100, resetDay: 31 } }).targetErrors.some((e) => /resetDay/.test(e)));
  assert.ok(targetLines({ cfg: c }).some((l) => /api_targets: group g/.test(l)), 'the report shows the error');
});

test('groups: the period runs from the reset day and hour (UTC)', () => {
  const g = GCFG.groups.orgb;
  assert.deepEqual(groupPeriod(D('2026-11-14T23:59:00Z'), g), { start: D('2026-10-15T00:00:00Z'), end: D('2026-11-15T00:00:00Z') });
  assert.deepEqual(groupPeriod(D('2026-11-15T00:00:00Z'), g), { start: D('2026-11-15T00:00:00Z'), end: D('2026-12-15T00:00:00Z') });
  assert.deepEqual(groupPeriod(D('2026-01-03T00:00:00Z'), g), { start: D('2025-12-15T00:00:00Z'), end: D('2026-01-15T00:00:00Z') });
  const h = { resetDay: 15, resetHour: 6 };
  assert.equal(groupPeriod(D('2026-11-15T05:00:00Z'), h).end, D('2026-11-15T06:00:00Z'));
  assert.equal(groupPeriod(D('2026-11-15T06:00:00Z'), h).start, D('2026-11-15T06:00:00Z'));
});

test('groups: the budget is pooled across members; an ungrouped target is unaffected', () => {
  const { t, path } = gfx();
  try {
    book(path, 60, 'a', '2026-11-10T12:00:00Z');
    book(path, 5, 'b', '2026-11-10T13:00:00Z');
    assert.equal(dec(path, 'b', '2026-11-14T12:00:00Z').decision, 'api', '$65 of $100 used: still open');
    book(path, 32, 'a', '2026-11-11T12:00:00Z');
    const d = dec(path, 'b', '2026-11-14T12:00:00Z');
    assert.equal(d.decision, 'plan', '$97 pooled leaves $3, below the average $5 run of b (margin, not equality)');
    assert.match(d.reason, /group orgb/);
    assert.equal(dec(path, 'a', '2026-11-14T12:00:00Z').decision, 'plan');
    assert.equal(dec(path, 'c', '2026-11-14T12:00:00Z').decision, 'api', 'c is not in the group');
  } finally { t.cleanup(); }
});

test('groups: a member own budget still caps it inside the group', () => {
  const { t, path } = gfx();
  try {
    book(path, 18, 'b', '2026-11-10T12:00:00Z');
    const d = dec(path, 'b', '2026-11-12T12:00:00Z');
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /\$20/);
    assert.equal(dec(path, 'a', '2026-11-12T12:00:00Z').decision, 'api', 'the group still has room for a');
  } finally { t.cleanup(); }
});

test('groups: spend counts in the period holding its time; the reset on the 15th empties the pool with no action', () => {
  const { t, path } = gfx();
  try {
    book(path, 100, 'a', '2026-11-10T12:00:00Z');
    assert.equal(dec(path, 'b', '2026-11-14T12:00:00Z').decision, 'plan', 'spend on the 10th counts in the period ending the 15th');
    assert.equal(dec(path, 'b', '2026-11-16T12:00:00Z').decision, 'api', 'the new period starts empty');
    // ledger rule: entries in an older period never count; one timestamped in the current period does, whatever plugin cycle holds it
    book(path, 100, 'a', '2026-12-02T12:00:00Z');
    assert.equal(dec(path, 'b', '2026-12-10T12:00:00Z').decision, 'plan', 'the 2 Dec entry sits in the 15 Nov to 15 Dec period');
    assert.equal(dec(path, 'b', '2026-12-16T12:00:00Z').decision, 'api');
  } finally { t.cleanup(); }
});

test('groups: ledger rule - an old untimed remainder (no stamp) counts in the current period only when its plugin cycle overlaps it', () => {
  const { t, path } = gfx();
  try {
    recordSpend('review', 100, { cfg: GCFG, path, target: 'a', now: D('2026-11-20T12:00:00Z') });
    const led = JSON.parse(readFileSync(path, 'utf8')); // an entry written before 0.31.83 carries no time
    for (const cyc of Object.values(led.cycles)) for (const L of Object.values(cyc.lanes || {})) delete L.stamps;
    writeFileSync(path, JSON.stringify(led));
    assert.equal(dec(path, 'b', '2026-11-25T12:00:00Z').decision, 'plan');
    assert.equal(dec(path, 'b', '2026-12-16T12:00:00Z').decision, 'api', 'the Nov plugin cycle ended before the 15 Dec period');
    const st = status({ cfg: GCFG, path, now: D('2026-11-25T12:00:00Z') });
    assert.match(targetLines({ cfg: GCFG, cycle: st.ledger, orgs: [], now: D('2026-11-25T12:00:00Z') }).join('\n'), /group orgb: .*spent \$100\.00/);
  } finally { t.cleanup(); }
});

test('groups: a hard org-limit trip on one member blocks both until the reset, with no action', () => {
  const { t, path } = gfx();
  try {
    book(path, 1, 'a', '2026-11-13T12:00:00Z');
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'a', now: D('2026-11-14T12:00:00Z') });
    const b = dec(path, 'b', '2026-11-14T13:00:00Z');
    assert.equal(b.decision, 'plan');
    assert.match(b.reason, /member a of group orgb hit the org limit/);
    assert.equal(dec(path, 'a', '2026-11-14T13:00:00Z').decision, 'plan');
    assert.equal(dec(path, 'c', '2026-11-14T13:00:00Z').decision, 'api', 'c is outside the group');
    assert.equal(dec(path, 'b', '2026-11-16T12:00:00Z').decision, 'api', 'a trip from the 14th no longer blocks on the 16th');
    assert.equal(dec(path, 'a', '2026-11-16T12:00:00Z').decision, 'api');
  } finally { t.cleanup(); }
});

test('groups: a trip made on 20 Nov still blocks on 10 Dec (next plugin cycle), not on 16 Dec', () => {
  const { t, path } = gfx();
  try {
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'a', now: D('2026-11-20T12:00:00Z') });
    assert.equal(dec(path, 'b', '2026-12-10T12:00:00Z').decision, 'plan');
    assert.equal(dec(path, 'b', '2026-12-16T12:00:00Z').decision, 'api');
  } finally { t.cleanup(); }
});

test('groups: a soft (two-strike) trip stays on its own member', () => {
  const { t, path } = gfx();
  try {
    for (let i = 0; i < TRIP_AFTER; i++) recordFailure('flaky', { cfg: GCFG, path, target: 'a', now: D('2026-11-14T12:00:00Z') });
    assert.equal(dec(path, 'a', '2026-11-14T13:00:00Z').decision, 'plan', 'a is tripped');
    assert.equal(dec(path, 'b', '2026-11-14T13:00:00Z').decision, 'api', 'b is not');
  } finally { t.cleanup(); }
});

test('groups: clear all --target <member>, and a success on a member, re-open the whole group', () => {
  const { t, path } = gfx();
  try {
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'a', now: D('2026-11-14T12:00:00Z') });
    assert.equal(dec(path, 'b', '2026-11-14T13:00:00Z').decision, 'plan');
    const cleared = clearTrips(null, { cfg: GCFG, path, target: 'b', all: true, now: D('2026-11-14T14:00:00Z') });
    assert.ok(cleared.includes('a'), 'clearing b names the member that held the trip');
    assert.equal(dec(path, 'a', '2026-11-14T15:00:00Z').decision, 'api');
    assert.equal(dec(path, 'b', '2026-11-14T15:00:00Z').decision, 'api');
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'a', now: D('2026-11-14T16:00:00Z') });
    assert.equal(dec(path, 'b', '2026-11-14T16:30:00Z').decision, 'plan');
    book(path, 1, 'b', '2026-11-14T17:00:00Z'); // a run on b worked: the org takes work again
    assert.equal(dec(path, 'a', '2026-11-14T17:30:00Z').decision, 'api');
  } finally { t.cleanup(); }
});

test('groups: status shows one group line (budget, spent, next reset, members, breaker); none without groups', () => {
  const { t, path } = gfx();
  try {
    book(path, 12.5, 'a', '2026-11-10T12:00:00Z');
    const now = D('2026-11-12T12:00:00Z');
    const lines = targetLines({ cfg: GCFG, cycle: status({ cfg: GCFG, path, now }).ledger, orgs: [], now });
    const g = lines.filter((l) => /group orgb:/.test(l));
    assert.equal(g.length, 1);
    assert.match(g[0], /budget \$100, spent \$12\.50 \(booked\)/);
    assert.match(g[0], /\$87\.50 left; next reset 2026-11-15T00:00Z; members: a, b; breaker ok/);
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'b', now: D('2026-11-13T12:00:00Z') });
    const l2 = targetLines({ cfg: GCFG, cycle: status({ cfg: GCFG, path, now: D('2026-11-13T13:00:00Z') }).ledger, orgs: [], now: D('2026-11-13T13:00:00Z') });
    assert.match(l2.find((l) => /group orgb:/.test(l)), /BREAKER TRIPPED .* on b/);
    const plain = mk({ api_targets: GT });
    assert.ok(!targetLines({ cfg: plain, cycle: status({ cfg: plain, path, now }).ledger, orgs: [], now }).some((l) => /group /.test(l)));
  } finally { t.cleanup(); }
});

test('groups: with no groups configured the targets gate exactly as before', () => {
  const { t, path } = gfx();
  const plain = mk({ api_targets: GT });
  try {
    book(path, 100, 'a', '2026-11-10T12:00:00Z', plain);
    assert.equal(dec(path, 'b', '2026-11-14T12:00:00Z', plain).decision, 'api', 'a spend on a does not touch b');
    book(path, 18, 'b', '2026-11-10T12:00:00Z', plain);
    assert.equal(dec(path, 'b', '2026-11-14T12:00:00Z', plain).decision, 'plan', 'b own $20 budget');
    recordFailure('org limit', { cfg: plain, path, hard: true, target: 'a', now: D('2026-11-14T12:00:00Z') });
    assert.equal(dec(path, 'c', '2026-11-14T13:00:00Z', plain).decision, 'api');
    assert.equal(dec(path, 'a', '2026-11-14T13:00:00Z', plain).decision, 'plan');
  } finally { t.cleanup(); }
});

// ---- 0.31.83 fix round: what trips a group and what re-opens it ---------------------------------
const WSMSG = 'workspace wrk_x monthly limit reached';

test('groups: a workspace-limit failure on member a trips a only; b stays open', () => {
  const { t, path } = gfx();
  try {
    recordFailure(WSMSG, { cfg: GCFG, path, hard: true, workspace: true, target: 'a', category: 'review', now: D('2026-11-14T12:00:00Z') });
    assert.equal(dec(path, 'a', '2026-11-14T13:00:00Z').decision, 'plan', 'a is tripped');
    assert.equal(dec(path, 'b', '2026-11-14T13:00:00Z').decision, 'api', 'b is in another workspace');
    // an ungrouped named target keeps its hard lane trip, so a trip there is still hard
    recordFailure(WSMSG, { cfg: GCFG, path, hard: true, workspace: true, target: 'c', category: 'review', now: D('2026-11-14T12:00:00Z') });
    assert.equal(dec(path, 'c', '2026-11-14T13:00:00Z').decision, 'plan');
  } finally { t.cleanup(); }
});

test('groups: credit exhaustion on the review path blocks both members; a 401 stays on its member', async () => {
  const cfg = mk({ api_targets: GT, api_target_groups: GG, api_category_targets: 'review=a' });
  const t = rig();
  try {
    const credit = await t.run(keyed({ [KA]: CREDIT }), { cfg });
    assert.equal(credit.code, 3, credit.out);
    assert.equal(decide('review', { cfg, env: ENV, target: 'a' }).decision, 'plan');
    assert.equal(decide('review', { cfg, env: ENV, target: 'b' }).decision, 'plan', 'credit is the org: b is blocked too');
  } finally { t.fx.cleanup(); }
  const u = rig();
  try {
    for (let i = 0; i < TRIP_AFTER; i++) await u.run(keyed({ [KA]: err(401, 'invalid x-api-key', 'authentication_error') }), { cfg });
    assert.equal(decide('review', { cfg, env: ENV, target: 'a' }).decision, 'plan', 'a, the bad key, is tripped');
    assert.equal(decide('review', { cfg, env: ENV, target: 'b' }).decision, 'api', 'b is not');
  } finally { u.fx.cleanup(); }
});

function sdkFailing({ assistantError = null, text }) {
  return {
    query() {
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY', tools: SDK_TOOLS, plugins: [{ name: 'agent-companion', version: '1', source: 'agent-companion@inline' }], mcp_servers: [] };
        if (assistantError) yield { type: 'assistant', error: assistantError, message: { id: 'm1', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn' } };
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: text, stop_reason: 'end_turn', total_cost_usd: 0, errors: [text] };
      })();
      const it = gen[Symbol.asyncIterator]();
      return { [Symbol.asyncIterator]() { return this; }, next: () => it.next(), return: async () => { await it.return(); return { done: true, value: undefined }; } };
    },
  };
}

test('groups: on the SDK path credit exhaustion blocks both members, a workspace limit and a bad key stay on the member', async () => {
  const sdkRun = async (cfg, target, sdk) => runApiSdk({ prompt: 'p', model: 'sonnet', cwd: process.cwd(), cfg, env: ENV, requireVerdict: true, sdk, userGuards: false, target });
  const cfg = GCFG;
  let fx = makeFixture();
  try {
    const r = await sdkRun(cfg, 'a', sdkFailing({ assistantError: 'billing_error', text: 'Your credit balance is too low to access the Anthropic API.' }));
    assert.equal(r.ok, false); assert.equal(r.unavailable, true);
    assert.equal(decide('review', { cfg, env: GENV, target: 'b' }).decision, 'plan', 'credit: both members');
  } finally { fx.cleanup(); }
  fx = makeFixture();
  try {
    await sdkRun(cfg, 'a', sdkFailing({ text: SPEND400.body.error.message }));
    assert.equal(decide('review', { cfg, env: GENV, target: 'a' }).decision, 'plan');
    assert.equal(decide('review', { cfg, env: GENV, target: 'b' }).decision, 'api', 'a workspace limit is a only');
  } finally { fx.cleanup(); }
  fx = makeFixture();
  try {
    for (let i = 0; i < TRIP_AFTER; i++) await sdkRun(cfg, 'a', sdkFailing({ assistantError: 'authentication_failed', text: 'invalid x-api-key' }));
    assert.equal(decide('review', { cfg, env: GENV, target: 'a' }).decision, 'plan');
    assert.equal(decide('review', { cfg, env: GENV, target: 'b' }).decision, 'api', 'a bad key is a only');
  } finally { fx.cleanup(); }
});

test('groups: a success on a workers member re-opens the group (a hard trip), but not the member own soft trip', () => {
  const { t, path } = gfx();
  try {
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'a', now: D('2026-11-14T12:00:00Z') });
    record('workers', 1, 'x', { cfg: GCFG, path, apiKeySource: AK, target: 'b', now: D('2026-11-14T13:00:00Z') });
    assert.equal(dec(path, 'a', '2026-11-14T14:00:00Z').decision, 'api');
    assert.equal(dec(path, 'b', '2026-11-14T14:00:00Z').decision, 'api');
    for (let i = 0; i < TRIP_AFTER; i++) recordFailure('flaky', { cfg: GCFG, path, target: 'a', now: D('2026-11-14T15:00:00Z') });
    record('workers', 1, 'x', { cfg: GCFG, path, apiKeySource: AK, target: 'b', now: D('2026-11-14T16:00:00Z') });
    assert.equal(dec(path, 'a', '2026-11-14T17:00:00Z').decision, 'plan', 'a soft trip is the key of a: b success proves nothing');
    record('review', 1, 'x', { cfg: GCFG, path, apiKeySource: AK, target: 'a', now: D('2026-11-14T18:00:00Z') });
    assert.equal(dec(path, 'a', '2026-11-14T19:00:00Z').decision, 'api', 'its own review success clears it');
  } finally { t.cleanup(); }
});

test('groups: a run that started before a trip on another member does not clear it', () => {
  const { t, path } = gfx();
  try {
    const startedAt = D('2026-11-14T10:00:00Z');
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'a', now: D('2026-11-14T10:05:00Z') });
    record('review', 1, 'x', { cfg: GCFG, path, apiKeySource: AK, target: 'b', now: D('2026-11-14T10:06:00Z'), startedAt });
    assert.equal(dec(path, 'b', '2026-11-14T10:30:00Z').decision, 'plan', 'the trip made after the start stays');
    record('review', 1, 'x', { cfg: GCFG, path, apiKeySource: AK, target: 'b', now: D('2026-11-14T11:00:00Z'), startedAt: D('2026-11-14T10:40:00Z') });
    assert.equal(dec(path, 'a', '2026-11-14T11:30:00Z').decision, 'api', 'a run that started after the trip clears it');
  } finally { t.cleanup(); }
});

test('groups: the primary per-workspace breaker is unaffected in a config that also has groups', () => {
  const { t, path } = gfx();
  try {
    recordFailure(WSMSG, { cfg: GCFG, path, hard: true, workspace: true, category: 'review', now: D('2026-11-14T12:00:00Z') });
    const led = status({ cfg: GCFG, path, now: D('2026-11-14T13:00:00Z') }).ledger;
    assert.ok(led.wsTrips && led.wsTrips.reviewers, 'the primary trip is a workspace trip');
    assert.ok(!led.tripped, 'not a whole-lane trip');
    assert.equal(dec(path, 'a', '2026-11-14T13:00:00Z').decision, 'api', 'the groups are untouched');
  } finally { t.cleanup(); }
});

// ---- 0.31.83 fix round, leg B ----
test('groups: the status line of a grouped member shows the group-period figure the gate uses', () => {
  const { t, path } = gfx();
  try {
    book(path, 15, 'b', '2026-10-20T12:00:00Z'); // previous plugin cycle, inside the group period 15 Oct to 15 Nov
    book(path, 3, 'b', '2026-11-10T12:00:00Z');
    const now = D('2026-11-12T12:00:00Z');
    const d = dec(path, 'b', '2026-11-12T12:00:00Z');
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /\$2\.00 left of \$20/);
    const lines = targetLines({ cfg: GCFG, cycle: status({ cfg: GCFG, path, now }).ledger, orgs: [], now });
    assert.match(lines.find((l) => /^\s+b: booked/.test(l)), /b: booked \$18\.00 in the group period since 2026-10-15T00:00Z/);
    assert.match(lines.find((l) => /^\s+c: booked/.test(l)), /c: booked \$0\.00 in 0 item\(s\)/, 'an ungrouped lane keeps its line');
  } finally { t.cleanup(); }
});

test('groups: the group line shows only a hard trip as blocking; a soft member trip is labelled member-only', () => {
  const { t, path } = gfx();
  try {
    for (let i = 0; i < TRIP_AFTER; i++) recordFailure('flaky', { cfg: GCFG, path, target: 'a', now: D('2026-11-14T12:00:00Z') });
    const now = D('2026-11-14T13:00:00Z');
    const line = () => targetLines({ cfg: GCFG, cycle: status({ cfg: GCFG, path, now }).ledger, orgs: [], now }).find((l) => /group orgb:/.test(l));
    assert.doesNotMatch(line(), /BREAKER TRIPPED/);
    assert.match(line(), /breaker ok; member a only: tripped .*the other members stay open/);
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'b', now: D('2026-11-14T12:30:00Z') });
    assert.match(line(), /BREAKER TRIPPED .* on b/);
  } finally { t.cleanup(); }
});

test('groups: a timestamped recordSpend counts in its own period only, and a record in the next plugin cycle does not count it twice', () => {
  const { t, path } = gfx();
  try {
    recordSpend('review', 100, { cfg: GCFG, path, target: 'a', now: D('2026-11-10T12:00:00Z') });
    assert.equal(dec(path, 'b', '2026-11-14T12:00:00Z').decision, 'plan', 'counts in the period ending the 15th');
    assert.equal(dec(path, 'b', '2026-11-16T12:00:00Z').decision, 'api', 'does not re-count in the next period');
  } finally { t.cleanup(); }
  const g2 = gfx();
  try {
    recordSpend('review', 40, { cfg: GCFG, path: g2.path, target: 'a', now: D('2026-11-28T12:00:00Z') });
    record('review', 40, 'x', { cfg: GCFG, path: g2.path, apiKeySource: AK, target: 'a', alreadyBooked: 40, now: D('2026-12-02T12:00:00Z') });
    const now = D('2026-12-03T12:00:00Z');
    const g = targetLines({ cfg: GCFG, cycle: status({ cfg: GCFG, path: g2.path, now }).ledger, orgs: [], now }).find((l) => /group orgb:/.test(l));
    assert.match(g, /spent \$40\.00 \(booked\)/, 'the run is counted once across the month boundary');
  } finally { g2.t.cleanup(); }
});

test('groups: decide at the exact reset hour - an entry at the period start counts, one a second earlier does not', () => {
  const { t, path } = gfx();
  try {
    const H = mk({ api_targets: GT, api_target_groups: JSON.stringify({ orgb: { targets: ['a', 'b'], budget: 100, resetDay: 15, resetHour: 6 } }) });
    book(path, 100, 'a', '2026-11-15T05:59:59Z', H);
    assert.equal(dec(path, 'b', '2026-11-15T05:59:59Z', H).decision, 'plan');
    assert.equal(dec(path, 'b', '2026-11-15T06:00:00Z', H).decision, 'api', 'the entry belongs to the period that ended at 06:00');
    book(path, 100, 'a', '2026-11-15T06:00:00Z', H);
    assert.equal(dec(path, 'b', '2026-11-15T06:00:00Z', H).decision, 'plan', 'an entry at the start counts in the new period');
    assert.equal(dec(path, 'b', '2026-12-15T05:59:59Z', H).decision, 'plan');
    assert.equal(dec(path, 'b', '2026-12-15T06:00:00Z', H).decision, 'api', 'the period end is exclusive');
  } finally { t.cleanup(); }
});

test('groups: strict parsing - day 0 or 29, hour 24, decimals, true, empty, a bad budget and case-colliding names are rejected', () => {
  const one = (extra) => mk({ api_targets: GT, api_target_groups: JSON.stringify({ g: { targets: ['a'], budget: 100, resetDay: 15, ...extra } }) });
  for (const [what, extra, re] of [
    ['day 0', { resetDay: 0 }, /resetDay/], ['day 29', { resetDay: 29 }, /resetDay/], ['day 1.5', { resetDay: 1.5 }, /resetDay/],
    ['day true', { resetDay: true }, /resetDay/], ['day string', { resetDay: '15' }, /resetDay/],
    ['hour 24', { resetHour: 24 }, /resetHour/], ['hour 1.5', { resetHour: 1.5 }, /resetHour/], ['hour true', { resetHour: true }, /resetHour/],
    ['hour empty', { resetHour: '' }, /resetHour/], ['hour false', { resetHour: false }, /resetHour/],
    ['budget 0', { budget: 0 }, /budget/], ['budget -5', { budget: -5 }, /budget/], ['budget true', { budget: true }, /budget/],
  ]) {
    const c = one(extra);
    assert.deepEqual(c.groups, {}, `${what} is not applied`);
    assert.ok(c.targetErrors.some((e) => re.test(e)), `${what} is reported`);
  }
  assert.deepEqual(Object.keys(one({ resetDay: 28, resetHour: 23 }).groups), ['g'], 'the edges 28 and 23 pass');
  const c = mk({ api_targets: GT, api_target_groups: JSON.stringify({ Org: { targets: ['a'], budget: 10, resetDay: 1 }, org: { targets: ['b'], budget: 20, resetDay: 2 } }) });
  assert.deepEqual(Object.keys(c.groups), ['org']);
  assert.equal(c.groups.org.budget, 10, 'the first group stays; the second does not overwrite it');
  assert.ok(c.targetErrors.some((e) => /letter case/.test(e)));
});

test('groups: clear all --target <member> names a trip that sits in an older kept cycle', () => {
  const { t, path } = gfx();
  try {
    recordFailure('org limit', { cfg: GCFG, path, hard: true, target: 'a', now: D('2026-10-20T12:00:00Z') });
    const cleared = clearTrips(null, { cfg: GCFG, path, target: 'a', all: true, now: D('2026-11-12T12:00:00Z') });
    assert.deepEqual(cleared, ['target']);
  } finally { t.cleanup(); }
});
