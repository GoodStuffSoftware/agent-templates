// One weekly-limit answer per account (0.36.21): hooks/lib/plan-allowance.mjs weeklyLimitAt. The budget line, the daily checkup's account weeks,
// the usage report's account table and the `BUDGET: N%` allowance all read it, so for one account and the same units they print the same
// percent, whichever way the limit was given (a fitted figure, a typed limit, a typed limit that changes mid-week, the weekly_limit_units option).
// Account ids are invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { _resetPlanWeightsForTests, weeklyLimitAt, limitDisagreement, LIMIT_DISAGREE_SHARE, allowanceNoteText, rateLabel } from '../hooks/lib/plan-allowance.mjs';
import { budgetNoticeText, weeklyPlanUnits } from '../hooks/lib/session-budget.mjs';
import { buildDayRecord, checkupOptions, dayStartMs, formatLine } from '../scripts/lib/daily-checkup.mjs';
import { configuredAccounts } from '../hooks/lib/account.mjs';
import { accountsOf } from '../scripts/lib/usage/efficiency.mjs';
import { accountRateFor } from '../scripts/lib/usage/runner.mjs';
import { efficiencyLines } from '../scripts/lib/usage/report.mjs';

const uuidOf = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const A = uuidOf('a');
const OTHER = 'acct-fake-zzz';
const T = (s) => Date.parse(s);
const DAY = 86400000;

const write = (file, data) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); };
const OPTS = ['CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS', 'CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS'];

// One account (A) signed in. accounts: the claude_accounts entries (or null: option unset); fitted: units per 1% in the user's plan-weights
// file; option: weekly_limit_units. Returns the fixture; cleanup() restores everything.
function scene({ entry = null, extra = [], fitted = null, plan = null, option = null } = {}) {
  const fx = makeFixture();
  const saved = Object.fromEntries(OPTS.map((k) => [k, process.env[k]]));
  for (const k of OPTS) delete process.env[k];
  write(join(fx.dir, 'desktop', 'config.json'), { lastKnownAccountUuid: A });
  const w = {};
  if (fitted) w.unitsPerPercentByAccount = { [A]: { value: fitted, status: 'measured', date: '2026-11-20' } };
  if (plan) w.unitsPerPercentByPlan = { Max: plan };
  if (Object.keys(w).length) write(join(fx.stateDir, 'config', 'plan-weights.json'), w);
  _resetPlanWeightsForTests();
  if (entry) process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = JSON.stringify([{ id: A, label: 'main', weekResetUtc: 'Fri 16:00', ...entry }, ...extra]);
  else if (extra.length) process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = JSON.stringify(extra);
  if (option) process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = String(option);
  return { fx, cleanup() { for (const k of OPTS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } fx.cleanup(); _resetPlanWeightsForTests(); } };
}

const HISTORY = [{ at: '2026-11-01T00:00:00Z', acct: OTHER }, { at: '2026-11-20T18:00:00Z', acct: A }];

