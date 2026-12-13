// Feature ledger (0.34.0, ADR 0010): cost aggregation, status edges, the savings-or-benefit rule, the deprecation rule, the
// infrastructure exemption. Synthetic fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './helpers.mjs';
import {
  bootstrap, poissonLower, classifyStatus, deprecationVerdict, buildLedger, priorHistory, writeLedger, splitSuffix, injectionUnits, keptOutUnits, MIN_EVENTS,
} from '../scripts/lib/feature-ledger-lib.mjs';
import { parseArgs } from '../scripts/feature-ledger.mjs';

const T0 = Date.parse('2026-11-23T00:00:00Z');
const T1 = Date.parse('2026-12-07T00:00:00Z');

const mkScan = (sessions, injections = []) => ({
  sessions: new Map(sessions.map(([sid, proj, mainUnits, subUnits]) => [sid, { proj, mainUnits, subUnits }])),
  injections, totalUnits: sessions.reduce((s, x) => s + x[2] + x[3], 0), files: 1, meanMainCall: 0.01, meanSubCall: 0.002, meanSubFile: 0.05, denyRows: [],
});
const noTelemetry = () => ({ denials: [], bashTail: [], readDedupe: [], holdout: [] });
const find = (ledger, id) => ledger.features.find((f) => f.id === id);

test('poissonLower: zero for no events, positive from one event, grows with the count', () => {
  assert.equal(poissonLower(0), 0);
  const one = poissonLower(1); const ten = poissonLower(10);
  assert.ok(one > 0 && one < 1);
  assert.ok(ten > one);
});

test('bootstrap: seeded, and a single row gives a point value without an interval', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ saving: 2 + (i % 3), cost: 1 }));
  assert.deepEqual(bootstrap(rows, { seed: 3 }), bootstrap(rows, { seed: 3 }));
  const b = bootstrap(rows, { seed: 3 });
  assert.ok(b.net.lo > 0, 'saving 2-4 against cost 1 per row is a clear net gain');
  const one = bootstrap([{ saving: 5, cost: 1 }]);
  assert.equal(one.point.net, 4);
  assert.equal(one.net, null);
});

test('classifyStatus: edges', () => {
  assert.equal(classifyStatus({ saving: null, benefit: null, net: null, events: 99 }).status, 'no-metric');
  assert.equal(classifyStatus({ saving: { method: 'none' }, benefit: null, net: null, events: 99 }).status, 'no-metric');
  const est = { method: 'estimator' };
  assert.equal(classifyStatus({ saving: est, benefit: null, net: { lo: 0.1, hi: 1 }, events: MIN_EVENTS }).status, 'proven');
  assert.equal(classifyStatus({ saving: est, benefit: null, net: { lo: -1, hi: -0.1 }, events: MIN_EVENTS }).status, 'negative');
  assert.equal(classifyStatus({ saving: est, benefit: null, net: { lo: -1, hi: 1 }, events: MIN_EVENTS }).status, 'unproven');
  // lower bound exactly 0 is not proven; upper bound exactly 0 is not negative
  assert.equal(classifyStatus({ saving: est, benefit: null, net: { lo: 0, hi: 1 }, events: MIN_EVENTS }).status, 'unproven');
  assert.equal(classifyStatus({ saving: est, benefit: null, net: { lo: -1, hi: 0 }, events: MIN_EVENTS }).status, 'unproven');
  // one event short of the minimum: too little data, whatever the interval says
  const few = classifyStatus({ saving: est, benefit: null, net: { lo: 5, hi: 6 }, events: MIN_EVENTS - 1 });
  assert.equal(few.status, 'unproven');
  assert.match(few.reason, /too little data/);
});

test('classifyStatus: a benefit proves a feature alone; a negative net saving does not override it', () => {
  const est = { method: 'estimator' };
  assert.equal(classifyStatus({ saving: null, benefit: { lower: 0.4, count: 1 }, net: null, events: 0 }).status, 'proven');
  assert.equal(classifyStatus({ saving: est, benefit: { lower: 3, count: 6 }, net: { lo: -2, hi: -1 }, events: 50 }).status, 'proven');
  assert.equal(classifyStatus({ saving: null, benefit: { lower: 0, count: 0 }, net: null, events: 0 }).status, 'unproven');
});

