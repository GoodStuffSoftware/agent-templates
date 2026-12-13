// A trial decided by a rate (review fixes per review) uses one set of sessions everywhere: the reviewed sessions of projects that
// have reviewed sessions in both groups. The minimum, the reason, the status line, the page, the ledger entry and the interval all
// use it. Synthetic sessions only.
import './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { holdoutEstimates, buildLedger, holdoutDifference } from '../scripts/lib/feature-ledger-lib.mjs';
import { renderTable } from '../scripts/feature-ledger.mjs';
import { renderHtml } from '../scripts/lib/feature-ledger-html.mjs';

const H0 = Date.parse('2026-11-30T00:00:00Z');
// spec: [id, project, count of events]
const mk = ([, proj, count], counter) => ({ proj, mainUnits: 10, subUnits: 0, start: H0 + 36e5, corrections: 0, partials: 0, denies: 0, outcomes: { [counter]: { count, units: 0 } } });
const scanOf = (specs, counter) => ({ sessions: new Map(specs.map((s) => [s[0], mk(s, counter)])), injections: [], totalUnits: 10 * specs.length, files: 1, denyRows: [] });
const hrow = (sid, feature, arm) => ({ v: 2, rev: 2, session_id: sid, feature, arm, base: 'on', mode: 'off', _t: H0 });
const rows = (t, c, feature) => [...t.map((s) => hrow(s[0], feature, 'holdout')), ...c.map((s) => hrow(s[0], feature, 'control'))];
const group = (prefix, proj, n, count = (i) => i % 2) => Array.from({ length: n }, (_, i) => [`${prefix}${proj}-${i}`, proj, count(i)]);
const WINDOW = { since: H0 - 864e5, until: H0 + 864e5 };

function rateCase() {
  // reviewed treated: 10 in p1, 25 in p3 (no reviewed control there); reviewed control: 10 in p1, 25 in p2 (no reviewed treated there)
  const t = [...group('t', 'p1', 10), ...group('t', 'p3', 25)]; const c = [...group('c', 'p1', 10), ...group('c', 'p2', 25)];
  const reviews = new Map([...t, ...c].map((s) => [s[0], 1]));
  return { t, c, reviews };
}

test('a rate trial: enough reviewed sessions over all projects, too few from projects with both groups: unproven with the right counts', () => {
  const { t, c, reviews } = rateCase();
  const [e] = holdoutEstimates({ scan: scanOf([...t, ...c], 'review_fix'), rows: rows(t, c, 'self_review_parity'), total: 1000, reviews });
  assert.equal(e.outcome.kind, 'rate');
  assert.equal(e.enough_sessions, false);
  assert.equal(e.status, 'unproven');
  assert.deepEqual(e.paired, { treated: 10, control: 10 });
  assert.equal(e.outcome.treated_n, 10); assert.equal(e.outcome.control_n, 10);
  assert.match(e.reason, /10 held-out and 10 normal sessions, 30 of each needed/);
  // the status line and the page show the same two counts
  const ledger = buildLedger({ scan: scanOf([...t, ...c], 'review_fix'), telemetry: { denials: [], bashTail: [], readDedupe: [], holdout: rows(t, c, 'self_review_parity'), reviewVerdicts: [...t, ...c].map((s) => ({ session_id: s[0] })) }, ...WINDOW });
  const line = renderTable(ledger).split('\n').find((l) => l.startsWith('self_review_parity') && l.includes(' treated '));
  assert.match(line, /treated 10\/30 control 10\/30/);
  assert.match(line, /10 held-out and 10 normal sessions, 30 of each needed/);
  assert.match(renderHtml(ledger), /<td class="n">10 of 30 needed<\/td><td class="n">10 of 30 needed<\/td>/);
});

