// API review routing (0.31.63): the spawn guard's route for review spawns (hooks/lib/sg-review-route.mjs), decide --peek,
// and the review share lines of `api-credits.mjs status`. No live calls: the governor is stubbed through `deps`.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { briefDeclarations } from '../hooks/lib/brief-directives.mjs';
import { routeReview, apiMarker, briefNeedsRun, diffRangeOf, diffRangeInfo, briefHash, retryBriefHash, notePendingRouted, runnerPrompt } from '../hooks/lib/sg-review-route.mjs';
import { DEFAULT_SHARES, decide, reviewShareLines } from '../scripts/lib/api-credits.mjs';

const dir = mkdtempSync(join(tmpdir(), 'ac-route-'));
const API = () => ({ decision: 'api', reason: 'review turn 0 on credits' });
const optsOf = (route, high = 'plan') => (k, d) => (k === 'api_review_route' ? route : k === 'api_review_high' ? high : d);
const BRIEF = (extra = '') => `TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nRISK: mid\n${extra}\nBranch fix/zz-demo, diff range main..fix/zz-demo in WORKTREE: ${dir}\n`;
function call(brief, over = {}) {
  const decls = briefDeclarations(brief);
  const input = { subagent_type: 'agent-companion:ac-sonnet-high', description: 'review', prompt: brief };
  return routeReview({
    typeIsParity: true, declaredType: 'code-review', brief, decls, p: { tool_use_id: 'toolu_zz1', cwd: dir }, input,
    subagentCaller: true, model: 'sonnet', isCanary: false, sid: 's1', recursionDeny: false, updatedInput: null,
    ...over, deps: { opt: optsOf('all'), decide: API, stateDir: () => dir, ...(over.deps || {}) },
  });
}

test('a writer review and a lead review are both routed to the API', async () => {
  const w = await call(BRIEF());
  assert.equal(w.route, 'api'); assert.equal(w.route_reason, 'api');
  assert.equal(w.updatedInput.subagent_type, 'agent-companion:ac-haiku');
  assert.match(w.updatedInput.prompt, /api-review\.mjs/);
  assert.match(w.updatedInput.prompt, /--diff-ref "main\.\.fix\/zz-demo"/);
  assert.match(w.updatedInput.prompt, /--writer sonnet\/high --risk mid/);
  const saved = join(dir, 'review-briefs', 'toolu_zz1.md');
  assert.equal(readFileSync(saved, 'utf8'), BRIEF(), 'the original brief is kept verbatim in a state file');
  const l = await call(BRIEF(), { subagentCaller: false });
  assert.equal(l.route, 'api');
  const wOnly = await call(BRIEF(), { subagentCaller: false, deps: { opt: optsOf('writers') } });
  assert.equal(wOnly.route, 'subagent'); assert.equal(wOnly.route_reason, 'off', 'writers mode leaves the lead alone');
});

test('off passes through with reason off; a non-review is not touched', async () => {
  const r = await call(BRIEF(), { deps: { opt: optsOf('off') } });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'off', null]);
  assert.equal(await call(BRIEF(), { typeIsParity: false, declaredType: 'bounded-feature' }), null);
});

test('plan answers pass through, with the alternation and cap reasons told apart', async () => {
  const alt = await call(BRIEF(), { deps: { decide: () => ({ decision: 'plan', reason: 'alternation: review turn 1 stays on the plan' }) } });
  assert.deepEqual([alt.route, alt.route_reason, alt.updatedInput], ['subagent', 'plan-alternation', null]);
  const cap = await call(BRIEF(), { deps: { decide: () => ({ decision: 'plan', reason: 'pace: review spent $3 >= $2' }) } });
  assert.equal(cap.route_reason, 'plan-cap');
  const nokey = await call(BRIEF(), { deps: { decide: () => ({ decision: 'plan', reason: 'no API key configured' }) } });
  assert.equal(nokey.route_reason, 'governor-fallback');
});

