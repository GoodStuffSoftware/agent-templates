// A change of holdout_rate or holdout_features moves running sessions between arms, so a trial counts a session only up to the first
// change after its assignment. All rows and sessions here are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { holdoutEstimates, trialView } from '../scripts/lib/feature-ledger-lib.mjs';
import { holdoutChanges, holdoutUntil } from '../scripts/lib/holdout-changes.mjs';
import { holdoutNowFor } from '../scripts/feature-ledger.mjs';
import { holdoutFraction } from '../hooks/lib/holdout.mjs';
import { resetSettingsHomeCache, settingsHomePath, stateRootPath } from '../hooks/lib/context.mjs';

const HOUR = 36e5; const MIN = 6e4;
const T = Date.parse('2026-12-01T00:00:00Z');
const F = 'standing_rules';
const LIST = [F];

// a made-up session id whose hash fraction for the feature lies in [lo, hi)
function sid(lo, hi, feature = F) {
  for (let i = 0; ; i++) { const s = `made-up-${lo}-${i}`; const x = holdoutFraction(s, feature); if (x >= lo && x < hi) return s; }
}
const row = (session_id, t, rate, extra = {}) => { const feature = extra.feature || F; return { v: 2, rev: 2, _t: t, session_id, feature, arm: holdoutFraction(session_id, feature) < rate ? 'holdout' : 'control', base: 'true', mode: 'false', ...extra }; };
const recorded = (session_id, t, rate, list = LIST, extra = {}) => row(session_id, t, rate, { rate, features: list, persisted: true, ...extra });
// the change times that cut sessions governed by the saved configuration
const times = (rows, now) => holdoutChanges(rows, now).get('*') || [];
const own = (project) => ({ project, persisted: false });

// a session with one call of 100 units an hour, from `from`
function session(from, hours) {
  const tl = []; for (let h = 0; h < hours; h++) tl.push([from + h * HOUR + MIN, 100, 0]);
  return { proj: 'p', start: tl[0][0], first: tl[0][0], tl, mainUnits: 100 * hours, subUnits: 0, mainCalls: hours, subCalls: 0, compacts: [], outcomes: {}, ev: { corr: tl.map((c) => c[0]), partial: [], deny: [], out: [] } };
}
const usage = (rows, ids, now = null) => {
  const scan = { sessions: new Map(ids.map((id) => [id, session(T, 10)])) };
  const [e] = holdoutEstimates({ scan, rows, total: 10000, now });
  return e;
};

test('a recorded rate change cuts every session assigned before it, also one that did not change side', () => {
  const held = sid(0, 0.1); const flips = sid(0.2, 0.4); const stays = sid(0.8, 1); const late = sid(0.9, 1);
  const rows = [recorded(held, T, 0.1), recorded(flips, T, 0.1), recorded(stays, T, 0.1), recorded(late, T + 5 * HOUR, 0.5)];
  const changes = holdoutChanges(rows);
  assert.deepEqual(times(rows), [T + 5 * HOUR]);
  assert.equal(holdoutUntil(rows[0], changes), T + 5 * HOUR);
  assert.equal(holdoutUntil(rows[3], changes), Infinity, 'assigned under the new settings: not cut');
  const e = usage(rows, [held, flips, stays]);
  assert.equal(e.usage.treated_mean, 500, 'five of ten hours count');
  assert.equal(e.usage.control_mean, 500, 'the session that stayed in control is cut too');
  assert.equal(e.outcomes.corrections.control_mean, 5);
});

test('a recorded change of the feature list counts; the order of the list does not', () => {
  const a = sid(0.6, 0.7); const b = sid(0.7, 0.8);
  assert.deepEqual(times([recorded(a, T, 0.1, [F, 'brevity']), recorded(b, T + HOUR, 0.1, ['brevity', F])]), []);
  assert.deepEqual(times([recorded(a, T, 0.1, [F, 'brevity']), recorded(b, T + HOUR, 0.1, [F])]), [T + HOUR]);
});

test('rows without settings: side flips mark a change, flips within ten minutes are one', () => {
  const rows = (arm, id, t) => ({ ...row(id, t, 0.1), arm });
  const flips = [
    rows('control', 'a', T), rows('control', 'b', T), rows('control', 'c', T),
    rows('holdout', 'a', T + 2 * HOUR), rows('holdout', 'b', T + 2 * HOUR + 9 * MIN),
    rows('holdout', 'c', T + 6 * HOUR),
  ];
  assert.deepEqual(times(flips), [T + 2 * HOUR, T + 6 * HOUR]);
});

test('rows without settings that the current ones contradict: the change is just after the last such row', () => {
  const flips = sid(0.2, 0.4); const held = sid(0, 0.1); const stays = sid(0.8, 1);
  const old = [row(held, T, 0.1), row(stays, T, 0.1), row(flips, T + HOUR, 0.1)];
  assert.deepEqual(times(old, { rate: 0.5, features: LIST }), [T + HOUR + 1]);
  assert.deepEqual(times(old, { rate: 0.1, features: ['brevity'] }), [T + HOUR + 1], 'a feature no longer listed');
  // the same from the first row that records its settings
  assert.deepEqual(times([...old, recorded(sid(0.9, 1), T + 5 * HOUR, 0.5)]), [T + HOUR + 1]);
  // and a change since the last recorded row, with no row written under the new settings yet
  assert.deepEqual(times([recorded(stays, T, 0.1)], { rate: 0.3, features: LIST }), [T + 1]);
});

