// api-review turn cap (0.36.1): the cap scales with the diff, a huge diff is declined before any API call,
// a run that hits the cap prints its findings as PARTIAL, and exit-4 telemetry rows carry the new fields.
// Fake SDK and a throwaway git repo only: no API call is ever made.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { DEFAULT_SHARES } from '../scripts/lib/api-credits.mjs';
import { spawnSyncHidden } from '../scripts/lib/proc.mjs';
import { SDK_TOOLS } from '../scripts/lib/api-sdk-run.mjs';
import { main as reviewMain, turnCap, turnLimits, tooLarge, reasonCode, partialText, declineText, TURN_DEFAULTS } from '../scripts/api-review.mjs';

const CFG = { budget: 200, cycleDay: 1, shares: { ...DEFAULT_SHARES }, keySource: 'env:AC_API_KEY', reviewRatio: 0.5, itemEstimate: 2 };
const KEY = 'sk-ant-api03-SENTINEL-turncap-do-not-leak-0123456789';
const NL = '\n';
const init = () => ({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY', tools: SDK_TOOLS });
const assistant = (id, t) => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'text', text: t }], usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: 'end_turn' } });
const maxTurns = () => ({ type: 'result', subtype: 'error_max_turns', is_error: true, total_cost_usd: 0, num_turns: 30, errors: ['Reached maximum number of turns (30)'] });
function fakeSdk(script) {
  const calls = [];
  return {
    calls,
    query(args) {
      calls.push(args);
      const it = (async function* () { for (const m of script) yield m; })()[Symbol.asyncIterator]();
      return { [Symbol.asyncIterator]() { return this; }, next: () => it.next(), return: async () => ({ done: true, value: undefined }) };
    },
  };
}

test('turnCap: floor, per-100-lines and per-file steps, ceiling', () => {
  const L = TURN_DEFAULTS;
  assert.deepEqual([L.floor, L.per100Lines, L.perFile, L.ceiling], [30, 3, 1, 90]);
  assert.equal(turnCap({ lines: 0, files: 0 }), 30, 'an empty diff gets the floor');
  assert.equal(turnCap({ lines: 20, files: 1 }), 32, '30 + 0.6 + 1, rounded up');
  assert.equal(turnCap({ lines: 300, files: 6 }), 45, '30 + 9 + 6');
  assert.equal(turnCap({ lines: 2891, files: 24 }), 90, 'the 0.36.0 release diff is held at the ceiling');
  assert.equal(turnCap({ lines: 500, files: 10 }, { ...L, ceiling: 20 }), 30, 'a ceiling below the floor is the floor');
  assert.equal(turnCap({ lines: 1000, files: 0 }, { floor: 10, per100Lines: 2, perFile: 0, ceiling: 50 }), 30);
});

test('turnLimits: options override the defaults; junk and negatives fall back', () => {
  assert.deepEqual(turnLimits(), TURN_DEFAULTS);
  const o = { api_review_turns_floor: 20, api_review_turns_ceiling: '60', api_review_turns_per_file: 'x', api_review_decline_lines: -5, api_review_decline_files: 0 };
  const lim = turnLimits((k, d) => (k in o ? o[k] : d));
  assert.equal(lim.floor, 20);
  assert.equal(lim.ceiling, 60);
  assert.equal(lim.perFile, TURN_DEFAULTS.perFile);
  assert.equal(lim.declineLines, TURN_DEFAULTS.declineLines);
  assert.equal(lim.declineFiles, 0);
});

test('tooLarge: over either threshold declines; 0 turns a threshold off', () => {
  assert.equal(tooLarge({ lines: 6000, files: 60 }), null, 'at the limit is allowed');
  assert.match(tooLarge({ lines: 6001, files: 3 }), /6001 changed lines.*api_review_decline_lines/);
  assert.match(tooLarge({ lines: 10, files: 61 }), /61 changed files.*api_review_decline_files/);
  assert.equal(tooLarge({ lines: 99999, files: 999 }, { ...TURN_DEFAULTS, declineLines: 0, declineFiles: 0 }), null);
});

