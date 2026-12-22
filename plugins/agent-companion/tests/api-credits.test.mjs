// API credits (0.31.46): the governor and its ledger (scripts/lib/api-credits.mjs,
// scripts/api-credits.mjs), the API review runner (scripts/api-review.mjs,
// scripts/lib/api-run.mjs, scripts/lib/api-tools.mjs) driven in-process with a stubbed fetch
// (no live calls), and the self-review clause that calls the governor.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { makeFixture, runScript, PLUGIN_ROOT } from './helpers.mjs';
import {
  DEFAULT_SHARES, reviewShareLines, decide, record, recordFailure, recordFallback, reviewStats, summarizeReviews, reviewSummaryLine, status, summaryLine, cycleOf,
  keyConfigured, rejectsPath, rejectsInCycle, REJECTS_MAX_BYTES, billingStatusLines, billingGaps, parseKeySource, parseShares, sharesWarning, clearTrips, ledgerPath,
} from '../scripts/lib/api-credits.mjs';
import { runApi, validKeyShape, isUnavailable, isWorkspaceMissing, isSpendLimit, hardUsdFrom, softUsdFrom, reviewLimits, reviewLimitsLine, OFFICIAL_ENDPOINT, SLOW_REVIEW_MS, HUNG_MS, SOFT_USD, DEFAULT_HARD_USD } from '../scripts/lib/api-run.mjs';
import { makeTools } from '../scripts/lib/api-tools.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { briefHash, runnerPrompt } from '../hooks/lib/sg-review-route.mjs';
import { main as reviewMain, reasonCode, headMismatch, buildPrompt, readProjectRules, fetchSystem, RULES_CAP } from '../scripts/api-review.mjs';
import { main as creditsMain } from '../scripts/api-credits.mjs';
import { priceUsage } from '../scripts/lib/pricing.mjs';
import { spawnSyncHidden } from '../scripts/lib/proc.mjs';
import { selfReviewBlock, REVIEW_INSTRUCTION } from '../hooks/lib/self-review.mjs';
import { BATCH_RULE } from '../hooks/lib/tier-text.mjs';

const NL = '\n';
const T = (s) => Date.parse(s);
const CFG = { budget: 200, cycleDay: 1, shares: { ...DEFAULT_SHARES }, keySource: 'env:AC_API_KEY', reviewRatio: 0.5, itemEstimate: 2 };
const KEYENV = { AC_API_KEY: 'present' };
const SENTINEL = 'sk-ant-api03-SENTINEL-do-not-leak-0123456789';

function ledgerIn(fx) { return join(fx.dir, 'ledger', 'api-credits.json'); }
const dec = (fx, cat, now, env = KEYENV, cfg = CFG) => decide(cat, { now: T(now), cfg, env, path: ledgerIn(fx) });
const rec = (fx, cat, usd, now) => record(cat, usd, 'test', { apiKeySource: 'ANTHROPIC_API_KEY', now: T(now), cfg: CFG, path: ledgerIn(fx) });


// --- governor ------------------------------------------------------------------------

test('cycleOf: start day, rollover, year boundary, reserve window', () => {
  const a = cycleOf(T('2026-11-16T00:00:00Z'), 1);
  assert.equal(a.key, '2026-11-01');
  assert.ok(Math.abs(a.frac - 0.5) < 0.01);
  assert.equal(a.reserveReleased, false);
  assert.equal(cycleOf(T('2026-11-28T12:00:00Z'), 1).reserveReleased, true);
  assert.equal(cycleOf(T('2026-12-01T00:00:00Z'), 1).key, '2026-12-01');
  assert.equal(cycleOf(T('2026-11-10T00:00:00Z'), 15).key, '2026-10-15');
  assert.equal(cycleOf(T('2027-01-05T00:00:00Z'), 15).key, '2026-12-15');
});

test('config helpers: key source forms, shares', () => {
  assert.deepEqual(parseKeySource('env:AC_API_KEY'), { kind: 'env', name: 'AC_API_KEY' });
  assert.deepEqual(parseKeySource('bws:my-secret'), { kind: 'bws', name: 'my-secret' });
  assert.equal(parseKeySource('literal-key'), null);
  assert.equal(keyConfigured('env:AC_API_KEY', {}), false);
  assert.equal(keyConfigured('env:AC_API_KEY', KEYENV), true);
  assert.equal(keyConfigured('bws:x', {}), false);
  assert.equal(keyConfigured('bws:x', { BWS_ACCESS_TOKEN: 't' }), true);
  assert.deepEqual(parseShares('review=0.6, reserve=0'), { review: 0.6, overflow: 0.1, rater: 0.05, workers: 0.3, reserve: 0 });
});

test('fails closed to plan: no key, unreadable ledger, unknown category', () => {
  const fx = makeFixture();
  try {
    const none = dec(fx, 'review', '2026-11-16T00:00:00Z', {});
    assert.equal(none.decision, 'plan');
    assert.match(none.reason, /no API key/);
    mkdirSync(dirname(ledgerIn(fx)), { recursive: true });
    writeFileSync(ledgerIn(fx), '{not json');
    const bad = dec(fx, 'review', '2026-11-16T00:00:00Z');
    assert.equal(bad.decision, 'plan');
    assert.match(bad.reason, /failed closed/);
    assert.equal(dec(fx, 'bogus', '2026-11-16T00:00:00Z').decision, 'plan');
  } finally { fx.cleanup(); }
});

test('review alternates api and plan by a persisted counter', () => {
  const fx = makeFixture();
  try {
    const seq = [];
    for (let i = 0; i < 6; i++) seq.push(dec(fx, 'review', '2026-11-16T00:00:00Z').decision);
    assert.deepEqual(seq, ['api', 'plan', 'api', 'plan', 'api', 'plan']);
    const led = JSON.parse(readFileSync(ledgerIn(fx), 'utf8'));
    assert.equal(led.cycles['2026-11-01'].turn.review, 6);
  } finally { fx.cleanup(); }
});

test('early in the cycle spend is throttled to the pace plus one average item; a pace plan does not advance the counter', () => {
  const fx = makeFixture();
  try {
    const now = '2026-11-01T01:00:00Z'; // 1/720 of the cycle: pace allowance $0.14, slack one item
    assert.equal(dec(fx, 'review', now).decision, 'api');
    rec(fx, 'review', 2, now);
    rec(fx, 'review', 2, now); // $4 spent, average $2: cap is 0.14 + 2
    const turnBefore = JSON.parse(readFileSync(ledgerIn(fx), 'utf8')).cycles['2026-11-01'].turn.review;
    for (let i = 0; i < 3; i++) {
      const d = dec(fx, 'review', now);
      assert.equal(d.decision, 'plan');
      assert.match(d.reason, /^pace:/);
    }
    assert.equal(JSON.parse(readFileSync(ledgerIn(fx), 'utf8')).cycles['2026-11-01'].turn.review, turnBefore);
    // Later in the month the allowance has grown and the same ledger lets reviews through again.
    const later = dec(fx, 'review', '2026-11-20T00:00:00Z');
    assert.notEqual(later.reason.slice(0, 5), 'pace:');
  } finally { fx.cleanup(); }
});

test('the reserve is held until the last 3 days of the cycle', () => {
  const fx = makeFixture();
  try {
    rec(fx, 'rater', 190, '2026-11-20T00:00:00Z'); // 95% of the budget gone: only the reserve is left
    const held = dec(fx, 'review', '2026-11-20T00:00:00Z');
    assert.equal(held.decision, 'plan');
    assert.match(held.reason, /^balance:/);
    const released = dec(fx, 'review', '2026-11-29T00:00:00Z');
    assert.equal(released.decision, 'api', released.reason);
  } finally { fx.cleanup(); }
});

test('a new cycle starts with an empty ledger', () => {
  const fx = makeFixture();
  try {
    rec(fx, 'review', 150, '2026-11-25T00:00:00Z');
    assert.equal(dec(fx, 'review', '2026-11-26T00:00:00Z').decision, 'plan');
    const d = dec(fx, 'review', '2026-12-02T00:00:00Z');
    assert.equal(d.decision, 'api', d.reason);
    const st = status({ now: T('2026-12-02T00:00:00Z'), cfg: CFG, path: ledgerIn(fx), env: KEYENV });
    assert.equal(st.total, 0);
    assert.match(st.text, /cycle 2026-12-01/);
    const nov = status({ now: T('2026-11-26T00:00:00Z'), cfg: CFG, path: ledgerIn(fx), env: KEYENV });
    assert.equal(nov.total, 150);
    assert.match(nov.text, /review\s+spent \$150\.00/);
  } finally { fx.cleanup(); }
});

test('two billing or auth failures in a row make decide answer plan for the rest of the cycle; a success clears it', () => {
  const fx = makeFixture();
  try {
    const now = T('2026-11-16T00:00:00Z');
    const o = { now, cfg: CFG, path: ledgerIn(fx) };
    assert.equal(recordFailure('credit balance too low', o).tripped, false);
    assert.equal(dec(fx, 'review', '2026-11-16T00:00:00Z').decision, 'api');
    assert.equal(recordFailure('credit balance too low', o).tripped, true);
    const d = dec(fx, 'review', '2026-11-17T00:00:00Z');
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /failed 2 times in a row/);
    assert.match(status({ ...o, env: KEYENV }).text, /BREAKER TRIPPED/);
    record('review', 0.01, 'probe', { ...o, apiKeySource: 'ANTHROPIC_API_KEY' });
    assert.doesNotMatch(dec(fx, 'review', '2026-11-18T00:00:00Z').reason, /failed 2 times/);
    // a failure separated by a success does not trip it
    recordFailure('x', o);
    record('review', 1, 'ok', { ...o, apiKeySource: 'ANTHROPIC_API_KEY' });
    recordFailure('x', o);
    assert.doesNotMatch(dec(fx, 'review', '2026-11-19T00:00:00Z').reason, /failed 2 times/);
  } finally { fx.cleanup(); }
});

test('CLI: decide prints the word then one reason line; with no key it is plan', () => {
  const fx = makeFixture();
  try {
    const none = runScript('scripts/api-credits.mjs', ['decide', 'review'], { env: { AC_API_KEY: '' } });
    assert.equal(none.status, 0);
    const lines = none.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], 'plan');
    const withKey = runScript('scripts/api-credits.mjs', ['decide', 'review', '--now', '2026-11-16T00:00:00Z'], { env: { AC_API_KEY: 'x' } });
    assert.equal(withKey.stdout.trim().split(/\r?\n/)[0], 'api');
    const r = runScript('scripts/api-credits.mjs', ['record', 'review', '1.5', 'a', 'note', '--api-key-source', 'ANTHROPIC_API_KEY', '--now', '2026-11-16T00:00:00Z'], { env: { AC_API_KEY: 'x' } });
    assert.match(r.stdout, /recorded; review total \$1\.50/);
    const s = runScript('scripts/api-credits.mjs', ['status', '--now', '2026-11-16T00:00:00Z'], { env: { AC_API_KEY: 'x' } });
    assert.match(s.stdout, /review\s+spent \$1\.50/);
    assert.match(s.stdout, /^review limits: soft limit \$1\.00 \(default, a note only\); hard stop \$2\.00 \(default; --max-usd sets it per review\)$/m, 'status shows the review limits and where they came from');
    assert.equal(runScript('scripts/api-credits.mjs', ['nope']).status, 2);
  } finally { fx.cleanup(); }
});

// --- runner, with a stubbed fetch (no live calls) ----------------------------------------

const sonnetUsd = (u) => priceUsage({ input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 }, 'claude-sonnet-5-5').usd;
const text = (t) => ({ type: 'text', text: t });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const USAGE = { input_tokens: 1000, output_tokens: 200 };
const msg = (content, usage = USAGE, stop = 'end_turn') => ({ status: 200, body: { type: 'message', role: 'assistant', content, stop_reason: stop, usage } });
const apiError = (status, message, type = 'invalid_request_error') => ({ status, body: { type: 'error', error: { type, message } } });

// A fetch stub. `script` is an array (the last entry repeats) or fn(callNumber, body).
function stubFetch(script) {
  const calls = [];
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: { ...init.headers }, body, raw: init.body, redirect: init.redirect });
    const r = typeof script === 'function' ? script(calls.length, body) : script[Math.min(calls.length - 1, script.length - 1)];
    return { status: r.status, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
  };
  f.calls = calls;
  return f;
}

function rig() {
  const fx = makeFixture();
  const repo = join(fx.dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...a) => {
    const r = spawnSyncHidden('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'first');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(repo, 'src', 'b.mjs'), 'export const b = 1;\n');
  git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'second');
  writeFileSync(join(fx.dir, 'outside.txt'), 'outside secret');
  const brief = join(fx.dir, 'brief.txt');
  writeFileSync(brief, 'TYPE: bounded-feature\nthe lead brief, verbatim\n');
  const run = async (fetchImpl, { extra = [], env = {}, key = SENTINEL } = {}) => {
    const lines = [];
    const errs = [];
    const code = await reviewMain(
      ['run', '--brief-file', brief, '--diff-ref', 'HEAD~1..HEAD', '--model', 'sonnet', '--effort', 'xhigh', '--cwd', repo, '--writer', 'sonnet/high', ...(extra.includes('--runner') ? [] : ['--runner', 'fetch']), ...extra],
      { out: (s) => lines.push(s), err: (s) => errs.push(s), env: { AC_API_KEY: key, ...env }, fetchImpl, sleep: async () => {}, cfg: CFG },
    );
    return { code, out: lines.join('\n'), err: errs.join('\n') };
  };
  const ledger = () => {
    const p = join(fx.stateDir, 'state', 'api-credits.json');
    return existsSync(p) ? Object.values(JSON.parse(readFileSync(p, 'utf8')).cycles)[0] : null;
  };
  return { fx, repo, brief, run, ledger };
}

function filesUnder(dir, acc = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) { if (e !== '.git') filesUnder(p, acc); } else acc.push(p);
  }
  return acc;
}