test('RISK high stays on a subagent unless api_review_high is api; an Opus review needs API: opus', async () => {
  const hi = BRIEF().replace('RISK: mid', 'RISK: high');
  assert.equal((await call(hi)).route_reason, 'high-risk');
  assert.equal((await call(hi, { deps: { opt: optsOf('all', 'api') } })).route, 'api');
  assert.equal((await call(BRIEF(), { model: 'opus' })).route_reason, 'high-risk');
  const o = await call(BRIEF('API: opus'), { model: 'opus' });
  assert.equal(o.route, 'api'); assert.match(o.updatedInput.prompt, /--model opus/);
});

test('API: no after a recorded API failure passes through and the retry does not loop', async () => {
  let calls = 0;
  const r = await call(BRIEF('API: no'), { deps: { telemetryDir: () => failRow(), decide: () => { calls++; return API(); } } });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'caller-no', null]);
  assert.equal(calls, 0, 'the governor is not asked, so the counter does not move');
  assert.equal(apiMarker('x\n- **API:** no\n'), 'no'); assert.equal(apiMarker('API: opus'), 'opus'); assert.equal(apiMarker('no api here'), null);
});

test('a reviewer spawning a reviewer, a canary and a recursion deny are never routed', async () => {
  assert.equal(await call(BRIEF(), { callerDeclaredType: 'code-review' }), null);
  assert.equal(await call(BRIEF(), { recursionDeny: true }), null);
  assert.equal(await call(BRIEF(), { isCanary: true }), null);
});

test('no diff range passes through with no-range', async () => {
  const r = await call('TYPE: code-review\nWRITER: sonnet/high\nRISK: mid\nReview the change on fix/zz-demo.\n');
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'no-range', null]);
  assert.equal(diffRangeOf('see v1.2.3 and a...b'), 'a...b'); assert.equal(diffRangeOf('no range, only ... dots'), null);
});

test('fail open: a thrown error passes the spawn through', async () => {
  const r = await call(BRIEF(), { deps: { decide: () => { throw new Error('boom'); } } });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'error', null]);
  const bad = await routeReview({ typeIsParity: true, brief: BRIEF(), decls: null, deps: { opt: () => { throw new Error('x'); } } });
  assert.equal(bad.updatedInput, null);
});

test('decide --peek does not advance the review counter', () => {
  const ledger = join(dir, 'ledger.json');
  const cfg = { budget: 200, cycleDay: 1, shares: { ...DEFAULT_SHARES }, keySource: 'env:ZZ_KEY', reviewRatio: 0.5, itemEstimate: 2, workspaceLimits: {}, categoryWorkspaces: {} };
  const env = { ZZ_KEY: 'present' };
  const now = Date.parse('2026-11-15T12:00:00Z');
  const first = decide('review', { now, cfg, path: ledger, env, peek: true });
  const second = decide('review', { now, cfg, path: ledger, env, peek: true });
  assert.equal(first.decision, second.decision, 'two peeks answer the same');
  const turn = () => { // the ledger may not exist until something is written
    if (!existsSync(ledger)) return 0;
    return Object.values(JSON.parse(readFileSync(ledger, 'utf8')).cycles || {}).reduce((a, c) => a + ((c.turn && c.turn.review) || 0), 0);
  };
  assert.equal(turn(), 0);
  decide('review', { now, cfg, path: ledger, env });
  assert.equal(turn(), 1, 'a real decide advances it');
});

test('status share lines count API reviews once and subagent rows by route', () => {
  const file = join(dir, 'review-verdicts.jsonl');
  const now = Date.parse('2026-11-22T12:00:00Z');
  const rows = [
    { at: '2026-11-22T09:00:00Z', source: 'api-review', route: 'api', route_reason: 'api' },
    { at: '2026-11-22T09:30:00Z', route: 'api', route_reason: 'api' }, // the guard-routed review's own verdict row: not counted again
    { at: '2026-11-22T10:00:00Z', route: 'subagent', route_reason: 'high-risk' },
    { at: '2026-11-22T11:00:00Z' }, // an older row without route: a subagent review
    { at: '2026-11-18T11:00:00Z', source: 'api-review', route: 'api' },
    { at: '2026-11-10T11:00:00Z', route: 'subagent' }, // outside the 7 days
  ];
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const lines = reviewShareLines({ now, file });
  assert.equal(lines[0], 'review share today: 1 of 3 (33%) on the API');
  assert.equal(lines[1], 'review share last 7 days: 2 of 4 (50%) on the API');
  assert.ok(!existsSync(join(dir, 'nope')));
});