test('reasonCode: maps the failure text to a code; a hint wins', () => {
  assert.equal(reasonCode('SDK: Reached maximum number of turns (30)'), 'max_turns');
  assert.equal(reasonCode('the working directory is at abc, not the range head def'), 'range_head');
  assert.equal(reasonCode('the review has no VERDICT line (stop_reason end_turn)'), 'no_verdict');
  assert.equal(reasonCode('the model refused to review (stop_reason refusal, cyber); this is not a review; reply kept in /x/api-failed-replies/a.txt'), 'refusal');
  assert.equal(reasonCode('timed out: no reply within 90 s on attempt 2 of 3 (turn 1); our own timeout, not a server error'), 'timeout');
  assert.equal(reasonCode('timed out: no response for 10 minutes after 1 turn(s); falling back to the plan'), 'hung');
  assert.equal(reasonCode('cannot read the brief file (ENOENT)'), 'brief_file');
  assert.equal(reasonCode('something odd'), 'other');
  assert.equal(reasonCode('anything', 'too_large'), 'too_large');
});

test('partialText: marks findings PARTIAL; nothing worth printing gives an empty string', () => {
  const t = partialText(`1. a.mjs: the loop never ends when the list is empty.${NL}2. b.mjs: the error is swallowed, so the caller sees success.`, { cap: 45, used: 30 });
  assert.match(t, /^PARTIAL \(/);
  assert.match(t, /30 of 45 turns/);
  assert.match(t, /the loop never ends/);
  assert.equal(partialText('Let me look at the file.', { cap: 30, used: 30 }), '');
  assert.equal(partialText('', {}), '');
});

test('declineText: names the subagent fallback with the same brief and range', () => {
  const t = declineText({ big: '7000 changed lines is over the 6000 limit', diffRef: 'a..b', briefFile: '/x/brief.md' });
  assert.match(t, /^API review failed: too_large:/);
  assert.match(t, /nothing was spent/);
  assert.match(t, /subagent/);
  assert.match(t, /\/x\/brief\.md/);
  assert.match(t, /a\.\.b/);
});

function rig(lines = 3) {
  const fx = makeFixture();
  const repo = join(fx.dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...a) => {
    const r = spawnSyncHidden('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'first');
  writeFileSync(join(repo, 'a.txt'), `one\n${'more\n'.repeat(lines)}`);
  writeFileSync(join(repo, 'b.txt'), 'new\n');
  git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'second');
  git('remote', 'add', 'origin', 'https://github.com/example-owner/example-repo.git');
  const brief = join(fx.dir, 'brief.txt');
  writeFileSync(brief, 'TYPE: bounded-feature\nthe lead brief, verbatim. Run the tests.\n');
  const go = async (extra, hooks) => {
    const lines2 = []; const errs = [];
    const code = await reviewMain(
      ['run', '--brief-file', brief, '--diff-ref', 'HEAD~1..HEAD', '--model', 'sonnet', '--cwd', repo, ...extra],
      { out: (s) => lines2.push(s), err: (s) => errs.push(s), env: { AC_API_KEY: KEY }, cfg: CFG, sleep: async () => {}, ...hooks },
    );
    return { code, out: lines2.join('\n'), err: errs.join('\n') };
  };
  const rows = () => {
    const f = join(fx.stateDir, 'telemetry', 'review-verdicts.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { fx, go, rows, repo, brief };
}
const withOpt = (k, v, fn) => async () => {
  const name = `CLAUDE_PLUGIN_OPTION_${k.toUpperCase()}`;
  const had = process.env[name];
  process.env[name] = String(v);
  try { await fn(); } finally { if (had === undefined) delete process.env[name]; else process.env[name] = had; }
};

test('api-review: a diff over the threshold exits 4 as too_large before any SDK call, and the row says so', withOpt('api_review_decline_lines', 3, async () => {
  const t = rig(5); // 5 added lines plus b.txt's 1: 6 changed lines, 2 files
  try {
    const sdk = fakeSdk([init()]);
    const r = await t.go(['--runner', 'sdk'], { sdk, fetchImpl: async () => { throw new Error('fetch must not run'); } });
    assert.equal(r.code, 4);
    assert.equal(sdk.calls.length, 0, 'no SDK call');
    assert.match(r.out, /too_large/);
    assert.match(r.out, /Fallback: spawn the plan reviewer as a subagent/);
    const rows = t.rows();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.exit, 4);
    assert.equal(row.ok, false);
    assert.equal(row.reason, 'too_large');
    assert.match(row.detail, /6 changed lines/);
    assert.equal(row.diffLines, 6);
    assert.equal(row.diffFiles, 2);
    assert.equal(row.turnCap, 30 + 1 + 2, '30 + ceil(0.18) + 2 files, rounded up: 33');
    assert.equal(row.repo, 'example-owner/example-repo');
    assert.equal(row.cwd, t.repo);
  } finally { t.fx.cleanup(); }
}));

test('api-review: the scaled cap reaches the SDK; --max-turns overrides it', async () => {
  const t = rig(5);
  try {
    const ok = () => fakeSdk([init(), assistant('m1', `VERDICT: PASS${NL}ok`), { type: 'result', subtype: 'success', is_error: false, result: `VERDICT: PASS${NL}ok`, stop_reason: 'end_turn', total_cost_usd: 0, num_turns: 1, errors: [] }]);
    const a = ok();
    assert.equal((await t.go(['--runner', 'sdk'], { sdk: a })).code, 0);
    assert.equal(a.calls[0].options.maxTurns, 33, '30 floor + 1 (6 lines at 3 per 100, rounded up) + 2 files');
    const b = ok();
    assert.equal((await t.go(['--runner', 'sdk', '--max-turns', '12'], { sdk: b })).code, 0);
    assert.equal(b.calls[0].options.maxTurns, 12);
  } finally { t.fx.cleanup(); }
});

test('api-review: the cap hit with findings prints them as PARTIAL, exits 4 with reason max_turns, and the row has the new fields', async () => {
  const t = rig(5);
  try {
    const findings = `Findings so far:${NL}1. a.txt repeats the same line five times, which looks like a paste error.${NL}2. b.txt has no trailing context.`;
    const sdk = fakeSdk([init(), assistant('m1', findings), maxTurns()]);
    const r = await t.go(['--runner', 'sdk'], { sdk });
    assert.equal(r.code, 4);
    assert.match(r.out, /API review failed: SDK: Reached maximum number of turns/);
    assert.match(r.out, /PARTIAL \(the reviewer hit the turn cap, 1 of 33 turns/);
    assert.match(r.out, /paste error/);
    const row = t.rows()[0];
    assert.equal(row.exit, 4);
    assert.equal(row.reason, 'max_turns');
    assert.match(row.detail, /maximum number of turns/);
    assert.equal(row.turnCap, 33);
    assert.equal(row.turnsUsed, 1);
    assert.equal(row.diffLines, 6);
    assert.equal(row.diffFiles, 2);
    assert.equal(row.repo, 'example-owner/example-repo');
    assert.equal(row.cwd, t.repo);
  } finally { t.fx.cleanup(); }
});

test('api-review: the cap hit with nothing written prints no PARTIAL block', async () => {
  const t = rig(5);
  try {
    const sdk = fakeSdk([init(), assistant('m1', 'Let me read the file.'), maxTurns()]);
    const r = await t.go(['--runner', 'sdk'], { sdk });
    assert.equal(r.code, 4);
    assert.doesNotMatch(r.out, /PARTIAL/);
    assert.equal(t.rows()[0].reason, 'max_turns');
  } finally { t.fx.cleanup(); }
});

test('api-review: an exit-4 row for an early failure still carries repo, cwd and a reason code', async () => {
  const t = rig();
  try {
    const r = await t.go(['--runner', 'sdk', '--diff-ref', 'nonsense-ref'], { sdk: fakeSdk([init()]) });
    assert.equal(r.code, 4);
    const row = t.rows()[0];
    assert.equal(row.reason, 'range_head');
    assert.equal(row.repo, 'example-owner/example-repo');
    assert.equal(row.cwd, t.repo);
    assert.ok(!('diffLines' in row), 'size unknown before the diff is read');
  } finally { t.fx.cleanup(); }
});
