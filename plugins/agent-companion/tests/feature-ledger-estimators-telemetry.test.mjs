// Feature ledger 0.35.0 L3: estimators and benefit filters over the new telemetry rows. Synthetic rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { keptOutUnits } from '../scripts/lib/feature-ledger-lib.mjs';
import { savingEventsExtra, apiBudgetDollars, projectTierGuardrail, BENEFIT_FILTERS } from '../scripts/lib/feature-ledger-estimators-telemetry.mjs';

const scan = (sessions = [], meanSubFile = 0.05) => ({
  sessions: new Map(sessions.map(([sid, proj, subUnits, subFiles]) => [sid, { proj, mainUnits: 0, subUnits, subFiles }])), meanSubFile,
});
const of = (events, feature) => events.filter((e) => e.feature === feature);

test('savingEventsExtra: empty telemetry yields no events', () => {
  assert.deepEqual(savingEventsExtra({ scan: scan(), telemetry: {} }), []);
  assert.deepEqual(savingEventsExtra({ scan: scan(), telemetry: { apiReviews: [], readCap: [], readDedupe: [], spawns: [], reviewVerdicts: [] } }), []);
});

test('api_budget: one event per API review at plan_equiv_units, missing values take the same-risk median, failed runs are skipped', () => {
  const telemetry = { apiReviews: [
    { session_id: 's1', route: 'api', risk: 'mid', plan_equiv_units: 0.4, usd: 0.06 },
    { session_id: 's2', route: 'api', risk: 'mid', plan_equiv_units: 0.6, usd: 0.05 },
    { session_id: 's3', route: 'api', risk: 'mid', usd: 0.04 }, // no units: median of 0.4, 0.6 -> 0.6 (upper median)
    { session_id: 's4', route: 'api', risk: 'low', plan_equiv_units: 0.1, ok: false, usd: 0.01 }, // failed: skipped
    { session_id: 's5', route: 'subagent', risk: 'low', plan_equiv_units: 9 }, // not API routed
  ] };
  const ev = of(savingEventsExtra({ scan: scan([['s1', 'p']]), telemetry }), 'api_budget');
  assert.equal(ev.length, 3);
  assert.equal(ev[0].sid, 's1'); assert.equal(ev[0].project, 'p'); assert.equal(ev[0].saving, 0.4);
  assert.equal(ev[1].project, '(unmapped)');
  assert.equal(ev[2].saving, 0.6);
  const d = apiBudgetDollars(telemetry);
  assert.equal(d.reviews, 3); assert.ok(Math.abs(d.usd - 0.15) < 1e-9);
});

test('api_budget: no known units anywhere gives no event', () => {
  assert.deepEqual(of(savingEventsExtra({ scan: scan(), telemetry: { apiReviews: [{ session_id: 's1', route: 'api', risk: 'low', usd: 0.01 }] } }), 'api_budget'), []);
});

test('read_cap: kept-out chars at 54.2 per line, minus later reads beyond the cap by the same agent (each once)', () => {
  const cap = { at: '2026-12-01T10:00:00Z', session_id: 's1', agent_id: 'a1', path_hash: 'h1', file_lines: 1000, capped_to: 300 };
  const telemetry = {
    readCap: [cap],
    readDedupe: [
      { at: '2026-12-01T10:05:00Z', session_id: 's1', agent_id: 'a1', path_hash: 'h1', outcome: 'allow', range: '301-400', est_chars: 5000 },
      { at: '2026-12-01T10:06:00Z', session_id: 's1', agent_id: 'a1', path_hash: 'h1', outcome: 'allow', range: '1-100', est_chars: 7777 }, // inside the cap: not subtracted
      { at: '2026-12-01T10:07:00Z', session_id: 's1', agent_id: 'a2', path_hash: 'h1', outcome: 'allow', range: '301-400', est_chars: 7777 }, // other agent
      { at: '2026-12-01T09:00:00Z', session_id: 's1', agent_id: 'a1', path_hash: 'h1', outcome: 'allow', range: '301-400', est_chars: 7777 }, // before the cap
      { at: '2026-12-01T10:08:00Z', session_id: 's1', agent_id: 'a1', path_hash: 'h1', outcome: 'deny', range: '301-400', est_chars: 7777 }, // refused: nothing re-read
    ],
  };
  const ev = of(savingEventsExtra({ scan: scan([['s1', 'p']]), telemetry }), 'read_cap');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].sid, 's1');
  assert.ok(Math.abs(ev[0].saving - keptOutUnits(700 * 54.2 - 5000)) < 1e-12);
  // a second cap row for the same file does not subtract the same re-read twice
  const ev2 = of(savingEventsExtra({ scan: scan(), telemetry: { ...telemetry, readCap: [cap, { ...cap, at: '2026-12-01T10:01:00Z' }] } }), 'read_cap');
  assert.equal(ev2.length, 2);
  assert.ok(Math.abs(ev2[0].saving + ev2[1].saving - (keptOutUnits(700 * 54.2 - 5000) + keptOutUnits(700 * 54.2))) < 1e-12);
});