test('deprecationVerdict: negative twice, unproven three times, across periods', () => {
  assert.equal(deprecationVerdict(['negative']).candidate, false);
  assert.equal(deprecationVerdict(['negative', 'negative']).candidate, true);
  assert.equal(deprecationVerdict(['proven', 'negative']).candidate, false);
  assert.equal(deprecationVerdict(['negative', 'proven', 'negative']).candidate, false);
  assert.equal(deprecationVerdict(['unproven', 'unproven']).candidate, false);
  assert.equal(deprecationVerdict(['unproven', 'no-metric', 'unproven']).candidate, true);
  assert.equal(deprecationVerdict(['unproven', 'unproven', 'proven']).candidate, false);
  assert.equal(deprecationVerdict(['proven', 'unproven', 'unproven', 'unproven']).candidate, true);
  assert.equal(deprecationVerdict([]).candidate, false);
});

test('deprecationVerdict: infrastructure is exempt, however long it stays unproven', () => {
  const v = deprecationVerdict(['no-metric', 'no-metric', 'no-metric', 'negative', 'negative'], { infrastructure: true });
  assert.equal(v.candidate, false);
  assert.match(v.reason, /infrastructure/);
});

test('splitSuffix and injectionUnits', () => {
  const parts = splitSuffix('[agent-companion: reporting contract]\nbe brief\n[agent-companion: standing rules]\nrules here');
  assert.deepEqual(parts.map((p) => p[0]), ['brevity', 'standing_rules']);
  assert.match(parts[0][1], /be brief/);
  assert.doesNotMatch(parts[0][1], /rules here/);
  // 2400 chars = 1000 tokens, three calls of multiplier 1 in one segment: write once, read at every call
  const calls = [{ seg: 1, mult: 1 }, { seg: 1, mult: 1 }, { seg: 1, mult: 1 }, { seg: 2, mult: 1 }];
  const u = injectionUnits(calls, 0, 1, 2400);
  assert.ok(Math.abs(u - (1000 * 2.5 + 1000 * 0.2 * 3) / 1e6) < 1e-12);
  assert.equal(injectionUnits(calls, 3, 1, 2400), 0, 'no later call in the segment: nothing re-read');
  assert.ok(keptOutUnits(2400) > 0);
});

test('buildLedger: cost aggregation by feature, session and project', () => {
  const scan = mkScan([['s1', 'projA', 60, 20], ['s2', 'projB', 15, 5]], [
    { feature: 'brevity', sid: 's1', proj: 'projA', units: 1 },
    { feature: 'brevity', sid: 's2', proj: 'projB', units: 0.5 },
    { feature: 'standing_rules', sid: 's1', proj: 'projA', units: 2 },
    { feature: '(unattributed)', sid: 's1', proj: 'projA', units: 4 },
  ]);
  const l = buildLedger({ scan, telemetry: noTelemetry(), since: T0, until: T1 });
  assert.equal(scan.totalUnits, 100);
  assert.ok(Math.abs(find(l, 'brevity').cost.share_pct - 1.5) < 1e-9);
  assert.ok(Math.abs(find(l, 'standing_rules').cost.share_pct - 2) < 1e-9);
  assert.ok(Math.abs(l.totals.feature_cost_pct - 3.5) < 1e-9, 'unattributed text is not counted as feature cost');
  assert.ok(Math.abs(l.totals.unattributed_pct - 4) < 1e-9);
  const a = l.projects.find((p) => p.project === 'projA');
  assert.ok(Math.abs(a.usage_share_pct - 80) < 1e-9);
  assert.ok(Math.abs(a.feature_cost_pct_of_project - (3 / 80) * 100) < 1e-9);
  assert.equal(l.features[0].id, 'standing_rules', 'features sorted by cost, largest first');
});

test('buildLedger: a safety feature with blocked actions is proven, and its cost is reported beside the benefit, never netted', () => {
  const registry = [{ id: 'sentinel', class: 'safety', options: [], hooks: [], guards: ['sentinel-guard'], cost: 'inject+deny', saving: null, benefit: { metric: 'blocked actions', method: 'observed' } }];
  const scan = mkScan([['s1', 'p', 50, 50]], [{ feature: 'sentinel', sid: 's1', proj: 'p', units: 3 }]);
  const telemetry = { ...noTelemetry(), denials: [{ _t: T0 + 1000, at: '2026-11-24T00:00:00Z', session_id: 's1', guard: 'sentinel-guard', outcome: 'deny', project: 'p' }] };
  const l = buildLedger({ scan, telemetry, since: T0, until: T1, registry });
  const f = find(l, 'sentinel');
  assert.equal(f.status, 'proven');
  assert.equal(f.benefit.count, 1);
  assert.ok(f.cost.share_pct >= 3, 'cost is reported');
  assert.equal(f.net, null, 'no net figure: a benefit is a count, not tokens');
  assert.equal(f.deprecation.candidate, false);
});