// The four readers for account A and U units, at time t (ms). The allowance reads the clock itself.
const budgetPct = (U, t) => {
  const m = /~(\d+)% of a ~([\d,]+)-unit week/.exec(budgetNoticeText(U, null, t));
  return m ? { pct: Number(m[1]), week: Number(m[2].replace(/,/g, '')) } : null;
};
const checkupRec = (U, dayStart) => {
  const hours = { [(dayStart + 2 * 3600000) / 3600000]: [U, 0, 0, 0, 0] };
  const state = { hours, days: {}, scanFromMs: T('2026-11-01T00:00:00Z'), dataThroughMs: dayStart + DAY };
  return buildDayRecord(state, dayStart, { ...checkupOptions(), computedAt: dayStart + DAY, history: HISTORY });
};
const checkupPct = (U, dayStart) => checkupRec(U, dayStart).weeks.find((w) => w.id === A).pctSoFar;
const usageRow = (U, hourIso) => accountsOf({
  rows: [{ hour: hourIso, sid: 's1', proj: 'p', cwd: null, tok: { m: { m: [U, 0, 0, 0, 0, 1], s: [0, 0, 0, 0, 0, 0] } }, pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0 }],
  used: { m: { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 } }, history: HISTORY, rateFor: accountRateFor,
}).rows.find((r) => r.account === A.slice(0, 8));
const allowanceUnits = (pct) => {
  const m = /Allowance: [\d.]+% of the weekly limit \(([\d.]+) units/.exec(allowanceNoteText({ pct, alias: 'sonnet', effort: 'high', root: '/p', agentId: 'ag' }));
  return m ? Number(m[1]) : null;
};

const U = 300;
const DAY_NOW = dayStartMs(T('2026-11-26T12:00:00Z')); // 2026-11-26 08:00 to 2026-11-27 08:00
const NOW = T('2026-11-27T07:00:00Z');
const HOUR_IN_DAY = '2026-11-26T10:00:00.000Z';

// Every reader gives `pct` for U units of account A: the budget line, the checkup's account week, the usage report's row, and an allowance
// of that many percent buying exactly U units.
function allFourSay(pct, limit, label) {
  const b = budgetPct(U, NOW);
  assert.deepEqual(b, { pct, week: limit }, `${label}: budget line`);
  assert.equal(checkupPct(U, DAY_NOW), pct, `${label}: checkup account week`);
  assert.equal(usageRow(U, HOUR_IN_DAY).pctOfWeek, pct, `${label}: usage report`);
  assert.equal(allowanceUnits(pct), U, `${label}: allowance of ${pct}% buys ${U} units`);
}

test('only a fitted figure: all four readers use the account\'s fitted units per 1%', () => {
  const s = scene({ entry: {}, fitted: 20 });
  try {
    allFourSay(15, 2000, 'fitted');
    const r = weeklyLimitAt();
    assert.deepEqual([r.source, r.limit, r.unitsPerPercent, r.differs], ['account', 2000, 20, false]);
  } finally { s.cleanup(); }
});

test('a typed limit wins everywhere, over the fitted figure', () => {
  const s = scene({ entry: { weeklyLimitUnits: 2000 }, fitted: 25 });
  try {
    allFourSay(15, 2000, 'typed');
    const r = weeklyLimitAt();
    assert.deepEqual([r.source, r.via, r.limit, r.fitted], ['typed', 'account', 2000, 25]);
  } finally { s.cleanup(); }
});

test('a typed limit that changes mid-week: before and after the change each reader uses the limit in force then', () => {
  const change = T('2026-11-26T20:00:00Z');
  const entry = { weeklyLimitUnits: 1000, limitChanges: [{ from: '2026-11-26T20:00:00Z', weeklyLimitUnits: 2000 }] };
  const s = scene({ entry, fitted: 25 });
  try {
    // before: 1000 units a week; after: 2000
    assert.deepEqual(budgetPct(U, change - 3600000), { pct: 30, week: 1000 }, 'budget line before');
    assert.deepEqual(budgetPct(U, change + 3600000), { pct: 15, week: 2000 }, 'budget line after');
    assert.equal(checkupPct(U, dayStartMs(T('2026-11-25T12:00:00Z'))), 30, 'checkup day ending before the change');
    assert.equal(checkupPct(U, DAY_NOW), 15, 'checkup day ending after it');
    assert.equal(usageRow(U, '2026-11-26T05:00:00.000Z').pctOfWeek, 30, 'usage report, hours before');
    assert.equal(usageRow(U, '2026-11-27T01:00:00.000Z').pctOfWeek, 15, 'usage report, hours after');
  } finally { s.cleanup(); }
  // the allowance reads the clock: the same account with the change a day ahead of now, then a day behind it
  for (const [from, units, pct] of [[Date.now() + DAY, 1000, 30], [Date.now() - DAY, 2000, 15]]) {
    const s2 = scene({ entry: { weeklyLimitUnits: 1000, limitChanges: [{ from: new Date(from).toISOString(), weeklyLimitUnits: 2000 }] } });
    try {
      assert.equal(weeklyLimitAt().limit, units);
      assert.equal(allowanceUnits(pct), U, `allowance ${pct}%`);
    } finally { s2.cleanup(); }
  }
});

test('the weekly_limit_units option: all four readers use it (for an account with no typed limit, and with no account list at all)', () => {
  const s = scene({ entry: {}, fitted: 25, option: 2000 });
  try {
    allFourSay(15, 2000, 'option');
    assert.deepEqual([weeklyLimitAt().source, weeklyLimitAt().via], ['typed', 'option']);
  } finally { s.cleanup(); }
  const s2 = scene({ option: 2000 });
  try {
    assert.equal(budgetPct(U, NOW).week, 2000);
    assert.equal(weeklyPlanUnits(NOW), 2000);
    assert.equal(allowanceUnits(15), U);
    assert.equal(checkupOptions().limit, 2000);
    // a typed limit on the account still wins over the option
    process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = JSON.stringify([{ id: A, label: 'main', weekResetUtc: 'Fri 16:00', weeklyLimitUnits: 1000 }]);
    assert.equal(weeklyLimitAt().limit, 1000);
  } finally { s2.cleanup(); }
});

// ---- the note: a typed limit more than 10% from the account's measured figure ----

const sayings = (U2 = U) => {
  const rec = checkupRec(U2, DAY_NOW);
  return {
    budget: budgetNoticeText(U2, null, NOW),
    checkup: formatLine(rec, 'h.jsonl'),
    report: efficiencyLines({ accounts: accountsOf({
      rows: [{ hour: HOUR_IN_DAY, sid: 's1', proj: 'p', cwd: null, tok: { m: { m: [U2, 0, 0, 0, 0, 1], s: [0, 0, 0, 0, 0, 0] } }, pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0 }],
      used: { m: { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 } }, history: HISTORY, rateFor: accountRateFor }) }).join('\n'),
  };
};

test('a typed limit 12% from the measured figure is named with both numbers in all three places', () => {
  assert.equal(LIMIT_DISAGREE_SHARE, 0.1);
  const s = scene({ entry: { weeklyLimitUnits: 2240 }, fitted: 20 });
  try {
    const r = weeklyLimitAt();
    assert.deepEqual([r.differs, r.limit, r.fittedLimit], [true, 2240, 2000]);
    assert.equal(limitDisagreement(r, { short: true }), 'fitted 2,000');
    const t = sayings();
    assert.match(t.budget, /~13% of a ~2,240-unit week, fitted 2,000, account main\)/, 'short, in the budget line');
    assert.match(t.checkup, /main: typed limit 2,240 differs from the measured 2,000 \(1% = 22.4 vs 20 units\)/, 'checkup');
    assert.match(t.report, /typed limit 2,240 differs from the measured 2,000/, 'usage report');
  } finally { s.cleanup(); }
});