test('a rate trial: projects with reviewed sessions in both groups differ from projects with any sessions in both groups', () => {
  // p1 and p2 both have sessions in both groups, but p2's treated sessions had no review: only p1 pairs the reviewed sessions
  const t = [...group('t', 'p1', 30), ...group('t', 'p2', 12)]; const c = [...group('c', 'p1', 20), ...group('c', 'p2', 10), ...group('c', 'p4', 10)];
  const reviews = new Map([...t.filter((s) => s[1] === 'p1'), ...c].map((s) => [s[0], 1]));
  const [e] = holdoutEstimates({ scan: scanOf([...t, ...c], 'review_fix'), rows: rows(t, c, 'self_review_parity'), total: 1000, reviews });
  assert.deepEqual(e.paired, { treated: 30, control: 20 }, 'reviewed sessions of p1 only');
  assert.equal(e.enough_sessions, false);
  assert.match(e.reason, /30 held-out and 20 normal sessions, 30 of each needed/);
  // with enough on both sides the trial is decided on exactly those sessions
  const c2 = [...group('c', 'p1', 30), ...group('c', 'p4', 10)];
  const rev2 = new Map([...t.filter((s) => s[1] === 'p1'), ...c2].map((s) => [s[0], 1]));
  const [f] = holdoutEstimates({ scan: scanOf([...t, ...c2], 'review_fix'), rows: rows(t, c2, 'self_review_parity'), total: 1000, reviews: rev2 });
  assert.deepEqual(f.paired, { treated: 30, control: 30 });
  assert.equal(f.enough_sessions, true);
  assert.equal(f.outcome.treated_n, 30); assert.equal(f.outcome.control_n, 30);
  // the interval uses only the paired project: it equals the difference over p1's reviewed sessions alone
  const own = holdoutDifference([...t.filter((s) => s[1] === 'p1').map((s) => ({ project: 'p1', arm: 't', v: s[2] })), ...c2.filter((s) => s[1] === 'p1').map((s) => ({ project: 'p1', arm: 'c', v: s[2] }))], { seed: 11 + 'review_fix'.length });
  assert.equal(f.outcome.treated_mean, own.treated_mean); assert.equal(f.outcome.control_mean, own.control_mean);
});

test('a rate trial: event_sessions counts the same set (reviewed sessions of projects with both groups)', () => {
  const { t, c, reviews } = rateCase(); // every odd session has an event; p3 and p2 are outside the set
  const [e] = holdoutEstimates({ scan: scanOf([...t, ...c], 'review_fix'), rows: rows(t, c, 'self_review_parity'), total: 1000, reviews });
  assert.equal(e.outcome.event_sessions, 10, '5 treated and 5 control sessions of p1 have an event; p2 and p3 are not counted');
});

test('a trial not decided by a rate is unchanged; its event_sessions is counted on the paired sessions', () => {
  // git_brief counts events per session. Treated: 20 in p1, 15 in p3; control: 25 in p1, 5 in p2.
  const t = [...group('t', 'p1', 20), ...group('t', 'p3', 15)]; const c = [...group('c', 'p1', 25), ...group('c', 'p2', 5)];
  const [e] = holdoutEstimates({ scan: scanOf([...t, ...c], 'git_state_calls'), rows: rows(t, c, 'git_brief'), total: 1000 });
  assert.equal(e.outcome.kind, 'count');
  assert.deepEqual(e.paired, { treated: 20, control: 25 });
  assert.equal(e.outcome.treated_n, 35); assert.equal(e.outcome.control_n, 30, 'a count keeps every session for its estimate');
  const all = holdoutDifference([...t.map((s) => ({ project: s[1], arm: 't', v: s[2] })), ...c.map((s) => ({ project: s[1], arm: 'c', v: s[2] }))], { seed: 11 + 'git_state_calls'.length });
  assert.equal(e.outcome.treated_mean, all.treated_mean); assert.equal(e.outcome.control_mean, all.control_mean);
  assert.match(e.reason, /20 held-out and 25 normal sessions, 30 of each needed/);
  assert.equal(e.outcome.event_sessions, 22, '10 treated and 12 control sessions with an event, from p1 only');
});