test('runner: the key rides only in the x-api-key header; cost is metered from usage and booked; the verdict passes through', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text(`VERDICT: PASS${NL}no findings`)])]);
    const r = await t.run(f, { env: { ANTHROPIC_BASE_URL: 'https://gateway.example.net/v1' } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^VERDICT: PASS/);
    assert.match(r.out, /\(review path: API credits, fetch, claude-sonnet-5-6, 1 turn, \$0\.00, target primary\)$/);
    const c = f.calls[0];
    assert.equal(c.url, OFFICIAL_ENDPOINT, 'ANTHROPIC_BASE_URL is ignored: the key never goes to a gateway');
    assert.equal(c.headers['x-api-key'], SENTINEL);
    assert.equal(c.headers['anthropic-version'], '2023-06-01');
    assert.equal('anthropic-workspace-id' in c.headers, false);
    assert.equal(c.body.model, 'claude-sonnet-5-6');
    assert.deepEqual(c.body.output_config, { effort: 'xhigh' });
    assert.deepEqual(c.body.tools.map((x) => x.name), ['read_file', 'grep', 'glob']);
    assert.match(c.body.messages[0].content[0].text, /^TYPE: code-review\nWRITER: sonnet\/high\nROLE: reviewer/);
    assert.match(c.body.messages[0].content[0].text, /the lead brief, verbatim/);
    assert.match(c.body.messages[0].content[0].text, /\+two/, 'the git diff is in the prompt');
    assert.equal((c.raw.match(/"cache_control"/g) || []).length, 1, 'one moving cache breakpoint');
    // The key is nowhere else: not in the body, the URL, the output, or any file the run left behind.
    assert.ok(!c.raw.includes(SENTINEL) && !c.url.includes(SENTINEL) && !r.out.includes(SENTINEL));
    for (const p of filesUnder(t.fx.dir)) assert.ok(!readFileSync(p, 'latin1').includes(SENTINEL), `key found in ${p}`);
    // Metered from usage x list price; one ledger entry with the per-run detail.
    const cy = t.ledger();
    assert.ok(Math.abs(cy.spent.review - sonnetUsd(USAGE)) < 1e-9);
    assert.equal(cy.n.review, 1);
    const e = cy.entries[0];
    assert.equal(e.project, 'repo');
    assert.equal(e.model, 'claude-sonnet-5-6');
    assert.deepEqual(e.tokens, { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 });
    assert.equal(e.turns, 1);
    assert.ok(Math.abs(e.usd - sonnetUsd(USAGE)) < 1e-9 && e.t);
  } finally { t.fx.cleanup(); }
});

test('runner: --review-file gets the same text', async () => {
  const t = rig();
  try {
    const file = join(t.fx.dir, 'REVIEW-x.md');
    const r = await t.run(stubFetch([msg([text(`VERDICT: FIX${NL}blocker: x`)])]), { extra: ['--review-file', file] });
    assert.equal(r.code, 0);
    assert.equal(readFileSync(file, 'utf8').trim(), r.out.trim());
  } finally { t.fx.cleanup(); }
});

test('runner: anthropic-workspace-id is sent only when AC_API_WORKSPACE_ID is set; a malformed id is a config failure', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    assert.equal((await t.run(f, { env: { AC_API_WORKSPACE_ID: 'wrkspc_01AbC-x.y' } })).code, 0);
    assert.equal(f.calls[0].headers['anthropic-workspace-id'], 'wrkspc_01AbC-x.y');
    const g = stubFetch([msg([text('VERDICT: PASS')])]);
    const bad = await t.run(g, { env: { AC_API_WORKSPACE_ID: 'x\r\nevil: 1' } });
    assert.equal(bad.code, 3);
    assert.match(bad.out, /^API review unavailable: AC_API_WORKSPACE_ID is malformed/);
    assert.equal(g.calls.length, 0);
  } finally { t.fx.cleanup(); }
});

test('runner: the tool loop reads files, greps and globs inside the repository; escapes are refused', async () => {
  const t = rig();
  try {
    const f = stubFetch((n) => {
      if (n === 1) return msg([text('looking'), toolUse('t1', 'read_file', { path: 'a.txt' }), toolUse('t2', 'read_file', { path: '../outside.txt' }), toolUse('t3', 'read_file', { path: '.git/config' })], USAGE, 'tool_use');
      if (n === 2) return msg([toolUse('t4', 'grep', { pattern: 'two' }), toolUse('t5', 'glob', { pattern: '**/*.mjs' })], USAGE, 'tool_use');
      return msg([text(`VERDICT: PASS${NL}checked`)]);
    });
    const r = await t.run(f);
    assert.equal(r.code, 0, r.out);
    assert.equal(f.calls.length, 3);
    const results1 = f.calls[1].body.messages[2].content;
    assert.equal(results1[0].tool_use_id, 't1');
    assert.match(results1[0].content, /1\tone\n2\ttwo/);
    assert.equal(results1[1].is_error, true);
    assert.match(results1[1].content, /outside the repository/);
    assert.ok(!JSON.stringify(f.calls[1].body).includes('outside secret'));
    assert.equal(results1[2].is_error, true);
    const results2 = f.calls[2].body.messages[4].content;
    assert.match(results2[0].content, /a\.txt:2:two/);
    assert.equal(results2[1].content, 'src/b.mjs');
    for (const c of f.calls) assert.equal((c.raw.match(/"cache_control"/g) || []).length, 1);
    assert.match(r.out, /3 turns/);
    assert.ok(Math.abs(t.ledger().spent.review - 3 * sonnetUsd(USAGE)) < 1e-9);
    assert.equal(t.ledger().entries[0].turns, 3);
  } finally { t.fx.cleanup(); }
});

test('runner: the turn cap and the dollar cap force a final no-tools verdict turn', async () => {
  const t = rig();
  try {
    const greedy = (n, body) => (body.tool_choice ? msg([text(`VERDICT: FIX${NL}out of budget`)]) : msg([toolUse(`t${n}`, 'glob', { pattern: '*' })], USAGE, 'tool_use'));
    const f = stubFetch(greedy);
    const r = await t.run(f, { extra: ['--max-turns', '2'] });
    assert.equal(r.code, 0, r.out);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[1].body.tool_choice, { type: 'none' });
    const tail = f.calls[1].body.messages.at(-1).content;
    assert.match(tail.at(-1).text, /Tool budget reached/);
    assert.match(r.out, /^VERDICT: FIX/);
    const g = stubFetch(greedy);
    const r2 = await t.run(g, { extra: ['--max-usd', '0.001'] });
    assert.equal(r2.code, 0, r2.out);
    assert.equal(g.calls.length, 2, 'one turn costs more than 80% of the cap, so the next turn is the last');
    assert.deepEqual(g.calls[1].body.tool_choice, { type: 'none' });
  } finally { t.fx.cleanup(); }
});

test('key shape: sk-ant-usr and sk-ant-api accepted; admin keys and OAuth tokens refused before any call', async () => {
  assert.equal(validKeyShape('sk-ant-usr01-abc'), true);
  assert.equal(validKeyShape('sk-ant-api03-abc'), true);
  assert.equal(validKeyShape('sk-ant-admin01-abc'), false);
  assert.equal(validKeyShape('sk-ant-oat01-abc'), false);
  assert.equal(validKeyShape('sk-other-abc'), false);
  assert.equal(validKeyShape(''), false);
  const t = rig();
  try {
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    const r = await t.run(f, { key: 'sk-ant-admin01-SECRETADMIN' });
    assert.equal(r.code, 3);
    assert.match(r.out, /^API review unavailable: the configured secret is not a Console API key/);
    assert.ok(!r.out.includes('SECRETADMIN'));
    assert.equal(f.calls.length, 0);
    assert.equal(t.ledger().fails, 1);
  } finally { t.fx.cleanup(); }
});

test('failure classification: workspace header, billing, spend limit', () => {
  assert.equal(isWorkspaceMissing({ status: 400, text: 'This API key must include the anthropic-workspace-id header' }), true);
  assert.equal(isWorkspaceMissing({ status: 500, text: 'anthropic-workspace-id' }), false);
  assert.equal(isSpendLimit({ status: 400, text: 'You have reached your specified workspace API usage limits. You will regain access on 2026-12-01' }), true);
  assert.equal(isSpendLimit({ status: 400, text: 'monthly spend limit reached' }), true);
  assert.equal(isSpendLimit({ status: 429, text: 'You have reached your specified workspace API usage limits' }), false, 'a 429 stays a backoff and retry');
  assert.equal(isSpendLimit({ status: 400, text: 'max_tokens: 99999 > 8192, the maximum allowed' }), false);
  assert.equal(isUnavailable({ status: 402 }), true);
  assert.equal(isUnavailable({ text: 'Your credit balance is too low to access the API' }), true);
  assert.equal(isUnavailable({ text: 'Invalid API key' }), true);
  assert.equal(isUnavailable({ text: 'the build failed' }), false);
});

test('runner: a 400 about the workspace header exits 3 with "set AC_API_WORKSPACE_ID" and counts as a failure', async () => {
  const t = rig();
  try {
    const f = stubFetch([apiError(400, 'This API key is not scoped to a workspace: the request must include the anthropic-workspace-id header')]);
    const r = await t.run(f);
    assert.equal(r.code, 3);
    assert.match(r.out, /^API review unavailable: set AC_API_WORKSPACE_ID/);
    assert.equal(f.calls.length, 1, 'a config failure is not retried');
    assert.equal(t.ledger().fails, 1);
    assert.ok(!r.out.includes(SENTINEL));
  } finally { t.fx.cleanup(); }
});

test('runner: credit balance, 401 and 403 exit 3; two in a row make decide answer plan for the cycle', async () => {
  const t = rig();
  try {
    const a = await t.run(stubFetch([apiError(400, 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing')]));
    assert.equal(a.code, 3);
    assert.match(a.out, /^API review unavailable: HTTP 400: Your credit balance is too low/);
    assert.equal(t.ledger().fails, 1);
    assert.notEqual(decide('review', { cfg: CFG, env: KEYENV }).reason.slice(0, 11), 'API runs fa');
    const b = await t.run(stubFetch([apiError(401, 'invalid x-api-key', 'authentication_error')]));
    assert.equal(b.code, 3);
    assert.match(b.out, /^API review unavailable: HTTP 401/);
    const d = decide('review', { cfg: CFG, env: KEYENV });
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /failed 2 times in a row/);
    const c = await t.run(stubFetch([apiError(403, 'forbidden', 'permission_error')]));
    assert.equal(c.code, 3);
  } finally { t.fx.cleanup(); }
});

test('runner: the workspace spend limit (400) trips the breaker at once; a 429 is retried with backoff and does not', async () => {
  const t = rig();
  try {
    const f = stubFetch([apiError(429, 'You have reached your specified workspace API usage limits', 'rate_limit_error')]);
    const slow = await t.run(f);
    assert.equal(slow.code, 4);
    assert.match(slow.out, /^API review failed: HTTP 429/);
    assert.equal(f.calls.length, 3, 'one try and two retries');
    const l429 = t.ledger();
    assert.equal(l429.fails, 0, 'nothing tripped');
    assert.equal(l429.tripped, null);
    assert.equal(l429.spent.review, 0, 'nothing booked');
    assert.equal(l429.n.review, undefined, 'a $0 failed run is not counted as an item (it would lower the average)');
    assert.equal(l429.entries.length, 1, 'but it leaves a ledger entry');
    assert.equal(l429.entries[0].usd, 0);
    assert.match(l429.entries[0].error, /^HTTP 429/);
    assert.equal(decide('review', { cfg: CFG, env: KEYENV }).decision, 'api');

    const g = stubFetch([apiError(400, 'You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC')]);
    const wall = await t.run(g);
    assert.equal(wall.code, 3);
    assert.match(wall.out, /^API review unavailable: HTTP 400: You have reached your specified workspace API usage limits/);
    assert.equal(g.calls.length, 1, 'no retry against a hard wall');
    assert.ok(t.ledger().wsTrips.review, "the workspace limit trips its own workspace lane");
    assert.equal(t.ledger().tripped, null);
    const d = decide('review', { cfg: CFG, env: KEYENV });
    assert.equal(d.decision, 'plan');
    assert.match(d.reason, /review workspace hit its limit/);
    assert.match(status({ cfg: CFG, env: KEYENV }).text, /WORKSPACE TRIPPED review \(review\)/);
  } finally { t.fx.cleanup(); }
});

test('runner: a server error is retried; other failures exit 4, book what they cost and do not count toward the breaker', async () => {
  const t = rig();
  try {
    const ok = stubFetch([apiError(529, 'Overloaded', 'overloaded_error'), msg([text('VERDICT: PASS')])]);
    assert.equal((await t.run(ok)).code, 0);
    assert.equal(ok.calls.length, 2);
    const mid = stubFetch((n) => (n === 1 ? msg([toolUse('t1', 'glob', { pattern: '*' })], USAGE, 'tool_use') : apiError(400, `bad request, key was ${SENTINEL}`)));
    const r = await t.run(mid);
    assert.equal(r.code, 4);
    assert.match(r.out, /^API review failed: HTTP 400: bad request, key was \[key removed\]/);
    assert.ok(!r.out.includes(SENTINEL));
    const cy = t.ledger();
    assert.equal(cy.fails, 0);
    assert.ok(cy.spent.review > sonnetUsd(USAGE) * 0.99, 'the first turn was paid for and is booked');
    assert.equal(cy.tripped, null);
  } finally { t.fx.cleanup(); }
});

test('runner: a key echoed by the model is scrubbed from the output', async () => {
  const t = rig();
  try {
    const r = await t.run(stubFetch([msg([text(`VERDICT: PASS${NL}the key was ${SENTINEL}`)])]));
    assert.equal(r.code, 0);
    assert.ok(!r.out.includes(SENTINEL));
    assert.match(r.out, /\[key removed\]/);
  } finally { t.fx.cleanup(); }
});

test('runner: --risk reaches the prompt header, the no-shell sentence and the ledger meta with the project tier; a bad risk is a usage error', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text(`VERDICT: PASS${NL}no findings`)])]);
    const r = await t.run(f, { extra: ['--risk', 'high'] });
    assert.equal(r.code, 0, r.out);
    const prompt = f.calls[0].body.messages[0].content[0].text;
    assert.match(prompt, /^TYPE: code-review\nWRITER: sonnet\/high\nROLE: reviewer\nRISK: high\n/);
    assert.match(prompt, /You have no shell, so you cannot start the app or any command, whatever the instruction above allows: if the change needs a check in the running app, list the checks you would have run\./);
    assert.match(t.ledger().entries.at(-1).meta, /^review HEAD~1\.\.HEAD risk=high project_tier=(push|risk|gates)( ok)?$/);
    const none = stubFetch([msg([text('VERDICT: PASS')])]);
    const n = await t.run(none);
    assert.doesNotMatch(none.calls[0].body.messages[0].content[0].text, /\nRISK: /, 'no --risk, no RISK header line');
    assert.doesNotMatch(t.ledger().entries.at(-1).meta, /risk=/);
    const bad = await t.run(stubFetch([msg([text('VERDICT: PASS')])]), { extra: ['--risk', 'extreme'] });
    assert.equal(bad.code, 2);
    assert.match(bad.out, /risk must be low, mid or high/);
  } finally { t.fx.cleanup(); }
});