test('buildLedger: a saving proves a feature without any benefit; no events leaves it unproven', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ at: '2026-11-25T00:00:00Z', _t: T0 + 1000, session_id: `s${i % 4}`, event: 'result', bytes: 120000, shown_chars: 2000, project: 'p' }));
  const scan = mkScan([['s0', 'p', 25, 25], ['s1', 'p', 25, 25], ['s2', 'p', 25, 25], ['s3', 'p', 25, 25]], [{ feature: 'bash_tail', sid: 's0', proj: 'p', units: 0.001 }]);
  const withEvents = buildLedger({ scan, telemetry: { ...noTelemetry(), bashTail: rows }, since: T0, until: T1 });
  const f = find(withEvents, 'bash_tail');
  assert.equal(f.status, 'proven');
  assert.ok(f.saving.share_pct > f.cost.share_pct);
  const without = find(buildLedger({ scan, telemetry: noTelemetry(), since: T0, until: T1 }), 'bash_tail');
  assert.equal(without.status, 'unproven');
});

test('buildLedger: read_budget uses the read-dedupe stream rows with reason budget and their range', () => {
  const mk = (reason, range) => ({ at: '2026-11-25T00:00:00Z', _t: T0 + 1000, session_id: 's0', outcome: 'deny', reason, range, est_chars_avoided: reason === 'budget' ? 0 : 4000, project: 'p' });
  const scan = mkScan([['s0', 'p', 50, 50]]);
  const l = buildLedger({ scan, telemetry: { ...noTelemetry(), readDedupe: [mk('budget', '101-200'), mk('covered', '1-10')] }, since: T0, until: T1 });
  assert.equal(find(l, 'read_budget').saving.events, 1);
  assert.equal(find(l, 'read_dedupe').saving.events, 1);
  assert.ok(find(l, 'read_budget').saving.share_pct == null || find(l, 'read_budget').saving.share_pct >= 0);
});

test('buildLedger: infrastructure with no metric is never a deprecation candidate; a non-infrastructure no-metric entry is, after three periods', () => {
  const registry = [
    { id: 'meter', class: 'token', options: [], hooks: [], guards: [], cost: 'none', infrastructure: true, saving: { metric: 'none yet', method: 'none' }, benefit: null },
    { id: 'plain', class: 'token', options: [], hooks: [], guards: [], cost: 'inject', saving: { metric: 'none yet', method: 'none' }, benefit: null },
  ];
  const history = { meter: ['no-metric', 'no-metric', 'no-metric'], plain: ['no-metric', 'no-metric'] };
  const l = buildLedger({ scan: mkScan([['s', 'p', 1, 1]]), telemetry: noTelemetry(), since: T0, until: T1, registry, history });
  assert.equal(find(l, 'meter').deprecation.candidate, false);
  assert.equal(find(l, 'plain').deprecation.candidate, true);
  assert.deepEqual(find(l, 'plain').history, ['no-metric', 'no-metric', 'no-metric']);
});

const mkDoc = (until, status, extra = {}, days = 28) => ({ v: LEDGER_VERSION, window: { since: new Date(Date.parse(until) - days * 864e5).toISOString(), until, kind: 'default' }, features: [{ id: 'x', status }], ...extra });