test('no note at exactly 10%, or just under it', () => {
  for (const typed of [2200, 2100, 1800]) {
    const s = scene({ entry: { weeklyLimitUnits: typed }, fitted: 20 });
    try {
      assert.equal(weeklyLimitAt().differs, false, `${typed} against 2000`);
      const t = sayings();
      assert.doesNotMatch(t.budget, /fitted/);
      assert.doesNotMatch(t.checkup, /differs from the measured/);
      assert.doesNotMatch(t.report, /differs from the measured/);
    } finally { s.cleanup(); }
  }
  const over = scene({ entry: { weeklyLimitUnits: 1799 }, fitted: 20 });
  try { assert.equal(weeklyLimitAt().differs, true, '1799 is more than 10% under 2000'); } finally { over.cleanup(); }
});

test('no note when only the shipped default or a plan figure is there to compare with', () => {
  for (const cfg of [{}, { plan: 20 }]) {
    const s = scene({ entry: { weeklyLimitUnits: 5000 }, ...cfg });
    try {
      const r = weeklyLimitAt();
      assert.deepEqual([r.source, r.limit, r.differs], ['typed', 5000, false], JSON.stringify(cfg));
      const t = sayings();
      assert.doesNotMatch(t.budget, /fitted/);
      assert.doesNotMatch(t.checkup, /differs from the measured/);
      assert.doesNotMatch(t.report, /differs from the measured/);
    } finally { s.cleanup(); }
  }
});

// ---- two accounts, and the day's share of the weekly limit ----

const B = 'acct-fake-bbb';

test('two accounts with different figures: each against its own limit; the checkup\'s day share is each account\'s units over its own limit, summed', () => {
  const s = scene({ entry: { weeklyLimitUnits: 1000 }, extra: [{ id: B, label: 'second', weekResetUtc: 'Wed 22:00' }], fitted: null });
  try {
    // B has a fitted figure only
    write(join(s.fx.stateDir, 'config', 'plan-weights.json'), { unitsPerPercentByAccount: { [B]: { value: 20, status: 'measured', date: '2026-11-20' } } });
    _resetPlanWeightsForTests();
    const accounts = configuredAccounts();
    assert.equal(weeklyLimitAt({ account: A, t: NOW, accounts }).limit, 1000);
    assert.equal(weeklyLimitAt({ account: B, t: NOW, accounts }).limit, 2000);
    const history = [{ at: '2026-11-20T18:00:00Z', acct: A }, { at: '2026-11-26T12:00:00Z', acct: B }, { at: '2026-11-26T22:00:00Z', acct: OTHER }];
    const hours = {
      [T('2026-11-26T10:00:00Z') / 3600000]: [100, 0, 0, 0, 0], // A, main thread
      [T('2026-11-26T14:00:00Z') / 3600000]: [0, 200, 0, 0, 0], // B, workers
      [T('2026-11-26T23:00:00Z') / 3600000]: [286, 0, 0, 0, 0], // an account the option does not list: one account budget, the mean of the configured ones (1000)
    };
    const state = { hours, days: {}, scanFromMs: T('2026-11-01T00:00:00Z'), dataThroughMs: DAY_NOW + DAY };
    const opts = { ...checkupOptions(), computedAt: DAY_NOW + DAY, accounts, history };
    assert.equal(opts.limit, 1000, 'with a budget in the list, the single-account limit is the configured one, not the shipped 2860');
    const rec = buildDayRecord(state, DAY_NOW, opts);
    // 100/1000 + 200/2000 + 286/1000 = 0.486 of a week
    assert.equal(rec.pct.total, 48.6);
    assert.equal(rec.pct.main, r2(((100 + 286) / 586) * 48.6), 'one ratio for the whole day, so the parts add up');
    assert.equal(r2(rec.pct.main + rec.pct.subagent), rec.pct.total);
    assert.equal(rec.vsTargetPct, r2(48.6 - rec.targetPct));
    assert.match(formatLine(rec, 'h.jsonl'), /: 48.6% of the weekly limit against the 14% target/);
    const [a, b] = rec.weeks;
    assert.deepEqual([a.limitUnits, b.limitUnits], [1000, 2000], 'the week lines beside it use each limit');
    assert.equal(rec.limitUnits, 1000);
    // the single-limit figure would have been 586 / 1000 = 58.6%
    assert.ok(Math.abs(rec.pct.total - (586 / 1000) * 100) > 5);
    // the usage report reads the same ratio from the record
    assert.ok(rec.dayLimitUnits > 0 && Math.abs((586 / rec.dayLimitUnits) * 100 - 48.6) < 1e-9);
  } finally { s.cleanup(); }
});