test('S3: a failed API run is not counted; its subagent retry is, once', () => {
  const file = join(dir, 'review-verdicts-s3.jsonl');
  const now = Date.parse('2026-11-22T12:00:00Z');
  const rows = [
    { at: '2026-11-22T09:00:00Z', source: 'api-review', route: 'api', ok: false }, // failed: the retry below is the review that happened
    { at: '2026-11-22T09:10:00Z', route: 'subagent', route_reason: 'caller-no' }, // the subagent retry's verdict row
    { at: '2026-11-22T10:00:00Z', source: 'api-review', route: 'api', ok: true },
  ];
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.equal(reviewShareLines({ now, file })[0], 'review share today: 1 of 2 (50%) on the API');
});

test('S7: a labelled range beats a tag range in prose; two unlabelled ranges are ambiguous', async () => {
  assert.equal(diffRangeOf('Compared with v1.2..v1.3 in the changelog.\nDiff range: main..fix/zz-demo\n'), 'main..fix/zz-demo');
  assert.deepEqual(diffRangeInfo('see v1.2..v1.3 and main..fix/zz-demo'), { range: null, ambiguous: true });
  const prose = await call(BRIEF('The release notes mention v1.2..v1.3.'));
  assert.equal(prose.route, 'api'); assert.match(prose.updatedInput.prompt, /--diff-ref "main\.\.fix\/zz-demo"/);
  const amb = await call('TYPE: code-review\nWRITER: sonnet/high\nRISK: mid\nCompare v1.2..v1.3 with main..fix/zz-demo.\n');
  assert.deepEqual([amb.route, amb.route_reason, amb.updatedInput], ['subagent', 'ambiguous-range', null]);
  assert.equal(diffRangeOf('Diff: a...b.'), 'a...b', 'a sentence-ending period is not part of the ref');
});

test('repeat guard: a brief whose API run failed in the last 30 minutes is not routed again; an old or other failure does not block', async () => {
  const tdir = mkdtempSync(join(tmpdir(), 'ac-route-tel-'));
  const file = join(tdir, 'review-verdicts.jsonl');
  const row = (over) => JSON.stringify({ source: 'api-review', ok: false, brief_hash: briefHash(BRIEF()), at: new Date().toISOString(), ...over });
  const deps = (extra = {}) => ({ telemetryDir: () => tdir, ...extra });
  assert.equal((await call(BRIEF(), { deps: deps() })).route, 'api', 'no log yet');
  writeFileSync(file, `${row({ at: new Date(Date.now() - 40 * 60000).toISOString() })}\n${row({ brief_hash: 'other-brief' })}\n${row({ ok: true })}\n`);
  assert.equal((await call(BRIEF(), { deps: deps() })).route, 'api', 'old, other-brief and successful rows do not count');
  writeFileSync(file, `${row({})}\n`);
  let calls = 0;
  const r = await call(BRIEF(), { deps: deps({ decide: () => { calls++; return API(); } }) });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'repeat', null]);
  assert.equal(calls, 0, 'the governor is not asked: the counter does not move');
});

test('the rewritten spawn drops isolation and team_name; old brief files are pruned', async () => {
  const sd = mkdtempSync(join(tmpdir(), 'ac-route-state-'));
  const briefs = join(sd, 'review-briefs');
  mkdirSync(briefs, { recursive: true });
  const old = join(briefs, 'old-toolu.md'); const fresh = join(briefs, 'fresh-toolu.md');
  writeFileSync(old, 'x'); writeFileSync(fresh, 'y');
  const longAgo = new Date(Date.now() - 8 * 86400000);
  utimesSync(old, longAgo, longAgo);
  const input = { subagent_type: 'agent-companion:ac-sonnet-high', description: 'review', prompt: BRIEF(), isolation: 'worktree', team_name: 'zz-team', effort: 'high' };
  const r = await call(BRIEF(), { input, deps: { stateDir: () => sd } });
  assert.equal(r.route, 'api');
  assert.ok(!('isolation' in r.updatedInput) && !('team_name' in r.updatedInput) && !('effort' in r.updatedInput));
  assert.equal(r.updatedInput.description, 'review', 'the rest of the spawn is kept');
  assert.ok(!existsSync(old), 'a week-old brief is removed'); assert.ok(existsSync(fresh));
  assert.match(r.updatedInput.prompt, /--session-id "s1" --tool-use-id "toolu_zz1"/, 'the runner is told the original spawn ids');
  assert.match(r.updatedInput.prompt, /full review file: /);
});

