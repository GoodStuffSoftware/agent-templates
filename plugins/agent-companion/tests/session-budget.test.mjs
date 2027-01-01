// Session budget advisory: hooks/lib/session-budget.mjs adds up the plan units
// of a WHOLE session (the lead plus every subagent) and hooks/runaway-notice.mjs
// delivers one notice per crossed multiple of session_budget_units, on the
// runaway-notice path (UserPromptSubmit, PostToolUse ^Agent$). Advice only.
//
// Unit arithmetic used below: a plan unit is a token count priced at Sonnet 5
// rates times the model's weight from config/plan-weights.json (plus the per-user override). Sonnet 5 output is
// $10/MTok, so 1M sonnet output tokens = 10 units and 1M opus output tokens = 10 x the opus weight (15 at 1.5, which the
// timing tests pin with opus15() so they do not move when the shipped weight is refitted).

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl, PLUGIN_ROOT } from './helpers.mjs';
import { telemetryDir, stateDir, stateRoot } from '../hooks/lib/context.mjs';
import {
  planUnitsOf, checkSessionBudget, scanSession, budgetNoticeText, weeklyPlanUnits, SESSION_BUDGET_DEFAULT_UNITS, weeklyWarnMarks,
} from '../hooks/lib/session-budget.mjs';
import { usageOf } from '../hooks/lib/runaway.mjs';
import { _resetPlanWeightsForTests, unitsPerPercent, modelWeight } from '../hooks/lib/plan-allowance.mjs';
import { hooksConfig } from './lib/registrations.mjs';

const SID = 'sess-budget';
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5';

// Pin a per-user override of the plan weights in the fixture's state root (hooks run as children read it too).
function override(obj) {
  writeFileSync(join(stateRoot(), 'plan-weights.json'), JSON.stringify(obj));
  _resetPlanWeightsForTests();
}
const opus15 = () => override({ models: { opus: { weight: 1.5 } } });

// One assistant request, written the streaming way: two lines sharing a requestId.
function req(id, model, output, extra = {}) {
  const base = { type: 'assistant', requestId: id, message: { id: `msg_${id}`, model, usage: { input_tokens: 0, output_tokens: 1, ...extra } } };
  return [base, { ...base, message: { ...base.message, usage: { ...base.message.usage, output_tokens: output } } }]
    .map((l) => JSON.stringify(l)).join('\n') + '\n';
}

function layout(fx) {
  const proj = join(fx.dir, 'projects', 'proj-b');
  const sub = join(proj, SID, 'subagents');
  mkdirSync(sub, { recursive: true });
  return { lead: join(proj, `${SID}.jsonl`), sub };
}

const prompt = (lead, extra = {}) => ({
  hook_event_name: 'UserPromptSubmit', session_id: SID, transcript_path: lead, prompt: 'go', ...extra,
});
const notice = (r) => r.json?.hookSpecificOutput?.additionalContext || '';

test('plan units use the plan-weights pricing: Sonnet 5 rates x the model weight', () => {
  const fx = makeFixture();
  try {
    // The first row of the 2026-10-02 usage ledger: opus, 266 output, 69966 1h cache write -> 0.4238 units at Opus 1.5.
    const u = usageOf({ input_tokens: 2, output_tokens: 266, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 69966 } });
    opus15();
    const r = planUnitsOf(u, 'claude-opus-5');
    assert.ok(Math.abs(r.units - 0.4238) < 0.0005, `got ${r.units}`);
    assert.equal(r.estimated, false, 'opus is a measured weight');
    assert.ok(Math.abs(planUnitsOf({ output: 1e6 }, SONNET).units - 10) < 1e-9);
    assert.ok(Math.abs(planUnitsOf({ output: 1e6 }, OPUS).units - 15) < 1e-9);
    // No override: the shipped weight, whatever it is now.
    rmSync(join(stateRoot(), 'plan-weights.json'));
    _resetPlanWeightsForTests();
    const w = modelWeight('opus').weight;
    assert.ok(Math.abs(planUnitsOf({ output: 1e6 }, OPUS).units - 10 * w) < 1e-9);
  } finally { _resetPlanWeightsForTests(); fx.cleanup(); }
});