test('priorHistory follows a backward chain of 28-day default ledgers; writeLedger names the file by the window end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  try {
    const a = writeLedger(dir, mkDoc('2026-10-12T00:00:00.000Z', 'unproven'));
    writeLedger(dir, mkDoc('2026-11-09T00:00:00.000Z', 'negative'));
    writeLedger(dir, mkDoc('2026-12-07T00:00:00.000Z', 'proven'));
    assert.match(a, /ledger-2026-10-12\.json$/);
    assert.deepEqual(priorHistory(dir, Date.parse('2026-12-07T00:00:00Z') - 28 * 864e5), { x: ['unproven', 'negative'] });
    assert.deepEqual(priorHistory(join(dir, 'missing'), T1), {});
    assert.equal(readdirSync(dir).length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('priorHistory: overlapping weekly ledgers are not consecutive, and a gap ends the chain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  try {
    // weekly runs, each a 28-day window: only every fourth one chains onto the current window
    for (const [u, st] of [['2026-11-02', 'unproven'], ['2026-11-09', 'negative'], ['2026-11-16', 'negative'], ['2026-11-23', 'unproven']]) writeLedger(dir, mkDoc(`${u}T00:00:00.000Z`, st));
    const since = Date.parse('2026-12-07T00:00:00Z') - 28 * 864e5; // 2026-11-09
    assert.deepEqual(priorHistory(dir, since), { x: ['negative'] }, 'only the ledger ending at the new window start; the overlaps are skipped');
    // gap: nothing ends at the new window start, so no history even though older ledgers exist
    assert.deepEqual(priorHistory(dir, Date.parse('2026-12-31T00:00:00Z')), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('priorHistory: a gap in the middle breaks the chain; filtered and custom runs never enter history and go under adhoc/', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'));
  try {
    writeLedger(dir, mkDoc('2026-09-14T00:00:00.000Z', 'negative')); // before the gap
    writeLedger(dir, mkDoc('2026-11-09T00:00:00.000Z', 'unproven'));
    const since = Date.parse('2026-12-07T00:00:00Z') - 28 * 864e5;
    assert.deepEqual(priorHistory(dir, since), { x: ['unproven'] }, 'the 2026-09-14 ledger is cut off by the gap');
    const f1 = writeLedger(dir, mkDoc('2026-11-09T00:00:00.000Z', 'proven', { projectPrefix: 'proj' }));
    const custom = mkDoc('2026-11-09T00:00:00.000Z', 'proven'); custom.window.kind = 'custom';
    const f3 = writeLedger(dir, custom);
    assert.match(f1, /adhoc/); assert.match(f3, /adhoc/);
    assert.deepEqual(priorHistory(dir, since), { x: ['unproven'] }, 'the weekly file was not overwritten and the adhoc runs are not history');
    assert.ok(readdirSync(join(dir, 'adhoc')).length >= 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('buildLedger: a token feature is not proven by its own firings; the count stays visible as activity', () => {
  const registry = [{ id: 'guardy', class: 'token', options: [], hooks: [], guards: ['guardy-guard'], cost: 'inject+deny', saving: null, benefit: { metric: 'denies', method: 'observed' } }];
  const scan = mkScan([['s1', 'p', 50, 50]], [{ feature: 'guardy', sid: 's1', proj: 'p', units: 1 }]);
  const denials = Array.from({ length: 40 }, () => ({ _t: T0 + 1000, at: '2026-11-24T00:00:00Z', session_id: 's1', guard: 'guardy-guard', outcome: 'deny', project: 'p' }));
  const f = find(buildLedger({ scan, telemetry: { ...noTelemetry(), denials }, since: T0, until: T1, registry }), 'guardy');
  assert.notEqual(f.status, 'proven');
  assert.equal(f.benefit.activity, true);
  assert.equal(f.benefit.count, 40);
});

test('parseArgs: 28-day default, whole-day --until, flags and errors', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const d = parseArgs([], now);
  assert.equal(d.until, now);
  assert.equal(d.until - d.since, 28 * 864e5);
  const w = parseArgs(['--since', '2026-11-23', '--until', '2026-12-07', '--json', '--project-prefix', 'demo'], now);
  assert.equal(w.since, Date.parse('2026-11-23T00:00:00Z'));
  assert.equal(w.until, Date.parse('2026-12-08T00:00:00Z') - 1);
  assert.equal(w.json, true);
  assert.equal(w.projectPrefix, 'demo');
  assert.throws(() => parseArgs(['--bogus'], now), /unknown argument/);
  assert.throws(() => parseArgs(['--since', 'nope'], now), /bad date/);
  assert.throws(() => parseArgs(['--since', '2026-12-07', '--until', '2026-11-01'], now), /before/);
});

// ---- holdout estimator and scan cache (leg 2b) ----------------------------------------------------------------------------
import { mkdirSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { holdoutEstimates, holdoutDifference, ebPool, scanTranscripts, SCAN_VERSION, LEDGER_VERSION, HOLDOUT_MIN } from '../scripts/lib/feature-ledger-lib.mjs';

const H0 = Date.parse('2026-11-30T00:00:00Z');
// sessions: [sid, project, units, startOffsetHours, corrections]
const mkHoldScan = (sessions) => ({
  sessions: new Map(sessions.map(([sid, proj, u, h, corr = 0]) => [sid, { proj, mainUnits: u, subUnits: 0, start: H0 + h * 36e5, corrections: corr, partials: 0, denies: 0 }])),
  injections: [], totalUnits: sessions.reduce((s, x) => s + x[2], 0), files: 1, meanMainCall: 0.01, meanSubCall: 0.002, meanSubFile: 0.05, denyRows: [],
});
const hrow = (sid, feature = 'standing_rules', arm = 'holdout', base = 'warn', mode = 'off', h = 0) => ({ v: 2, rev: 2, session_id: sid, feature, arm, base, mode, _t: H0 + h * 36e5 });

test('holdoutEstimates: treated = arm holdout, control = arm control; sessions without a row are in neither', () => {
  const s = [['t1', 'p', 12, 1], ['t2', 'p', 12, 2], ['c1', 'p', 10, 3], ['c2', 'p', 10, 4], ['norow', 'p', 99, 5], ['b1', 'p', 10, 5]];
  const rows = [hrow('t1'), hrow('t2'), hrow('c1', 'standing_rules', 'control'), hrow('c2', 'standing_rules', 'control'), hrow('b1', 'brevity')];
  const est = holdoutEstimates({ scan: mkHoldScan(s), rows, total: 200 });
  const sr = est.find((e) => e.feature === 'standing_rules');
  assert.equal(sr.treated_n, 2);
  assert.equal(sr.control_n, 2, 'norow has no row and is not a control');
  assert.equal(sr.usage.treated_mean, 12);
  assert.equal(sr.usage.control_mean, 10);
  assert.ok(Math.abs(sr.net.per_session - 2) < 1e-9);
  assert.deepEqual(est.map((e) => e.feature), ['brevity', 'standing_rules']);
  assert.equal(est.find((e) => e.feature === 'brevity').treated_n, 1);
  assert.equal(holdoutEstimates({ scan: mkHoldScan(s), rows: [{ ...hrow('t1'), v: 1 }], total: 1 }).length, 0, 'v1 rows are not read');
});

const build = (nTreated, { base = 'warn', mode = 'off', nControl = 60, prefix = 't' } = {}) => {
  const s = []; const rows = [];
  // Sessions of about 1000 units, the treated arm 10 higher: the default size that matters is 2% of a session (20 units), which a sample
  // this tight can show. (At 10 to 22 units a session the default is 0.2 and 30 sessions cannot show it: the trial says can't tell.)
  for (let i = 0; i < nTreated; i++) { s.push([`${prefix}${i}`, 'p', 1020 + (i % 3), 1]); rows.push(hrow(`${prefix}${i}`, 'standing_rules', 'holdout', base, mode)); }
  for (let i = 0; i < nControl; i++) { s.push([`${prefix}c${i}`, 'p', 1010 + (i % 3), 2]); rows.push(hrow(`${prefix}c${i}`, 'standing_rules', 'control', base, mode)); }
  return { s, rows };
};

test('holdoutEstimates: 29 treated sessions stay unproven with counts; 30 supersede the estimator', () => {
  for (const [n, mature] of [[29, false], [30, true]]) {
    const { s, rows } = build(n);
    const scan = mkHoldScan(s);
    const [e] = holdoutEstimates({ scan, rows, total: scan.totalUnits });
    assert.equal(e.mature, mature);
    assert.equal(e.treated_n, n);
    if (mature) { assert.equal(e.status, 'proven'); assert.ok(e.net.lo_pct > 0); } else { assert.equal(e.status, 'unproven'); assert.match(e.reason, /29 held-out and 60 normal sessions, 30 of each needed/); }
    const ledger = buildLedger({ scan, telemetry: { ...noTelemetry(), holdout: rows }, since: T0, until: T1 });
    const f = find(ledger, 'standing_rules');
    assert.equal(f.status, mature ? 'proven' : 'unproven');
    assert.equal(f.holdout.treated_n, n);
    assert.equal(f.net?.method === 'holdout', mature);
  }
  assert.equal(HOLDOUT_MIN, 30);
});

test('holdoutEstimates: per-pair estimates, never pooled; status from the largest pair; 30-session threshold per pair', () => {
  const a = build(35, { base: 'block', mode: 'warn', nControl: 40, prefix: 'a' });
  const b = build(10, { base: 'warn', mode: 'off', nControl: 20, prefix: 'b' });
  const scan = mkHoldScan([...a.s, ...b.s]);
  const [e] = holdoutEstimates({ scan, rows: [...a.rows, ...b.rows], total: scan.totalUnits });
  assert.equal(e.pairs.length, 2);
  assert.equal(e.pair, 'block->warn', 'largest pair leads');
  assert.equal(e.treated_n, 35);
  assert.equal(e.status, 'proven');
  const small = e.pairs.find((p) => p.pair === 'warn->off');
  assert.equal(small.treated_n, 10);
  assert.equal(small.mature, false);
  assert.equal(small.status, 'unproven');
  assert.ok(e.pairs.every((p) => p.usage.diff == null || (p.usage.lo != null)), 'each pair has its own interval');
  // a feature whose pairs are each under 30 stays unproven even when pooled they would exceed it
  const c = build(20, { base: 'block', mode: 'warn', nControl: 30, prefix: 'c' });
  const d = build(20, { base: 'warn', mode: 'off', nControl: 30, prefix: 'd' });
  const sc = mkHoldScan([...c.s, ...d.s]);
  const [e2] = holdoutEstimates({ scan: sc, rows: [...c.rows, ...d.rows], total: sc.totalUnits });
  assert.equal(e2.status, 'unproven');
  assert.equal(e2.pairs.length, 2);
  assert.equal(e2.treated_n, 20);
});

test('holdoutEstimates: no holdout rows means no holdout section; the guardrail is the correction rate per arm', () => {
  const ledger = buildLedger({ scan: mkHoldScan([['a', 'p', 5, 1]]), telemetry: noTelemetry(), since: T0, until: T1 });
  assert.deepEqual(ledger.holdout, { rows: 0 });
  assert.ok(ledger.features.every((f) => f.holdout === undefined));
  const [e] = holdoutEstimates({ scan: mkHoldScan([['t', 'p', 5, 1, 4], ['c1', 'p', 5, 2, 1], ['c2', 'p', 5, 3, 1]]), rows: [hrow('t'), hrow('c1', 'standing_rules', 'control'), hrow('c2', 'standing_rules', 'control')], total: 15 });
  assert.equal(e.guardrail.report_only, true);
  assert.equal(e.guardrail.treated, 4);
  assert.equal(e.guardrail.control, 1);
});

test('ebPool: an arm with zero variance takes the pooled fallback instead of an enormous weight', () => {
  const groups = new Map([['flat', { t: [5, 5, 5], c: [1, 1, 1] }], ['noisy', { t: [1, 9, 2, 8], c: [0, 8, 1, 7] }]]);
  const r = ebPool(groups, { t: 4, c: 4 });
  const flat = r.projects.find((p) => p.project === 'flat');
  assert.equal(flat.diff, 4);
  assert.ok(Math.abs(r.mu - 4) < 1.5 && r.mu > 0);
  const one = ebPool(new Map([['solo', { t: [3], c: [1] }]]), { t: 2, c: 2 });
  assert.equal(one.mu, 2);
});

test('ebPool: a thin project is shrunk toward the pooled value; a deep one barely moves', () => {
  const mk = (n, base) => ({ t: Array.from({ length: n }, (_, i) => base + 2 + (i % 5) * 0.2), c: Array.from({ length: n }, (_, i) => base + (i % 5) * 0.2) });
  const groups = new Map([['big1', mk(60, 0)], ['big2', mk(60, 1)], ['big3', mk(60, 0.5)], ['thin', { t: [9, 11], c: [0, 1] }]]);
  const r = ebPool(groups);
  const thin = r.projects.find((p) => p.project === 'thin');
  const big = r.projects.find((p) => p.project === 'big1');
  assert.ok(Math.abs(thin.shrunk - r.mu) < Math.abs(thin.diff - r.mu), 'thin project moves toward the pooled difference');
  assert.ok(Math.abs(thin.shrunk - thin.diff) > Math.abs(big.shrunk - big.diff), 'and further than the deep project does');
  const d = holdoutDifference([...groups].flatMap(([project, g]) => [...g.t.map((v) => ({ project, arm: 't', v })), ...g.c.map((v) => ({ project, arm: 'c', v }))]));
  assert.ok(d.lo <= d.diff && d.diff <= d.hi);
});

test('scan cache: hit, then invalidation on size, mtime and scan version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-cache-'));
  try {
    const root = join(dir, 'projects'); const cacheDir = join(dir, 'cache');
    mkdirSync(join(root, 'projA'), { recursive: true });
    const f = join(root, 'projA', 'sess1.jsonl');
    const call = (id, ts) => `{"type":"assistant","timestamp":"${ts}","message":{"model":"claude-sonnet-5-5","id":"${id}","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":50}}}\n`;
    writeFileSync(f, call('m1', '2026-11-25T00:00:00.000Z'));
    const run = (extra = {}) => scanTranscripts({ root, since: 0, until: Date.now() + 1e9, cacheDir, ...extra });
    const a = await run();
    assert.deepEqual(a.cache, { hits: 0, misses: 1 });
    assert.ok(a.totalUnits > 0);
    const b = await run();
    assert.deepEqual(b.cache, { hits: 1, misses: 0 });
    assert.equal(b.totalUnits, a.totalUnits, 'a cached run gives the same totals');
    assert.equal((await scanTranscripts({ root, since: 0, until: Date.now() + 1e9 })).totalUnits, a.totalUnits, 'and so does an uncached one');
    appendFileSync(f, call('m2', '2026-11-25T00:01:00.000Z'));
    const c = await run();
    assert.deepEqual(c.cache, { hits: 0, misses: 1 }, 'size change');
    assert.ok(c.totalUnits > a.totalUnits);
    assert.deepEqual((await run()).cache, { hits: 1, misses: 0 });
    const t = new Date(Date.now() - 12345678);
    utimesSync(f, t, t);
    assert.deepEqual((await run()).cache, { hits: 0, misses: 1 }, 'mtime change at the same size');
    assert.deepEqual((await run({ scanVersion: SCAN_VERSION + 1 })).cache, { hits: 0, misses: 1 }, 'scan version bump');
    assert.deepEqual((await run({ scanVersion: SCAN_VERSION + 1 })).cache, { hits: 1, misses: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- 0.35.0 L10b: benefit sources, outcome holdouts, allowance ----------------------------------------------------
import { benefitRows, allowanceOverrun } from '../scripts/lib/feature-ledger-lib.mjs';
import { OUTCOME_COUNTERS } from '../scripts/lib/feature-ledger-outcomes.mjs';
import { OUTCOME_NAMES, BENEFIT_SOURCE_KEYS, REGISTRY as REG2 } from '../scripts/lib/feature-registry.mjs';

test('OUTCOME_NAMES is the outcome module counters plus corrections and allowance_overrun', () => {
  assert.deepEqual([...OUTCOME_NAMES].sort(), [...OUTCOME_COUNTERS, 'corrections', 'allowance_overrun'].sort());
});

test('buildLedger: a benefit with a source counts the rows its filter accepts, per file', () => {
  const scan = { ...mkHoldScan([]), sessions: new Map(), totalUnits: 100 };
  const telemetry = {
    denials: [{ guard: 'routine-pin', outcome: 'deny', session_id: 's1', _t: 1 }, { guard: 'routine-pin', outcome: 'deny', session_id: 's1', _t: 2 }, { guard: 'routine-pin', outcome: 'warn', session_id: 's1', _t: 3 }],
    bashTail: [], readDedupe: [], holdout: [],
    ladderCheck: [{ kind: 'drift' }, { kind: 'none' }, { kind: 'missing' }],
    selfUpdate: [{ recovered: true }, { recovered: false }, { recovered: true }, { recovered: true }],
    artifactWatch: [{ connected: true, alert_at: '2026-12-01T10:00:00Z', relisted_at: '2026-12-01T11:00:00Z' }, { connected: false, alert_at: '2026-12-01T10:00:00Z', relisted_at: null }],
    statusChecks: [{ check: 'window', resolved: true }, { check: 'chip', resolved: true }, { check: 'window', resolved: false }],
    resourceGrants: [{ wait_ms: 5000, waitedBy: { box: 5000 }, limiting: ['box'] }, { wait_ms: 0 }, { waitedMs: 300 }, { wait_ms: 2000, waitedBy: { ram: 2000 }, limiting: ['ram'] }],
  };
  const l = buildLedger({ scan, telemetry, since: 0, until: 864e5 });
  const b = (id) => l.features.find((f) => f.id === id).benefit;
  assert.equal(b('routine_pins').count, 2);
  assert.equal(b('ladder_check').count, 2);
  assert.equal(b('self_update').count, 3);
  assert.equal(b('artifact_watch').count, 1);
  assert.equal(b('window_check').count, 1);
  assert.equal(b('resource_gate').count, 2);
  assert.equal(b('resource_gate').source_rows, 2);
  assert.ok(b('resource_gate').lower >= 0 && b('resource_gate').lower <= 2);
  assert.equal(l.features.find((f) => f.id === 'plan_allowance').allowance.workers, 0);
  // every registry source resolves to a telemetry key and a filter
  for (const e of REG2.filter((x) => x.benefit?.source)) {
    assert.ok(BENEFIT_SOURCE_KEYS[e.benefit.source.file], `${e.id}: source file maps to a telemetry key`);
    assert.deepEqual(benefitRows(e.benefit.source, {}), [], `${e.id}: a missing file counts 0`);
  }
});

test('allowanceOverrun: the last row per worker, final_pct over 100', () => {
  const rows = [
    { session_id: 's1', agent_id: 'a', final_pct: 60, notice_80: false, notice_100: false }, { session_id: 's1', agent_id: 'a', final_pct: 130, notice_80: true, notice_100: true },
    { session_id: 's1', agent_id: 'b', final_pct: 90, notice_80: true, notice_100: false }, { session_id: 's2', agent_id: 'a', final_pct: 20 },
  ];
  const a = allowanceOverrun(rows);
  assert.deepEqual([a.workers, a.overruns, a.notice_80, a.notice_100], [3, 1, 2, 1]);
  assert.ok(Math.abs(a.overrun_rate - 1 / 3) < 1e-9);
  assert.equal(allowanceOverrun(undefined).overrun_rate, null);
});

// sessions with outcome counters: [sid, units, count, unitsOfCounter]
const mkOutScan = (treated, control, counter = 'git_state_calls') => {
  const mk = ([sid, u, count, cu = 0]) => [sid, { proj: 'p', mainUnits: u, subUnits: 0, start: H0 + 36e5, corrections: 0, partials: 0, denies: 0, outcomes: { [counter]: { count, units: cu } } }];
  const all = [...treated, ...control];
  return { sessions: new Map(all.map(mk)), injections: [], totalUnits: all.reduce((s, x) => s + x[1], 0), files: 1, denyRows: [] };
};
const outRows = (treated, control, feature) => [...treated.map((t) => hrow(t[0], feature, 'holdout', 'on', 'off')), ...control.map((c) => hrow(c[0], feature, 'control', 'on', 'off'))];

test('outcome holdout: treated (feature off) has more events than control, so the saving is positive; the unit comes from the registry without measured units', () => {
  const t = Array.from({ length: 40 }, (_, i) => [`t${i}`, 10, 4 + (i % 3)]); const c = Array.from({ length: 60 }, (_, i) => [`c${i}`, 10, 1 + (i % 3)]);
  const [e] = holdoutEstimates({ scan: mkOutScan(t, c), rows: outRows(t, c, 'git_brief'), total: 1000 });
  const o = e.outcome; const unitsPer = REG2.find((x) => x.id === 'git_brief').holdout.outcome.unitsPer;
  assert.equal(o.counter, 'git_state_calls'); assert.equal(o.kind, 'count'); assert.equal(o.unit_source, 'registry');
  assert.ok(Math.abs(o.unit_each - unitsPer) < 1e-12);
  assert.ok(Math.abs(o.diff - (o.treated_mean - o.control_mean) * unitsPer) < 1e-9 && o.diff > 2.9 * unitsPer, `diff ${o.diff}`);
  assert.ok(o.lo > 0 && o.hi > o.lo && o.saving.lo_pct > 0, 'interval above 0');
  assert.ok(Math.abs(o.net.share_pct - (o.saving.share_pct - o.cost_pct)) < 1e-9);
  assert.equal(e.net.driver, 'outcome'); assert.equal(e.status, 'proven'); assert.match(e.reason, /git_state_calls/);
  // the reverse (the feature adds events) is negative
  const [r] = holdoutEstimates({ scan: mkOutScan(c.map((x) => [x[0].replace('c', 'x'), 10, x[2]]), t.map((x) => [x[0].replace('t', 'y'), 10, x[2]])), rows: outRows(c.map((x) => [x[0].replace('c', 'x')]), t.map((x) => [x[0].replace('t', 'y')]), 'git_brief'), total: 1000, minTreated: 30 });
  assert.ok(r.outcome.diff < 0);
});

test('outcome holdout: measured units per event replace unitsPer; an arm with zero variance is floored, not divided by 1e-12', () => {
  const t = Array.from({ length: 35 }, (_, i) => [`t${i}`, 10, 5, 1.0]); const c = Array.from({ length: 50 }, (_, i) => [`c${i}`, 10, 2, 0.6]);
  const [e] = holdoutEstimates({ scan: mkOutScan(t, c), rows: outRows(t, c, 'git_brief'), total: 1000 });
  const o = e.outcome;
  assert.equal(o.unit_source, 'measured');
  assert.ok(Math.abs(o.unit_each - (35 * 1.0 + 50 * 0.6) / (35 * 5 + 50 * 2)) < 1e-9);
  for (const x of [o.diff, o.lo, o.hi, o.saving.share_pct]) assert.ok(Number.isFinite(x));
  assert.ok(Math.abs(o.diff - 3 * o.unit_each) < 1e-9);
  assert.ok(Math.abs(o.hi - o.lo) < 1e-9, 'constant arms: a point interval, no blow-up');
});

test('outcome holdout: review_fix is a rate over reviewVerdicts rows; sessions with no review are left out', () => {
  const t = Array.from({ length: 32 }, (_, i) => [`t${i}`, 10, i % 2 ? 1 : 0]); const c = Array.from({ length: 40 }, (_, i) => [`c${i}`, 10, i % 4 === 0 ? 1 : 0]);
  const reviews = new Map([...t, ...c].map((x) => [x[0], 2])); reviews.delete('t0');
  const [e] = holdoutEstimates({ scan: mkOutScan(t, c, 'review_fix'), rows: outRows(t, c, 'self_review_parity'), total: 1000, reviews });
  const o = e.outcome;
  assert.equal(o.kind, 'rate'); assert.equal(o.treated_n, 31, 'the session without a review is excluded');
  assert.ok(o.treated_mean > o.control_mean, 'rates per review');
  assert.ok(Math.abs(o.treated_mean - 16 / 31 / 2) < 1e-9);
  assert.ok(o.diff > 0 && Number.isFinite(o.lo));
});