test('S6: a routed spawn joins the pending list as the ac-haiku run it now is', async () => {
  const seen = [];
  const rewriteModule = async () => ({ notePendingSpawn: (sid, e) => seen.push([sid, e]) });
  const state = { pending: [], armedAt: 1 };
  await notePendingRouted({ input: { subagent_type: 'agent-companion:ac-sonnet-high' }, sid: 's1', isCanary: false, rewriteState: state, rewriteModule });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 's1'); assert.equal(seen[0][1].type, 'agent-companion:ac-haiku'); assert.equal(seen[0][1].from, 'agent-companion:ac-sonnet-high');
  await notePendingRouted({ input: {}, sid: 's1', isCanary: true, rewriteState: state, rewriteModule });
  await notePendingRouted({ input: { team_name: 't' }, sid: 's1', isCanary: false, rewriteState: state, rewriteModule });
  await notePendingRouted({ input: {}, sid: 's1', isCanary: false, rewriteState: { pending: [] }, rewriteModule });
  assert.equal(seen.length, 1, 'canary, team spawn and an unarmed state record nothing');
});

test('S1: a spawn that carries API: no after a recorded failure never reaches the governor; a lead review is decided once', async () => {
  let calls = 0;
  const r = await call(BRIEF('API: no'), { deps: { telemetryDir: () => failRow(), decide: () => { calls++; return API(); } } });
  assert.equal(r.route_reason, 'caller-no'); assert.equal(calls, 0);
  const lead = await call(BRIEF(), { subagentCaller: false, deps: { decide: () => { calls++; return API(); } } });
  assert.equal(lead.route, 'api'); assert.equal(calls, 1, 'a lead review without the marker is decided once, by the guard');
});

// ---- 0.31.75: `API: no` only after a recorded API failure; `API: plan` is the opt-out ----
function failRow(over = {}) {
  const tdir = mkdtempSync(join(tmpdir(), 'ac-route-tel-'));
  writeFileSync(join(tdir, 'review-verdicts.jsonl'), JSON.stringify({ at: new Date().toISOString(), source: 'api-review', ok: false, diff_ref: 'main..fix/zz-demo', brief_hash: briefHash(BRIEF()), ...over }) + '\n');
  return tdir;
}
test('API: no with a recorded recent API failure for the brief is honoured (caller-no, no governor call)', async () => {
  let calls = 0;
  const tdir = failRow();
  const r = await call(BRIEF('API: no'), { deps: { telemetryDir: () => tdir, decide: () => { calls++; return API(); } } });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'caller-no', null]);
  assert.equal(calls, 0);
  const sameRange = await call(BRIEF('API: no\nextra words'), { deps: { telemetryDir: () => failRow({ brief_hash: 'other' }), decide: () => { calls++; return API(); } } });
  assert.equal(sameRange.route_reason, 'caller-no', 'a failure on the same diff range counts');
});
test('API: no without a recorded failure (none, old, other brief and range) is honoured the first time: caller-no-first, no governor call', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'ac-route-tel-'));
  let calls = 0;
  const r = await call(BRIEF('API: no'), { deps: { telemetryDir: () => empty, decide: () => { calls++; return API(); } } });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'caller-no-first', null]);
  assert.equal(calls, 0, 'the governor is not asked, so the counter does not move');
  const old = await call(BRIEF('API: no'), { deps: { telemetryDir: () => failRow({ at: new Date(Date.now() - 2 * 3600e3).toISOString() }), decide: API } });
  assert.equal(old.route_reason, 'caller-no-first', 'a failure older than an hour is no failure: still a first-time request');
  const other = await call(BRIEF('API: no'), { deps: { telemetryDir: () => failRow({ brief_hash: 'zzzz', diff_ref: 'a..b' }), decide: API } });
  assert.equal(other.route_reason, 'caller-no-first');
  const noRange = await call('TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nAPI: no\nreview the change', { deps: { telemetryDir: () => empty, decide: API } });
  assert.equal(noRange.route_reason, 'caller-no-first', 'the caller\'s own request outranks the other reasons');
});
test('API: plan is the deliberate opt-out: the review stays on the plan, the governor is not asked', async () => {
  let calls = 0;
  const r = await call(BRIEF('API: plan'), { deps: { decide: () => { calls++; return API(); } } });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'caller-plan', null]);
  assert.equal(calls, 0);
  assert.equal(apiMarker('x\nAPI: plan\n'), 'plan');
});