test('runner: no key means exit 4; a usage error means exit 2; nothing is called', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    const noKey = await t.run(f, { key: '' });
    assert.equal(noKey.code, 4);
    assert.match(noKey.out, /^API review failed: environment variable AC_API_KEY is not set/);
    assert.equal(f.calls.length, 0);
    const lines = [];
    assert.equal(await reviewMain(['run'], { out: (s) => lines.push(s) }), 2);
  } finally { t.fx.cleanup(); }
});

test('probe: one tiny haiku call through the same path reports status, tokens and dollars, books it and clears the breaker', async () => {
  const t = rig();
  try {
    recordFailure('credit balance too low', { cfg: CFG });
    recordFailure('credit balance too low', { cfg: CFG });
    assert.ok(t.ledger().tripped);
    const f = stubFetch([msg([text('ok')], { input_tokens: 20, output_tokens: 4 })]);
    const lines = [];
    const code = await creditsMain(['probe'], { out: (s) => lines.push(s), env: { AC_API_KEY: SENTINEL }, fetchImpl: f, sleep: async () => {}, cfg: CFG });
    assert.equal(code, 0, lines.join('\n'));
    assert.match(lines[0], /^probe ok: HTTP 200 from the Messages API, claude-haiku-5-5, 20 tokens in, 4 out, cost \$0\.0000\d/);
    const b = f.calls[0].body;
    assert.equal(b.model, 'claude-haiku-5-5');
    assert.equal(b.tools, undefined);
    assert.equal(b.max_tokens, 512);
    assert.equal(f.calls[0].headers['x-api-key'], SENTINEL);
    assert.ok(!lines.join('\n').includes(SENTINEL));
    const cy = t.ledger();
    assert.equal(cy.tripped, null);
    assert.match(cy.entries.at(-1).meta, /probe/);
    const bad = [];
    assert.equal(await creditsMain(['probe'], { out: (s) => bad.push(s), env: { AC_API_KEY: SENTINEL }, fetchImpl: stubFetch([apiError(401, 'invalid x-api-key', 'authentication_error')]), sleep: async () => {}, cfg: CFG }), 1);
    assert.match(bad[0], /^API review unavailable: HTTP 401/);
  } finally { t.fx.cleanup(); }
});

test('the runner never starts Claude Code or reads ANTHROPIC_BASE_URL (the credits do not cover Claude Code)', () => {
  for (const f of ['scripts/lib/api-run.mjs', 'scripts/lib/api-tools.mjs', 'scripts/api-review.mjs']) {
    const code = readFileSync(join(PLUGIN_ROOT, f), 'utf8').split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
    assert.doesNotMatch(code, /ANTHROPIC_BASE_URL|'-p'|"-p"|CLAUDE_CODE|claude\.exe|'claude'/, f);
    if (f !== 'scripts/api-review.mjs') assert.doesNotMatch(code, /child_process|spawn|exec/, f);
  }
});

test('read-only tools: confined to the repository, line-numbered, no shell', () => {
  const t = rig();
  try {
    const tools = makeTools(t.repo);
    assert.match(tools.run('read_file', { path: 'a.txt', offset: 2, limit: 1 }), /^2\ttwo/);
    assert.throws(() => tools.run('read_file', { path: '../outside.txt' }), /outside the repository/);
    assert.throws(() => tools.run('read_file', { path: '.git/config' }), /not readable/);
    assert.throws(() => tools.run('read_file', { path: 'missing.txt' }), /no such path/);
    assert.throws(() => tools.run('bash', { command: 'ls' }), /unknown tool/);
    assert.equal(tools.run('grep', { pattern: 'nothing-like-this' }), 'no matches');
    assert.match(tools.run('grep', { pattern: 'ONE', ignore_case: true, glob: '*.txt' }), /^a\.txt:1:one/);
    assert.equal(tools.run('glob', { pattern: 'src/*.mjs' }), 'src/b.mjs');
  } finally { t.fx.cleanup(); }
});

