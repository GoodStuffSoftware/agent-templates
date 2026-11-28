// API fallback for scheduled tasks: scripts/api-task.mjs driven with a temp home, app files written by the test and a stubbed runWorker
// (plus one run through the real runWorker with a fake SDK). No live calls, no real ~/.claude.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { main } from '../scripts/api-task.mjs';
import { parseCron, lastOccurrence, parseOptIn, limitState, needsReason, splitSkill } from '../scripts/lib/api-task.mjs';
import { DEFAULT_SHARES } from '../scripts/lib/api-credits.mjs';
import { WORKER_TOOLS } from '../scripts/api-worker.mjs';

const ACCT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NOW = new Date(2026, 10, 28, 10, 0, 0).getTime(); // 10:00 local
const SLOT = new Date(2026, 10, 28, 8, 0, 0).getTime(); // the 08:00 slot of "0 8 * * *"
const H = 3600000;
const iso = (ms) => new Date(ms).toISOString();
const OPT = 'CLAUDE_PLUGIN_OPTION_API_TASK_FALLBACK';

const SKILL = (extra = '', body = 'Check the build and write the result to out.txt.') => `---\nname: t\ndescription: a test task\nmodel: sonnet\n${extra}---\n\n${body}\n`;

// A fixture world: the signed-in account, plan-meter samples, the app's task list, the task files.
function world({ samples = 'limit', app = {}, skills = { alpha: SKILL() }, optin = { alpha: true }, skips = null, otherSkips = null, lastRunAt = null } = {}) {
  const fx = makeFixture();
  const desktop = process.env.AGENT_COMPANION_DESKTOP_DIR;
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, 'config.json'), JSON.stringify({ lastKnownAccountUuid: ACCT }));
  const put = (acct, tasks, recordedSkips) => {
    const d = join(desktop, 'claude-code-sessions', acct, 'org1');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'scheduled-tasks.json'), JSON.stringify({ scheduledTasks: tasks, recordedSkips }));
  };
  const rec = { id: 'alpha', filePath: join(fx.dir, '.claude', 'scheduled-tasks', 'alpha', 'SKILL.md'), cronExpression: '0 8 * * *', enabled: true, cwd: join(fx.dir, 'work'), lastRunAt, ...app };
  put(ACCT, [rec], skips || {});
  if (otherSkips) put(OTHER, [rec], otherSkips);
  for (const [name, text] of Object.entries(skills)) {
    mkdirSync(join(fx.dir, '.claude', 'scheduled-tasks', name), { recursive: true });
    writeFileSync(join(fx.dir, '.claude', 'scheduled-tasks', name, 'SKILL.md'), text);
  }
  const lines = [];
  const s = (ts, pct, resets = iso(NOW + 2 * 86400000), acct = ACCT) => lines.push(JSON.stringify({ ts: iso(ts), source: 'get_usage', weekly_pct: pct, acct, weekly_resets_at: resets }));
  if (samples === 'limit') { s(NOW - 30 * H, 40); s(NOW - 1.5 * H, 99.5); s(NOW - 1 * H, 100); }
  if (samples === 'below') { s(NOW - 3 * H, 60); s(NOW - 1 * H, 61); }
  if (samples === 'other-account') { s(NOW - 3 * H, 100, undefined, OTHER); s(NOW - 1 * H, 100, undefined, OTHER); s(NOW - 2 * H, 10); }
  if (samples === 'expired') { s(NOW - 3 * H, 100, iso(NOW - H)); s(NOW - 1 * H, 100, iso(NOW - H)); }
  if (samples === 'ok-after-slot') { s(NOW - 30 * H, 99.5); s(SLOT + 600000, 50); s(NOW - 1 * H, 100); }
  if (lines.length) { mkdirSync(join(fx.stateDir, 'state'), { recursive: true }); writeFileSync(join(fx.stateDir, 'state', 'plan-meter-samples.jsonl'), `${lines.join('\n')}\n`); }
  if (optin !== null) process.env[OPT] = typeof optin === 'string' ? optin : JSON.stringify(optin);
  const out = [];
  const calls = [];
  const stub = (result = {}) => async (p) => { calls.push(p); return { status: 'done', ok: true, exit: 0, usd: 0.42, text: 'did the task', model: 'claude-sonnet-x', reason: '', ...result }; };
  const runs = () => { try { return readFileSync(join(fx.stateDir, 'state', 'api-task', 'runs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const claim = (slot = SLOT, task = 'alpha') => join(fx.stateDir, 'state', 'api-task', 'claims', `${task}@${slot}`);
  const cli = (argv, opts = {}) => main(['--now', iso(NOW), ...argv], { out: (l) => out.push(l), env: {}, ...opts });
  return { fx, out, calls, stub, runs, claim, cli, done() { delete process.env[OPT]; fx.cleanup(); } };
}

test('opt-in off: nothing is read, run or logged', async () => {
  const w = world({ optin: null });
  try {
    assert.equal(await w.cli(['sweep'], { runWorker: w.stub() }), 0);
    assert.match(w.out.join('\n'), /nothing to do \(0 tasks opted in\)/);
    assert.equal(w.calls.length, 0);
    assert.deepEqual(w.runs(), []);
    assert.equal(existsSync(w.claim()), false);
  } finally { w.done(); }
});

test('at the limit with a missed slot: the task runs once, is claimed, logged and its result saved', async () => {
  const w = world();
  try {
    assert.equal(await w.cli(['sweep'], { runWorker: w.stub() }), 0);
    assert.equal(w.calls.length, 1);
    const p = w.calls[0];
    assert.equal(p.allowPush, false);
    assert.equal(p.maxUsd, 3);
    assert.equal(p.model, 'sonnet');
    assert.equal(p.cwd, join(w.fx.dir, 'work'));
    assert.match(p.prompt, /Check the build and write the result to out\.txt\./);
    assert.match(p.prompt, /skip that line/);
    assert.doesNotMatch(p.prompt, /description: a test task/, 'the frontmatter is not part of the brief');
    assert.match(p.system, /Do not push/);
    assert.ok(existsSync(w.claim()), 'the claim stays after a run that spent');
    const [row] = w.runs();
    assert.deepEqual(Object.keys(row).filter((k) => k !== 'v'), ['t', 'task', 'slot', 'action', 'outcome', 'target', 'model', 'usd', 'reason']);
    assert.equal(row.task, 'alpha'); assert.equal(row.slot, iso(SLOT)); assert.equal(row.action, 'run'); assert.equal(row.outcome, 'done');
    assert.equal(row.target, 'primary'); assert.equal(row.model, 'claude-sonnet-x'); assert.equal(row.usd, 0.42);
    assert.equal(readFileSync(join(w.fx.stateDir, 'state', 'api-task', 'results', `alpha@${SLOT}.txt`), 'utf8'), 'did the task');
    // a second sweep: the slot is claimed, nothing runs again
    assert.equal(await w.cli(['sweep'], { runWorker: w.stub() }), 0);
    assert.equal(w.calls.length, 1);
    assert.match(w.out.at(-1), /nothing to do/);
  } finally { w.done(); }
});

test('the opt-in entry sets push, cap, model and cwd; the option sets the default cap', async () => {
  const w = world({ app: { cwd: undefined }, optin: { alpha: { allowPush: true, maxUsd: 1.5, model: 'haiku', cwd: '/some/repo', allowRead: [], allowWrite: [] } } });
  try {
    await w.cli(['sweep'], { runWorker: w.stub() });
    const p = w.calls[0];
    assert.equal(p.allowPush, true); assert.equal(p.maxUsd, 1.5); assert.equal(p.model, 'haiku');
    assert.match(p.cwd.replace(/\\/g, '/'), /\/some\/repo$/);
    assert.doesNotMatch(p.system, /Do not push/);
  } finally { w.done(); }
});

test('not at the limit: nothing runs (below the limit, another account at the limit, a reading whose week reset)', async () => {
  for (const samples of ['below', 'other-account', 'expired', 'none']) {
    const w = world({ samples });
    try {
      assert.equal(await w.cli(['sweep'], { runWorker: w.stub() }), 0, samples);
      assert.equal(w.calls.length, 0, samples);
    } finally { w.done(); }
  }
});

test('a reading below the limit after the slot: the plan could have run it, so the API does not', async () => {
  const w = world({ samples: 'ok-after-slot' });
  try { await w.cli(['sweep'], { runWorker: w.stub() }); assert.equal(w.calls.length, 0); } finally { w.done(); }
});

test('the plan already ran the slot: no run; a run inside the limit window does not count', async () => {
  const a = world({ lastRunAt: SLOT + 60000 });
  try { await a.cli(['sweep'], { runWorker: a.stub() }); assert.equal(a.calls.length, 0, 'ran at 08:01, before the limit began'); } finally { a.done(); }
  const b = world({ lastRunAt: NOW - 30 * 60000 });
  try { await b.cli(['sweep'], { runWorker: b.stub() }); assert.equal(b.calls.length, 1, 'a run after the limit began was a limited run'); } finally { b.done(); }
});

test('a slot younger than the grace, or older than the max age, is left alone', async () => {
  const w = world();
  try {
    await w.cli(['--now', iso(SLOT + 10 * 60000), 'sweep'], { runWorker: w.stub() });
    assert.equal(w.calls.length, 0, '10 minutes after the slot is inside the 30 minute grace');
  } finally { w.done(); }
  const old = world({ app: { cronExpression: '0 8 * * 1' } }); // Monday: 2026-11-28 is a Saturday, last Monday is 5 days back
  try { await old.cli(['sweep'], { runWorker: old.stub() }); assert.equal(old.calls.length, 0); } finally { old.done(); }
});

test('the slot already ran on the API: no re-run, and check says stop', async () => {
  const w = world();
  try {
    mkdirSync(join(w.fx.stateDir, 'state', 'api-task', 'claims'), { recursive: true });
    writeFileSync(w.claim(), '{}');
    await w.cli(['sweep'], { runWorker: w.stub() });
    assert.equal(w.calls.length, 0);
    assert.equal(await w.cli(['run', 'alpha'], { runWorker: w.stub() }), 0);
    assert.equal(w.calls.length, 0, 'a manual run does not take a claimed slot either');
    assert.equal(await w.cli(['check', 'alpha']), 1);
    assert.match(w.out.at(-1), /already ran on the API \(stop\)/);
  } finally { w.done(); }
});

test('a task that needs a connector is refused with the reason, claims nothing and is logged once', async () => {
  const w = world({ skills: { alpha: SKILL('', 'Read my mail with mcp__mail__search_threads and summarise it.') } });
  try {
    await w.cli(['sweep'], { runWorker: w.stub() });
    await w.cli(['sweep'], { runWorker: w.stub() });
    assert.equal(w.calls.length, 0);
    assert.equal(existsSync(w.claim()), false);
    assert.match(w.out.join('\n'), /alpha: refuse refused_needs; needs connector or MCP tools/);
    const rows = w.runs();
    assert.equal(rows.length, 1, 'an identical refusal is not logged twice');
    assert.equal(rows[0].action, 'refuse'); assert.equal(rows[0].outcome, 'refused_needs'); assert.match(rows[0].reason, /mcp__/);
  } finally { w.done(); }
});

test('the needs scan: browser, Artifact and web tools refuse; the findings block, api-needs and api-fallback are honoured', () => {
  const f = (t) => { const s = splitSkill(t); return needsReason(s.front, s.body); };
  assert.match(f(SKILL('', 'Open it with claude-in-chrome.')), /browser/);
  assert.match(f(SKILL('', 'Publish an Artifact.')), /Artifact/);
  assert.match(f(SKILL('', 'Use WebSearch for it.')), /WebSearch/);
  assert.equal(f(SKILL('', 'Plain shell work.\n<!-- findings-report BEGIN 2026-11-19 -->\nNever call PushNotification.\n<!-- findings-report END -->\nMore.')), null);
  assert.equal(f(SKILL('api-needs: shell, files\n', 'mentions mcp__x__y in prose')), null);
  assert.match(f(SKILL('api-needs: shell, browser\n', 'x')), /browser/);
  assert.match(f(SKILL('api-fallback: no\n', 'x')), /api-fallback: no/);
});

test('every target capped: no run, the claim is released, the reason is logged once', async () => {
  const w = world();
  try {
    const capped = w.stub({ status: 'refused_budget', ok: false, exit: 3, usd: 0, text: '', reason: 'api-credits decide workers: plan (every target is capped)', notes: ['target primary is capped', 'target second is capped'] });
    await w.cli(['sweep'], { runWorker: capped });
    await w.cli(['sweep'], { runWorker: capped });
    assert.equal(w.calls.length, 2, 'the governor is asked again on the next sweep');
    assert.equal(existsSync(w.claim()), false, 'nothing was spent, so the slot is free again');
    const rows = w.runs();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'refused_budget');
    assert.match(rows[0].reason, /capped/);
    assert.match(rows[0].reason, /target second is capped/);
  } finally { w.done(); }
});

test('a failed run that spent keeps its claim (no slot runs twice); one that spent nothing releases it', async () => {
  const w = world();
  try {
    await w.cli(['sweep'], { runWorker: w.stub({ status: 'failed', ok: false, exit: 4, usd: 0.8, reason: 'the SDK run threw: boom' }) });
    assert.ok(existsSync(w.claim()));
    assert.equal(await w.cli(['check', 'alpha']), 1);
  } finally { w.done(); }
  const z = world();
  try {
    assert.equal(await z.cli(['sweep'], { runWorker: z.stub({ status: 'failed', ok: false, exit: 4, usd: 0, reason: 'no key' }) }), 4);
    assert.equal(existsSync(z.claim()), false);
    assert.equal(await z.cli(['check', 'alpha']), 0);
  } finally { z.done(); }
});

test('--dry-run: says what would run, calls nothing, claims nothing, logs nothing', async () => {
  const w = world();
  try {
    assert.equal(await w.cli(['sweep', '--dry-run'], { runWorker: w.stub() }), 0);
    assert.match(w.out.join('\n'), /alpha: dry-run would-run; would run on sonnet, cap \$3/);
    assert.equal(await w.cli(['run', 'alpha', '--dry-run'], { runWorker: w.stub() }), 0);
    assert.match(w.out.at(-1), /dry-run would-run/);
    assert.equal(w.calls.length, 0);
    assert.equal(existsSync(w.claim()), false);
    assert.deepEqual(w.runs(), []);
  } finally { w.done(); }
});

test('a recorded global_limit skip of this account runs the task without a meter reading; another account\'s does not', async () => {
  const a = world({ samples: 'none', skips: { alpha: [{ at: SLOT + 60000, reason: 'global_limit' }] } });
  try { await a.cli(['sweep'], { runWorker: a.stub() }); assert.equal(a.calls.length, 1); assert.equal(a.runs()[0].outcome, 'done'); } finally { a.done(); }
  const b = world({ samples: 'none', otherSkips: { alpha: [{ at: SLOT + 60000, reason: 'global_limit' }] } });
  try { await b.cli(['sweep'], { runWorker: b.stub() }); assert.equal(b.calls.length, 0); } finally { b.done(); }
  const c = world({ samples: 'none', skips: { alpha: [{ at: SLOT + 60000, reason: 'other_reason' }] } });
  try { await c.cli(['sweep'], { runWorker: c.stub() }); assert.equal(c.calls.length, 0); } finally { c.done(); }
});

// The real shape of the app's scheduled-tasks.json (checked 2026-11-28): lastRunAt and lastScheduledFor are ISO strings, fireAt (one-shot
// tasks, no cronExpression) and recordedSkips[].at are epoch milliseconds numbers.
test('the app file as written: ISO lastRunAt/lastScheduledFor, numeric fireAt and skip times', async () => {
  const a = world({ lastRunAt: iso(SLOT + 60000), app: { lastScheduledFor: iso(SLOT) } });
  try { await a.cli(['sweep'], { runWorker: a.stub() }); assert.equal(a.calls.length, 0, 'an ISO lastRunAt after the slot, before the limit: the plan ran it'); } finally { a.done(); }
  const b = world({ lastRunAt: iso(NOW - 30 * 60000) });
  try { await b.cli(['sweep'], { runWorker: b.stub() }); assert.equal(b.calls.length, 1, 'an ISO lastRunAt inside the limit window is a limited run'); } finally { b.done(); }
  const c = world({ app: { cronExpression: undefined, fireAt: SLOT } });
  try { await c.cli(['sweep'], { runWorker: c.stub() }); assert.equal(c.calls.length, 1, 'a one-shot task with a numeric fireAt'); assert.equal(c.runs()[0].slot, iso(SLOT)); } finally { c.done(); }
  const d = world({ app: { lastScheduledFor: iso(SLOT) } });
  try { await d.cli(['check', 'alpha']); assert.equal(await d.cli(['check', 'alpha']), 0); mkdirSync(join(d.claim(SLOT), '..'), { recursive: true }); writeFileSync(d.claim(SLOT), '{}'); assert.equal(await d.cli(['check', 'alpha']), 1, 'the ISO lastScheduledFor slot is read'); } finally { d.done(); }
});

test('run <task>: needs the opt-in; runs the latest slot without a limit signal', async () => {
  const w = world({ samples: 'below', optin: { beta: true } });
  try {
    assert.equal(await w.cli(['run', 'alpha'], { runWorker: w.stub() }), 3);
    assert.match(w.out.at(-1), /not opted in/);
  } finally { w.done(); }
  const v = world({ samples: 'below' });
  try {
    assert.equal(await v.cli(['run', 'alpha'], { runWorker: v.stub() }), 0);
    assert.equal(v.calls.length, 1);
    assert.equal(v.runs()[0].slot, iso(SLOT));
  } finally { v.done(); }
});

test('disabled in the app, unknown to the app, or without a working directory: not run', async () => {
  const d = world({ app: { enabled: false } });
  try { await d.cli(['sweep'], { runWorker: d.stub() }); assert.equal(d.calls.length, 0); } finally { d.done(); }
  const u = world({ optin: { ghost: true } });
  try { await u.cli(['sweep'], { runWorker: u.stub() }); assert.equal(u.calls.length, 0); } finally { u.done(); }
  const n = world({ app: { cwd: undefined } });
  try {
    await n.cli(['sweep'], { runWorker: n.stub() });
    assert.equal(n.calls.length, 0);
    assert.equal(n.runs()[0].outcome, 'refused_cwd');
  } finally { n.done(); }
});

test('an invalid option value: sweep exits 2 and says why', async () => {
  const w = world({ optin: '{not json' });
  try { assert.equal(await w.cli(['sweep'], { runWorker: w.stub() }), 2); assert.match(w.out.join('\n'), /not valid JSON/); } finally { w.done(); }
});

test('check exit codes: 0 with no claim, for an unknown task, a bad name or no app data; 1 for a claimed slot or the lastScheduledFor slot', async () => {
  const w = world({ app: { lastScheduledFor: SLOT - 86400000 } });
  try {
    assert.equal(await w.cli(['check', 'alpha']), 0);
    assert.match(w.out.at(-1), /no API run for this slot \(continue\)/);
    assert.equal(await w.cli(['check', 'ghost']), 0);
    assert.equal(await w.cli(['check', '../etc']), 0);
    // the claim for yesterday's slot answers a prompt that was started for yesterday's slot
    mkdirSync(join(w.fx.stateDir, 'state', 'api-task', 'claims'), { recursive: true });
    writeFileSync(w.claim(SLOT - 86400000), '{}');
    assert.equal(await w.cli(['check', 'alpha']), 1);
    assert.equal(await w.cli(['check']), 2, 'a missing task name is a usage error');
    assert.equal(await w.cli(['bogus']), 2);
  } finally { w.done(); }
});

test('status lists the limit, the verdicts and the latest rows', async () => {
  const w = world();
  try {
    await w.cli(['run', 'alpha'], { runWorker: w.stub() });
    w.out.length = 0;
    assert.equal(await w.cli(['status']), 0);
    const text = w.out.join('\n');
    assert.match(text, /limit: at 100% until/);
    assert.match(text, /alpha: skip \(claimed\)/);
    assert.match(text, /run .* alpha run\/done/);
    w.out.length = 0;
    await w.cli(['status', '--json']);
    assert.equal(JSON.parse(w.out[0]).tasks[0].task, 'alpha');
  } finally { w.done(); }
});

test('through the real runWorker with a fake SDK: the cap, push permission and per-turn booking arrive', async () => {
  const w = world({ optin: { alpha: { allowPush: true, maxUsd: 2 } } });
  const KEY = 'sk-ant-api03-SENTINEL-task-do-not-leak-0123456789';
  const CFG = { budget: 200, cycleDay: 1, shares: { ...DEFAULT_SHARES }, keySource: 'env:AC_API_KEY', reviewRatio: 0.5, itemEstimate: 2 };
  const seen = [];
  const sdk = { query(args) { seen.push(args); return (async function* () {
    yield { type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY', tools: WORKER_TOOLS };
    yield { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'done it' }], usage: { input_tokens: 1000, output_tokens: 500 } } };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'all done', total_cost_usd: 0.01, num_turns: 1, errors: [] };
  })(); } };
  const spent = []; const recorded = [];
  const credits = { decide: () => ({ decision: 'api', reason: 'ok' }), spend: (c, usd) => spent.push([c, usd]), record: (c, usd, meta, t, booked) => recorded.push({ c, usd, meta, booked }) };
  try {
    const code = await w.cli(['sweep'], { env: { AC_API_KEY: KEY, AC_API_WORKERS_WORKSPACE_ID: 'wrkspc_workers1', PATH: '/bin' }, workerInject: { cfg: CFG, credits, sdk, configDir: '', opusPolicy: 'sonnet', signals: false } });
    assert.equal(code, 0, w.out.join('\n'));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.maxBudgetUsd, 2);
    assert.match(seen[0].options.systemPrompt.append, /git push is allowed/);
    assert.equal(spent.length >= 1, true, 'spend is booked per turn');
    assert.equal(recorded[0].c, 'workers');
    assert.equal(w.runs()[0].outcome, 'done');
    assert.doesNotMatch(readFileSync(join(w.fx.stateDir, 'state', 'api-task', 'runs.jsonl'), 'utf8'), /SENTINEL/);
  } finally { w.done(); }
});