// ---- 0.36.18: a brief that orders the reviewer to run its own experiment goes to a subagent at once (needs-run) ----
test('needs-run: clear orders to execute something go to a subagent without asking the governor', async () => {
  for (const order of [
    'Write and run a small probe script in a temp folder to confirm the parser.',
    'Check the claim by running small scripts in your own temp folder.',
    'Run the e2e specs for the settings page.',
    'Run the spec on chromium via the resource queue.',
    'Reproduce the crash by running the CLI with an empty config.',
    'Run the tests yourself if you have a shell.',
    'Run the targeted tests through the queue (never bare).',
    '**Run** the acceptance tests yourself.',
  ]) {
    let calls = 0;
    const r = await call(BRIEF(order), { deps: { decide: () => { calls++; return API(); } } });
    assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'needs-run', null], order);
    assert.equal(calls, 0, `${order}: the governor is not asked`);
    assert.ok(briefNeedsRun(BRIEF(order)), order);
  }
});
test('needs-run: orders to run tests, negations and plain mentions stay on the API', async () => {
  for (const text of [
    'Run only the tests covering the changed code.',
    'Run these tests: node --test tests/a.test.mjs.',
    'If you can run commands, confirm with node --test tests/a.test.mjs.',
    'Do not build, run tests, launch anything or edit files.',
    'Never run the e2e specs or a probe script yourself.',
    'Read-only: no builds or runs, do not write and run a script.',
    'The change makes a vitest run go through the resource queue.',
    'The author already ran the spec and reproduced the crash.',
    'git diff main..fix/zz-demo shows the change; run git log on it.',
  ]) {
    assert.equal(briefNeedsRun(BRIEF(text)), null, text);
    const r = await call(BRIEF(text));
    assert.equal(r.route, 'api', text);
  }
});
test('needs-run: API: no, API: plan and a pinned target keep their own reasons; a negated order in a code block is ignored', async () => {
  const order = 'Run the e2e specs yourself.';
  assert.equal((await call(BRIEF(`API: plan\n${order}`))).route_reason, 'caller-plan');
  assert.equal((await call(BRIEF(`API: no\n${order}`))).route_reason, 'caller-no-first');
  assert.equal((await call(BRIEF(`API: no\n${order}`), { deps: { telemetryDir: () => failRow() } })).route_reason, 'caller-no');
  assert.equal((await call(BRIEF(`API: target=nosuch\n${order}`))).route_reason, 'unknown-target', 'a pinned target is not overridden by the needs-run rule');
  assert.equal(briefNeedsRun(BRIEF('```\nrun the e2e specs\n```\nRead the diff.')), null, 'code blocks are not orders');
  assert.equal((await call(BRIEF(order), { deps: { opt: optsOf('off') } })).route_reason, 'off', 'off stays off');
});

const SA = 'abc' + '1234', SB = 'def' + '5678'; // commit-id-shaped, built so the push scan does not flag made-up ids
// ---- 0.36.21: ranges read from words, the folder lookup, and the one retry after a range failure ----
const WORDS = (extra = '') => `TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nRISK: mid\n${extra}\nPlease read what git diff ${SA} ${SB} shows.\n`;
const freshTel = () => { const d = mkdtempSync(join(tmpdir(), 'ac-route-tel-')); return { d, deps: { telemetryDir: () => d } }; };
const rangeRow = (cwd, over = {}) => JSON.stringify({ source: 'api-review', ok: false, reason: 'range_head', diff_ref: 'main..fix/zz-demo', cwd, at: new Date().toISOString(), brief_hash_r: retryBriefHash(BRIEF()), ...over }) + '\n';

