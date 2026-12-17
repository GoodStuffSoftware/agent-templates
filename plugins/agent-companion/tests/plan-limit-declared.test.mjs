// A limit is fitted only over the weeks since a limit change the user declared (option claude_accounts, limitChanges), through the real
// fit (fitAccounts, fit) and the real plan (applyAccountPlan, applyPlan). Made-up weeks: a rate per week, usage that fills 55% of it.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { fit, fitAccounts, applyAccountPlan, applyPlan, storeProposal, acceptProposal } from '../scripts/calibrate-weights.mjs';
import { _resetPlanWeightsForTests } from '../hooks/lib/plan-allowance.mjs';

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const WK = 7 * DAY;
const R0 = Date.parse('2026-09-04T16:00:00.000Z'); // the first week opens here
const A = 'acct-declared-change-0000';
const current = { unitsPerPercent: { value: 28.6, interval: [28.4, 28.8], status: 'measured', date: '2026-09-01' }, unitsPerPercentByAccount: {}, models: {} };

// One week after another; rates[k] is units per 1% in week k. Two readings a day; a week's usage fills 55% of its rate.
function weeks(rates, { acct = A } = {}) {
  const reqs = [];
  const readings = [];
  rates.forEach((rate, k) => {
    const start = R0 + k * WK;
    const out = Math.round(((55 * rate) / 42) * 1e5); // 6 requests a day, `out` x 1e-5 units each
    for (let d = 0; d < 7; d++) for (let q = 0; q < 6; q++) reqs.push({ t: start + d * DAY + (q + 1) * 3 * HOUR, fam: 'sonnet', in: 0, out, cw5: 0, cw1: 0, cr: 0, acct });
    for (let d = 0; d < 7; d++) for (const h of [12, 20]) {
      const t = start + d * DAY + h * HOUR;
      const used = reqs.filter((x) => x.t >= start && x.t <= t).reduce((s, x) => s + x.out * 1e-5, 0);
      readings.push({ t, weekly: Math.round(used / rate), fable: null, fiveHour: null, resetMs: start + WK, source: 'samples', acct });
    }
  });
  return { reqs, readings, history: [{ at: new Date(R0 - HOUR).toISOString(), acct }] };
}
const opened = (k) => R0 + k * WK;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// Two weeks at 13, then a declared change 3.5 hours after the third week opened (that week does not count), then `after` weeks at 28.0.
const STEP_AT = opened(2) + 3.5 * HOUR;
const step = (after) => weeks([13, 13, 28.0, ...Array(after).fill(28.0)]);
const accountRun = (data, changes) => {
  const accts = fitAccounts(data.readings, data.reqs, data.history, { boot: 100, changes, current });
  return { accts, plan: applyAccountPlan(accts, current, '2026-12-14') };
};

test('a declared change with enough weeks since: the figure rests on those weeks only, with their count and start', () => {
  const { accts, plan } = accountRun(step(5), { [A]: [STEP_AT] }); // weeks 3 to 7 count: five of them
  assert.equal(accts[A].sinceChange.short, false);
  assert.equal(accts[A].sinceChange.windows, 5);
  assert.equal(accts[A].sinceChange.firstWindow, new Date(opened(3)).toISOString());
  assert.equal(plan.proposals.length, 1, JSON.stringify(plan.decisions));
  const p = plan.proposals[0];
  assert.ok(Math.abs(p.new - 28.0) < 0.8, `figure ${p.new}`);
  assert.equal(p.windows, 5);
  assert.equal(p.windowsFrom, new Date(opened(3)).toISOString());
  assert.equal('windowsFrom' in p.entry, false, 'the stored entry carries no windowsFrom (that marks a lasting change)');
  assert.match(p.why, new RegExp(`since the change of ${day(STEP_AT)}`));
});

test('a declared change with too few weeks since: nothing is proposed and the sentence says why; a week opened hours before does not count', () => {
  const { accts, plan } = accountRun(step(2), { [A]: [STEP_AT] }); // week 2 opened 3.5 h before the change; weeks 3 and 4 count: two
  assert.equal(accts[A].sinceChange.windows, 2);
  assert.equal(accts[A].sinceChange.short, true);
  assert.deepEqual(plan.proposals, []);
  const d = plan.decisions.find((x) => x.what === `unitsPerPercentByAccount.${A}`);
  assert.equal(d.kind, 'kept');
  assert.equal(d.reason, `the limit changed on ${day(STEP_AT)}: 2 weeks measured since then, 3 needed. No new limit is proposed, and the one in force (28.6) stays`);
});

test('no declared change: the fit uses every week, as before', () => {
  const data = weeks([28.0, 28.0, 28.0, 28.0, 28.0, 28.0, 28.0]);
  const { accts, plan } = accountRun(data, {});
  assert.equal(accts[A].sinceChange, undefined);
  assert.equal(accts[A].windows, 7);
  assert.equal(plan.proposals.length, 1, JSON.stringify(plan.decisions));
  assert.equal(plan.proposals[0].windows, 7);
  assert.equal('windowsFrom' in plan.proposals[0], false);
  // a change declared before every week changes nothing either
  const early = accountRun(data, { [A]: [R0 - 30 * DAY] });
  assert.equal(early.accts[A].windows, 7);
  assert.equal(early.plan.proposals[0].new, plan.proposals[0].new);
});