test('a model whose weight is only assumed (haiku) is counted and flagged estimated; an unpriced model is null', () => {
  const haiku = planUnitsOf({ output: 1e6 }, 'claude-haiku-4-5');
  assert.equal(haiku.estimated, true);
  assert.ok(Math.abs(haiku.units - 5) < 1e-9, 'haiku output: 1M x 5 x $2/M x the assumed weight 0.5');
  assert.equal(planUnitsOf({ output: 1e6 }, 'claude-mystery-1'), null);
});

test('the notice text carries the units, the share of the week and what helps, not a hand-off', () => {
  const t = budgetNoticeText(700);
  assert.match(t, /This session, including its subagents, has used about 700 plan units \(~24% of a ~2,860-unit week\)\./);
  assert.ok(t.includes('A hand-off to a fresh session does not save usage; let auto-compaction handle context.'));
  assert.match(t, /fewer and smaller spawns: pick the lowest rung that fits, brief tightly, cap fan-out/);
  assert.match(t, /Hand over only when a fresh session is required \(a plugin version change\) or the job ends\./);
  assert.doesNotMatch(t, /offer the operator a hand-off|finish the phase/);
  assert.ok(Math.abs(weeklyPlanUnits() - 2860) < 1e-6, 'the week is 100 x the 28.6 units per 1%');
  assert.equal(SESSION_BUDGET_DEFAULT_UNITS, 350);
});

