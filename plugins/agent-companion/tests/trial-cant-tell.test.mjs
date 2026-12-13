// A trial says that a feature wins or loses only when its sample could show an effect of the size that matters for that feature.
// Otherwise it says "can't tell" with the smallest difference it can see, and nothing downstream treats that as a loss, a win or done.
// Synthetic sessions only.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as lib from '../scripts/lib/feature-ledger-lib.mjs';
import { renderHtml } from '../scripts/lib/feature-ledger-html.mjs';
import { renderTable } from '../scripts/feature-ledger.mjs';
import { candidateSignal } from '../scripts/lib/ledger-weekly.mjs';

const { holdoutEstimates, deprecationVerdict, buildLedger, writeLedger } = lib;
const MIN = 6e4;
const AT = Date.parse('2026-12-10T12:00:00Z');
const PROJ = ['p1', 'p2', 'p3', 'p4'];
const SIZE_COST = { value: 0.2, source: 'cost' }; // a feature that costs about 0.2 units a session

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function sess(proj, u) {
  return { proj, tl: [[AT + MIN, u, 0]], compacts: [], ev: { corr: [], partial: [], deny: [], out: [] }, start: AT + MIN, mainUnits: u, subUnits: 0, mainCalls: 1, subCalls: 0, corrections: 0, partials: 0, denies: 0, outcomes: {} };
}
// n sessions per arm, usage spread widely (a few big sessions, many small ones); the held-out arm is shifted by `shift` units.
// `spread` 0 gives a tight sample. Same seed = same sessions, whatever the shift.
function sample(shift, { n = 30, spread = 900, base = 1500, feature = 'standing_rules', seed = 5 } = {}) {
  const r = rng(seed); const map = {}; const rows = [];
  for (let i = 0; i < n; i++) {
    for (const arm of ['holdout', 'control']) {
      const sid = `${arm}-${i}`; const u = base + spread * r() ** 2 + (arm === 'holdout' ? shift : 0);
      map[sid] = sess(PROJ[i % 4], u);
      rows.push({ v: 2, rev: 2, session_id: sid, feature, arm, base: 'true', mode: arm === 'holdout' ? 'false' : 'true', _t: AT });
    }
  }
  const total = Object.values(map).reduce((s, x) => s + x.mainUnits, 0);
  return { scan: { sessions: new Map(Object.entries(map)), injections: [], totalUnits: total, files: 1, meanMainCall: 0.01, meanSubCall: 0.002, meanSubFile: 0.05, denyRows: [] }, rows, total };
}
const estimate = (s, sizeOf) => holdoutEstimates({ scan: s.scan, rows: s.rows, total: s.total, ...(sizeOf ? { sizeOf } : {}) })[0];