test('buildPrompt: protocol header, verbatim brief, the instruction, the diff', () => {
  const p = buildPrompt({ brief: 'BRIEF TEXT\n\n', diffRef: 'a..b', writer: 'sonnet/high', stat: ' x | 1 +', diff: 'diff --git a/x b/x' });
  assert.match(p, /^TYPE: code-review\nWRITER: sonnet\/high\nROLE: reviewer\n\nBRIEF TEXT\n/);
  assert.ok(p.includes(REVIEW_INSTRUCTION), 'the runner prompt and the self-review clause share one instruction');
  assert.match(REVIEW_INSTRUCTION, /Start with a verdict line, `VERDICT: PASS` or `VERDICT: FIX`, then list each finding as blocker, should-fix or nit, with file:line and the reading that shows it/);
  // Reviews are a READ of the code (operator rule 2026-11-08): read, grep, trace; never build, run tests, launch or rerun.
  assert.match(REVIEW_INSTRUCTION, /^This review is a READ of the code, and it is adversarial: assume the change is wrong and hunt for what the writer missed\. Refute it by reading/);
  assert.match(REVIEW_INSTRUCTION, /do not fix or edit anything/);
  for (const part of ['ADR files (docs/adr/, docs/decisions/, ADR-*.md), the project CLAUDE.md and any conventions or contributing doc']) assert.ok(REVIEW_INSTRUCTION.includes(part), part);
  assert.match(REVIEW_INSTRUCTION, /established patterns in neighbouring code \(naming, error handling, file layout, how similar features are done\)/);
  assert.match(REVIEW_INSTRUCTION, /A deviation is a finding unless the change also updates or adds the ADR that justifies it; if the repo has no ADRs, say so and check against the patterns alone/);
  assert.match(REVIEW_INSTRUCTION, /deviations from the repo's ADRs and patterns/);
  assert.match(REVIEW_INSTRUCTION, /report to the main agent \(the lead or writer that asked for it\) of what it missed: defects, gaps against the acceptance criteria, callers and consumers left unhandled/);
  assert.match(REVIEW_INSTRUCTION, /callers and consumers \(grep and trace the call path\)/);
  assert.match(REVIEW_INSTRUCTION, /raw test and build output the writer put in the hand-off; say if that output is missing/);
  assert.match(REVIEW_INSTRUCTION, /You may run only the tests that cover the changed code .*only when they run with no compile or build step\. Never run the full suite, ci-local, e2e or CI \(read the batch's result in the hand-off\), never rerun the writer's whole check/);
  // Project tiers: a small change is read only; a high-risk or large one may start the project's own run command, never a separate build.
  for (const frag of [
    'a cell that says read only or by reading means you read and run nothing else, however large the change.',
    'Where the cell asks you to check the changed behaviour in the running app, or the brief has no tier clause and its RISK is high or the change is large or risky, you may start the project\'s own run or dev command, including the compile that command does itself, only to check the touched behaviour for real; run no separate full build, packaging or install, and if the check needs one, write "not checked for real" and why.',
    'With no tier clause, a small change is read only.',
  ]) assert.ok(REVIEW_INSTRUCTION.includes(frag), frag);
  assert.match(REVIEW_INSTRUCTION, /You may raise the writer's RISK, never lower it, and say so on the line after the verdict\./);
  assert.doesNotMatch(REVIEW_INSTRUCTION, /launch the app/);
  assert.match(REVIEW_INSTRUCTION, /a review takes minutes/);
  assert.doesNotMatch(REVIEW_INSTRUCTION, /Run the tests|affected-test selector|a repro|neutral/);
  assert.ok(p.includes('Diff range under review: a..b'));
  assert.ok(p.includes('diff --git a/x b/x'));
});

// --- ledger detail and the cycle summary -----------------------------------------------------

test('summary line: reviews spent of the review share, cycle day; the CLI prints it', async () => {
  const fx = makeFixture();
  try {
    rec(fx, 'review', 12.5, '2026-11-16T00:00:00Z');
    rec(fx, 'rater', 3, '2026-11-16T00:00:00Z');
    assert.equal(summaryLine({ now: T('2026-11-16T10:00:00Z'), cfg: CFG, path: ledgerIn(fx) }), 'API credits: reviews $12.50 of $100, cycle day 16');
    assert.equal(summaryLine({ now: T('2026-12-02T10:00:00Z'), cfg: CFG, path: ledgerIn(fx) }), 'API credits: reviews $0.00 of $100, cycle day 2');
    const lines = [];
    await creditsMain(['summary', '--now', '2026-11-16T10:00:00Z'], { out: (s) => lines.push(s), cfg: CFG });
    assert.match(lines[0], /^API credits: reviews \$\d+\.\d\d of \$100, cycle day 16$/);
  } finally { fx.cleanup(); }
});

test('the ledger keeps every run, not a rolling hundred', () => {
  const fx = makeFixture();
  try {
    for (let i = 0; i < 150; i++) record('review', 0.01, `r${i}`, { apiKeySource: 'ANTHROPIC_API_KEY', now: T('2026-11-16T00:00:00Z'), cfg: CFG, path: ledgerIn(fx), detail: { project: 'p', model: 'm', tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, turns: 1 } });
    const led = JSON.parse(readFileSync(ledgerIn(fx), 'utf8')).cycles['2026-11-01'];
    assert.equal(led.entries.length, 150);
    assert.equal(led.entries[0].project, 'p');
  } finally { fx.cleanup(); }
});

// --- self-review text ------------------------------------------------------------------

test('the self-review clause runs the governor before spawning a reviewer, and keeps the subagent route', () => {
  const rung = { model: 'sonnet', effort: 'high', agent: 'ac-sonnet-high' };
  const block = selfReviewBlock(rung);
  // 0.31.65 trim: the API-review procedure and the reviewer-brief list moved to docs/SELF-REVIEW.md, which the block links.
  const doc = readFileSync(join(PLUGIN_ROOT, 'docs', 'SELF-REVIEW.md'), 'utf8');
  assert.ok(block.includes('api-credits.mjs" decide review'));
  assert.ok(block.includes('doc "API review"'), 'the block points at the API procedure');
  assert.ok(doc.includes('api-review.mjs" run --brief-file'));
  assert.ok(doc.includes('--model <your reviewer model> [--effort <effort>]'), 'the runner is told the reviewer model and effort');
  assert.ok(doc.includes('--review-file'));
  assert.ok(doc.includes('no verdict line, no land'));
  assert.ok(doc.includes('run_in_background') && doc.includes('it logs itself at 8 minutes and goes on'), 'a review can outlive a foreground Bash call (10 minutes), so it runs in the background');
  assert.ok(!block.includes('15 minutes') && !block.includes('stops itself after') && !doc.includes('15 minutes') && !doc.includes('stops itself after'), 'no wall-clock stop is promised');
  assert.ok(doc.includes(REVIEW_INSTRUCTION), 'the reviewer brief carries the read-only instruction (docs/SELF-REVIEW.md, kept equal to REVIEW_INSTRUCTION)');
  assert.ok(block.includes('SELF-REVIEW.md') && doc.includes('Follow the Reviewer instruction in <plugin>/docs/SELF-REVIEW.md'), 'the doc tells the reviewer to read the instruction in the doc');
  assert.ok(!block.includes('can run the affected tests') && !doc.includes('can run the affected tests'));
  assert.ok(doc.includes('The API reviewer only reads (read-only tools, no shell: it cannot run even the targeted tests'));
  assert.ok(block.includes('0. Unit tests as you go; e2e once per batch and tree (doc "Batch rule"). Keep raw test output.'), 'step 0 points at the batch rule');
  assert.ok(doc.includes('## Batch rule') && doc.includes('once per tree') && doc.includes(BATCH_RULE.split('. ')[0]), 'the batch rule text lives in the doc');
  assert.ok(block.indexOf('0. Unit tests') < block.indexOf('1. Remove or flag'));
  // Project tiers: the risk step sits between the commit and the reviewer steps, and the API route is skipped when the cell checks for real.
  assert.ok(block.indexOf('1. Remove or flag') < block.indexOf('2. State `RISK') && block.indexOf('2. State `RISK') < block.indexOf('3. Reviewer cell'));
  assert.ok(block.includes('unless it checks the running app, run'), 'the API route is skipped when the reviewer checks the running app');
  assert.ok(doc.includes('--writer <your model/effort> --risk <your risk> --review-file'), 'the API runner is told the risk');
  assert.ok(doc.includes('ROLE: reviewer\nRISK: <your risk>\n```'), 'the writer\'s reviewer brief header has no API line (0.31.75)');
  assert.ok(!/^\s*API: no\s*$/m.test(block + doc), 'the header never carries API: no');
  assert.ok(doc.includes('`API: plan` only when `decide review` printed `plan`') && doc.includes('never `API: no`'), 'API: plan only after a plan decision; API: no is the retry marker');
  assert.ok(doc.includes('The reviewer you spawn does not carry `API: no`') && doc.includes('`API: plan` is the deliberate opt-out'), 'SELF-REVIEW.md says the same');
  assert.ok(doc.includes('the raw output of your own test and build runs'), 'the writer still runs the checks and hands over the output');
  assert.ok(block.includes('Keep raw test output') && doc.includes('raw output of your own test and build runs'), 'the reviewer brief gets the raw output');
  assert.ok(doc.includes('runs at most the tests that cover the changed code when they need no build (plus the project\'s own run command when your cell asks for a check in the running app): no separate builds, no full suite, no e2e, no CI, no commits, no pushes'));
  assert.ok(!doc.includes('Bash timeout of 600000 ms'));
  assert.ok(doc.includes("the lead's brief TEXT goes into the file, never only a path to it"));
  assert.ok(block.includes('spawn ONE foreground') && doc.includes('Spawn exactly one reviewer, in the foreground'));
  assert.ok(doc.includes('API review unavailable'));
  const agent = readFileSync(join(PLUGIN_ROOT, 'agents', 'ac-sonnet-high.md'), 'utf8');
  assert.ok(agent.includes('api-credits.mjs" decide review'), 'the generated rung body carries the clause');
});


// --- review fixes (0.31.46 fix round) ---------------------------------------------------------

const direct = (t, fetchImpl, extra = {}) => runApi({
  prompt: 'review this', model: 'sonnet', cwd: t.repo, cfg: CFG, env: { AC_API_KEY: SENTINEL }, fetchImpl, sleep: async () => {}, ...extra,
});

test('runner: each paid turn is booked as it completes, so a run killed mid-way still leaves its spend; the final entry does not double-count', async () => {
  const t = rig();
  try {
    let seenAfterTurn1 = null;
    const f = stubFetch((n) => {
      if (n === 1) return msg([toolUse('t1', 'glob', { pattern: '*' })], USAGE, 'tool_use');
      if (n === 2) { seenAfterTurn1 = t.ledger(); return msg([text(`VERDICT: PASS${NL}ok`)]); }
      throw new Error('unexpected');
    });
    const r = await t.run(f);
    assert.equal(r.code, 0, r.out);
    assert.ok(seenAfterTurn1 && Math.abs(seenAfterTurn1.spent.review - sonnetUsd(USAGE)) < 1e-9, 'turn 1 was in the ledger before turn 2 was requested');
    assert.equal(seenAfterTurn1.n.review, undefined, 'no run entry yet');
    const cy = t.ledger();
    assert.ok(Math.abs(cy.spent.review - 2 * sonnetUsd(USAGE)) < 1e-9, 'two turns, booked once each');
    assert.equal(cy.n.review, 1);
    assert.ok(Math.abs(cy.entries[0].usd - 2 * sonnetUsd(USAGE)) < 1e-9);
  } finally { t.fx.cleanup(); }
});

test('runner: no wall-clock deadline: a review past 8 minutes is logged to long-runs and goes on to a verdict', async () => {
  const t = rig();
  try {
    let tNow = 1000;
    const rows = [];
    const f = stubFetch((n) => {
      tNow += 9 * 60 * 1000; // each response takes 9 minutes of the injected clock
      return n === 1 ? msg([toolUse('t1', 'glob', { pattern: '*' })], USAGE, 'tool_use') : msg([text(`VERDICT: PASS${NL}fine`)]);
    });
    const r = await direct(t, f, { clock: () => tNow, logRow: (row) => rows.push(row), requireVerdict: true });
    assert.equal(r.ok, true, r.reason);
    assert.equal(f.calls.length, 2, 'the review was not stopped at the old 8-minute deadline');
    assert.equal(rows.length, 1, 'one long-runs row');
    assert.equal(rows[0].agentType, 'api-review');
    assert.equal(rows[0].steps, 1);
    assert.ok(rows[0].durationMin >= 8, String(rows[0].durationMin));
    assert.deepEqual(Object.keys(rows[0]).sort(), ['agentId', 'agentType', 'costUsd', 'description', 'durationMin', 'reason', 'sessionId', 'slowMin', 'softUsd', 'startedAt', 'steps', 'transcriptPath', 'ts']);
    assert.equal(rows[0].reason, 'slow'); assert.equal(rows[0].slowMin, 8); assert.equal(rows[0].softUsd, 1);
    assert.ok(r.notes.some((n) => /ran past 8 minutes/.test(n) && /not stopped/.test(n)));
    assert.match(t.ledger().entries[0].notes[0], /ran past 8 minutes/, 'visible in the ledger');
    assert.equal(SLOW_REVIEW_MS, 8 * 60 * 1000);
  } finally { t.fx.cleanup(); }
});

test('runner: the slow row really lands in state/long-runs.jsonl (the schema the scout reads)', async () => {
  const t = rig();
  try {
    let tNow = 1000;
    const f = stubFetch(() => { tNow += 9 * 60 * 1000; return msg([text(`VERDICT: PASS${NL}fine`)]); });
    const r = await direct(t, f, { clock: () => tNow, meta: 'review a..b' });
    assert.equal(r.ok, true, r.reason);
    const p = join(t.fx.stateDir, 'state', 'long-runs.jsonl');
    assert.ok(existsSync(p), p);
    const row = JSON.parse(readFileSync(p, 'utf8').trim().split('\n')[0]);
    assert.equal(row.agentType, 'api-review');
    assert.equal(row.description, 'review a..b');
    assert.ok(Number.isFinite(row.steps) && Number.isFinite(Date.parse(row.ts)));
  } finally { t.fx.cleanup(); }
});

test('runner: only a hung run is stopped: no response for 10 minutes books what was paid and falls back', async () => {
  const t = rig();
  try {
    let tNow = 1000;
    let n = 0;
    const f = async (url, init) => { // turn 1 answers; turn 2 never answers (the clock jumps 11 minutes, then the call fails)
      n += 1;
      if (n === 1) return { status: 200, text: async () => JSON.stringify(msg([toolUse('t1', 'glob', { pattern: '*' })], USAGE, 'tool_use').body) };
      tNow += 11 * 60 * 1000;
      throw new Error('This operation was aborted');
    };
    const r = await direct(t, f, { clock: () => tNow, logRow: () => {} });
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, false, 'exit 4: the writer falls back to the subagent reviewer');
    assert.match(r.reason, /no response for 10 minutes after 1 turn/);
    assert.equal(HUNG_MS, 10 * 60 * 1000);
    const cy = t.ledger();
    assert.ok(Math.abs(cy.spent.review - sonnetUsd(USAGE)) < 1e-9);
    assert.match(cy.entries[0].error, /no response for 10 minutes/);
    // A slow but responding review (9 minutes per turn, no 10-minute silence) is not hung.
    let t2 = 0;
    const g = stubFetch((k) => { t2 += 9 * 60 * 1000; return k < 4 ? msg([toolUse(`t${k}`, 'glob', { pattern: '*' })], USAGE, 'tool_use') : msg([text(`VERDICT: PASS${NL}ok`)]); });
    const ok = await direct(t, g, { clock: () => t2, logRow: () => {}, requireVerdict: true });
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(g.calls.length, 4);
  } finally { t.fx.cleanup(); }
});

// 0.36.18: a refusal is a failure that names the refusal, whatever came with it and whether a verdict is required; no other model is tried.
test('runner: a refusal stop is a failure that names the refusal, with or without text, verdict required or not, and no second model is called', async () => {
  for (const requireVerdict of [true, false]) {
    for (const body of [[], [text('I will not review this.')], [text(`VERDICT: PASS${NL}fine`)]]) {
      const t = rig();
      try {
        const f = stubFetch(() => ({ status: 200, body: { ...msg(body, USAGE, 'refusal').body, stop_details: { type: 'refusal', category: 'cyber', explanation: null } } }));
        const r = await direct(t, f, { requireVerdict });
        const tag = `requireVerdict ${requireVerdict}, ${body.length} blocks`;
        assert.equal(r.ok, false, tag);
        assert.equal(r.unavailable, false, tag);
        assert.match(r.reason, /the model refused to review \(stop_reason refusal, cyber\)/, tag);
        assert.doesNotMatch(r.reason, /cut off|no VERDICT|no text/, tag);
        assert.equal(f.calls.length, 1, `${tag}: one request, no fallback model`);
        assert.match(t.ledger().entries[0].error, /the model refused to review/, tag);
        assert.ok(Math.abs(t.ledger().spent.review - sonnetUsd(USAGE)) < 1e-9, 'the spend is still booked');
      } finally { t.fx.cleanup(); }
    }
  }
  const t = rig();
  try { // no stop_details at all
    const r = await direct(t, stubFetch([msg([text('no')], USAGE, 'refusal')]));
    assert.match(r.reason, /the model refused to review \(stop_reason refusal\)/);
  } finally { t.fx.cleanup(); }
});

test('runner: a request cut by our own timeout says it timed out, after how long and on which attempt; the record carries the same words', async () => {
  const t = rig();
  try {
    const f = (url, init) => new Promise((_, reject) => { // never answers; rejects when our own timeout fires
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
    const r = await direct(t, f, { requestTimeoutMs: 30 });
    assert.equal(r.ok, false);
    assert.equal(r.unavailable, false);
    assert.match(r.reason, /^timed out: no reply within 30 ms on attempt 3 of 3 \(turn 1\); our own timeout, not a server error/);
    assert.doesNotMatch(r.reason, /HTTP/);
    assert.equal(t.ledger().entries[0].error, r.reason, 'the saved record says the same');
    assert.equal(reasonCode(r.reason), 'timeout');
    const one = await direct(t, f, { requestTimeoutMs: 20, retries: 0 });
    assert.match(one.reason, /no reply within 20 ms on attempt 1 of 1/);
    // an attempt that fails any other way is not called a timeout
    const dead = await direct(t, async () => { throw new Error('socket hang up'); }, { retries: 0 });
    assert.doesNotMatch(dead.reason, /timed out/);
  } finally { t.fx.cleanup(); }
});

test('runner: a reply without the verdict is kept beside the ledger, redacted, size-limited, and the failure names the file', async () => {
  const t = rig();
  try {
    const big = `looks fine, key ${SENTINEL} and sk-ant-api03-OTHERSHAPE12345 ${'x'.repeat(40000)}`;
    const r = await direct(t, stubFetch([msg([text(big)])]), { requireVerdict: true, reviewId: 'rev-fetch-1' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /no VERDICT line/);
    const m = /reply kept in (\S+\.txt)/.exec(r.reason);
    assert.ok(m, r.reason);
    assert.equal(m[1], r.replyFile);
    assert.ok(m[1].startsWith(join(t.fx.stateDir, 'state', 'api-failed-replies').replace(/\\/g, '/')), m[1]);
    const body = readFileSync(m[1], 'utf8');
    assert.ok(!body.includes(SENTINEL) && !body.includes('OTHERSHAPE'), 'key and key-shaped text are redacted');
    assert.match(body, /looks fine, key \[key removed\]/);
    assert.match(body, /\[reply cut at 32768 characters\]/);
    assert.ok(body.length < 32768 + 600, `size-limited: ${body.length}`);
    assert.match(t.ledger().entries[0].error, /reply file rev-fetch-1-\d+\.txt/, 'the record names the file');
    const cut = await direct(t, stubFetch([msg([text('VERDICT: PASS')], USAGE, 'max_tokens')]), { requireVerdict: true, reviewId: 'rev-fetch-2' });
    assert.match(cut.reason, /cut off.*reply kept in \S+rev-fetch-2-\d+\.txt/);
    // a verdict-less reply is not an error when none is required, and an empty reply keeps nothing
    assert.equal((await direct(t, stubFetch([msg([text('looks fine')])]), { requireVerdict: false })).ok, true);
    const none = await direct(t, stubFetch([msg([])]), { requireVerdict: true });
    assert.doesNotMatch(none.reason, /reply kept/);
  } finally { t.fx.cleanup(); }
});

test('api-review: a refusal lands in the exit row with its own reason code and the failure line names it (0.36.18)', async () => {
  const t = rig();
  try {
    const refused = await t.run(stubFetch([{ status: 200, body: { ...msg([text('no')], USAGE, 'refusal').body, stop_details: { type: 'refusal', category: 'cyber', explanation: null } } }]));
    assert.equal(refused.code, 4);
    assert.match(refused.out, /API review failed: the model refused to review/);
    const rows = verdictRows();
    assert.equal(rows[0].reason, 'refusal');
    assert.match(rows[0].detail, /the model refused to review/);
    assert.equal(reasonCode('timed out: no reply within 90 s on attempt 2 of 3 (turn 1); our own timeout'), 'timeout');
    assert.equal(reasonCode('timed out: no response for 10 minutes after 1 turn(s); falling back to the plan'), 'hung');
  } finally { t.fx.cleanup(); }
});

test('runner: a soft note at $1.00 (ledger and result), a long-runs row for the scout, and the run goes on and the run goes on; the backstop is api_review_hard_usd, 0 disables it', async () => {
  const t = rig();
  try {
    const big = { input_tokens: 400000, output_tokens: 10 }; // about $0.80 a turn on Sonnet
    const script = (k) => (k < 4 ? msg([toolUse(`t${k}`, 'glob', { pattern: '*' })], big, 'tool_use') : msg([text(`VERDICT: PASS${NL}ok`)], big));
    const f = stubFetch(script);
    const r = await direct(t, f, { requireVerdict: true, maxUsd: 0 }); // backstop off: 4 turns, about $3.20
    assert.equal(r.ok, true, r.reason);
    assert.equal(f.calls.length, 4, 'nothing stopped it');
    assert.ok(r.usd > SOFT_USD);
    assert.equal(r.notes.filter((n) => /soft spend limit/.test(n)).length, 1, 'one note, not one per turn');
    assert.match(t.ledger().entries[0].notes.join(' '), /passed the \$1\.00 soft spend limit; not stopped/);
    assert.ok(!f.calls.some((c) => c.body.tool_choice), 'no forced final turn with the backstop off');
    const lr = join(t.fx.stateDir, 'state', 'long-runs.jsonl');
    const rows = readFileSync(lr, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1, 'one row for the spend limit, not one per turn');
    assert.equal(rows[0].agentType, 'api-review');
    assert.match(rows[0].description, /soft spend limit; not stopped: \$1\.\d\d after 2 turn/);
    assert.ok(Number.isFinite(rows[0].steps));
    // With the default $2.00 backstop the run is also left alone until 80% of it ($1.60).
    const mid = { input_tokens: 40000, output_tokens: 10 }; // about $0.08 a turn
    const g = stubFetch((k) => (k < 3 ? msg([toolUse(`m${k}`, 'glob', { pattern: '*' })], mid, 'tool_use') : msg([text(`VERDICT: PASS${NL}ok`)], mid)));
    const r2 = await direct(t, g, { requireVerdict: true });
    assert.equal(r2.ok, true, r2.reason);
    assert.ok(!g.calls.some((c) => c.body.tool_choice), 'under 80% of the backstop: no forced final turn');
    assert.equal(DEFAULT_HARD_USD, 2);
    assert.equal(SOFT_USD, 1);
  } finally { t.fx.cleanup(); }
});

test('hardUsdFrom: the option value, 0 disables, junk and negatives take the default', () => {
  assert.equal(hardUsdFrom(''), 2);
  assert.equal(hardUsdFrom(undefined), 2);
  assert.equal(hardUsdFrom('3'), 3);
  assert.equal(hardUsdFrom(0), 0);
  assert.equal(hardUsdFrom('0'), 0);
  assert.equal(hardUsdFrom(-1), 2);
  assert.equal(hardUsdFrom('abc'), 2);
});

test('runner effort: the routed effort rides in output_config.effort on every request; none, none sent', async () => {
  const t = rig();
  try {
    const f = stubFetch((k) => (k === 1 ? msg([toolUse('t1', 'glob', { pattern: '*' })], USAGE, 'tool_use') : msg([text(`VERDICT: PASS${NL}ok`)])));
    const r = await direct(t, f, { effort: 'high' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(f.calls.length, 2);
    for (const c of f.calls) assert.deepEqual(c.body.output_config, { effort: 'high' });
    const g = stubFetch([msg([text(`VERDICT: PASS${NL}ok`)])]);
    await direct(t, g, {});
    assert.equal('output_config' in g.calls[0].body, false, 'no effort asked, none sent');
    const h = stubFetch([msg([text(`VERDICT: PASS${NL}ok`)])]);
    await t.run(h, { extra: [] }); // the CLI path: --effort xhigh reaches the request
    assert.deepEqual(h.calls[0].body.output_config, { effort: 'xhigh' });
  } finally { t.fx.cleanup(); }
});

test('runner: a brief file that holds only a path is exit 4 before any call; a long brief is cut and says so', async () => {
  const t = rig();
  try {
    writeFileSync(t.brief, "TYPE: bounded-feature\nThe lead's brief: C:/Users/me/.claude/tasks/x/brief.md\n");
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    const r = await t.run(f);
    assert.equal(r.code, 4);
    assert.match(r.out, /^API review failed: the brief file holds a file path or no text/);
    assert.equal(f.calls.length, 0);
    writeFileSync(t.brief, 'TYPE: bounded-feature\n');
    assert.equal((await t.run(f)).code, 4, 'no brief text at all');
    const long = buildPrompt({ brief: 'x'.repeat(70000), diffRef: 'a..b', writer: 'w' });
    assert.ok(long.includes('[brief cut at 60000 characters]'));
    assert.ok(!buildPrompt({ brief: 'short brief', diffRef: 'a..b' }).includes('[brief cut'));
  } finally { t.fx.cleanup(); }
});

test('runner: requireVerdict makes a verdict-less or cut-off answer a failure, booked once; the plain runner (probe) still passes any text', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text('Let me check the files first.')])]);
    const r = await t.run(f);
    assert.equal(r.code, 4);
    assert.match(r.out, /^API review failed: the review has no VERDICT line/);
    const cy = t.ledger();
    assert.ok(Math.abs(cy.spent.review - sonnetUsd(USAGE)) < 1e-9, 'paid, and booked once');
    assert.equal(cy.fails, 0);
    const g = stubFetch([msg([text(`VERDICT: FIX${NL}blocker: half a`)], USAGE, 'max_tokens')]);
    const cut = await t.run(g);
    assert.equal(cut.code, 4);
    assert.match(cut.out, /cut off \(stop_reason max_tokens\)/);
    const ok = await t.run(stubFetch([msg([text(`**VERDICT: PASS**${NL}fine`)])]));
    assert.equal(ok.code, 0, 'a bold verdict line counts');
    const plain = await direct(t, stubFetch([msg([text('ok')])]), { tools: false });
    assert.equal(plain.ok, true);
  } finally { t.fx.cleanup(); }
});

const verdictRows = () => {
  const p = join(telemetryDir(), 'review-verdicts.jsonl');
  return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test('S2: a cwd whose HEAD is not the range head reviews from a temporary detached worktree, removed afterwards', async () => {
  const t = rig();
  try {
    assert.equal(headMismatch(t.repo, 'HEAD~1..HEAD'), null, 'cwd at the range head: fine');
    assert.match(headMismatch(t.repo, 'HEAD~1..HEAD~1'), /working directory is at [0-9a-f]{9}, not the range head [0-9a-f]{9}/);
    assert.match(headMismatch(t.repo, 'nope..no-such-ref'), /cannot resolve the range head/);
    const listed = () => spawnSyncHidden('git', ['worktree', 'list', '--porcelain'], { cwd: t.repo, encoding: 'utf8' }).stdout;
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    const r = await t.run(f, { extra: ['--diff-ref', 'HEAD~1..HEAD~1'] });
    assert.equal(r.code, 0, r.out);
    assert.equal(f.calls.length, 1, 'the review ran');
    assert.equal(listed().split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1, 'the temporary worktree is gone');
    const rows = verdictRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ok, true);
  } finally { t.fx.cleanup(); }
});

test('S2b: a range head that cannot be resolved is refused before any API call; the reason is recorded and reaches the lead', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    const r = await t.run(f, { extra: ['--diff-ref', 'nope..no-such-ref'] });
    assert.equal(r.code, 4);
    assert.match(r.out, /^API review failed: cannot resolve the range head/);
    assert.equal(f.calls.length, 0, 'no call, nothing paid');
    const rows = verdictRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'api-review'); assert.equal(rows[0].ok, false);
    assert.match(rows[0].detail, /cannot resolve the range head/);
    assert.equal(rows[0].brief_hash, briefHash(readFileSync(t.brief, 'utf8')), 'the guard repeat check keys on this');
    const p = runnerPrompt({ briefFile: 'b', reviewFile: 'r', range: 'a..b', cwd: 'c' });
    assert.match(p, /API review failed \(<reason>\); spawn the review again/);
  } finally { t.fx.cleanup(); }
});