test('lead plus subagents are summed; one notice per crossed multiple, delivered once on UserPromptSubmit', () => {
  const fx = makeFixture();
  try {
    const { lead, sub } = layout(fx);
    const env = { CLAUDE_PLUGIN_OPTION_SESSION_BUDGET_UNITS: '10' };
    opus15();
    writeFileSync(lead, req('l1', OPUS, 400000)); // 6 units: under the threshold
    assert.equal(notice(runHook('hooks/runaway-notice.mjs', prompt(lead), { env })), '', 'under: nothing');

    appendFileSync(lead, req('l2', OPUS, 400000)); // lead 12 -> level 10
    const first = runHook('hooks/runaway-notice.mjs', prompt(lead), { env });
    assert.match(notice(first), /about 12 plan units/);
    assert.equal(first.json.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.equal(notice(runHook('hooks/runaway-notice.mjs', prompt(lead), { env })), '', 'same level: not again');

    // A subagent's usage counts toward the SAME session total: 12 + 8 = 20 -> level 20.
    writeFileSync(join(sub, 'agent-a1.jsonl'), req('s1', SONNET, 800000));
    assert.match(notice(runHook('hooks/runaway-notice.mjs', prompt(lead), { env })), /about 20 plan units/);
    assert.equal(notice(runHook('hooks/runaway-notice.mjs', prompt(lead), { env })), '');

    // Skipping several multiples at once is still ONE notice.
    appendFileSync(join(sub, 'agent-a1.jsonl'), req('s2', SONNET, 3000000)); // +30 -> 50
    const jump = notice(runHook('hooks/runaway-notice.mjs', prompt(lead), { env }));
    assert.match(jump, /about 50 plan units/);
    assert.equal((jump.match(/This session, including its subagents/g) || []).length, 1);

    const rows = readJsonl(join(telemetryDir(), 'session-budget.jsonl'));
    assert.deepEqual(rows.map((r) => r.level), [10, 20, 50]);
    assert.equal(rows[2].threshold, 10);
    assert.equal(rows[2].transcripts, 2);
    assert.equal(rows[2].scan_complete, true);
  } finally { fx.cleanup(); }
});

test('delivered after a foreground Agent returns (PostToolUse ^Agent$), lead only', () => {
  const fx = makeFixture();
  try {
    const { lead, sub } = layout(fx);
    const env = { CLAUDE_PLUGIN_OPTION_SESSION_BUDGET_UNITS: '10' };
    opus15();
    writeFileSync(lead, req('l1', OPUS, 100000));
    writeFileSync(join(sub, 'agent-a1.jsonl'), req('s1', OPUS, 900000)); // 1.5 + 13.5 = 15
    const post = { ...prompt(lead), hook_event_name: 'PostToolUse', tool_name: 'Agent' };
    const fromSub = runHook('hooks/runaway-notice.mjs', { ...post, agent_id: 'a1', agent_type: 'general-purpose' }, { env });
    assert.equal(fromSub.stdout.trim(), '', 'a payload from inside a subagent never scans or drains');
    assert.equal(existsSync(join(stateDir(), 'session-budget')), false);
    const lead1 = runHook('hooks/runaway-notice.mjs', post, { env });
    assert.equal(lead1.json.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(notice(lead1), /about 15 plan units/);
  } finally { fx.cleanup(); }
});

// 0.31.77: option claude_accounts set: a session across an account switch is split at the switch, each part against that account's own limit.
test('accounts: a session across a switch is split by account; each part is read against its own limit; an unlisted account is its own clause; unset keeps the plain scan', () => {
  const fx = makeFixture();
  const saved = process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS;
  try {
    const { lead } = layout(fx);
    const sw = join(fx.dir, '.claude', 'session-sync', 'accounts', 'switch-history.json');
    mkdirSync(join(sw, '..'), { recursive: true });
    writeFileSync(sw, JSON.stringify([
      { at: '2026-10-09T00:00:00.000Z', acct: 'acct-fake-aaa' }, { at: '2026-10-10T12:00:00.000Z', acct: 'acct-fake-bbb' }, { at: '2026-10-11T12:00:00.000Z', acct: 'acct-fake-zzz' },
    ]));
    const at = (id, iso, out) => req(id, SONNET, out).split('\n').filter(Boolean).map((l) => JSON.stringify({ ...JSON.parse(l), timestamp: iso })).join('\n') + '\n';
    writeFileSync(lead, at('a1', '2026-10-10T09:00:00Z', 5000000) + at('b1', '2026-10-10T15:00:00Z', 6000000) + at('z1', '2026-10-11T13:00:00Z', 1000000));
    const NOWT = Date.parse('2026-10-12T00:00:00Z');
    let last;
    const scan = () => { last = { files: {} }; return scanSession({ sessionId: SID, transcriptPath: lead, deadline: Date.now() + 60000, state: last }); };

    delete process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS;
    const plain = scan();
    assert.equal('byAcct' in plain, false, 'option unset: no per-account figure');
    assert.equal(/"acct"|"ts"/.test(JSON.stringify(last)), false, 'option unset: nothing extra saved');

    process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = JSON.stringify([
      { id: 'acct-fake-aaa', label: 'first', weekResetUtc: 'Fri 16:00', weeklyLimitUnits: 1000 },
      { id: 'acct-fake-bbb', label: 'second', weekResetUtc: 'Wed 22:00', weeklyLimitUnits: 2000 },
    ]);
    const r = scan();
    assert.equal(r.total, plain.total, 'the total does not change');
    assert.deepEqual(Object.fromEntries(Object.entries(r.byAcct).map(([k, v]) => [k, Math.round(v)])), { 'acct-fake-aaa': 50, 'acct-fake-bbb': 60, '': 10 });
    const text = budgetNoticeText(r.total, r.byAcct, NOWT);
    assert.match(text, /about 120 plan units across accounts \(account first 50 units, ~5% of its ~1,000-unit week; account second 60 units, ~3% of its ~2,000-unit week; 10 units not attributed to a listed account\)/);

    // one listed account only (the unlisted part is not there): the usual sentence, with that account's week and label
    writeFileSync(lead, at('a1', '2026-10-10T09:00:00Z', 5000000));
    const one = scan();
    assert.match(budgetNoticeText(one.total, one.byAcct, NOWT), /about 50 plan units \(~5% of a ~1,000-unit week, account first\)/);
    // a byAcct holding no listed account: the usual sentence for the account signed in now
    assert.equal(budgetNoticeText(50, { '': 50 }, NOWT), budgetNoticeText(50));
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS; else process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = saved;
    fx.cleanup();
  }
});

test('session_budget_units 0 is off: nothing scanned, logged or delivered (the weekly warning off too)', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', OPUS, 5000000)); // 75 units
    const r = runHook('hooks/runaway-notice.mjs', prompt(lead), { env: { CLAUDE_PLUGIN_OPTION_SESSION_BUDGET_UNITS: '0', CLAUDE_PLUGIN_OPTION_WEEKLY_WARN_PCT: '0' } });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '');
    assert.equal(existsSync(join(telemetryDir(), 'session-budget.jsonl')), false);
    assert.equal(existsSync(join(stateDir(), 'session-budget')), false);
    // The default (350) is on: 75 units is under it, so also silent, but it does scan.
    assert.equal(runHook('hooks/runaway-notice.mjs', prompt(lead)).stdout.trim(), '');
    assert.equal(existsSync(join(stateDir(), 'session-budget')), true);
  } finally { fx.cleanup(); }
});

