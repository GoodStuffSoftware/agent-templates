// The weight fit (fitWeights in scripts/calibrate-weights.mjs) on made-up windows with known weights: it must not depend on the weight in force.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fitWeights, FAMILIES } from '../scripts/calibrate-weights.mjs';

function lcg(seed) { let a = seed >>> 0; return () => { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; return a / 4294967296; }; }

// windows: each its own rate (percent per unit); within a window Opus (and haiku) use moves with Sonnet use plus an independent part.
// rows are the cumulative readings of a window, as buildRows makes them.
function makeRows({ truth, windows = 12, readings = 10, seed = 7, noise = 0.004, haiku = false }) {
  const rand = lcg(seed);
  const rows = [];
  for (let j = 0; j < windows; j++) {
    const rate = 0.8 + 1.6 * rand();
    const mixO = 0.3 + 0.9 * rand(); const mixH = 0.2 + 0.8 * rand();
    const U = { sonnet: 0, opus: 0, haiku: 0, fable: 0 };
    for (let i = 0; i < readings; i++) {
      const s = 1 + 3 * rand();
      U.sonnet += s;
      U.opus += mixO * s + 1.2 * rand();
      if (haiku) U.haiku += mixH * s + 1.5 * rand();
      const x = U.sonnet + Object.entries(truth).reduce((a, [f, w]) => a + w * U[f], 0);
      rows.push({ y: rate * x * (1 + noise * (rand() - 0.5) * 2), U: { ...U }, win: j, grp: j, acct: '' });
    }
  }
  return rows;
}
const inForce = (o) => ({ models: Object.fromEntries(Object.entries(o).map(([f, weight]) => [f, { weight }])) });

test('fit: the estimate and the range do not depend on the weight in force', () => {
  const rows = makeRows({ truth: { opus: 1.36 } });
  const runs = [0.3, 1.36, 4].map((w) => fitWeights(rows, { boot: 200, current: inForce({ opus: w, haiku: 0.53, fable: 5 }) }));
  for (const r of runs.slice(1)) {
    assert.ok(Math.abs(r.weights.opus - runs[0].weights.opus) < 0.005, `${r.weights.opus} vs ${runs[0].weights.opus}`);
    assert.ok(Math.abs(r.intervals.opus[0] - runs[0].intervals.opus[0]) < 0.005);
    assert.ok(Math.abs(r.intervals.opus[1] - runs[0].intervals.opus[1]) < 0.005);
  }
});

test('fit: correlated Sonnet and Opus use, a rate per window, a little noise: the known weight comes back within 5% and inside its range', () => {
  const rows = makeRows({ truth: { opus: 2.4 } });
  const r = fitWeights(rows, { boot: 200, current: inForce({ opus: 0.9 }) });
  assert.ok(Math.abs(r.weights.opus - 2.4) / 2.4 < 0.05, `got ${r.weights.opus}`);
  assert.ok(r.intervals.opus[0] <= 2.4 && 2.4 <= r.intervals.opus[1], `range ${r.intervals.opus}`);
  assert.ok(r.intervals.opus[0] <= r.weights.opus && r.weights.opus <= r.intervals.opus[1]);
});

test('fit: two correlated free families come back together, from either start', () => {
  const rows = makeRows({ truth: { opus: 1.8, haiku: 0.6 }, haiku: true, windows: 14 });
  for (const cur of [{ opus: 0.3, haiku: 4 }, { opus: 4, haiku: 0.1 }]) {
    const r = fitWeights(rows, { boot: 100, current: inForce(cur) });
    assert.deepEqual(r.free.filter((f) => f !== 'sonnet').sort(), ['haiku', 'opus']);
    assert.ok(Math.abs(r.weights.opus - 1.8) / 1.8 < 0.05, `opus ${r.weights.opus}`);
    assert.ok(Math.abs(r.weights.haiku - 0.6) / 0.6 < 0.05, `haiku ${r.weights.haiku}`);
  }
});

test('fit: a lasting real change is seen: weight in force 1.0, data made with 1.8, the range leaves out 1.0', () => {
  const rows = makeRows({ truth: { opus: 1.8 } });
  const r = fitWeights(rows, { boot: 200, current: inForce({ opus: 1.0 }) });
  assert.ok(Math.abs(r.weights.opus - 1.8) / 1.8 < 0.05, `got ${r.weights.opus}`);
  assert.ok(r.intervals.opus[0] > 1.0, `range ${r.intervals.opus}`);
});

test('fit: a family with too little use is held, not fitted', () => {
  assert.ok(FAMILIES.includes('haiku'));
  const r = fitWeights(makeRows({ truth: { opus: 1.5 } }), { boot: 50, current: inForce({ haiku: 0.53 }) });
  assert.equal(r.weights.haiku, undefined);
});
