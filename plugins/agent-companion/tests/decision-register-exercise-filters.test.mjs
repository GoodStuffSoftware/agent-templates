// Exercise-trigger filters added in 0.36.10: where.rungOverride, where.declaredWriterEffortNotIn, where.atOrAfter and
// expectNotIn. They keep two review triggers from firing on rows that are not misses (explicit rung choices,
// parity reviews of medium writers, rows from before the rule took hold).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { evalExercise, validateRegister } from '../scripts/lib/decision-register.mjs';

const DAY = 86400000;
const AF = Date.parse('2026-12-03T00:00:00Z');
const NOW = AF + 3 * DAY;
const run = (trigger, rows) => evalExercise({ trigger, spawnRows: rows, activeFromMs: AF, nowT: NOW, key: 'd/t', state: { flags: {} } });
const wrongs = (out) => out.events.filter((e) => e.severity === 'wrong');

// medium-not-landing: ac-sonnet rows for bounded-feature that did not run at medium.
const mediumTrigger = {
  id: 'medium-not-landing', kind: 'exercise', source: 'spawns', afterDays: 3,
  where: { declared_type: 'bounded-feature', subagentTypeStartsWith: 'agent-companion:ac-sonnet', rungOverride: false },
  expect: { effective_effort: 'medium' },
};
const sonnet = (at, o = {}) => ({ at, subagent_type: 'agent-companion:ac-sonnet-high', declared_type: 'bounded-feature', effective_effort: 'high', ...o });

test('medium-not-landing stays silent on explicit rung overrides', () => {
  const out = run(mediumTrigger, [sonnet('2026-12-04T10:00:00Z', { rung_override: true }), sonnet('2026-12-04T11:00:00Z', { rung_override: true })]);
  assert.equal(wrongs(out).length, 0);
});

test('medium-not-landing fires on a high row the lead did not choose, with or without the field', () => {
  assert.equal(wrongs(run(mediumTrigger, [sonnet('2026-12-04T10:00:00Z', { rung_override: false })])).length, 1);
  assert.equal(wrongs(run(mediumTrigger, [sonnet('2026-12-04T10:00:00Z')])).length, 1);
  const mixed = run(mediumTrigger, [sonnet('2026-12-04T10:00:00Z', { rung_override: true }), sonnet('2026-12-04T11:00:00Z')]);
  assert.equal(wrongs(mixed).length, 1);
  assert.equal(wrongs(mixed)[0].rows.length, 1, 'only the non-override row is listed');
});

// cap-unexercised: a reviewer of a non-critical opus writer must not run above the cap.
const capTrigger = {
  id: 'cap-unexercised', kind: 'exercise', source: 'spawns', afterDays: 7,
  where: {
    declared_type: 'code-review', declaredWriterModel: 'opus', callerTypeNotIn: ['novel-design', 'critical-change'], callerTypeKnown: true,
    declaredWriterEffortNotIn: ['medium', 'low'], atOrAfter: '2026-12-01T00:00:00Z',
  },
  expectNotIn: { effective_effort: ['xhigh', 'max'] },
};
const review = (at, o = {}) => ({ at, declared_type: 'code-review', declared_writer: 'opus/high', caller_declared_type: 'bounded-feature', effective_effort: 'high', ...o });

test('cap-unexercised fires on a reviewer running above the cap', () => {
  const out = run(capTrigger, [review('2026-12-04T10:00:00Z', { effective_effort: 'xhigh' })]);
  assert.equal(wrongs(out).length, 1);
  assert.match(wrongs(out)[0].summary, /effective_effort xhigh is one of xhigh or max/);
});

test('cap-unexercised accepts any effort below xhigh', () => {
  for (const e of ['high', 'medium', 'low']) {
    assert.equal(wrongs(run(capTrigger, [review('2026-12-04T10:00:00Z', { effective_effort: e })])).length, 0, e);
  }
});

test('cap-unexercised ignores parity reviews of medium writers, critical writers and rows from before the rule', () => {
  const rows = [
    review('2026-12-04T10:00:00Z', { declared_writer: 'opus/medium', effective_effort: 'xhigh' }),
    review('2026-12-04T11:00:00Z', { caller_declared_type: 'critical-change', effective_effort: 'xhigh' }),
    review('2026-11-20T10:00:00Z', { effective_effort: 'xhigh' }),
  ];
  const out = evalExercise({ trigger: capTrigger, spawnRows: rows, activeFromMs: Date.parse('2026-10-10T00:00:00Z'), nowT: NOW, key: 'd/t', state: { flags: {} } });
  assert.equal(wrongs(out).length, 0);
});

test('expectNotIn must be an object of string lists', () => {
  const reg = (extra) => ({
    schema: 'agent-companion/decision-register', version: 1,
    decisions: [{
      id: 'd-one', title: 't', status: 'active', decided: '2026-10-10', rolloutId: 'r', decision: 'x', reverse: 'y',
      premises: [{ id: 'p1', text: 'p', label: 'M' }], evidence: ['e'],
      triggers: [{ id: 'ex', premise: 'p1', kind: 'exercise', source: 'spawns', afterDays: 3, where: {}, expect: {}, ...extra }],
    }],
  });
  assert.equal(validateRegister(reg({ expectNotIn: { effective_effort: ['xhigh'] } })).errors.some((e) => /expectNotIn/.test(e)), false);
  assert.equal(validateRegister(reg({ expectNotIn: { effective_effort: 'xhigh' } })).errors.some((e) => /expectNotIn/.test(e)), true);
  // where.atOrAfter must be a date Date.parse can read: an unreadable one never matches a row and ends in a false "unexercised" flag.
  const atErrors = (v) => validateRegister(reg({ where: { atOrAfter: v } })).errors.filter((e) => /atOrAfter/.test(e));
  assert.equal(atErrors('2026-12-01T00:00:00Z').length, 0);
  assert.equal(atErrors('2026-12-01').length, 0);
  assert.equal(atErrors('soon').length, 1);
  assert.equal(atErrors('').length, 1);
  assert.equal(atErrors(20261201).length, 1);
});