// The temporary review trees (ac-review-*) in the OS temp dir whose a.txt holds `marker`: ours, whatever else runs in parallel.
function tempTreesWith(marker) {
  const found = [];
  try {
    for (const e of readdirSync(tmpdir())) {
      if (!e.startsWith('ac-review-')) continue;
      try { if (readFileSync(join(tmpdir(), e, 'wt', 'a.txt'), 'utf8').replace(/\r\n/g, '\n') === marker) found.push(join(tmpdir(), e)); } catch { /* not ours */ }
    }
  } catch { /* none */ }
  return found;
}

test('S2c: the review tools read the temporary tree at the range head (a non-empty range), the prompt says so, and the tree is gone after a pass and after a failing run', async () => {
  const t = rig();
  try {
    const g = (...a) => assert.equal(spawnSyncHidden('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: t.repo, encoding: 'utf8' }).status, 0);
    writeFileSync(join(t.repo, 'a.txt'), 'one\ntwo\nthree\n');
    g('add', '-A'); g('commit', '-q', '--no-verify', '-m', 'third'); // the cwd is at "three"; the range head is the commit before: "one\ntwo"
    const seen = { dirs: [], toolText: '' };
    const script = (k, body) => {
      if (k === 1) { seen.dirs = tempTreesWith('one\ntwo\n'); return msg([toolUse('t1', 'read_file', { path: 'a.txt' })], USAGE, 'tool_use'); }
      seen.toolText = JSON.stringify(body.messages);
      return msg([text(`VERDICT: PASS${NL}ok`)]);
    };
    const f = stubFetch(script);
    const r = await t.run(f, { extra: ['--diff-ref', 'HEAD~2..HEAD~1'] });
    assert.equal(r.code, 0, r.out);
    assert.equal(seen.dirs.length, 1, 'the review ran in a temporary tree at the range head');
    assert.match(seen.toolText, /two/);
    assert.doesNotMatch(seen.toolText, /three/, 'the tool read the range head, not the cwd');
    assert.match(f.calls[0].raw, /temporary checkout of the range head/);
    assert.equal(existsSync(seen.dirs[0]), false, 'the temporary directory is gone');
    assert.match(verdictRows().pop().reason, /temporary checkout at the range head/);
    // a failing run (no verdict) cleans up too
    let dirs2 = [];
    const bad = stubFetch((k) => { dirs2 = tempTreesWith('one\ntwo\n'); return msg([text('no verdict here')]); });
    const r2 = await t.run(bad, { extra: ['--diff-ref', 'HEAD~2..HEAD~1'] });
    assert.equal(r2.code, 4);
    assert.equal(dirs2.length, 1);
    assert.equal(existsSync(dirs2[0]), false, 'cleaned up after a failing run');
    const listed = spawnSyncHidden('git', ['worktree', 'list', '--porcelain'], { cwd: t.repo, encoding: 'utf8' }).stdout;
    assert.equal(listed.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1);
    // a single ref is refused (its temporary tree would show an empty diff), with a recorded reason
    const one = await t.run(stubFetch([msg([text('VERDICT: PASS')])]), { extra: ['--diff-ref', 'HEAD~1'] });
    assert.equal(one.code, 4);
    assert.match(one.out, /one ref, not a range/);
    assert.match(verdictRows().pop().detail, /one ref, not a range/);
    // a git error is kept (first line, credentials removed) and the half-made directory is removed
    const { gitErrorLine } = await import('../scripts/api-review.mjs');
    assert.equal(gitErrorLine({ stderr: 'fatal: bad https://user:pw@host/x\nsecond' }), 'fatal: bad https://[redacted]@host/x');
    // a path-only brief records its reason
    writeFileSync(t.brief, 'TYPE: bounded-feature\nThe lead\'s brief: C:/Users/me/.claude/tasks/x/brief.md\n');
    const po = await t.run(stubFetch([msg([text('VERDICT: PASS')])]));
    assert.equal(po.code, 4);
    assert.match(verdictRows().pop().detail, /file path or no text/);
    // the relay text the runner prompt gives the spawn guard's runner: the reason goes back to the lead
    const p = runnerPrompt({ briefFile: 'b', reviewFile: 'r', range: 'a..b', cwd: 'c' });
    assert.match(p, /with <reason> the reason printed after `API review failed: ` or `API review unavailable: ` \(without the review id\)/);
    assert.match(p, /spawn the review again with the line `API: no` added to the brief/);
  } finally { t.fx.cleanup(); }
});

test('S4: a routed review that ends with a verdict writes the verdict row the quality readers fold on', async () => {
  const t = rig();
  try {
    const r = await t.run(stubFetch([msg([text(`VERDICT: FIX${NL}should-fix: a.txt:2 missing check`)])]), { extra: ['--session-id', 'sess-zz', '--tool-use-id', 'toolu_zz9', '--branch', 'fix/zz-demo', '--risk', 'mid'] });
    assert.equal(r.code, 0);
    const rows = verdictRows();
    assert.equal(rows.length, 1);
    const v = rows[0];
    assert.equal(v.ok, true); assert.equal(v.source, 'api-review');
    assert.equal(v.session_id, 'sess-zz'); assert.equal(v.review_of_tool_use_id, 'toolu_zz9');
    assert.equal(v.review_verdict, 'FIX'); assert.equal(v.reviewed_branch, 'fix/zz-demo'); assert.equal(v.reviewed_model, 'sonnet'); assert.equal(v.reviewed_effort, 'high');
    assert.equal(v.declared_type, 'code-review'); assert.equal(v.declared_risk, 'mid');
    // a failed run carries no verdict fields, and is left out of the share
    const bad = await t.run(stubFetch([msg([text('no verdict here')])]), { extra: ['--session-id', 'sess-zz', '--tool-use-id', 'toolu_zz10'] });
    assert.equal(bad.code, 4);
    const after = verdictRows();
    assert.equal(after.length, 2); assert.equal(after[1].ok, false); assert.equal(after[1].review_verdict, undefined);
    const lines = reviewShareLines({ file: join(telemetryDir(), 'review-verdicts.jsonl') });
    assert.match(lines[0], /^review share today: 1 of 1 /, 'the failed run is not counted; the retry subagent row would be');
  } finally { t.fx.cleanup(); }
});

test('runner: max_tokens defaults to 64000 and can be set; redirects are refused; bad numbers are exit 2', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    await t.run(f);
    assert.equal(f.calls[0].body.max_tokens, 64000);
    assert.equal(f.calls[0].redirect, 'error', 'the key header never follows a redirect');
    const g = stubFetch([msg([text('VERDICT: PASS')])]);
    await t.run(g, { extra: ['--max-tokens', '4000'] });
    assert.equal(g.calls[0].body.max_tokens, 4000);
    for (const bad of ['--max-turns', '--max-usd', '--max-tokens']) {
      const h = stubFetch([msg([text('VERDICT: PASS')])]);
      const r = await t.run(h, { extra: [bad, 'abc'] });
      assert.equal(r.code, 2, bad);
      assert.equal(h.calls.length, 0);
    }
    {
      const h = stubFetch([msg([text('VERDICT: PASS')])]);
      const r = await t.run(h, { extra: ['--max-usd', '-1'] });
      assert.equal(r.code, 2, 'a negative --max-usd');
      assert.equal(h.calls.length, 0);
      const z = await t.run(stubFetch([msg([text('VERDICT: PASS')])]), { extra: ['--max-usd', '0'] });
      assert.equal(z.code, 0, '--max-usd 0 turns the hard stop off');
    }
  } finally { t.fx.cleanup(); }
});

test('runner: a ledger write failure is reported on stderr and in the label, not swallowed', async () => {
  const t = rig();
  try {
    const p = join(t.fx.stateDir, 'state', 'api-credits.json');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '{ not json');
    const r = await t.run(stubFetch([msg([text('VERDICT: PASS')])]));
    assert.equal(r.code, 0, r.out);
    assert.match(r.err, /^ledger write failed; \$[0-9.]+ not recorded/);
    assert.match(r.out, /ledger write failed; \$[0-9.]+ not recorded/);
    assert.ok(!r.err.includes(SENTINEL) && !r.out.includes(SENTINEL));
  } finally { t.fx.cleanup(); }
});

test('runner: a failed run that cost nothing still leaves a ledger entry with its error', async () => {
  const t = rig();
  try {
    const r = await t.run(stubFetch([apiError(401, 'invalid x-api-key', 'authentication_error')]));
    assert.equal(r.code, 3);
    const cy = t.ledger();
    assert.equal(cy.entries.length, 1);
    assert.equal(cy.entries[0].usd, 0);
    assert.match(cy.entries[0].error, /^HTTP 401/);
    assert.equal(cy.fails, 1);
  } finally { t.fx.cleanup(); }
});

test('runner: a bws lookup failure is a config failure: it counts toward the breaker, and decide then answers plan', async () => {
  const t = rig();
  const was = process.env.AGENT_COMPANION_BWS_BIN;
  process.env.AGENT_COMPANION_BWS_BIN = join(t.fx.dir, 'no-such-bws-binary');
  try {
    const cfg = { ...CFG, keySource: 'bws:my-secret' };
    const env = { BWS_ACCESS_TOKEN: 'tok' };
    const f = stubFetch([msg([text('VERDICT: PASS')])]);
    for (let i = 0; i < 2; i++) {
      const r = await runApi({ prompt: 'x', model: 'sonnet', cwd: t.repo, cfg, env, fetchImpl: f, sleep: async () => {} });
      assert.equal(r.ok, false);
      assert.equal(r.unavailable, true, 'exit 3 class');
      assert.match(r.reason, /bws failed to return the secret/);
    }
    assert.equal(f.calls.length, 0);
    assert.equal(t.ledger().fails, 2);
    assert.match(decide('review', { cfg, env, path: join(t.fx.stateDir, 'state', 'api-credits.json') }).reason, /failed 2 times in a row/);
  } finally {
    if (was === undefined) delete process.env.AGENT_COMPANION_BWS_BIN; else process.env.AGENT_COMPANION_BWS_BIN = was;
    t.fx.cleanup();
  }
});