test('cron parsing: lists, ranges, steps, day of week, and the either-or rule of day and weekday', () => {
  const c = parseCron('*/15 8-9 * * 1,3');
  const at = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi).getTime();
  // 2026-11-30 is a Monday
  assert.equal(lastOccurrence(c, at(2026, 10, 30, 9, 40), at(2026, 10, 29, 0, 0)), at(2026, 10, 30, 9, 30));
  assert.equal(lastOccurrence(c, at(2026, 10, 30, 7, 0), at(2026, 10, 30, 0, 0)), null);
  assert.equal(parseCron('61 * * * *'), null);
  assert.equal(parseCron('* * *'), null);
  const either = parseCron('0 8 1 * 1'); // the 1st OR a Monday
  assert.equal(lastOccurrence(either, at(2026, 10, 30, 8, 0), at(2026, 10, 30, 0, 0)), at(2026, 10, 30, 8, 0));
  assert.equal(lastOccurrence(either, at(2026, 11, 1, 8, 0), at(2026, 11, 1, 0, 0)), at(2026, 11, 1, 8, 0));
  assert.equal(lastOccurrence(either, at(2026, 11, 7, 8, 0), at(2026, 11, 7, 0, 0)), at(2026, 11, 7, 8, 0));
  assert.equal(lastOccurrence(either, at(2026, 11, 2, 8, 0), at(2026, 11, 2, 0, 0)), null);
});