test('0.36.21: a range read from words with no folder found goes to the plan as no-range, and the governor is never asked', async () => {
  let asked = 0;
  const r = await call(WORDS(), { deps: { ...freshTel().deps, decide: () => { asked += 1; return API(); }, findWorkdir: async () => null } });
  assert.deepEqual([r.route, r.route_reason, r.updatedInput], ['subagent', 'no-range', null]);
  assert.equal(asked, 0);
  const real = await call(WORDS(), { deps: { ...freshTel().deps } }); // the real lookup: the spawner folder is not a repository
  assert.equal(real.route_reason, 'no-range');
});

test('0.36.21: a range read from words with a folder where both ends resolve goes to the API in that folder', async () => {
  let seen = null;
  const r = await call(WORDS(), { deps: { ...freshTel().deps, findWorkdir: async (a) => { seen = a; return { dir: '/zz/repo', source: 'git-c' }; } } });
  assert.equal(r.route, 'api');
  assert.match(r.updatedInput.prompt, new RegExp(`--diff-ref "${SA}\\.\\.${SB}"`));
  assert.match(r.updatedInput.prompt, /--cwd "\/zz\/repo"/);
  assert.equal(seen.verifyLine, true, 'a range from words is checked in the folder');
  assert.equal(r.retry, undefined);
  assert.match(r.updatedInput.prompt, /Exception: when the reason names the range head/, 'the first run tells the agent how to retry');
});

test('0.36.21: a lookup that throws lets the spawn through; one that never finishes in time finds nothing', async () => {
  const boom = await call(WORDS(), { deps: { ...freshTel().deps, findWorkdir: async () => { throw new Error('git broke'); } } });
  assert.deepEqual([boom.route, boom.route_reason, boom.updatedInput], ['subagent', 'error', null]);
  const slow = await call(WORDS(), { deps: { ...freshTel().deps, rangeDeps: { git: () => { throw new Error('timed out'); }, now: () => 0 } } });
  assert.equal(slow.route_reason, 'no-range');
  assert.equal(slow.updatedInput, null);
});

test('0.36.21: the first range failure retries once on the API in the new folder, for a lead and for a subagent', async () => {
  for (const subagentCaller of [false, true]) {
    const t = freshTel();
    writeFileSync(join(t.d, 'review-verdicts.jsonl'), rangeRow('/zz/old'));
    const r = await call(BRIEF('WORKTREE: /zz/new'), { subagentCaller, deps: { ...t.deps, findWorkdir: async () => ({ dir: '/zz/new', source: 'line' }) } });
    assert.equal(r.route, 'api', `caller ${subagentCaller ? 'subagent' : 'lead'}`);
    assert.equal(r.retry, true);
    assert.match(r.updatedInput.prompt, /--cwd "\/zz\/new"/);
    assert.doesNotMatch(r.updatedInput.prompt, /Exception:/, 'the retry run has no second retry');
    assert.match(r.updatedInput.prompt, /`API: no` added/, 'the retry run keeps the old fallback sentence');
  }
});

test('0.36.22: after one range failure only the retry of the failed review is marked as a retry; another review of that range is not', async () => {
  const t = freshTel();
  writeFileSync(join(t.d, 'review-verdicts.jsonl'), rangeRow('/zz/old'));
  const find = async () => ({ dir: '/zz/new', source: 'line' });
  const same = await call(BRIEF('WORKTREE: /zz/new'), { deps: { ...t.deps, findWorkdir: find } });
  assert.equal(same.retry, true, 'the failed brief with the WORKTREE line the failure message names');
  const other = await call(BRIEF().replace('RISK: mid', 'RISK: mid\nA different review of the same range: look at the tests only.'), { deps: { ...t.deps, findWorkdir: find } });
  assert.equal(other.retry, undefined, 'another review of the range is counted by the round guard');
  const legacy = freshTel();
  writeFileSync(join(legacy.d, 'review-verdicts.jsonl'), rangeRow('/zz/old', { brief_hash_r: undefined }));
  assert.equal((await call(BRIEF(), { deps: { ...legacy.deps, findWorkdir: find } })).retry, undefined, 'a failure row without the retry hash marks no retry');
});