test('read-only tools: the deny list holds against case, trailing dots, streams and 8.3 names; UNC, device and drive paths are refused before the filesystem', () => {
  const t = rig();
  try {
    mkdirSync(join(t.repo, '.git'), { recursive: true });
    writeFileSync(join(t.repo, '.git', 'config'), 'url = https://u:tok@example.com/r.git');
    writeFileSync(join(t.repo, '.env'), 'SECRET=1');
    const tools = makeTools(t.repo);
    for (const p of ['.GIT/config', '.Git\\config', '.git./config', '.git /config', '.git::$INDEX_ALLOCATION/config', 'GIT~1/config', '.ENV', '.Env', '.env.', '.env::$DATA', 'ENV~1', 'src/../.GIT/config']) {
      assert.throws(() => tools.run('read_file', { path: p }), /not readable|no such path/, p);
    }
    assert.throws(() => tools.run('grep', { pattern: 'tok', path: '.GIT' }), /not readable/);
    assert.ok(!tools.run('grep', { pattern: 'tok|SECRET' }).includes('tok@'), 'the walk skips them');
    const t0 = Date.now();
    for (const p of ['\\\\192.0.2.1\\share\\x.txt', '//192.0.2.1/share/x.txt', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\pipe\\x', 'C:a.txt', 'C:\\Windows\\win.ini', '/etc/passwd']) {
      assert.throws(() => tools.run('read_file', { path: p }), /outside the repository/, p);
    }
    assert.ok(Date.now() - t0 < 2000, 'no network lookup was started');
    assert.throws(() => tools.run('grep', { pattern: '^(a+)+$' }), /nested quantifiers/);
    assert.match(tools.run('grep', { pattern: '^(?:one)+$' }), /a\.txt:1:one/);
    if (process.platform === 'win32') assert.throws(() => tools.run('read_file', { path: 'NUL' }), /not readable/);
  } finally { t.fx.cleanup(); }
});

test('readProjectRules / fetchSystem: the project CLAUDE.md files are inlined under a stated cap; none means the base prompt unchanged', () => {
  const fx = makeFixture();
  try {
    assert.equal(RULES_CAP, 20000);
    const none = join(fx.dir, 'norules');
    mkdirSync(none, { recursive: true });
    assert.equal(readProjectRules(none), '', 'no CLAUDE.md: nothing inlined');
    assert.equal(fetchSystem('BASE', ''), 'BASE');
    const p = join(fx.dir, 'proj');
    mkdirSync(join(p, '.claude'), { recursive: true });
    writeFileSync(join(p, 'CLAUDE.md'), '# Root rules\nUse tabs.\n');
    writeFileSync(join(p, '.claude', 'CLAUDE.md'), 'Second file rule.\n');
    const r = readProjectRules(p);
    assert.match(r, /<project-rules file="claude\.md">\n# Root rules\nUse tabs\.\n<\/project-rules>/);
    assert.match(r, /<project-rules file=".claude\/claude\.md">\nSecond file rule\./);
    const sys = fetchSystem('BASE', r);
    assert.ok(sys.startsWith('BASE\n\n'));
    assert.match(sys, /do no knowledge check/);
    assert.match(sys, /Use tabs\./);
    // the cap: the first file is cut with a stated count, the second is named as left out
    const cut = readProjectRules(p, 10);
    assert.match(cut, /\[cut: \d+ more characters not shown, the 10-character cap on project rules\]/);
    assert.match(cut, /\.claude\/claude\.md left out: the 10-character cap/);
    assert.ok(cut.includes('# Root rul') && !cut.includes('Use tabs'));
  } finally { fx.cleanup(); }
});

// --- 0.31.48: limits from the measured range, fallbacks recorded, real-review count ----------------------------

const withOpts = async (opts, fn) => {
  const keys = Object.keys(opts).map((k) => `CLAUDE_PLUGIN_OPTION_${k.toUpperCase()}`);
  const saved = keys.map((k) => process.env[k]);
  Object.entries(opts).forEach(([k, v]) => { process.env[`CLAUDE_PLUGIN_OPTION_${k.toUpperCase()}`] = String(v); });
  try { return await fn(); } finally { keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); }
};
const ledgerEntriesAt = (path) => Object.values(JSON.parse(readFileSync(path, 'utf8')).cycles).flatMap((c) => c.entries);

test('limits: soft note $1.00 and hard stop $2.00 by default; the options override; the plugin.json defaults agree', () => {
  assert.equal(SOFT_USD, 1);
  assert.equal(DEFAULT_HARD_USD, 2);
  assert.equal(softUsdFrom(''), 1);
  assert.equal(softUsdFrom(undefined), 1);
  assert.equal(softUsdFrom('0.4'), 0.4);
  assert.equal(softUsdFrom(0), 1, '0 is not a soft limit; the default stands');
  assert.equal(softUsdFrom(-2), 1);
  assert.equal(softUsdFrom('abc'), 1);
  assert.deepEqual(reviewLimits({}), { softUsd: 1, maxUsd: 2, clamped: null });
  assert.deepEqual(reviewLimits({ softRaw: '0.5', hardRaw: '3' }), { softUsd: 0.5, maxUsd: 3, clamped: null });
  assert.equal(reviewLimits({ hardRaw: '0' }).maxUsd, 0, '0 still disables the hard stop');
  assert.equal(reviewLimits({ softRaw: '5', hardRaw: '0' }).softUsd, 5, 'no hard stop: nothing to clamp against');
  assert.equal(reviewLimits({ softRaw: '0.5', hardRaw: '3', maxUsdFlag: '0.8' }).maxUsd, 0.8, '--max-usd wins over the hard option');
  const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  const opts = manifest.userConfig || manifest.options;
  assert.equal(opts.api_review_soft_usd.default, SOFT_USD);
  assert.equal(opts.api_review_hard_usd.default, DEFAULT_HARD_USD);
});

test('reviewLimitsLine: the active soft limit and hard stop, each with its source (option, default or off)', () => {
  assert.equal(reviewLimitsLine({}), 'review limits: soft limit $1.00 (default, a note only); hard stop $2.00 (default; --max-usd sets it per review)');
  assert.equal(reviewLimitsLine({ softRaw: '0.5', hardRaw: '3' }), 'review limits: soft limit $0.50 (option api_review_soft_usd, a note only); hard stop $3.00 (option api_review_hard_usd; --max-usd sets it per review)');
  assert.match(reviewLimitsLine({ hardRaw: '0' }), /hard stop off \(option api_review_hard_usd = 0\)$/);
  assert.match(reviewLimitsLine({ softRaw: '5', hardRaw: '2' }), /soft limit \$1\.00 \(option api_review_soft_usd, lowered to half the hard stop, a note only\)/, 'the clamp reviewLimits applies is the one shown');
  assert.match(reviewLimitsLine({ softRaw: 'abc', hardRaw: 'x' }), /soft limit \$1\.00 \(default.*hard stop \$2\.00 \(default/, 'unusable option values fall back to the defaults, and say so');
});

test('limits: a soft note not below the hard stop is clamped to half of it, once, on stderr', async () => {
  assert.deepEqual(reviewLimits({ softRaw: '3', hardRaw: '2' }), { softUsd: 1, maxUsd: 2, clamped: 'api_review_soft_usd $3.00 is not below the hard stop $2.00; using $1.00' });
  assert.equal(reviewLimits({ softRaw: '2', hardRaw: '2' }).softUsd, 1, 'equal is not below');
  assert.equal(reviewLimits({ softRaw: '1', maxUsdFlag: '0.6' }).softUsd, 0.3, 'against --max-usd too');
  assert.match(reviewLimits({ softRaw: '1', maxUsdFlag: '0.6' }).clamped, /^api_review_soft_usd \$1\.00 /, 'a soft value from the option names the option');
  assert.doesNotMatch(reviewLimits({ maxUsdFlag: '0.6' }).clamped, /api_review_soft_usd/, 'the default soft value does not name the setting');
  assert.doesNotMatch(reviewLimits({ softRaw: 'abc', maxUsdFlag: '0.6' }).clamped, /api_review_soft_usd/, 'an unusable option value fell back to the default');
  // A bad --max-usd is an error, never a silently removed hard stop; 0 still means off.
  for (const bad of ['abc', '-1', 'NaN', 'Infinity']) assert.throws(() => reviewLimits({ maxUsdFlag: bad }), /max-usd must be a number/, bad);
  assert.equal(reviewLimits({ maxUsdFlag: '0' }).maxUsd, 0);
  assert.equal(reviewLimits({ maxUsdFlag: 0 }).maxUsd, 0);
  const t = rig();
  try {
    const r = await withOpts({ api_review_soft_usd: 5 }, () => t.run(stubFetch([msg([text(`VERDICT: PASS${NL}ok`)])])));
    assert.equal(r.code, 0, r.out);
    assert.equal(r.err.split('\n').filter((l) => /not below the hard stop/.test(l)).length, 1);
    assert.match(r.err, /API review note: api_review_soft_usd \$5\.00 is not below the hard stop \$2\.00; using \$1\.00/);
    const quiet = await t.run(stubFetch([msg([text(`VERDICT: PASS${NL}ok`)])]));
    assert.doesNotMatch(quiet.err, /not below/);
  } finally { t.fx.cleanup(); }
});

test('limits: the fetch engine takes the soft note from api_review_soft_usd', async () => {
  const t = rig();
  try {
    const turn = { input_tokens: 150000, output_tokens: 10 }; // about $0.30 on Sonnet
    const last = () => stubFetch([msg([text(`VERDICT: PASS${NL}ok`)], turn)]);
    const dflt = await t.run(last());
    assert.equal(dflt.code, 0, dflt.out);
    assert.doesNotMatch(dflt.err, /soft spend limit/, 'under the default $1.00: no note');
    const low = await withOpts({ api_review_soft_usd: 0.2 }, () => t.run(last()));
    assert.equal(low.code, 0, low.out);
    assert.match(low.err, /API review note: passed the \$0\.20 soft spend limit; not stopped/);
    assert.match(low.out, /\(review path: API credits, fetch, .*passed the \$0\.20 soft spend limit; not stopped\)$/);
  } finally { t.fx.cleanup(); }
});

test('record-fallback: a failed review prints its id; the command marks that ledger entry; unknown ids and re-marking are handled', async () => {
  const t = rig();
  try {
    const f = stubFetch([msg([text('no verdict here')])]);
    const r = await t.run(f);
    assert.equal(r.code, 4);
    const m = /^API review failed: .* \(review id: (rv-[0-9a-f]{8})\)$/.exec(r.out);
    assert.ok(m, r.out);
    const id = m[1];
    assert.equal(t.ledger().entries.at(-1).id, id);
    assert.equal(t.ledger().entries.at(-1).fallback, undefined);
    const lines = [];
    assert.equal(await creditsMain(['record-fallback', id, '--reason', 'no', 'verdict line'], { out: (s) => lines.push(s), cfg: CFG }), 0, lines.join('\n'));
    assert.match(lines[0], new RegExp(`^fallback recorded for review ${id} `));
    const e = t.ledger().entries.at(-1);
    assert.equal(e.fallback.reason, 'no verdict line');
    assert.ok(Number.isFinite(Date.parse(e.fallback.t)));
    assert.equal(t.ledger().entries.length, 1, 'no new entry');
    const again = [];
    assert.equal(await creditsMain(['record-fallback', id], { out: (s) => again.push(s), cfg: CFG }), 0);
    assert.match(again[0], /already marked/);
    assert.equal(t.ledger().entries.at(-1).fallback.reason, 'no verdict line', 'a repeat without a reason keeps the first one');
    const none = [];
    assert.equal(await creditsMain(['record-fallback', 'rv-00000000'], { out: (s) => none.push(s), cfg: CFG }), 1);
    assert.match(none[0], /no review with id rv-00000000/);
    assert.equal(await creditsMain(['record-fallback'], { out: () => {}, cfg: CFG }), 2);
    const ok = await t.run(stubFetch([msg([text(`VERDICT: PASS${NL}ok`)])])); // a good run prints no id: nothing to fall back from
    assert.doesNotMatch(ok.out, /review id/);
  } finally { t.fx.cleanup(); }
});

test('self-review protocol: the API path tells the writer to run record-fallback with the review id before the plan reviewer', () => {
  const block = selfReviewBlock({ model: 'sonnet', effort: 'high', agent: 'ac-sonnet-high' });
  const doc = readFileSync(join(PLUGIN_ROOT, 'docs', 'SELF-REVIEW.md'), 'utf8'); // the fallback step lives in the linked doc since 0.31.65
  assert.ok(block.includes('doc "API review"'));
  assert.match(doc, /\(review id: <id>\)/);
  assert.match(doc, /api-credits\.mjs" record-fallback <id> --reason "<why>"/);
});

test('real-review count: probe and measure rows are left out; stopped and fallen-back reviews are counted with their spend', () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const NOWT = T('2026-11-16T10:00:00Z');
    const put = (usd, meta, extra = {}) => record('review', usd, meta, { apiKeySource: 'ANTHROPIC_API_KEY', now: NOWT, cfg: CFG, path, ...extra });
    put(0.0003, 'probe ok');
    put(0.01, 'probe partial', { success: false });
    put(0.002, 'measure ok');
    put(0.2, 'measure ok');
    put(0.4, 'review a..b ok', { id: 'rv-aaaaaaaa', detail: { path: 'sdk' } });
    put(0.6, 'review c..d ok', { id: 'rv-bbbbbbbb', detail: { path: 'sdk' } });
    put(1.0, 'review e..f ok', { id: 'rv-cccccccc', detail: { path: 'sdk' } });
    put(0.5, 'review g..h partial', { success: false, id: 'rv-dddddddd', detail: { path: 'sdk', error: 'the review reached its spend backstop' } });
    const s0 = summarizeReviews(ledgerEntriesAt(path));
    assert.equal(s0.n, 4, 'probes and measure runs are not reviews');
    assert.ok(Math.abs(s0.usd - 2.5) < 1e-9);
    assert.ok(Math.abs(s0.median - 0.55) < 1e-9, 'median of 0.4 0.5 0.6 1.0');
    assert.equal(s0.stopped, 1);
    assert.equal(s0.fellBack, 0);
    assert.equal(s0.lost, 1);
    assert.equal(recordFallback('rv-cccccccc', 'redone', { now: NOWT, cfg: CFG, path }).found, true);
    assert.equal(recordFallback('rv-dddddddd', 'plan reviewer', { now: NOWT, cfg: CFG, path }).found, true);
    const s = summarizeReviews(ledgerEntriesAt(path));
    assert.equal(s.n, 4);
    assert.equal(s.stopped, 1);
    assert.equal(s.fellBack, 2);
    assert.equal(s.lost, 2, 'the stopped one that fell back counts once');
    assert.ok(Math.abs(s.lostUsd - 1.5) < 1e-9);
    assert.match(reviewSummaryLine(s), /^4 real reviews \(\$2\.50\), median \$0\.55; 2 stopped or fell back to a plan review \(\$1\.50 spent on them\)$/);
    assert.match(status({ now: NOWT, cfg: CFG, path }).text, /real reviews this cycle: 4 real reviews \(\$2\.50\)/);
    assert.equal(reviewStats({ path, since: NOWT + 1 }).n, 0, 'the window filters');
    assert.equal(reviewStats({ path, since: NOWT, until: NOWT + 1 }).n, 4);
    assert.equal(summarizeReviews([]).median, 0);
  } finally { fx.cleanup(); }
});

test('CLI: api-credits reviews counts real reviews only', async () => {
  const t = rig();
  try {
    record('review', 0.0003, 'probe ok', { cfg: CFG, apiKeySource: 'ANTHROPIC_API_KEY' });
    record('review', 0.7, 'review x..y ok', { cfg: CFG, apiKeySource: 'ANTHROPIC_API_KEY' });
    const lines = [];
    assert.equal(await creditsMain(['reviews'], { out: (s) => lines.push(s), cfg: CFG }), 0);
    assert.match(lines[0], /^1 real review \(\$0\.70\), median \$0\.70; 0 stopped or fell back/);
    assert.equal(await creditsMain(['reviews', '--since', 'nonsense'], { out: () => {}, cfg: CFG }), 2);
  } finally { t.fx.cleanup(); }
});

test('shares: the defaults sum to 1.0; a sum off 1.0 is warned about in status', () => {
  const env = KEYENV;
  const sum = Object.values(DEFAULT_SHARES).reduce((a, v) => a + v, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.equal(sharesWarning(DEFAULT_SHARES), '');
  assert.match(sharesWarning(parseShares('review=0.9')), /sum to 1\.\d+, not 1\.0/);
  const fx = makeFixture();
  try {
    const now = T('2026-11-16T00:00:00Z');
    const st = status({ now, cfg: { ...CFG, shares: parseShares('review=0.9') }, path: ledgerIn(fx), env });
    assert.match(st.text, /WARNING: api_credits_shares sum to/);
    const ok = status({ now, cfg: CFG, path: ledgerIn(fx), env });
    assert.doesNotMatch(ok.text, /WARNING/);
  } finally { fx.cleanup(); }
});

test('decide: a category with no resolvable workspace says booked only, not billed', () => {
  const env = KEYENV;
  const fx = makeFixture();
  try {
    const now = T('2026-11-16T00:00:00Z');
    const billing = { through: T('2026-11-15T00:00:00Z'), from: T('2026-11-01T00:00:00Z'), cost: [], workspaces: { wrkspc_a: 'reviewers' } };
    const cfg = { ...CFG, categoryWorkspaces: { review: 'reviewers', workers: 'nowhere' } };
    const w = decide('workers', { now, cfg, env, path: ledgerIn(fx), billing });
    assert.match(w.reason, /booked only, no workspace mapped/);
    assert.doesNotMatch(w.reason, /\(billed\)/);
    const r = decide('review', { now, cfg, env, path: ledgerIn(fx), billing });
    assert.match(r.reason, /\(billed\)/);
  } finally { fx.cleanup(); }
});

test('record: a workers booking never clears or trips the review breaker', () => {
  const fx = makeFixture();
  try {
    const now = T('2026-11-16T00:00:00Z');
    recordFailure('boom', { now, cfg: CFG, path: ledgerIn(fx), hard: true });
    record('workers', 1, 'w', { apiKeySource: 'ANTHROPIC_API_KEY', now, cfg: CFG, path: ledgerIn(fx) });
    assert.match(dec(fx, 'review', '2026-11-16T00:00:00Z').reason, /failed 1 time in a row/);
    record('review', 1, 'r', { apiKeySource: 'ANTHROPIC_API_KEY', now, cfg: CFG, path: ledgerIn(fx) });
    assert.doesNotMatch(dec(fx, 'review', '2026-11-16T00:00:00Z').reason, /^API runs fa/);
  } finally { fx.cleanup(); }
});

test('default shares: review 0.5, workers 0.3, overflow 0.1, rater 0.05, reserve 0.05, sum 1.0', () => {
  assert.deepEqual(DEFAULT_SHARES, { review: 0.5, overflow: 0.1, rater: 0.05, workers: 0.3, reserve: 0.05 });
  assert.ok(Math.abs(Object.values(DEFAULT_SHARES).reduce((a, v) => a + v, 0) - 1) < 1e-9);
});

// --- record guard: proof that the run billed the API key -----------------------------------------------------

const readRejects = (path) => (existsSync(rejectsPath(path)) ? readFileSync(rejectsPath(path), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : []);

test('record guard: a record without proof is refused, writes nothing and adds one rejects line', () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const o = { now: T('2026-11-16T00:00:00Z'), cfg: CFG, path };
    for (const cat of ['review', 'overflow', 'rater', 'workers']) {
      assert.throws(() => record(cat, 4.5, 'other-project run', o), /refused.*--api-key-source ANTHROPIC_API_KEY/);
    }
    assert.throws(() => record('overflow', 1, 'x', { ...o, apiKeySource: 'none' }), /"none" is not ANTHROPIC_API_KEY/);
    assert.equal(existsSync(path), false, 'no ledger file was written');
    const rej = readRejects(path);
    assert.equal(rej.length, 5);
    assert.deepEqual(Object.keys(rej[0]).sort(), ['cat', 'meta', 'reason', 't', 'usd']);
    assert.equal(rej[0].cat, 'review'); assert.equal(rej[0].usd, 4.5); assert.equal(rej[0].meta, 'other-project run');
    // the CLI: exit 2, one line naming the flag, nothing booked
    const out = [];
    return creditsMain(['record', 'overflow', '2', 'nightly job', '--now', '2026-11-16T00:00:00Z'], { out: (s) => out.push(s), cfg: { ...CFG } }).then((code) => {
      assert.equal(code, 2);
      assert.equal(out.length, 1);
      assert.match(out[0], /--api-key-source ANTHROPIC_API_KEY/);
    });
  } finally { fx.cleanup(); }
});

test('record guard: a record with ANTHROPIC_API_KEY proof is booked and writes no reject', async () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const r = record('overflow', 2.25, 'with proof', { now: T('2026-11-16T00:00:00Z'), cfg: CFG, path, apiKeySource: 'ANTHROPIC_API_KEY' });
    assert.equal(r.spent, 2.25);
    assert.equal(readRejects(path).length, 0);
    const res = runScript('scripts/api-credits.mjs', ['record', 'rater', '1', 'cli', 'with', 'proof', '--api-key-source', 'ANTHROPIC_API_KEY', '--now', '2026-11-16T00:00:00Z'], { env: { AC_API_KEY: 'x' } });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /recorded; rater total \$1\.00/);
  } finally { fx.cleanup(); }
});