test('read_cap: re-reads larger than the gross floor the event at 0; a file under the cap saves nothing', () => {
  const cap = { at: '2026-12-01T10:00:00Z', session_id: 's1', agent_id: 'a1', path_hash: 'h1', file_lines: 310, capped_to: 300 };
  const rd = { at: '2026-12-01T10:05:00Z', session_id: 's1', agent_id: 'a1', path_hash: 'h1', outcome: 'retry-ran', range: '301-310', est_chars: 99999 };
  assert.equal(of(savingEventsExtra({ scan: scan(), telemetry: { readCap: [cap], readDedupe: [rd] } }), 'read_cap')[0].saving, 0);
  assert.equal(of(savingEventsExtra({ scan: scan(), telemetry: { readCap: [{ ...cap, file_lines: 250 }], readDedupe: [] } }), 'read_cap')[0].saving, 0);
});

test('project_tier: low-risk writers under tier push or risk with no reviewer count; reviewed, other tiers and other risks do not', () => {
  const telemetry = {
    spawns: [
      { session_id: 's1', tool_use_id: 'w1', declared_role: 'writer', declared_risk: 'low', project_tier: 'push' },
      { session_id: 's1', tool_use_id: 'w2', declared_role: 'writer', declared_risk: 'low', project_tier: 'risk' },
      { session_id: 's1', tool_use_id: 'w3', declared_role: 'writer', declared_risk: 'low', project_tier: 'risk' }, // reviewed
      { session_id: 's1', tool_use_id: 'w4', declared_role: 'writer', declared_risk: 'low', project_tier: 'gates' }, // gates tier: reviewer expected
      { session_id: 's1', tool_use_id: 'w5', declared_role: 'writer', declared_risk: 'mid', project_tier: 'push' },
      { session_id: 's1', tool_use_id: 'w6', declared_role: 'reviewer', declared_risk: 'low', project_tier: 'push' },
    ],
    reviewVerdicts: [
      { session_id: 's1', caller_tool_use_id: 'w3', declared_risk: 'low' },
      { session_id: 's2', caller_tool_use_id: 'x', declared_risk: 'low' },
    ],
  };
  // review units at risk low: s1 has 0.3 sub units over 3 files = 0.1; s2 is unknown in the scan
  const ev = of(savingEventsExtra({ scan: scan([['s1', 'p', 0.3, 3]]), telemetry }), 'project_tier');
  assert.deepEqual(ev.map((e) => e.sid), ['s1', 's1']);
  assert.ok(ev.every((e) => Math.abs(e.saving - 0.1) < 1e-12 && e.project === 'p'));
});

