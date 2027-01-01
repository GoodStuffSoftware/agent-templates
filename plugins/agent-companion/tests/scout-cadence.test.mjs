import './isolate.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCadence, weeklyKinds, WEEKLY_KINDS_DEFAULT } from '../scripts/lib/scout-cadence.mjs';
import { applyRun } from '../scripts/lib/scout-handoff.mjs';

const DAY = 86400000;
const T0 = Date.parse('2026-03-02T08:00:00Z');
const s = (kind, detail = kind) => ({ kind, detail, dispatch: 'none' });
const kinds = weeklyKinds(WEEKLY_KINDS_DEFAULT);
const run = (signals, prev, day) => applyCadence({ signals, kinds, held: prev?.weeklyHeld, weeklyAt: prev?.weeklyAt, nowMs: T0 + day * DAY });
const names = (r) => r.signals.map((x) => x.kind).sort();

test('spend, security, backup and data loss kinds stay daily', () => {
  const guards = ['publication_leak', 'standing_rules_overflow', 'routine_model_drift', 'haiku_fit_leak', 'inherited_model_spawns',
    'inherited_effort_spawns', 'usage_regression', 'zero_denials', 'stale_copy_loaded', 'decision_review_due', 'long_runs',
    'prompt_audit_due', 'budget_notices', 'harness_version_changed', 'main_ci_red', 'ledger_incomplete', 'repeat_list_failed', 'telemetry_unread'];
  for (const k of guards) assert.equal(kinds.has(k), false, k);
  assert.deepEqual(names(run(guards.map((k) => s(k)), { weeklyAt: new Date(T0).toISOString() }, 1)), [...guards].sort());
});

test('a weekly kind is reported on the first run, left out for six days, and back on the seventh', () => {
  const all = [...kinds].map((k) => s(k));
  const first = run(all, null, 0);
  assert.deepEqual(names(first), [...kinds].sort());
  let prev = first.next;
  for (let d = 1; d <= 6; d++) {
    const r = run([...all, s('publication_leak')], prev, d);
    assert.deepEqual(names(r), ['publication_leak'], `day ${d}`);
    assert.deepEqual(r.heldKinds.sort(), [...kinds].sort());
    prev = r.next;
  }
  assert.equal(run(all, prev, 7).signals.length, kinds.size);
});

test('a one-off signal is held for the weekly run; a condition that cleared is not', () => {
  const a = run([], null, 0);
  const b = run([s('model_tier_data_changed', 'moved'), s('oss_watch')], a.next, 1);
  assert.deepEqual(b.signals, []);
  const c = run([], b.next, 7);
  assert.deepEqual(c.signals.map((x) => x.detail), ['moved', 'oss_watch']);
  assert.deepEqual(c.next.weeklyHeld, {});
});

test('held one-off signals merge, each once, and turning the cadence off releases them', () => {
  const a = run([], null, 0);
  const b = run([s('oss_watch', 'one')], a.next, 1);
  const c = run([s('oss_watch', 'two'), s('oss_watch', 'one')], b.next, 2);
  assert.deepEqual(c.next.weeklyHeld.oss_watch.map((x) => x.detail), ['one', 'two']);
  const off = applyCadence({ signals: [s('publication_leak')], kinds: weeklyKinds('none'), held: c.next.weeklyHeld, weeklyAt: c.next.weeklyAt, nowMs: T0 + 3 * DAY });
  assert.deepEqual(off.signals.map((x) => x.detail), ['publication_leak', 'one', 'two']);
  assert.deepEqual(off.next.weeklyHeld, {});
});

test('none reports every kind daily', () => {
  assert.equal(weeklyKinds('none').size, 0);
  const r = applyCadence({ signals: [s('oss_watch')], kinds: weeklyKinds('none'), weeklyAt: new Date(T0).toISOString(), nowMs: T0 + DAY });
  assert.deepEqual(names(r), ['oss_watch']);
});

test('a withheld kind is not cleared, so its acks and its day count stand', () => {
  const day = (d) => new Date(T0 + d * DAY).toISOString();
  const one = applyRun(null, { checkedAt: day(0), signals: [s('oss_watch')] }).state;
  const held = applyRun(one, { checkedAt: day(1), signals: [], held: ['oss_watch'] });
  assert.deepEqual(held.delta.cleared, []);
  assert.equal(held.state.kinds.oss_watch.days, 1);
  assert.deepEqual(applyRun(held.state, { checkedAt: day(2), signals: [] }).delta.cleared.map((c) => c.kind), ['oss_watch']);
});