test('a: 30 sessions per arm, widely spread usage, a feature that costs 0.2 units: can\'t tell, with the smallest visible difference', () => {
  const s = sample(-200); // the held-out arm happens to use 140 less: the interval sits wholly below 0
  const e = estimate(s, () => SIZE_COST);
  assert.equal(e.treated_n, 30); assert.equal(e.control_n, 30);
  assert.ok(e.usage.hi < 0, `the plain interval excludes 0 (${e.usage.hi}): the old rule would say it costs more than it saves`);
  assert.equal(e.status, 'cant-tell', 'origin/main says negative here');
  assert.equal(e.mature, false, 'a trial that cannot tell is not done');
  assert.ok(e.power.mde > 50 && e.power.mde < 200, `smallest visible difference ${e.power.mde}`);
  assert.equal(e.power.size, 0.2); assert.equal(e.power.size_source, 'cost');
  assert.equal(e.power.powered, false);
  assert.match(e.reason, /can't tell/);
  assert.ok(e.reason.includes(`${Math.round(e.power.mde)} units per session`), e.reason);
  assert.match(e.reason, /the size that matters is 0\.20 \(the feature's measured cost\)/);
  assert.match(e.reason, /no reachable number of sessions/, 'sessions needed is not a plan when it is millions');
  // the same noise with a change in the other direction is no win either
  const w = estimate(sample(+400), () => SIZE_COST);
  assert.equal(w.status, 'cant-tell');
});

test('a: a plausible number of sessions is named when the sample is not far off', () => {
  // size 60 against a smallest visible difference of about 105: about 3x the sessions
  const e = estimate(sample(0), () => ({ value: 60, source: 'saving' }));
  assert.equal(e.status, 'cant-tell');
  assert.equal(e.power.reachable, true);
  assert.ok(e.power.needed_treated > 30 && e.power.needed_treated < 300, `needed ${e.power.needed_treated}`);
  assert.match(e.reason, /about \d+ held-out sessions would show it/);
  assert.match(e.reason, /its estimated saving/);
});

test('b: a large real effect in a sample that can show it still gets its verdict, loss and win', () => {
  const loss = estimate(sample(-400), () => ({ value: 300, source: 'cost' }));
  assert.equal(loss.status, 'negative'); assert.equal(loss.mature, true); assert.ok(loss.power.powered);
  assert.match(loss.reason, /upper bound below 0/);
  const win = estimate(sample(+400), () => ({ value: 300, source: 'saving' }));
  assert.equal(win.status, 'proven'); assert.equal(win.mature, true); assert.ok(win.power.powered);
  assert.match(win.reason, /lower bound above 0/);
  // a tight sample shows even a small effect: 30 sessions, usage within a few units, the feature worth 20
  const tight = estimate(sample(+50, { spread: 4 }), () => ({ value: 20, source: 'saving' }));
  assert.equal(tight.status, 'proven'); assert.equal(tight.mature, true);
  // a powered sample with nothing to see is unproven (the interval spans 0), not can't tell
  const flat = estimate(sample(0, { spread: 4 }), () => ({ value: 20, source: 'saving' }));
  assert.equal(flat.status, 'unproven'); assert.equal(flat.mature, true); assert.match(flat.reason, /spans 0/);
});

test('c: can\'t tell twice in a row: no deprecation mark, not done, no reminder', () => {
  assert.equal(deprecationVerdict(['cant-tell', 'cant-tell']).candidate, false);
  assert.equal(deprecationVerdict(['cant-tell', 'cant-tell', 'cant-tell']).candidate, false);
  assert.equal(deprecationVerdict(['negative', 'cant-tell']).candidate, false, 'it does not extend a run of losses');
  assert.equal(deprecationVerdict(['unproven', 'unproven', 'cant-tell']).candidate, false, 'nor a run of unproven periods');
  assert.equal(deprecationVerdict(['negative', 'cant-tell', 'negative']).candidate, false);
  assert.equal(deprecationVerdict(['negative', 'negative']).candidate, true, 'two real losses still mark');

  const s = sample(-200);
  const since = AT - 14 * 864e5; const until = AT + 14 * 864e5;
  const noTelemetry = { denials: [], bashTail: [], readDedupe: [], holdout: s.rows };
  const first = buildLedger({ scan: s.scan, telemetry: noTelemetry, since, until });
  const f1 = first.features.find((f) => f.id === 'standing_rules');
  assert.equal(f1.status, 'cant-tell'); assert.equal(f1.holdout.mature, false);
  const second = buildLedger({ scan: s.scan, telemetry: noTelemetry, since, until, history: { standing_rules: ['cant-tell'] } });
  const f2 = second.features.find((f) => f.id === 'standing_rules');
  assert.deepEqual(f2.history, ['cant-tell', 'cant-tell']);
  assert.equal(f2.status, 'cant-tell');
  assert.equal(f2.deprecation.candidate, false);
  assert.equal(f2.net?.method, undefined, 'a trial that cannot tell does not replace the estimator net');
  const dir = mkdtempSync(join(tmpdir(), 'ledger-cant-'));
  try {
    writeLedger(dir, second);
    assert.equal(candidateSignal(dir), null, 'the weekly scout has nothing to report');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // every page shows it as can't tell, never as a loss or a candidate
  assert.match(renderTable(second), /cant-tell/);
  assert.doesNotMatch(renderTable(second), /CANDIDATE/);
  const html = renderHtml(second);
  assert.match(html, /Can&#39;t tell yet/);
  assert.match(html, /No deprecation candidates/);
});

test('d: no known size: the default of 2% of a normal session is used and named', () => {
  assert.equal(lib.TRIAL_DEFAULT_SIZE, 0.02);
  const s = sample(-200);
  const e = estimate(s); // no sizeOf: the ledger knows nothing of this feature
  assert.equal(e.power.size_source, 'default');
  assert.ok(Math.abs(e.power.size - 0.02 * Math.abs(e.usage.control_mean)) < 1e-9, `size ${e.power.size}`);
  assert.equal(e.status, 'cant-tell');
  assert.match(e.reason, /the default, 2% of a normal session/);
  // a feature whose ledger size is 0 or missing falls back to the default as well
  assert.equal(estimate(s, () => null).power.size_source, 'default');
  assert.equal(estimate(s, () => ({ value: 0, source: 'cost' })).power.size_source, 'default');
  // a tight sample can show 2%: it gets its verdict under the default
  const tight = estimate(sample(+50, { spread: 4 }));
  assert.equal(tight.power.size_source, 'default'); assert.equal(tight.status, 'proven');
});

test('the smallest visible difference and the sessions needed come from trialPower', () => {
  const p = lib.trialPower({ lo: -100, hi: 100, controlMean: 1000, nT: 30, minTreated: 30, size: { value: 50, source: 'cost' } });
  assert.equal(p.mde, 100); assert.equal(p.powered, false); assert.equal(p.size, 50);
  assert.equal(p.needed_treated, 120, 'an interval narrows with the square root of the sessions: 30 x (100/50)^2');
  const sane = lib.trialPower({ lo: -10, hi: 10, controlMean: 1000, nT: 30, minTreated: 30, size: { value: 20, source: 'cost' } });
  assert.equal(sane.powered, true); assert.equal(sane.needed_treated, 30);
  const insane = lib.trialPower({ lo: -100, hi: 100, controlMean: 1000, nT: 30, minTreated: 30, size: { value: 0.2, source: 'cost' } });
  assert.equal(insane.needed_treated, null); assert.equal(insane.reachable, false);
  const none = lib.trialPower({ lo: null, hi: null, controlMean: 1000, nT: 30, minTreated: 30 });
  assert.equal(none.powered, false);
});

test('gap: a difference clearly outside chance, far bigger than the feature should cause, keeps can\'t tell and says someone must look', () => {
  // the feature should cost 0.2 units a session; the held-out arm uses 340 less
  const big = estimate(sample(-400), () => SIZE_COST);
  assert.equal(big.status, 'cant-tell', 'no automatic verdict');
  assert.equal(big.mature, false);
  assert.ok(big.power.unexplained, 'the trial flags it');
  assert.ok(big.power.unexplained.hi99 < 0, 'its 99% interval does not touch 0');
  assert.ok(Math.abs(big.power.unexplained.diff) > big.power.size * 100, 'and the difference is far bigger than the size that matters');
  assert.match(big.reason, /someone must look for the reason/);
  assert.match(big.reason, /far bigger than this feature should cause/);
  assert.match(big.reason, /99% interval/);
  assert.ok(big.power.note.includes('someone must look'), 'the note is kept on its own for the page');
  // not chance at 90% but inside chance at 99%: the plain can't tell, no note
  const mid = estimate(sample(-200), () => SIZE_COST);
  assert.ok(mid.usage.hi < 0 && !mid.power.unexplained, 'a difference that could be chance is not flagged');
  assert.doesNotMatch(mid.reason, /someone must look/);
  // the same difference in the other direction
  const up = estimate(sample(+400), () => SIZE_COST);
  assert.ok(up.power.unexplained && up.power.unexplained.lo99 > 0);
  // a powered trial needs no note: its verdict stands
  const powered = estimate(sample(-400), () => ({ value: 300, source: 'cost' }));
  assert.equal(powered.status, 'negative'); assert.ok(!powered.power.unexplained);
  // nothing marks it: no candidate, however often it repeats
  assert.equal(deprecationVerdict(['cant-tell', 'cant-tell', 'cant-tell']).candidate, false);

  // status line, table and page carry the note
  const s = sample(-400);
  const telemetry = { denials: [], bashTail: [], readDedupe: [], holdout: s.rows };
  const ledger = buildLedger({ scan: s.scan, telemetry, since: AT - 14 * 864e5, until: AT + 14 * 864e5 });
  const f = ledger.features.find((x) => x.id === 'standing_rules');
  assert.equal(f.status, 'cant-tell');
  assert.match(f.status_reason, /someone must look for the reason/);
  assert.equal(f.deprecation.candidate, false);
  assert.match(renderTable(ledger), /someone must look for the reason/);
  const html = renderHtml(ledger);
  assert.match(html, /Needs a look/);
  assert.match(html, /far bigger than this feature should cause/);
  assert.ok(html.includes('standing_rules'));
});

test('d: a trial driven by an outcome counter takes the default size from a normal session, not from the counter', () => {
  const mk = (arm, i, count) => { const s = sess(PROJ[i % 4], 100); s.outcomes = { git_state_calls: { count, units: 0 } }; return [`${arm}-${i}`, s]; };
  const map = new Map(); const rows = [];
  for (let i = 0; i < 40; i++) {
    map.set(...mk('holdout', i, 4 + (i % 3))); map.set(...mk('control', i, 1 + (i % 3)));
    for (const arm of ['holdout', 'control']) rows.push({ v: 2, rev: 2, session_id: `${arm}-${i}`, feature: 'git_brief', arm, base: 'true', mode: arm === 'holdout' ? 'false' : 'true', _t: AT });
  }
  const [e] = holdoutEstimates({ scan: { sessions: map, injections: [], totalUnits: 8000, files: 1, denyRows: [] }, rows, total: 8000 });
  assert.equal(e.net.driver, 'outcome');
  assert.equal(e.power.size_source, 'default');
  assert.ok(Math.abs(e.power.size - 0.02 * 100) < 1e-9, `2% of a 100-unit session, got ${e.power.size}`);
});

// Rare events: a counter that is 0 in nearly every session cannot be measured by resampling it.
function counterSample({ nT = 14, nC = 111, feature = 'poll_guard', counter = 'noop_wakes', treatedCounts = () => 0, controlCounts = () => 0, usage = 100 } = {}) {
  const map = new Map(); const rows = [];
  const add = (arm, i, count) => {
    const s = sess(PROJ[i % 4], usage); s.outcomes = { [counter]: { count, units: 0 } }; if (count) s.ev.out.push([AT + MIN, counter, count, 0]); const sid = `${arm}-${i}`; map.set(sid, s);
    rows.push({ v: 2, rev: 2, session_id: sid, feature, arm, base: 'true', mode: arm === 'holdout' ? 'false' : 'true', _t: AT });
  };
  for (let i = 0; i < nT; i++) add('holdout', i, treatedCounts(i));
  for (let i = 0; i < nC; i++) add('control', i, controlCounts(i));
  const total = (nT + nC) * usage;
  return { scan: { sessions: map, injections: [], totalUnits: total, files: 1, denyRows: [] }, rows, total };
}
const counterEstimate = (s, minTreated = 14, cost = 0.5) => holdoutEstimates({ scan: s.scan, rows: s.rows, total: s.total, costOf: () => cost, minTreated })[0];

test('rare: the polling guard, 14 held-out and 111 normal sessions, the counter 0 everywhere: can\'t tell, no invented number', () => {
  const e = counterEstimate(counterSample());
  assert.equal(e.treated_n, 14); assert.equal(e.control_n, 111);
  assert.equal(e.net.driver, 'outcome');
  assert.equal(e.status, 'cant-tell', 'the starting commit says negative: only the cost is left');
  assert.equal(e.mature, false);
  assert.match(e.reason, /the event was seen in 0 sessions; at least 5 are needed/);
  assert.equal(e.power.mde, null, 'no smallest difference of 0');
  assert.equal(e.power.powered, false);
  assert.equal(e.power.note, null, 'no needs-a-look note');
  assert.doesNotMatch(e.reason, /smallest difference this sample can show is 0/);
});

test('rare: status line, table and page carry the reason and no zero difference; nothing is marked', () => {
  const s = counterSample({ nT: 30 }); // 30 held-out sessions: the ledger's own minimum
  const telemetry = { denials: [], bashTail: [], readDedupe: [], holdout: s.rows };
  const ledger = buildLedger({ scan: s.scan, telemetry, since: AT - 14 * 864e5, until: AT + 14 * 864e5 });
  const f = ledger.features.find((x) => x.id === 'poll_guard');
  assert.equal(f.status, 'cant-tell');
  assert.match(f.status_reason, /the event was seen in 0 sessions; at least 5 are needed/);
  assert.equal(f.needs_look, undefined);
  assert.equal(f.deprecation.candidate, false);
  assert.equal(f.holdout.power.mde, null);
  assert.equal(f.holdout.mature, false);
  assert.notEqual(f.net?.method, 'holdout', 'no holdout figure is carried as the net');
  assert.match(renderTable(ledger), /seen in 0 sessions/);
  const html = renderHtml(ledger);
  assert.match(html, /seen in 0 sessions/);
  assert.doesNotMatch(html, /Needs a look/);
  assert.doesNotMatch(renderTable(ledger) + html, /smallest difference this sample can show is 0\b/);
});

test('rare: four sessions with an event is too few (named), five is enough to give a verdict', () => {
  const four = counterEstimate(counterSample({ treatedCounts: (i) => (i < 2 ? 3 : 0), controlCounts: (i) => (i < 2 ? 1 : 0) }));
  assert.equal(four.status, 'cant-tell');
  assert.match(four.reason, /the event was seen in 4 sessions; at least 5 are needed/);
  assert.equal(four.power.needed_treated, null);
  const five = counterEstimate(counterSample({ treatedCounts: (i) => (i < 3 ? 3 : 0), controlCounts: (i) => (i < 2 ? 1 : 0) }));
  assert.doesNotMatch(five.reason, /the event was seen in/);
});

test('rare: a counter with enough events and a clear difference still gives a win or a loss', () => {
  const win = counterEstimate(counterSample({ nT: 40, nC: 40, treatedCounts: (i) => 5 + (i % 3), controlCounts: (i) => i % 3 }), 30, 0);
  assert.equal(win.status, 'proven'); assert.equal(win.mature, true);
  const lose = counterEstimate(counterSample({ nT: 40, nC: 40, treatedCounts: (i) => i % 3, controlCounts: (i) => 5 + (i % 3) }), 30, 0);
  assert.equal(lose.status, 'negative'); assert.equal(lose.mature, true);
});

test('rare: a trial driven by usage is unchanged, and a trial with no event count is not held back', () => {
  const p = lib.trialPower({ diff: 1, lo: -5, hi: 7, controlMean: 100, nT: 30, minTreated: 20 });
  assert.equal(p.mde, 6); assert.equal(p.rare, null);
  assert.equal(estimate(sample(-200), () => SIZE_COST).status, 'cant-tell');
  const w = estimate(sample(-200, { spread: 5 }), () => ({ value: 50, source: 'cost' }));
  assert.equal(w.status, 'negative'); assert.equal(w.mature, true);
});

test('rare: any interval without width says can\'t tell and shows no smallest difference', () => {
  const p = lib.trialPower({ diff: 0, lo: 0, hi: 0, controlMean: 100, nT: 30, minTreated: 20 });
  assert.equal(p.powered, false); assert.equal(p.mde, null); assert.equal(p.flat, true); assert.equal(p.note, null);
});