test('project_tier: with no verdict rows the units fall back to scan.meanSubFile; guardrail counts unreviewed high-risk writers', () => {
  const telemetry = { spawns: [
    { session_id: 's1', tool_use_id: 'w1', declared_role: 'writer', declared_risk: 'low', project_tier: 'push' },
    { session_id: 's1', tool_use_id: 'w2', declared_role: 'writer', declared_risk: 'high', project_tier: 'push' },
    { session_id: 's1', tool_use_id: 'w3', declared_role: 'writer', declared_risk: 'high', project_tier: 'push' },
  ], reviewVerdicts: [{ session_id: 's1', caller_tool_use_id: 'w3', declared_risk: 'high' }] };
  const ev = of(savingEventsExtra({ scan: scan([], 0.07), telemetry }), 'project_tier');
  assert.equal(ev.length, 1); assert.equal(ev[0].saving, 0.07);
  assert.deepEqual(projectTierGuardrail(telemetry), { high_risk_unreviewed: 1 });
  assert.deepEqual(projectTierGuardrail({}), { high_risk_unreviewed: 0 });
});

test('BENEFIT_FILTERS has exactly the six keys', () => {
  assert.deepEqual(Object.keys(BENEFIT_FILTERS).sort(), ['artifact_watch_repaired', 'ladder_caught', 'oss_watch_adopted', 'resource_gate_serialized', 'routine_pin_denied', 'self_update_recovered', 'window_check_resolved']);
  for (const f of Object.values(BENEFIT_FILTERS)) assert.equal(typeof f, 'function');
});

test('artifact_watch_repaired: relisted connected after the alert only', () => {
  const f = BENEFIT_FILTERS.artifact_watch_repaired;
  assert.equal(f({ alert_at: '2026-12-01T10:00:00Z', relisted_at: '2026-12-01T11:00:00Z', connected: true }), true);
  assert.equal(f({ alert_at: '2026-12-01T10:00:00Z', relisted_at: '2026-12-01T11:00:00Z', connected: false }), false);
  assert.equal(f({ alert_at: '2026-12-01T10:00:00Z', relisted_at: null, connected: true }), false);
  assert.equal(f({ alert_at: '2026-12-01T12:00:00Z', relisted_at: '2026-12-01T11:00:00Z', connected: true }), false);
  assert.equal(f({ relisted_at: '2026-12-01T11:00:00Z', connected: true }), false);
});

test('ladder_caught: any kind but none', () => {
  const f = BENEFIT_FILTERS.ladder_caught;
  for (const kind of ['missing', 'broken', 'stale-copy']) assert.equal(f({ kind }), true);
  assert.equal(f({ kind: 'none' }), false);
  assert.equal(f({}), false);
});

test('resource_gate_serialized: grants rows blocked behind another run (limiting set, waitedBy >= 1000 ms)', () => {
  const f = BENEFIT_FILTERS.resource_gate_serialized;
  assert.equal(f({ event: 'queued', wait_ms: 1500, waitedBy: { box: 1500 }, limiting: ['box'] }), true);
  assert.equal(f({ waitedMs: 1500 }), false);
  assert.equal(f({ event: 'queued', wait_ms: 0 }), false);
  assert.equal(f({ event: 'queued' }), false);
  assert.equal(f({}), false);
});

test('routine_pin_denied: guard routine-pin only', () => {
  const f = BENEFIT_FILTERS.routine_pin_denied;
  assert.equal(f({ guard: 'routine-pin', outcome: 'deny' }), true);
  assert.equal(f({ guard: 'routine-pin' }), true);
  assert.equal(f({ guard: 'routine-pin', outcome: 'warn' }), false);
  assert.equal(f({ guard: 'delegation', outcome: 'deny' }), false);
  assert.equal(f({}), false);
});

test('self_update_recovered: recovered true only', () => {
  const f = BENEFIT_FILTERS.self_update_recovered;
  assert.equal(f({ recovered: true }), true);
  assert.equal(f({ recovered: false }), false);
  assert.equal(f({ shown: true }), false);
});

test('window_check_resolved: check window and resolved true only', () => {
  const f = BENEFIT_FILTERS.window_check_resolved;
  assert.equal(f({ check: 'window', resolved: true }), true);
  assert.equal(f({ check: 'window', resolved: false }), false);
  assert.equal(f({ check: 'chip', resolved: true }), false);
});

// ---- notice_hold (made-up rows) ----
import { noticeHoldEvents, noticeHoldStats } from '../scripts/lib/feature-ledger-estimators-telemetry.mjs';
import { buildLedger } from '../scripts/lib/feature-ledger-lib.mjs';
import { renderTable } from '../scripts/feature-ledger.mjs';