test('parseOptIn: true, objects, false and bad entries; limitState tail', () => {
  const r = parseOptIn(JSON.stringify({ a: true, b: { allowPush: true, maxUsd: 2 }, c: false, 'bad name': true, d: { maxUsd: -1 }, e: { allowWrite: ['/'] } }));
  assert.deepEqual(Object.keys(r.tasks), ['a', 'b']);
  assert.equal(r.tasks.b.allowPush, true); assert.equal(r.tasks.a.allowPush, false);
  assert.equal(r.errors.length, 3);
  assert.deepEqual(parseOptIn('').tasks, {});
  const mk = (tMs, weekly, resets) => ({ tMs, weekly, weeklyResetsAt: resets, acct: null });
  const rs = iso(NOW + H);
  const st = limitState([mk(NOW - 5 * H, 50, rs), mk(NOW - 3 * H, 99, rs), mk(NOW - 1 * H, 100, rs)], null, NOW, 99);
  assert.equal(st.atLimit, true); assert.equal(st.limitSince, NOW - 3 * H); assert.equal(st.prevOkAt, NOW - 5 * H);
  assert.equal(limitState([mk(NOW - 1 * H, 100, iso(NOW - 1000))], null, NOW, 99).atLimit, false);
});

// 0.31.81 review fixes. Adds a second task record (and its task file) under an account's app folder.
function addTask(w, acct, name, org = 'org2') {
  const d = join(process.env.AGENT_COMPANION_DESKTOP_DIR, 'claude-code-sessions', acct, org);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'scheduled-tasks.json'), JSON.stringify({ scheduledTasks: [{ id: name, filePath: join(w.fx.dir, '.claude', 'scheduled-tasks', name, 'SKILL.md'), cronExpression: '0 8 * * *', enabled: true, cwd: join(w.fx.dir, 'work'), lastRunAt: null }], recordedSkips: {} }));
  mkdirSync(join(w.fx.dir, '.claude', 'scheduled-tasks', name), { recursive: true });
  writeFileSync(join(w.fx.dir, '.claude', 'scheduled-tasks', name, 'SKILL.md'), SKILL());
}