test('the default figure: same rule through fit and applyPlan', () => {
  const run = (data, changes) => {
    const readings = data.readings.map((r) => ({ ...r, acct: null }));
    const reqs = data.reqs.map((r) => ({ ...r, acct: null }));
    const result = fit(readings, reqs, { boot: 100, changes, current });
    return { result, plan: applyPlan(result, current, '2026-12-14') };
  };
  const few = run(step(2), [STEP_AT]);
  assert.equal(few.result.upp.sinceChange.windows, 2);
  assert.deepEqual(few.plan.proposals, []);
  assert.equal(few.plan.decisions.find((d) => d.what === 'unitsPerPercent').reason, `the limit changed on ${day(STEP_AT)}: 2 weeks measured since then, 3 needed. No new limit is proposed, and the one in force (28.6) stays`);
  const enough = run(step(5), [STEP_AT]);
  const p = enough.plan.proposals.find((x) => x.figure === 'default');
  assert.ok(p, JSON.stringify(enough.plan.decisions));
  assert.ok(Math.abs(p.new - 28.0) < 0.8, `figure ${p.new}`);
  assert.equal(p.windows, 5);
  assert.equal(p.windowsFrom, new Date(opened(3)).toISOString());
  const none = run(weeks(Array(7).fill(28.0)), []);
  assert.equal(none.result.upp.sinceChange, undefined);
  assert.equal(none.result.upp.windows, 7);
});

test('after --accept takes the last item, the record of withdrawn figures stays and still says why', () => {
  const fx = makeFixture();
  try {
    const dir = join(fx.dir, 'declared');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'proposal.json');
    const target = join(dir, 'plan-weights.json');
    const now = Date.now();
    const entry = { value: 26.8, interval: [25.7, 27.9], status: 'measured', date: '2026-12-01', n: 30 };
    const item = { figure: 'default', old: 28.6, new: 26.8, range: entry.interval, windows: 8, why: 'x', entry };
    const withdrawn = { figure: `account:${A}`, was: 25.1, date: new Date(now).toISOString().slice(0, 10), reason: 'the run of today supersedes this proposal: it proposes no limit for it: the limit changed on 2026-11-26: 2 weeks measured since then, 3 needed' };
    storeProposal([item], { file, weights: {}, now: new Date(now), superseded: [withdrawn] });
    const ok = acceptProposal(['default'], { current: { unitsPerPercent: { value: 28.6 }, unitsPerPercentByAccount: {}, models: {} }, now, file, target });
    assert.equal(ok.ok, true, ok.reason);
    assert.ok(existsSync(file), 'the file stays while a withdrawn figure is on record');
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(kept.items, []);
    assert.equal(kept.superseded.length, 1);
    const r = acceptProposal([`account:${A.slice(0, 8)}`], { current: { unitsPerPercent: { value: 26.8 }, unitsPerPercentByAccount: {}, models: {} }, now, file, target });
    assert.equal(r.ok, false);
    assert.match(r.reason, /not acceptable: .*the limit changed on 2026-11-26/);
    // the accepted figure cannot be accepted again
    assert.match(acceptProposal(['default'], { current: { unitsPerPercent: { value: 26.8 }, unitsPerPercentByAccount: {}, models: {} }, now, file, target }).reason, /there is no stored proposal/);
    // with nothing withdrawn left on record, the file goes
    storeProposal([item], { file, weights: {}, now: new Date(now) });
    assert.equal(acceptProposal(['default'], { current: { unitsPerPercent: { value: 28.6 }, unitsPerPercentByAccount: {}, models: {} }, now, file, target }).ok, true);
    assert.equal(existsSync(file), false);
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('a later run that proposes nothing withdraws an older stored proposal for a declared change too', async () => {
  const { supersededBy } = await import('../scripts/calibrate-weights.mjs');
  const fx = makeFixture();
  try {
    const file = join(fx.dir, 'p2', 'proposal.json');
    const now = new Date();
    const entry = { value: 26.8, interval: [25.7, 27.9], status: 'measured', date: '2026-12-01', n: 30 };
    storeProposal([{ figure: `account:${A}`, old: 28.6, new: 26.8, range: entry.interval, windows: 8, why: 'x', entry }], { file, weights: {}, now });
    const { plan } = accountRun(step(2), { [A]: [STEP_AT] });
    const sup = supersededBy(plan.proposals, { file, decisions: plan.decisions, now });
    assert.equal(sup.length, 1);
    assert.match(sup[0].reason, /it proposes no limit for it: the limit changed on /);
  } finally { fx.cleanup(); _resetPlanWeightsForTests(); }
});

test('a week that has only just begun is not a measured week: two full weeks since the change plus a third with few readings', () => {
  const data = step(3); // weeks 3, 4, 5 after the change; week 5 keeps only its first two readings
  const lastStart = opened(5);
  const readings = [...data.readings.filter((r) => r.t < lastStart), ...data.readings.filter((r) => r.t >= lastStart).slice(0, 2)];
  const { accts, plan } = accountRun({ ...data, readings }, { [A]: [STEP_AT] });
  assert.equal(accts[A].sinceChange.windows, 2);
  assert.equal(accts[A].sinceChange.short, true);
  assert.equal(accts[A].sinceChange.firstWindow, new Date(opened(3)).toISOString());
  assert.deepEqual(plan.proposals, []);
  const d = plan.decisions.find((x) => x.what === `unitsPerPercentByAccount.${A}`);
  assert.equal(d.reason, `the limit changed on ${day(STEP_AT)}: 2 weeks measured since then, 3 needed. No new limit is proposed, and the one in force (28.6) stays`);
});

test('the printed account line keeps a space between the window count and "windows"', async () => {
  const { printAccounts } = await import('../scripts/calibrate-weights.mjs');
  const { accts, plan } = accountRun(step(2), { [A]: [STEP_AT] });
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  try { printAccounts(accts, plan, false); } finally { console.log = orig; _resetPlanWeightsForTests(); }
  assert.ok(lines.some((l) => / readings in 2 windows since the change\)/.test(l)), lines.join('\n'));
});
