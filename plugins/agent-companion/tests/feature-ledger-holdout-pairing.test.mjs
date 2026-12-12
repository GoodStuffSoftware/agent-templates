// A control session is compared with every treated pair of the same feature that has the same base value.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { holdoutEstimates } from '../scripts/lib/feature-ledger-lib.mjs';

const H0 = Date.parse('2026-12-01T00:00:00Z');
// the rows the hook writes: treated = {arm:'holdout', base, mode: held-out value}; control = {arm:'control', base, mode: same as base}
const row = (sid, feature, arm, base, mode) => ({ v: 2, session_id: sid, feature, arm, base, mode, _t: H0 });
const mkScan = (specs) => ({
  sessions: new Map(specs.map(([sid, proj, u]) => [sid, { proj, mainUnits: u, subUnits: 0, start: H0 + 36e5, corrections: 0, partials: 0, denies: 0 }])),
  injections: [], totalUnits: specs.reduce((s, x) => s + x[2], 0), files: 1, denyRows: [],
});

test('treated true->false and control true->true meet in one pair with both arms', () => {
  const specs = []; const rows = [];
  for (const proj of ['a', 'b', 'c']) {
    for (let i = 0; i < 4; i++) { const t = `t-${proj}${i}`; specs.push([t, proj, 8 + i]); rows.push(row(t, 'standing_rules', 'holdout', 'true', 'false')); }
    for (let i = 0; i < 6; i++) { const c = `c-${proj}${i}`; specs.push([c, proj, 12 + i]); rows.push(row(c, 'standing_rules', 'control', 'true', 'true')); }
  }
  const [e] = holdoutEstimates({ scan: mkScan(specs), rows, total: 1000, minTreated: 30 });
  assert.equal(e.pair, 'true->false');
  assert.equal(e.treated_n, 12); assert.equal(e.control_n, 18);
  assert.notEqual(e.usage.diff, null, 'an estimate exists');
  assert.ok(e.usage.lo != null && e.usage.hi != null, 'with an interval');
  assert.doesNotMatch(e.reason, /no project has both arms/);
  assert.equal(e.pairs.length, 1, 'the control-only pair true->true is not listed on its own');
});

test('three-way step: a control joins only the treated pairs with its own base', () => {
  const specs = []; const rows = [];
  const add = (sid, arm, base, mode, u) => { specs.push([sid, 'p', u]); rows.push(row(sid, 'delegation_guard', arm, base, mode)); };
  for (let i = 0; i < 3; i++) add(`bw${i}`, 'holdout', 'block', 'warn', 5);
  for (let i = 0; i < 3; i++) add(`wo${i}`, 'holdout', 'warn', 'off', 6);
  for (let i = 0; i < 4; i++) add(`cb${i}`, 'control', 'block', 'block', 9);
  for (let i = 0; i < 2; i++) add(`cw${i}`, 'control', 'warn', 'warn', 20);
  const [e] = holdoutEstimates({ scan: mkScan(specs), rows, total: 1000, minTreated: 30 });
  const bw = e.pairs.find((p) => p.pair === 'block->warn'); const wo = e.pairs.find((p) => p.pair === 'warn->off');
  assert.equal(e.pairs.length, 2);
  assert.equal(bw.treated_n, 3); assert.equal(bw.control_n, 4);
  assert.equal(wo.treated_n, 3); assert.equal(wo.control_n, 2);
  assert.ok(Math.abs(bw.usage.treated_mean - 5) < 1e-9 && Math.abs(bw.usage.control_mean - 9) < 1e-9);
  assert.ok(Math.abs(wo.usage.treated_mean - 6) < 1e-9 && Math.abs(wo.usage.control_mean - 20) < 1e-9);
});

test('one control joins two pairs of the same base, counted once in each, and treated counts stay put', () => {
  const specs = []; const rows = [];
  const add = (sid, arm, base, mode) => { specs.push([sid, 'p', 7]); rows.push(row(sid, 'f', arm, base, mode)); };
  add('t1', 'holdout', 'x', 'y'); add('t2', 'holdout', 'x', 'z'); add('c1', 'control', 'x', 'x');
  rows.push(row('c1', 'f', 'control', 'x', 'x')); // the same row twice
  const [e] = holdoutEstimates({ scan: mkScan(specs), rows, total: 1000, minTreated: 30 });
  for (const p of e.pairs) { assert.equal(p.treated_n, 1); assert.equal(p.control_n, 1); }
  assert.equal(e.pairs.length, 2);
});

test('a feature with controls only still shows up, with no treated sessions', () => {
  const specs = [['c1', 'p', 3]]; const rows = [row('c1', 'only_ctrl', 'control', 'on', 'on')];
  const [e] = holdoutEstimates({ scan: mkScan(specs), rows, total: 1000, minTreated: 30 });
  assert.equal(e.feature, 'only_ctrl'); assert.equal(e.treated_n, 0); assert.equal(e.control_n, 1);
});