const nhRows = [
  { kind: 'hold', session_id: 's1', contextTokens: 100000, chars: 400 },
  { kind: 'hold', session_id: 's1', contextTokens: 200000, chars: 400 },
  { kind: 'let-through', session_id: 's1', why: 'typed', contextTokens: 100000 },
  { kind: 'let-through', session_id: 's1', why: 'typed' },
  { kind: 'let-through', session_id: 's2', why: 'not-paused' },
  { kind: 'handover', session_id: 's1', count: 2, repeated: 1, spilled: 0, chars: 2400 },
  { kind: 'handover', session_id: 's3', count: 1, chars: 4800 },
  { kind: 'confirmed', session_id: 's1', count: 2 },
  { kind: 'dropped', session_id: 's1', why: 'unconfirmed', count: 1 },
];

test('notice_hold: cache-read price of the context per held notice, minus the handed-over text at the cache-write price', () => {
  const ev = of(savingEventsExtra({ scan: scan([['s1', 'p']]), telemetry: { noticeHold: nhRows } }), 'notice_hold');
  assert.equal(ev.length, 3); // two holds, plus s3's hand-over with no hold row in the window
  const gross = (100000 + 200000) * 0.2 / 1e6; // 0.06
  const cost = (2400 / 2.4) * 2.5 / 1e6; // 1000 tokens written
  assert.ok(Math.abs(ev[0].saving - (100000 * 0.2 / 1e6 - cost)) < 1e-12);
  assert.ok(Math.abs(ev[1].saving - 200000 * 0.2 / 1e6) < 1e-12);
  assert.ok(Math.abs(ev[0].saving + ev[1].saving - (gross - cost)) < 1e-12);
  assert.equal(ev[2].sid, 's3'); assert.equal(ev[2].project, '(unmapped)'); assert.ok(ev[2].saving < 0);
  assert.equal(ev[0].project, 'p');
});

test('notice_hold: no rows, or a hold row with no context size, gives no event', () => {
  assert.deepEqual(noticeHoldEvents({ scan: scan(), telemetry: {} }), []);
  assert.deepEqual(noticeHoldEvents({ scan: scan(), telemetry: { noticeHold: [{ kind: 'hold', session_id: 's1' }] } }), []);
});

test('notice_hold: counts of held, let through by reason, handed over, confirmed, dropped', () => {
  assert.deepEqual(noticeHoldStats({ noticeHold: nhRows }), { held: 2, let_through: { typed: 2, 'not-paused': 1 }, handed_over: 3, confirmed: 2, dropped: 1, repeated: 1 });
  assert.deepEqual(noticeHoldStats({}), { held: 0, let_through: {}, handed_over: 0, confirmed: 0, dropped: 0, repeated: 0 });
});

test('notice_hold: the ledger carries the counts and prints them with the saving as an estimate', () => {
  const T0 = Date.parse('2026-11-23T00:00:00Z'); const T1 = Date.parse('2026-12-07T00:00:00Z');
  const sc = { sessions: new Map([['s1', { proj: 'p', mainUnits: 40, subUnits: 60 }]]), injections: [], totalUnits: 100, files: 1, meanMainCall: 0.01, meanSubCall: 0.002, meanSubFile: 0.05, denyRows: [] };
  const l = buildLedger({ scan: sc, telemetry: { denials: [], bashTail: [], readDedupe: [], holdout: [], noticeHold: nhRows }, since: T0, until: T1 });
  const f = l.features.find((x) => x.id === 'notice_hold');
  assert.equal(f.saving.method, 'estimator'); assert.equal(f.saving.events, 3);
  assert.equal(f.notice_hold.held, 2);
  const line = renderTable(l).split('\n').find((x) => x.startsWith('notice_hold:'));
  assert.match(line, /2 notices held; let through 3 \(typed 2, not-paused 1\); 3 texts handed over \(2 confirmed\); 1 dropped or never confirmed; saving .*% of usage \(estimate/);
});