const r2 = (x) => Math.round(x * 100) / 100;

test('two accounts whose limits are all equal: the day figures are exactly what they were', () => {
  const s = scene({ entry: { weeklyLimitUnits: 2860 }, extra: [{ id: B, label: 'second', weekResetUtc: 'Wed 22:00', weeklyLimitUnits: 2860 }] });
  try {
    const accounts = configuredAccounts();
    const history = [{ at: '2026-11-20T18:00:00Z', acct: A }, { at: '2026-11-26T12:00:00Z', acct: B }];
    const hours = { [T('2026-11-26T10:00:00Z') / 3600000]: [100, 0, 0, 0, 0], [T('2026-11-26T14:00:00Z') / 3600000]: [0, 200, 0, 0, 0] };
    const state = { hours, days: {}, scanFromMs: T('2026-11-01T00:00:00Z'), dataThroughMs: DAY_NOW + DAY };
    const withList = buildDayRecord(state, DAY_NOW, { ...checkupOptions(), computedAt: DAY_NOW + DAY, accounts, history });
    const without = buildDayRecord(state, DAY_NOW, { ...checkupOptions(), computedAt: DAY_NOW + DAY });
    assert.deepEqual(withList.pct, without.pct);
    assert.equal(withList.vsTargetPct, without.vsTargetPct);
    assert.equal('dayLimitUnits' in withList, false);
  } finally { s.cleanup(); }
});

// ---- nothing configured ----

test('nothing configured: the default figure, the old texts, no note, no per-account day limit', () => {
  const s = scene();
  try {
    const r = weeklyLimitAt();
    assert.deepEqual([r.source, r.limit, r.unitsPerPercent, r.differs, r.via], ['default', 2860, 28.6, false, null]);
    assert.equal(rateLabel().startsWith('28.6 units = 1% (shipped default'), true);
    assert.equal(weeklyPlanUnits(), 2860);
    assert.match(budgetNoticeText(700), /has used about 700 plan units \(~24% of a ~2,860-unit week\)\. A hand-off/);
    assert.match(allowanceNoteText({ pct: 3, alias: 'sonnet', effort: 'high', root: '/p', agentId: 'ag' }), /Allowance: 3% of the weekly limit \(85\.8 units\), /);
    const rec = checkupRec(U, DAY_NOW);
    assert.equal(rec.limitUnits, 2860);
    assert.equal('dayLimitUnits' in rec, false);
    assert.equal(rec.pct.total, r2((U / 2860) * 100));
  } finally { s.cleanup(); }
});

test('with a claude_accounts list the checkup day total is the option or the shipped figure, never a plan figure picked up from the latest meter sample', () => {
  const s = scene({ entry: {}, plan: 40 });
  try {
    write(join(s.fx.stateDir, 'state', 'plan-meter-samples.jsonl'), `${JSON.stringify({ ts: '2026-12-10T10:00:00Z', weekly_pct: 10, plan: 'Max' })}\n`);
    assert.equal(weeklyLimitAt({ account: null, accounts: [] }).source, 'plan', 'the plan figure is reachable through the latest sample');
    const o = checkupOptions();
    assert.ok(o.accounts && o.accounts.length, 'a list is set');
    assert.equal(o.limit, weeklyLimitAt({ account: null, plan: null, accounts: [] }).limit);
    assert.equal(weeklyLimitAt({ account: null, plan: null, accounts: [] }).source, 'default');
  } finally { s.cleanup(); }
});