test('advice only: the hook output has no decision, no permission decision, exit 0', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', OPUS, 2000000));
    const r = runHook('hooks/runaway-notice.mjs', prompt(lead), { env: { CLAUDE_PLUGIN_OPTION_SESSION_BUDGET_UNITS: '5' } });
    assert.equal(r.status, 0);
    assert.deepEqual(Object.keys(r.json), ['hookSpecificOutput']);
    assert.deepEqual(Object.keys(r.json.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
  } finally { fx.cleanup(); }
});

test('incremental: only appended bytes are read; a request spanning two reads is counted once at its max', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    const seen = [];
    const opts = { threshold: 1000, notify: (s, t) => seen.push(t) };
    const first = JSON.stringify({ type: 'assistant', requestId: 'r1', message: { id: 'm1', model: SONNET, usage: { output_tokens: 1 } } });
    writeFileSync(lead, `${first}\n`);
    const a = checkSessionBudget({ session_id: SID, transcript_path: lead }, opts);
    // The same request continues in the next read with more output: max, not sum.
    const second = JSON.stringify({ type: 'assistant', requestId: 'r1', message: { id: 'm1', model: SONNET, usage: { output_tokens: 1000000 } } });
    appendFileSync(lead, `${second}\n`);
    const b = checkSessionBudget({ session_id: SID, transcript_path: lead }, opts);
    assert.ok(a.total < 0.001);
    assert.ok(Math.abs(b.total - 10) < 1e-6, `got ${b.total}`);
    // A line still being written (no newline yet) is not consumed.
    appendFileSync(lead, JSON.stringify({ type: 'assistant', requestId: 'r2', message: { id: 'm2', model: SONNET, usage: { output_tokens: 1000000 } } }));
    assert.ok(Math.abs(checkSessionBudget({ session_id: SID, transcript_path: lead }, opts).total - 10) < 1e-6);
    appendFileSync(lead, '\n');
    assert.ok(Math.abs(checkSessionBudget({ session_id: SID, transcript_path: lead }, opts).total - 20) < 1e-6);
    // The same state was reused: unchanged file, same total.
    assert.ok(Math.abs(checkSessionBudget({ session_id: SID, transcript_path: lead }, opts).total - 20) < 1e-6);
  } finally { fx.cleanup(); }
});

test('a scan that hits its deadline saves progress and announces nothing until it is complete (no understated first notice)', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', SONNET, 1000000));
    const seen = [];
    const opts = { threshold: 5, notify: (s, t) => seen.push(t) };
    const cut = checkSessionBudget({ session_id: SID, transcript_path: lead }, { ...opts, deadlineMs: -1 });
    assert.equal(cut.complete, false);
    assert.equal(cut.total, 0);
    assert.equal(cut.fired, false);
    const done = checkSessionBudget({ session_id: SID, transcript_path: lead }, opts);
    assert.equal(done.complete, true);
    assert.ok(Math.abs(done.total - 10) < 1e-6);
    assert.equal(done.fired, true);
    assert.equal(seen.length, 1);
  } finally { fx.cleanup(); }
});

test('haiku and workflow-nested subagent transcripts count; an unpriced model counts as zero and is reported', () => {
  const fx = makeFixture();
  try {
    const { lead, sub } = layout(fx);
    mkdirSync(join(sub, 'workflows', 'wf_1'), { recursive: true });
    writeFileSync(lead, req('l1', 'claude-mystery-1', 9000000));
    writeFileSync(join(sub, 'workflows', 'wf_1', 'agent-w1.jsonl'), req('w1', 'claude-haiku-4-5', 2000000)); // 10 units at API price
    const state = { files: {}, level: 0 };
    const r = scanSession({ sessionId: SID, transcriptPath: lead, deadline: Date.now() + 5000, state });
    assert.ok(Math.abs(r.total - 10) < 1e-6, `got ${r.total}`);
    assert.equal(r.estTurns, 1);
    assert.equal(r.unpriced, 1);
    assert.equal(r.files, 2);
  } finally { fx.cleanup(); }
});