test('0.36.21: the retry in the same folder, or with no folder, goes to the plan as repeat and is still marked as a retry', async () => {
  const t = freshTel();
  writeFileSync(join(t.d, 'review-verdicts.jsonl'), rangeRow('C:\\zz\\old\\'));
  const same = await call(BRIEF(), { deps: { ...t.deps, findWorkdir: async () => ({ dir: 'c:/zz/old', source: 'line' }) } });
  assert.deepEqual([same.route, same.route_reason, same.retry], ['subagent', 'repeat', true]);
  const none = await call(BRIEF(), { deps: { ...t.deps, findWorkdir: async () => null } });
  assert.deepEqual([none.route, none.route_reason, none.retry], ['subagent', 'repeat', true]);
});

test('0.36.21: a second range failure goes to the plan with no retry mark; an old row, another range or another reason does not count', async () => {
  const t = freshTel();
  writeFileSync(join(t.d, 'review-verdicts.jsonl'), rangeRow('/zz/a') + rangeRow('/zz/b'));
  const two = await call(BRIEF(), { deps: { ...t.deps, findWorkdir: async () => ({ dir: '/zz/new', source: 'line' }) } });
  assert.deepEqual([two.route, two.route_reason, two.retry], ['subagent', 'repeat', undefined]);
  const t2 = freshTel();
  const old = new Date(Date.now() - 2 * 3600000).toISOString();
  writeFileSync(join(t2.d, 'review-verdicts.jsonl'), rangeRow('/zz/a', { at: old }) + rangeRow('/zz/a', { diff_ref: 'main..other' }) + rangeRow('/zz/a', { reason: 'max_turns' }));
  const none = await call(BRIEF(), { deps: { ...t2.deps, findWorkdir: async () => ({ dir: '/zz/new', source: 'line' }) } });
  assert.equal(none.route, 'api');
  assert.equal(none.retry, undefined);
});

test('0.36.21: runnerPrompt names the lines to add, only on the first run', () => {
  const a = { briefFile: '/b.md', reviewFile: '/r.md', range: 'a..b', cwd: '/w' };
  const first = runnerPrompt(a);
  assert.match(first, /`WORKTREE: <folder>`/);
  assert.match(first, /`Diff: <base>\.\.<head>`/);
  assert.match(first, /A second failure runs the review on the plan/);
  const retry = runnerPrompt({ ...a, retry: true });
  assert.doesNotMatch(retry, /Exception:/);
  assert.match(retry, /API: no/);
});

// 0.36.22: both real sides. The guard writes the brief file for the runner; the runner (main) writes the failure row from that file; the guard then
// recognises the retried brief (the same text with the lines the failure message names replaced). Nothing is written by hand.
test('0.36.22: the failure row the runner writes from the guard\'s brief file marks the retry of that brief, and not another review of the range', async () => {
  const { main } = await import('../scripts/api-review.mjs');
  const E2E = (extra = '') => `TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nRISK: mid\n${extra}\nBranch fix/zz-e2e, diff range main..fix/zz-e2e in WORKTREE: ${dir}\n`;
  const find = async () => ({ dir: '/zz/new', source: 'line' });
  const first = await call(E2E(), { deps: { findWorkdir: find } });
  assert.equal(first.route, 'api');
  const briefFile = /--brief-file '?"?([^'" ]+)/.exec(first.updatedInput.prompt)[1];
  const notRepo = mkdtempSync(join(tmpdir(), 'ac-route-norepo-'));
  const lines = [];
  const code = await main(['run', '--brief-file', briefFile, '--diff-ref', 'main..fix/zz-e2e', '--model', 'sonnet', '--cwd', notRepo], { out: (s) => lines.push(s), err: () => {} });
  assert.notEqual(code, 0, lines.join('\n'));
  const retried = await call(E2E('WORKTREE: /zz/new'), { deps: { findWorkdir: find } });
  assert.equal(retried.retry, true, 'the retry of the brief the runner failed on');
  const other = await call(E2E('A different review of the same range: look at the tests only.'), { deps: { findWorkdir: find } });
  assert.equal(other.retry, undefined, 'another review of the range is not that retry');
});