test('no change: nothing is cut and the figures are those of the whole sessions', () => {
  const held = sid(0, 0.1); const stays = sid(0.8, 1); const other = sid(0.3, 0.5);
  const rows = [row(held, T, 0.1), row(other, T + HOUR, 0.1), recorded(stays, T + 2 * HOUR, 0.1), recorded(stays, T + 3 * HOUR, 0.1)];
  const now = { rate: 0.1, features: LIST };
  assert.deepEqual(times(rows, now), []);
  assert.deepEqual(usage(rows, [held, stays, other], now), usage(rows, [held, stays, other]));
  assert.equal(usage(rows, [held, stays], now).usage.treated_mean, 1000);
});

test('a session cut before it starts counting is left out and named', () => {
  const s = { ...session(T, 10), first: T - 48 * HOUR, compacts: [T + 4 * HOUR] };
  assert.equal(trialView(s, T, T + 3 * HOUR).reason, 'settings-changed');
  assert.equal(trialView(s, T, T + 6 * HOUR).view.mainCalls, 2, 'from the compaction to the change');
});

test('a feature dropped from the list is still found in older rows once a row records its settings', () => {
  const a = sid(0.6, 0.7, 'brevity'); const b = sid(0.7, 0.8);
  const old = [row(a, T, 0.1, { feature: 'brevity', project: 'one' }), row(b, T + HOUR, 0.1, { project: 'one' })];
  // the rate is unchanged; brevity is gone from holdout_features. The new row may come from the same project or another.
  for (const project of ['one', 'two']) {
    const rows = [...old, recorded(sid(0.9, 1), T + 5 * HOUR, 0.1, [F], { project })];
    for (const now of [null, { rate: 0.1, features: [F] }]) assert.deepEqual(times(rows, now), [T + 1], `${project} ${now ? 'now' : 'no now'}`);
  }
});

test('per-project overrides that alternate with the saved settings are no change', () => {
  const rows = [
    recorded(sid(0.8, 0.85), T, 0.1, LIST, { project: 'plain' }),
    recorded(sid(0.85, 0.9), T + HOUR, 0.5, LIST, own('wide')),
    recorded(sid(0.9, 0.95), T + 2 * HOUR, 0.1, LIST, { project: 'plain' }),
    recorded(sid(0.95, 1), T + 3 * HOUR, 0.5, LIST, own('wide')),
  ];
  assert.deepEqual([...holdoutChanges(rows, { rate: 0.1, features: LIST })], []);
  // older rows of the overridden project agree with its own later rows, so the saved settings do not contradict them
  const before = row(sid(0.2, 0.4), T - HOUR, 0.5, { project: 'wide' });
  assert.deepEqual([...holdoutChanges([before, ...rows], { rate: 0.1, features: LIST })], []);
});

test('a change inside an overridden project cuts only that project', () => {
  const plain = recorded(sid(0.8, 0.85), T, 0.1, LIST, { project: 'plain' });
  const first = recorded(sid(0.85, 0.9), T, 0.5, LIST, own('wide'));
  const later = recorded(sid(0.9, 0.95), T + 2 * HOUR, 0.3, LIST, own('wide'));
  const changes = holdoutChanges([plain, first, later]);
  assert.equal(holdoutUntil(first, changes), T + 2 * HOUR);
  assert.equal(holdoutUntil(plain, changes), Infinity);
});

test('old rows of a retired feature are not a removal from the list, but their side still dates a rate change', () => {
  const gone = (session_id, t, rate) => row(session_id, t, rate, { feature: 'lesson_recall' });
  const rows = [row(sid(0.8, 1), T, 0.1), gone(sid(0.6, 0.7, 'lesson_recall'), T + HOUR, 0.1)];
  assert.deepEqual(times(rows, { rate: 0.1, features: LIST }), []);
  assert.deepEqual(times([...rows, recorded(sid(0.9, 1), T + 2 * HOUR, 0.1)]), []);
  assert.deepEqual(times([recorded(sid(0.8, 1), T, 0.1, [F, 'lesson_recall']), recorded(sid(0.9, 1), T + HOUR, 0.1)]), [], 'nor in a recorded list');
  assert.deepEqual(times([gone(sid(0.2, 0.4, 'lesson_recall'), T, 0.1)], { rate: 0.5, features: LIST }), [T + 1]);
});

test('the settings in force now come from the saved configuration, never the ledger environment, and only for a window ending now', () => {
  const fx = makeFixture();
  const saved = { ...process.env };
  try {
    delete process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_FEATURES;
    mkdirSync(join(stateRootPath(), 'config'), { recursive: true });
    writeFileSync(settingsHomePath(), JSON.stringify({ holdout_features: F }));
    resetSettingsHomeCache();
    const rows = [recorded(sid(0.2, 0.4), T, 0.1)];
    process.env.CLAUDE_PLUGIN_OPTION_HOLDOUT_RATE = '0.5'; // this shell differs from the hooks
    const now = holdoutNowFor(T + 2 * HOUR, T + HOUR);
    assert.deepEqual(now, { rate: 0.1, features: LIST });
    assert.deepEqual(times(rows, now), []);
    assert.equal(holdoutNowFor(T, T + HOUR), null, 'an --until in the past: the settings now say nothing about it');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    resetSettingsHomeCache();
    fx.cleanup();
  }
});