test('no transcript_path or session_id: nothing happens, never throws', () => {
  const fx = makeFixture();
  try {
    assert.deepEqual(checkSessionBudget({ session_id: SID }, { threshold: 1 }), { skipped: 'no-transcript' });
    assert.deepEqual(checkSessionBudget(undefined, { threshold: 1 }), { skipped: 'no-transcript' });
    assert.deepEqual(checkSessionBudget({ session_id: SID, transcript_path: 'x' }, { threshold: 0 }), { skipped: 'off' });
    const r = checkSessionBudget({ session_id: SID, transcript_path: join(fx.dir, 'missing.jsonl') }, { threshold: 1 });
    assert.equal(r.fired, false);
  } finally { fx.cleanup(); }
});

test('the plugin declares session_budget_units (default 350) and the hook timeout covers a scan', () => {
  const cfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(cfg.userConfig.session_budget_units.default, 350);
  assert.equal(cfg.userConfig.session_budget_units.type, 'number');
  const h = hooksConfig().hooks;
  for (const ev of ['UserPromptSubmit', 'PostToolUse']) {
    const hook = h[ev].flatMap((g) => g.hooks).find((x) => x.args.some((a) => a.endsWith('runaway-notice.mjs')));
    assert.ok(hook.timeout >= 10, `${ev} runaway-notice timeout ${hook.timeout}`);
  }
});

test('one source of truth: the week and the model weights come from plan-weights.json (shipped plus override); no copy of them stays here', () => {
  const fx = makeFixture();
  try {
    assert.equal(existsSync(join(PLUGIN_ROOT, 'config', 'session-budget.json')), false, 'the duplicated file is gone');
    const src = readFileSync(join(PLUGIN_ROOT, 'hooks', 'lib', 'session-budget.mjs'), 'utf8');
    assert.doesNotMatch(src, /2677|26\.8|config\/session-budget\.json|planPriceSpecFor/);
    // shipped: 1% = unitsPerPercent, a 286-unit session is 10% of the week
    _resetPlanWeightsForTests();
    assert.ok(Math.abs(weeklyPlanUnits() - 100 * unitsPerPercent()) < 1e-9);
    assert.match(budgetNoticeText(286), /\(~10% of a ~2,860-unit week\)/);
    // an override of units per 1% moves the notice and the week; an override of a weight moves a turn's units
    override({ unitsPerPercent: { value: 20 }, models: { opus: { weight: 2 } } });
    assert.equal(weeklyPlanUnits(), 2000);
    assert.match(budgetNoticeText(200), /\(~10% of a ~2,000-unit week\)/);
    assert.ok(Math.abs(planUnitsOf({ output: 1e6 }, OPUS).units - 20) < 1e-9);
    // a hook child reads the same override: 1M opus output tokens at weight 2 is 20 units
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', OPUS, 1000000));
    const r = runHook('hooks/runaway-notice.mjs', prompt(lead), { env: { CLAUDE_PLUGIN_OPTION_SESSION_BUDGET_UNITS: '10' } });
    assert.match(notice(r), /about 20 plan units \(~1% of a ~2,000-unit week\)/);
  } finally { _resetPlanWeightsForTests(); fx.cleanup(); }
});

// --- Weekly plan warning ------------------------------------------------------------

const NOW = Date.parse('2026-03-04T12:00:00Z');
const DAY = 86400000;

function meter(pct, resetsAt, at = NOW) {
  mkdirSync(join(stateRoot(), 'state'), { recursive: true });
  appendFileSync(join(stateRoot(), 'state', 'plan-meter-samples.jsonl'),
    `${JSON.stringify({ ts: new Date(at).toISOString(), weekly_pct: pct, weekly_resets_at: new Date(resetsAt).toISOString() })}\n`);
}

function weekly(lead, now) {
  const notes = [];
  const r = checkSessionBudget(prompt(lead), { threshold: 0, weeklyWarn: '75,90', now, deadlineMs: 1e12, notify: (_, t) => notes.push(t) });
  return { r, notes };
}