test('record guard: the plugin\'s own call sites pass the proof', () => {
  const src = (f) => readFileSync(join(PLUGIN_ROOT, 'scripts', f), 'utf8');
  assert.match(src('lib/api-run.mjs'), /apiKeySource: 'ANTHROPIC_API_KEY'/);
  assert.match(src('lib/api-sdk-run.mjs'), /apiKeySource: REQUIRED_KEY_SOURCE/);
  assert.match(src('api-worker.mjs'), /'--api-key-source', 'ANTHROPIC_API_KEY'/);
});

test('status: shows the rejects count of the cycle only when it is non-zero', () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const now = T('2026-11-16T00:00:00Z');
    assert.doesNotMatch(status({ now, cfg: CFG, path, env: KEYENV }).text, /REJECTED/);
    for (let i = 0; i < 3; i++) assert.throws(() => record('overflow', 1, `m${i}`, { now: now + i, cfg: CFG, path }));
    assert.throws(() => record('overflow', 1, 'old cycle', { now: T('2026-10-05T00:00:00Z'), cfg: CFG, path }));
    assert.equal(rejectsInCycle({ now, cfg: CFG, path }), 3);
    assert.match(status({ now, cfg: CFG, path, env: KEYENV }).text, /REJECTED records this cycle: 3/);
  } finally { fx.cleanup(); }
});

test('billing gaps: a category booked this cycle with no billed cost on its workspace is flagged, mapped or not', () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const cfg = { ...CFG, categoryWorkspaces: { review: 'reviewers', workers: 'workers' }, workspaceLimits: {} };
    const o = { now: T('2026-11-12T00:00:00Z'), cfg, path, apiKeySource: 'ANTHROPIC_API_KEY' };
    record('review', 5, 'r', o); record('overflow', 5, 'o', o); record('workers', 5, 'w', o);
    const snap = { through: T('2026-11-15T00:00:00Z'), cost: [{ day: '2026-11-10', ws: 'wrkspc_rev', model: 'm', usd: 5 }], usage: null, hourly: null, hourlyFrom: null, workspaces: { wrkspc_rev: 'reviewers', wrkspc_wrk: 'workers' }, keys: {}, missing: [] };
    const now = T('2026-11-16T00:00:00Z');
    const entries = status({ now, cfg, path }).ledger.entries;
    const text = billingStatusLines(snap, { cfg, entries, now }).join('\n');
    assert.match(text, /GAP: category workers: booked \$5\.00 this cycle but the Console shows no billed cost on its workspace workers/);
    assert.match(text, /GAP: category overflow: booked \$5\.00 .*no workspace mapped, so the default one/);
    assert.doesNotMatch(text, /GAP: category review/);
    assert.doesNotMatch(text, /gaps: none/);
  } finally { fx.cleanup(); }
});

test('billing gaps: review and overflow both booked to the default workspace, billed covers only review: the workspace is flagged', () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const cfg = { ...CFG, categoryWorkspaces: { workers: 'workers' }, workspaceLimits: {} };
    const o = { now: T('2026-11-12T00:00:00Z'), cfg, path, apiKeySource: 'ANTHROPIC_API_KEY' };
    record('review', 5, 'r', o); record('overflow', 5, 'o', o);
    // The default workspace is billed for review only; other billed cost elsewhere keeps the all-categories total from flagging.
    const snap = { through: T('2026-11-15T00:00:00Z'), cost: [{ day: '2026-11-10', ws: '', model: 'm', usd: 5 }, { day: '2026-11-10', ws: 'wrkspc_wrk', model: 'm', usd: 50 }], usage: null, hourly: null, hourlyFrom: null, workspaces: { wrkspc_wrk: 'workers' }, keys: {}, missing: [] };
    const now = T('2026-11-16T00:00:00Z');
    const entries = status({ now, cfg, path }).ledger.entries;
    const g = billingGaps(snap, { cfg, cy: cycleOf(now, cfg.cycleDay), entries, now });
    assert.deepEqual(g.over.map((x) => x.scope), ['workspace default']);
    assert.equal(g.over[0].booked, 10);
    assert.equal(g.over[0].billed, 5);
    assert.deepEqual(g.unbilled, []);
    const text = billingStatusLines(snap, { cfg, entries, now }).join('\n');
    assert.match(text, /GAP: workspace default: booked \$10\.00 but billed \$5\.00/);
    assert.doesNotMatch(text, /gaps: none/);
    // Billed covering the booked spend is not flagged, and spend booked after the cut-off (the current, not yet billed day) is left out.
    record('overflow', 7, 'today', { ...o, now: T('2026-11-15T12:00:00Z') });
    const snap2 = { ...snap, cost: [{ day: '2026-11-10', ws: '', model: 'm', usd: 10 }, snap.cost[1]] };
    const e2 = status({ now, cfg, path }).ledger.entries;
    assert.deepEqual(billingGaps(snap2, { cfg, cy: cycleOf(now, cfg.cycleDay), entries: e2, now }).over, []);
  } finally { fx.cleanup(); }
});

test('billing gaps: the hourly check holds a category with no mapped workspace to the default workspace, as the per-workspace check does', () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const cfg = { ...CFG, categoryWorkspaces: { workers: 'workers' }, workspaceLimits: {} };
    const o = { now: T('2026-11-12T10:30:00Z'), cfg, path, apiKeySource: 'ANTHROPIC_API_KEY' };
    record('overflow', 5, 'unmapped category', o); // no workspace mapped: the default workspace ('')
    const now = T('2026-11-16T00:00:00Z');
    const hour = T('2026-11-12T10:00:00Z');
    const mk = (hourly) => ({ through: T('2026-11-15T00:00:00Z'), cost: [{ day: '2026-11-12', ws: '', model: 'm', usd: 5 }], usage: null, hourly, hourlyFrom: T('2026-11-10T00:00:00Z'), workspaces: { wrkspc_wrk: 'workers' }, keys: {}, missing: [] });
    const entries = status({ now, cfg, path }).ledger.entries;
    const gaps = (hourly) => billingGaps(mk(hourly), { cfg, cy: cycleOf(now, cfg.cycleDay), entries, now });
    // only the workers workspace used the API in that hour: the unmapped overflow run has no usage on the default workspace
    const none = gaps([{ hour, ws: 'wrkspc_wrk' }]);
    assert.equal(none.checked, true);
    assert.equal(none.unmatched.n, 1);
    assert.equal(none.unmatched.usd, 5);
    // the default workspace has usage in that hour: matched, no gap
    assert.equal(gaps([{ hour, ws: '' }]).unmatched.n, 0);
    // the hour before counts too (a run is booked when it ends)
    assert.equal(gaps([{ hour: hour - 3600000, ws: '' }]).unmatched.n, 0);
  } finally { fx.cleanup(); }
});