test('a signal during a run stops the sweep: no further task starts, the reason is logged, the exit is non-zero', async () => {
  const w = world({ optin: { alpha: true, beta: true } });
  addTask(w, ACCT, 'beta');
  try {
    const code = await w.cli(['sweep'], { runWorker: w.stub({ status: 'failed', ok: false, exit: 4, usd: 0.2, signaled: true, reason: 'the run was stopped by a signal' }) });
    assert.equal(code, 4);
    assert.equal(w.calls.length, 1, 'beta never started');
    const text = w.out.join('\n');
    assert.match(text, /stopped by a signal during alpha/);
    assert.match(text, /not started: beta/);
    const rows = w.runs();
    assert.ok(rows.some((r) => r.action === 'stop' && r.outcome === 'stopped_signal' && /beta/.test(r.reason)));
    assert.equal(rows.some((r) => r.task === 'beta'), false);
  } finally { w.done(); }
});

test('account scoping: a task that exists only under another account is refused, never run, even when this account is at its limit', async () => {
  const w = world({ optin: { gamma: true } });
  addTask(w, OTHER, 'gamma');
  try {
    assert.equal(await w.cli(['sweep'], { runWorker: w.stub() }), 0);
    assert.equal(w.calls.length, 0);
    assert.match(w.out.join('\n'), /gamma: refuse refused_other-account; .*another account/);
    assert.ok(w.runs().some((r) => r.task === 'gamma' && r.outcome === 'refused_other-account'));
    w.out.length = 0;
    assert.equal(await w.cli(['run', 'gamma'], { runWorker: w.stub() }), 3);
    assert.match(w.out.join('\n'), /another account/);
    assert.equal(w.calls.length, 0);
  } finally { w.done(); }
});

