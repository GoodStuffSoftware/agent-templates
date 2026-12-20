// A proposed limit rests on the windows since the account's last change of limit, never on both sides of one (scripts/calibrate-weights.mjs).
// Made-up windows only: steady weeks at the figure in force, then a step.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { fit, fitAccounts, applyAccountPlan, applyPlan, windowFigures, storeProposal, supersededBy, acceptProposal, patchOf, MIN_LASTING_WINDOWS } from '../scripts/calibrate-weights.mjs';
import { _resetPlanWeightsForTests } from '../hooks/lib/plan-allowance.mjs';

const DAY = 86_400_000;
const WK = 7 * DAY;
const T0 = Date.parse('2026-11-03T00:00:00Z');
const winRows = (idx, upp, { n = 10 } = {}) => {
  const win = T0 + (idx * 7 + 1) * DAY + WK;
  return Array.from({ length: n }, (_, k) => {
    const y = (k + 1) * 6;
    return { t: win - WK + (k + 1) * 3600e3, y, win, U: { sonnet: y * upp, opus: 0, haiku: 0, fable: 0 }, C: {} };
  });
};
const ACCT = 'acct-since-change-0000';
// The account as fitAccounts gives it: `upp` is the fit over ALL its windows (the mean of both sides of a step), perWindow one figure per week.
const accountOf = (values, upp) => {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return { enough: true, n: values.length * 10, windows: values.length, unattributedWindows: 0, upp: upp || { value: mean, interval: [mean - 0.6, mean + 0.6], windows: values.length }, perWindow: windowFigures(values.flatMap((v, i) => winRows(i, v))) };
};
const current = { unitsPerPercent: { value: 28.6, interval: [28.4, 28.8], status: 'measured', date: '2026-11-03' }, unitsPerPercentByAccount: {}, models: {} };
const plan = (values, upp) => applyAccountPlan({ [ACCT]: accountOf(values, upp) }, current, '2026-12-14');
const STEADY = [28.6, 28.7, 28.5, 28.6];

test('a step with enough windows since: the proposal rests on the windows since the step only, and says where they begin', () => {
  const p = plan([...STEADY, 24, 24.2, 23.8]);
  assert.equal(p.proposals.length, 1);
  const it = p.proposals[0];
  assert.ok(Math.abs(it.new - 24) < 0.3, `got ${it.new}, the mean of all windows would be about 26.5`);
  assert.equal(it.windows, 3);
  assert.equal(it.windowsFrom, new Date(T0 + (4 * 7 + 1) * DAY).toISOString(), 'the first window since the step');
  assert.equal(it.entry.windowsFrom, it.windowsFrom);
});

test('a step with too few windows since: nothing is proposed, the limit in force stays, one sentence says what was seen', () => {
  assert.ok(MIN_LASTING_WINDOWS >= 3);
  const p = plan([...STEADY, 24, 24.2]);
  assert.deepEqual(p.proposals, [], 'the mean of both sides must not be proposed');
  const d = p.decisions[0];
  assert.equal(d.kind, 'kept');
  assert.match(d.reason, /^the limit seems to have changed on 2026-1\d-\d\d: 2 weeks measured since then, 3 needed\. No new limit is proposed, and the one in force \(28\.6\) stays$/);
  assert.equal(d.changeSeen.windows, 2);
  const one = plan([...STEADY, 24]);
  assert.deepEqual(one.proposals, []);
  assert.match(one.decisions[0].reason, /1 week measured since then, 3 needed/);
});

test('no step: the ordinary way is as before (a figure whose range leaves out the one in force is proposed; steady weeks keep it)', () => {
  const steady = plan([28.6, 28.7, 28.5, 28.6, 28.6]);
  assert.deepEqual(steady.proposals, []);
  assert.doesNotMatch(steady.decisions[0].reason, /the limit seems to have changed/);
  const scattered = plan([26.5, 30.7, 26.6, 28.6], { value: 27, interval: [26.4, 27.5], windows: 4 }); // no run on one side, newest inside the band
  assert.equal(scattered.proposals.length, 1);
  assert.doesNotMatch(scattered.proposals[0].why, /the limit seems to have changed/);
});

test('the default figure follows the same rule', () => {
  const a = accountOf([...STEADY, 24, 24.2]);
  const result = { n: 100, windows: [], models: {}, rangeWindows: 6, upp: { ...a.upp, windows: 6 }, perWindow: a.perWindow };
  const p = applyPlan(result, current, '2026-12-14');
  assert.deepEqual(p.proposals, []);
  assert.match(p.decisions.find((d) => d.what === 'unitsPerPercent').reason, /the limit seems to have changed on/);
});

const entry = { value: 26.8, interval: [25.7, 27.9], status: 'measured', date: '2026-12-01', n: 30 };
const item = (figure, old, over = {}) => ({ figure, old, new: entry.value, range: entry.interval, windows: 8, why: 'x', entry, ...over });