test('rejects log is capped: past 64 KiB it is cut back to its newest lines within 32 KiB', () => {
  const fx = makeFixture();
  try {
    const path = ledgerIn(fx);
    const big = 'x'.repeat(190);
    for (let i = 0; i < 400; i++) assert.throws(() => record('review', i, `${big}${i}`, { cfg: CFG, path, now: T('2026-11-16T00:00:00Z') + i * 1000 }), /refused/);
    assert.ok(statSync(rejectsPath(path)).size <= REJECTS_MAX_BYTES + 1024, 'the log stays near its cap');
    const rej = readRejects(path);
    assert.ok(rej.length < 400, 'old lines were dropped');
    assert.ok(rej.length >= 1);
    assert.equal(rej[rej.length - 1].usd, 399, 'the newest line is kept');
    for (let i = 1; i < rej.length; i++) assert.ok(rej[i].usd > rej[i - 1].usd, 'order kept');
    // a log under the cap is left alone
    const small = join(dirname(path), 'other', 'api-credits.json');
    assert.throws(() => record('review', 1, 'a', { cfg: CFG, path: small, now: T('2026-11-16T00:00:00Z') }), /refused/);
    assert.throws(() => record('review', 2, 'b', { cfg: CFG, path: small, now: T('2026-11-16T00:00:01Z') }), /refused/);
    assert.equal(readRejects(small).length, 2);
  } finally { fx.cleanup(); }
});

// --- 0.31.82: a workspace-limit trip is scoped to its workspace ---------------------------

const WSCFG = { ...CFG, categoryWorkspaces: { review: 'reviewers', workers: 'workers' } };
const WSNOW = '2026-11-16T00:00:00Z';
const decWs = (fx, cat, cfg = WSCFG) => decide(cat, { now: T(WSNOW), cfg, env: KEYENV, path: ledgerIn(fx), peek: true });
const readCycle = (fx) => Object.values(JSON.parse(readFileSync(ledgerIn(fx), 'utf8')).cycles)[0];

test('workspace trip: a reviewers-workspace limit blocks review, workers keeps routing on primary', () => {
  const fx = makeFixture();
  try {
    const r = recordFailure('workspace limit: API Error: 400 usage limits', { now: T(WSNOW), cfg: WSCFG, path: ledgerIn(fx), hard: true, category: 'review', workspace: true });
    assert.equal(r.tripped, true);
    const rv = decWs(fx, 'review');
    assert.equal(rv.decision, 'plan');
    assert.match(rv.reason, /reviewers workspace hit its limit/);
    assert.equal(decWs(fx, 'workers').decision, 'api');
    const c = readCycle(fx);
    assert.equal(c.tripped, null);
    assert.deepEqual(Object.keys(c.wsTrips), ['reviewers']);
    assert.equal(c.wsTrips.reviewers.category, 'review');
    assert.equal(c.wsTrips.reviewers.workspace, 'reviewers');
    assert.match(status({ now: T(WSNOW), cfg: WSCFG, path: ledgerIn(fx) }).text, /WORKSPACE TRIPPED reviewers \(review\)/);
    // a successful review run in that workspace re-opens it
    record('review', 1, 'r', { apiKeySource: 'ANTHROPIC_API_KEY', now: T(WSNOW), cfg: WSCFG, path: ledgerIn(fx) });
    assert.equal(readCycle(fx).wsTrips.reviewers, undefined);
  } finally { fx.cleanup(); }
});

test('workspace trip: a workspace id mapping never lands in the record (category name instead)', () => {
  const fx = makeFixture();
  try {
    const cfg = { ...WSCFG, categoryWorkspaces: { review: 'wrkspc_abc123', workers: 'workers' } };
    recordFailure('workspace limit: x', { now: T(WSNOW), cfg, path: ledgerIn(fx), hard: true, category: 'review', workspace: true });
    assert.doesNotMatch(JSON.stringify(readCycle(fx).wsTrips), /wrkspc_/);
    assert.equal(Object.values(readCycle(fx).wsTrips)[0].workspace, 'review');
  } finally { fx.cleanup(); }
});

test('target trip: any other hard failure (org credit, key) still blocks every category on the target', () => {
  const fx = makeFixture();
  const fx2 = makeFixture();
  try {
    recordFailure('HTTP 402: credit balance too low', { now: T(WSNOW), cfg: WSCFG, path: ledgerIn(fx), hard: true, category: 'review' });
    assert.equal(decWs(fx, 'review').decision, 'plan');
    assert.equal(decWs(fx, 'workers').decision, 'plan');
    assert.match(decWs(fx, 'workers').reason, /API runs failed/);
    assert.equal(readCycle(fx).tripped.scope, 'target');
    assert.equal(readCycle(fx).tripped.category, 'review');
    // a workspace failure with no known category cannot be scoped: whole target
    recordFailure('workspace limit: x', { now: T(WSNOW), cfg: WSCFG, path: ledgerIn(fx2), hard: true, workspace: true });
    assert.equal(decWs(fx2, 'workers').decision, 'plan');
  } finally { fx.cleanup(); fx2.cleanup(); }
});

test('legacy trip: a target-level "workspace limit:" trip without scope no longer blocks other categories; other legacy trips still do', () => {
  const fx = makeFixture();
  try {
    const seed = (reason) => {
      mkdirSync(dirname(ledgerIn(fx)), { recursive: true });
      writeFileSync(ledgerIn(fx), JSON.stringify({ cycles: { '2026-11-01': { spent: {}, n: {}, turn: {}, fails: 1, tripped: { at: '2026-11-15T00:00:00.000Z', reason }, entries: [] } } }));
    };
    seed('workspace limit: API Error: 400 usage limit');
    const HARD = { ...WSCFG, workspaceLimits: { workers: 50 }, workspaceLimitHard: { workers: true } };
    assert.equal(decWs(fx, 'workers', HARD).decision, 'api');
    const st = status({ now: T(WSNOW), cfg: HARD, path: ledgerIn(fx) }).text;
    assert.match(st, /legacy workspace-limit trip/);
    assert.doesNotMatch(st, /BREAKER TRIPPED/);
    seed('org spend cap: enforced_spend_limit_reached');
    assert.equal(decWs(fx, 'workers').decision, 'plan');
    seed('HTTP 402: credit balance too low');
    assert.equal(decWs(fx, 'review').decision, 'plan');
  } finally { fx.cleanup(); }
});

// --- 0.31.82 fix round: scope only on a text that names the workspace, legacy exemption, manual re-open, late runs ---

const WSHARD = { ...WSCFG, workspaceLimits: { reviewers: 50, workers: 50 }, workspaceLimitHard: { reviewers: true, workers: true } };
const seedLegacy = (fx, reason = 'workspace limit: API Error: 400 usage limit') => {
  mkdirSync(dirname(ledgerIn(fx)), { recursive: true });
  writeFileSync(ledgerIn(fx), JSON.stringify({ cycles: { '2026-11-01': { spent: {}, n: {}, turn: {}, fails: 1, tripped: { at: '2026-11-15T00:00:00.000Z', reason }, entries: [] } } }));
};

test('isWorkspaceLimit: only a 400 spend-limit text that names the workspace is workspace-scoped', async () => {
  const { isWorkspaceLimit } = await import('../scripts/lib/api-run.mjs');
  assert.equal(isWorkspaceLimit({ status: 400, text: 'You have reached your specified workspace API usage limits.' }), true);
  assert.equal(isWorkspaceLimit({ status: 400, text: 'You have reached your specified API usage limits.' }), false);
  assert.equal(isWorkspaceLimit({ status: 400, text: 'monthly limit reached' }), false);
  assert.equal(isWorkspaceLimit({ status: 429, text: 'workspace usage limit' }), false);
  assert.equal(isSpendLimit({ status: 400, text: 'You have reached your specified API usage limits.' }), true, 'still a hard wall');
});

test('runner: an org-level usage-limit 400 (no workspace named) trips the whole target, not one workspace', async () => {
  const t = rig();
  try {
    const g = stubFetch([apiError(400, 'You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC')]);
    const wall = await t.run(g);
    assert.equal(wall.code, 3);
    assert.equal(g.calls.length, 1, 'no retry against a hard wall');
    const l = t.ledger();
    assert.ok(l.tripped && l.tripped.scope === 'target', 'the whole target trips');
    assert.ok(!l.wsTrips || Object.keys(l.wsTrips).length === 0, 'no workspace lane trips');
  } finally { t.fx.cleanup(); }
});

test('legacy trip: exempt on the primary only for a category whose workspace has a "!" limit; blocks the rest and every named lane', () => {
  const fx = makeFixture();
  try {
    seedLegacy(fx);
    // both categories have "!" limits: not blocking
    assert.equal(decWs(fx, 'workers', WSHARD).decision, 'api');
    assert.equal(decWs(fx, 'review', WSHARD).decision, 'api');
    // only reviewers has one: workers (plain or no limit) is blocked
    const half = { ...WSHARD, workspaceLimits: { reviewers: 50, workers: 50 }, workspaceLimitHard: { reviewers: true } };
    assert.equal(decWs(fx, 'review', half).decision, 'api');
    assert.equal(decWs(fx, 'workers', half).decision, 'plan');
    assert.equal(decWs(fx, 'workers', WSCFG).decision, 'plan', 'no limit at all: blocked');
    const st = status({ now: T(WSNOW), cfg: half, path: ledgerIn(fx) }).text;
    assert.match(st, /legacy workspace-limit trip/);
    assert.match(st, /clear/);
    // a named lane never takes the exemption
    mkdirSync(dirname(ledgerIn(fx)), { recursive: true });
    writeFileSync(ledgerIn(fx), JSON.stringify({ cycles: { '2026-11-01': { spent: {}, n: {}, turn: {}, fails: 0, tripped: null, entries: [], lanes: { spare: { spent: {}, n: {}, fails: 1, tripped: { at: '2026-11-15T00:00:00.000Z', reason: 'workspace limit: x' } } } } } }));
    const cfg = { ...WSHARD, targets: { primary: { name: 'primary', keySource: 'env:AC_API_KEY', builtin: true }, spare: { name: 'spare', keySource: 'env:AC_KEY_A', workspace: '', admin: '' } }, categoryTargets: { review: ['spare'], workers: ['spare'] } };
    assert.equal(decide('workers', { now: T(WSNOW), cfg, env: { ...KEYENV, AC_KEY_A: 'present' }, path: ledgerIn(fx) }).decision, 'plan');
  } finally { fx.cleanup(); }
});

test('clear: re-opens one category\'s workspace, or every trip and the lane breaker; workers has a way back with no successful run', () => {
  const fx = makeFixture();
  try {
    const o = { now: T(WSNOW), cfg: WSCFG, path: ledgerIn(fx) };
    recordFailure('workspace limit: w', { ...o, hard: true, category: 'workers', workspace: true });
    recordFailure('workspace limit: r', { ...o, hard: true, category: 'review', workspace: true });
    assert.equal(decWs(fx, 'workers').decision, 'plan');
    assert.match(status(o).text, /clear workers/);
    assert.deepEqual(clearTrips('workers', o), ['workers']);
    assert.equal(decWs(fx, 'workers').decision, 'api');
    assert.equal(decWs(fx, 'review').decision, 'plan', 'review stays tripped');
    assert.deepEqual(clearTrips(null, { ...o, all: true }), ['reviewers']);
    assert.equal(decWs(fx, 'review').decision, 'api');
    recordFailure('credit', { ...o, hard: true });
    assert.equal(decWs(fx, 'review').decision, 'plan');
    assert.deepEqual(clearTrips('review', o), [], 'a category clear leaves the lane breaker');
    assert.deepEqual(clearTrips(null, { ...o, all: true }), ['target']);
    assert.equal(decWs(fx, 'review').decision, 'api');
  } finally { fx.cleanup(); }
});

test('CLI: record --failed and --started-at keep a tripped workspace; clear <category> re-opens it', async () => {
  const fx = makeFixture();
  try {
    const o = { now: T(WSNOW), cfg: WSCFG };
    const cyc = () => Object.values(JSON.parse(readFileSync(ledgerPath(), 'utf8')).cycles)[0];
    recordFailure('workspace limit: w', { ...o, hard: true, category: 'workers', workspace: true });
    const go = async (args) => { const lines = []; const code = await creditsMain([...args, '--now', WSNOW], { out: (x) => lines.push(x), cfg: WSCFG, env: KEYENV }); return { code, out: lines.join('\n') }; };
    const rec = ['record', 'workers', '1', 'late', '--api-key-source', 'ANTHROPIC_API_KEY'];
    assert.equal((await go([...rec, '--failed'])).code, 0);
    assert.ok(cyc().wsTrips.workers, '--failed keeps the trip');
    assert.equal((await go([...rec, '--started-at', '2026-11-15T00:00:00Z'])).code, 0);
    assert.ok(cyc().wsTrips.workers, 'a run that started before the trip keeps it');
    const c = await go(['clear', 'workers']);
    assert.match(c.out, /cleared: workers/);
    assert.equal(cyc().wsTrips.workers, undefined);
    assert.equal((await go(['clear', 'nope'])).code, 2);
  } finally { fx.cleanup(); }
});

test('workers trip: a failed run, or a run that began before the trip, does not re-open the workspace; a later success does', () => {
  const fx = makeFixture();
  try {
    const o = { now: T(WSNOW), cfg: WSCFG, path: ledgerIn(fx), apiKeySource: 'ANTHROPIC_API_KEY' };
    const tripAt = T(WSNOW);
    recordFailure('workspace limit: w', { now: tripAt, cfg: WSCFG, path: ledgerIn(fx), hard: true, category: 'workers', workspace: true });
    record('workers', 1, 'late', { ...o, success: false });
    assert.ok(readCycle(fx).wsTrips.workers, 'a failed run books spend but does not clear');
    record('workers', 1, 'late', { ...o, startedAt: tripAt - 60000 });
    assert.ok(readCycle(fx).wsTrips.workers, 'a run that started before the trip does not clear');
    record('workers', 1, 'later', { ...o, startedAt: tripAt + 1000 });
    assert.equal(readCycle(fx).wsTrips.workers, undefined, 'a run that started after the trip and worked does');
  } finally { fx.cleanup(); }
});

test('workspace trip: a named target lane keeps the whole-lane trip (its own key and org)', () => {
  const fx = makeFixture();
  try {
    const cfg = { ...WSCFG, targets: { primary: { name: 'primary', keySource: 'env:AC_API_KEY', builtin: true }, spare: { name: 'spare', keySource: 'env:AC_KEY_A', workspace: '', admin: '' } }, categoryTargets: { review: ['spare'], workers: ['spare'] } };
    const env = { ...KEYENV, AC_KEY_A: 'present' };
    recordFailure('workspace limit: x', { now: T(WSNOW), cfg, path: ledgerIn(fx), hard: true, target: 'spare', category: 'review', workspace: true });
    assert.equal(decide('review', { now: T(WSNOW), cfg, env, path: ledgerIn(fx) }).decision, 'plan');
    assert.equal(decide('workers', { now: T(WSNOW), cfg, env, path: ledgerIn(fx) }).decision, 'plan');
    assert.ok(readCycle(fx).lanes.spare.tripped);
  } finally { fx.cleanup(); }
});