test('account scoping: another account\'s plan run of the same task does not hide this account\'s missed slot', async () => {
  const w = world({ otherSkips: {}, lastRunAt: null });
  const f = join(process.env.AGENT_COMPANION_DESKTOP_DIR, 'claude-code-sessions', OTHER, 'org1', 'scheduled-tasks.json');
  const j = JSON.parse(readFileSync(f, 'utf8')); j.scheduledTasks[0].lastRunAt = SLOT + 60000; writeFileSync(f, JSON.stringify(j));
  try {
    assert.equal(await w.cli(['sweep'], { runWorker: w.stub() }), 0);
    assert.equal(w.calls.length, 1);
  } finally { w.done(); }
});

test('a claim that cannot be written is logged with its error code and skipped, not treated as claimed', async () => {
  const w = world();
  mkdirSync(join(w.fx.stateDir, 'state', 'api-task'), { recursive: true });
  writeFileSync(join(w.fx.stateDir, 'state', 'api-task', 'claims'), 'a file where the claims folder should be');
  try {
    const code = await w.cli(['sweep'], { runWorker: w.stub() });
    assert.equal(code, 4);
    assert.equal(w.calls.length, 0);
    const row = w.runs().find((r) => r.task === 'alpha');
    assert.equal(row.outcome, 'claim_error');
    assert.match(row.reason, /claim could not be written \([A-Z]+\)/);
    assert.doesNotMatch(row.reason, /another run/);
  } finally { w.done(); }
});

test('a task named like an Object.prototype member is not opted in', async () => {
  const w = world({ optin: { alpha: true } });
  try {
    for (const n of ['constructor', 'toString', 'hasOwnProperty']) {
      w.out.length = 0;
      assert.equal(await w.cli(['run', n], { runWorker: w.stub() }), 3, n);
      assert.match(w.out.join('\n'), /not opted in/);
    }
    assert.equal(w.calls.length, 0);
  } finally { w.done(); }
});