test('weekly warning: nothing under 75%, one note at 75%, one at 90%, and a new week resets', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', SONNET, 1000));
    const reset = NOW + 2 * DAY;
    meter(74, reset);
    assert.deepEqual(weekly(lead, NOW).notes, []);
    meter(76, reset, NOW + 1000);
    const first = weekly(lead, NOW + 1000).notes;
    assert.equal(first.length, 1);
    assert.match(first[0], /You have used 76% of the weekly plan \(meter reading of 2026-03-04 12:00 UTC\)\. About 24% is left \(about 686 of 2,860 plan units\)/);
    assert.deepEqual(weekly(lead, NOW + 2000).notes, [], 'the next call: nothing');
    meter(91, reset + 20000, NOW + 3000); // the same reset, read a few seconds differently
    const high = weekly(lead, NOW + 3000).notes;
    assert.equal(high.length, 1);
    assert.match(high[0], /used 91% .*About 9% is left/);
    assert.deepEqual(weekly(lead, NOW + 4000).notes, []);
    // The week rolls over: the old reading no longer counts, and a fresh one warns again.
    const next = reset + DAY;
    assert.deepEqual(weekly(lead, next).notes, []);
    meter(80, reset + 7 * DAY, next);
    assert.equal(weekly(lead, next + 1000).notes.length, 1);
  } finally { fx.cleanup(); }
});

test('weekly warning: no weekly figure, no note, however much this session used', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', SONNET, 300e6)); // 3,000 units, more than a whole 2,860-unit week
    assert.deepEqual(weekly(lead, NOW).notes, [], 'no meter reading at all');
    meter(95, NOW - DAY, NOW - 2 * DAY);
    assert.deepEqual(weekly(lead, NOW + 1000).notes, [], 'only a reading of a week that has ended');
    appendFileSync(join(stateRoot(), 'state', 'plan-meter-samples.jsonl'), `${JSON.stringify({ ts: new Date(NOW).toISOString(), weekly_pct: 95 })}\n`);
    assert.deepEqual(weekly(lead, NOW + 2000).notes, [], 'a reading that names no reset time');
  } finally { fx.cleanup(); }
});

test('weekly warning: a reading older than 24 hours is ignored, and an unattended run does not use up the note', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', SONNET, 1000));
    meter(95, NOW + 3 * DAY, NOW - DAY - 1000);
    assert.deepEqual(weekly(lead, NOW).notes, []);
    meter(95, NOW + 3 * DAY, NOW);
    const notes = [];
    checkSessionBudget({ ...prompt(lead), scheduledTaskId: 'task-1' }, { threshold: 0, weeklyWarn: '75', now: NOW, deadlineMs: 1e12, notify: (_, t) => notes.push(t) });
    assert.deepEqual(notes, []);
    assert.equal(weekly(lead, NOW).notes.length, 1);
  } finally { fx.cleanup(); }
});

test('weekly warning: a reading past both percentages is one note', () => {
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', SONNET, 1000));
    meter(93, NOW + DAY);
    const n = weekly(lead, NOW).notes;
    assert.equal(n.length, 1);
    assert.match(n[0], /You have used 93% of the weekly plan/);
    assert.deepEqual(weekly(lead, NOW + 1000).notes, []);
  } finally { fx.cleanup(); }
});

test('weekly warning: the setting is read by the hook, and 0 turns it off', () => {
  assert.deepEqual(weeklyWarnMarks('75,90'), [75, 90]);
  assert.deepEqual(weeklyWarnMarks('0'), []);
  const fx = makeFixture();
  try {
    const { lead } = layout(fx);
    writeFileSync(lead, req('l1', SONNET, 1000));
    meter(80, Date.now() + DAY, Date.now());
    const off = { CLAUDE_PLUGIN_OPTION_WEEKLY_WARN_PCT: '0' };
    assert.equal(notice(runHook('hooks/runaway-notice.mjs', prompt(lead), { env: off })), '');
    assert.match(notice(runHook('hooks/runaway-notice.mjs', prompt(lead))), /used 80% of the weekly plan/);
  } finally { fx.cleanup(); }
});