test('an earlier stored proposal is refused, with the reason, once a later run proposes nothing or something else for it', () => {
  const fx = makeFixture();
  try {
    const dir = join(fx.dir, 'since');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'proposal.json');
    const target = join(dir, 'plan-weights.json');
    const now = Date.now();
    const cur = () => ({ unitsPerPercent: { value: 28.6 }, unitsPerPercentByAccount: {}, models: {} });
    const fig = `account:${ACCT}`;
    storeProposal([item(fig, 28.6)], { file, weights: {}, now: new Date(now) });
    // the later run proposes nothing for it (a change was seen)
    const later = plan([...STEADY, 24, 24.2]);
    const sup = supersededBy(later.proposals, { file, decisions: later.decisions, now: new Date(now) });
    assert.equal(sup.length, 1);
    storeProposal(later.proposals, { file, weights: {}, now: new Date(now), superseded: sup });
    assert.ok(existsSync(file), 'the record of what was withdrawn stays');
    const r = acceptProposal([`account:${ACCT.slice(0, 8)}`], { current: cur(), now, file, target });
    assert.equal(r.ok, false);
    assert.match(r.reason, /no longer|supersedes this proposal: it proposes no limit for it: the limit seems to have changed/);
    assert.equal(existsSync(target), false, 'nothing written');
    // a later run proposes another value for it: the old value is refused, the new one accepted
    storeProposal([item(fig, 28.6)], { file, weights: {}, now: new Date(now) });
    const sup2 = supersededBy([item(fig, 28.6, { new: 25.1, entry: { ...entry, value: 25.1 } })], { file, now: new Date(now) });
    assert.match(sup2[0].reason, /proposes 25\.1 instead of 26\.8/);
    storeProposal([item(fig, 28.6, { new: 25.1, entry: { ...entry, value: 25.1 } })], { file, weights: {}, now: new Date(now), superseded: sup2 });
    const ok = acceptProposal([fig], { current: cur(), now, file, target });
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(ok.accepted[0].new, 25.1);
    // the same proposal again is not superseded
    storeProposal([item(fig, 28.6)], { file, weights: {}, now: new Date(now) });
    assert.deepEqual(supersededBy([item(fig, 28.6)], { file, now: new Date(now) }), []);
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('--accept says so when a typed weekly limit applies; no note without one', () => {
  const fx = makeFixture();
  const saved = process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS;
  try {
    const dir = join(fx.dir, 'typed');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'proposal.json');
    const target = join(dir, 'plan-weights.json');
    const now = Date.now();
    const cur = () => ({ unitsPerPercent: { value: 28.6 }, unitsPerPercentByAccount: {}, models: {} });
    const fig = `account:${ACCT}`;
    delete process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS;
    storeProposal([item(fig, 28.6)], { file, weights: {}, now: new Date(now) });
    const plain = acceptProposal([fig], { current: cur(), now, file, target });
    assert.equal(plain.ok, true, plain.reason);
    assert.equal(plain.accepted[0].typedLimit, undefined);
    process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = '2200';
    _resetPlanWeightsForTests();
    storeProposal([item(fig, 28.6)], { file, weights: {}, now: new Date(now) });
    const typed = acceptProposal([fig], { current: cur(), now, file, target });
    assert.equal(typed.ok, true, typed.reason);
    assert.equal(typed.accepted[0].typedLimit, 2200);
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).unitsPerPercentByAccount[ACCT].value, 26.8, 'the figure is stored');
    assert.deepEqual(Object.keys(patchOf([item(fig, 28.6)]).unitsPerPercentByAccount), [ACCT]);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS; else process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = saved;
    fx.cleanup(); _resetPlanWeightsForTests();
  }
});

// The fit's own cut at the last declared limit change: weeks before it are left out of the figure (not only of the count).
test('fit and fitAccounts: the rate is fitted over the weeks since a declared change only', () => {
  const HOUR = 3600e3;
  const R0 = Date.parse('2026-09-04T16:00:00.000Z');
  const rates = [13, 13, 28, 28, 28, 28, 28];
  const reqs = [];
  const readings = [];
  rates.forEach((rate, k) => {
    const start = R0 + k * WK;
    const out = Math.round(((55 * rate) / 42) * 1e5);
    for (let d = 0; d < 7; d++) for (let q = 0; q < 6; q++) reqs.push({ t: start + d * DAY + (q + 1) * 3 * HOUR, fam: 'sonnet', in: 0, out, cw5: 0, cw1: 0, cr: 0, acct: ACCT });
    for (let d = 0; d < 7; d++) for (const h of [12, 20]) {
      const t = start + d * DAY + h * HOUR;
      const used = reqs.filter((x) => x.t >= start && x.t <= t).reduce((s, x) => s + x.out * 1e-5, 0);
      readings.push({ t, weekly: Math.round(used / rate), fable: null, fiveHour: null, resetMs: start + WK, source: 'samples', acct: ACCT });
    }
  });
  const history = [{ at: new Date(R0 - HOUR).toISOString(), acct: ACCT }];
  const chg = R0 + 2 * WK + 3.5 * HOUR; // after the third week opened: that week is cut too
  const cur = { unitsPerPercent: { value: 28.6 }, unitsPerPercentByAccount: {}, models: {} };
  const one = (r) => ({ ...r, acct: null });
  const cut = fit(readings.map(one), reqs.map(one), { boot: 50, changes: [chg], current: cur });
  const all = fit(readings.map(one), reqs.map(one), { boot: 50, changes: [], current: cur });
  assert.ok(all.upp.windows > cut.upp.windows, `all ${all.upp.windows} vs cut ${cut.upp.windows}`);
  assert.equal(cut.upp.windows, 4, 'weeks 4 to 7 only');
  assert.ok(Math.abs(cut.upp.value - 28) < 0.8, `fit figure ${cut.upp.value}`);
  const acc = fitAccounts(readings, reqs, history, { boot: 50, changes: { [ACCT]: [chg] }, current: cur });
  assert.equal(acc[ACCT].upp.windows, 4);
  assert.ok(Math.abs(acc[ACCT].upp.value - 28) < 0.8, `account figure ${acc[ACCT].upp.value}`);
});
