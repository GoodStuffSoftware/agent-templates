// 0.36.26: explicit price rows for Opus 5.6 and Sonnet 5.6, 5.5 unchanged, an unlisted minor unpriced.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPricing, priceUsage } from '../scripts/lib/pricing.mjs';

const near = (a, b) => Math.abs(a - b) < 1e-9;

test('Opus 5.6 prices at $4 in, $20 out, cache read 0.05x', () => {
  for (const id of ['claude-opus-5-6', 'claude-opus-5-6-20261222']) {
    const c = classifyPricing(id);
    assert.equal(c.known, true, id);
    assert.equal(c.alias, 'opus-5-6', id);
    assert.deepEqual([c.in, c.out, c.readMultiplier], [4, 20, 0.05], id);
  }
});

test('Sonnet 5.6 prices at $2 in, $10 out, cache read 0.05x', () => {
  for (const id of ['claude-sonnet-5-6', 'claude-sonnet-5-6-20261222']) {
    const c = classifyPricing(id);
    assert.equal(c.known, true, id);
    assert.equal(c.alias, 'sonnet-5-6', id);
    assert.deepEqual([c.in, c.out, c.readMultiplier], [2, 10, 0.05], id);
  }
});

test('5.6 usage cost: cache reads 0.05x, 5m writes 1.25x, 1h writes 2x', () => {
  const u = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 2e6, cacheWrite1h: 1e6 };
  // opus: 4 + 20 + 0.2 + 1m@5m 5 + 1m@1h 8 = 37.2
  assert.ok(near(priceUsage(u, 'claude-opus-5-6').usd, 37.2));
  // sonnet: 2 + 10 + 0.1 + 2.5 + 4 = 18.6
  assert.ok(near(priceUsage(u, 'claude-sonnet-5-6').usd, 18.6));
});

test('Opus 5.5 and Sonnet 5.5 are unchanged', () => {
  const o = classifyPricing('claude-opus-5-5');
  assert.deepEqual([o.alias, o.in, o.out, o.readMultiplier], ['opus-5-5', 4, 20, 0.05]);
  const s = classifyPricing('claude-sonnet-5-5-20261007');
  assert.deepEqual([s.alias, s.in, s.out, s.readMultiplier], ['sonnet-5-5', 2, 10, 0.05]);
});

test('every other model prices as before', () => {
  const rows = [
    ['claude-opus-5', 'opus-5', 5, 25, 0.1], ['claude-opus-5-20260901', 'opus-5', 5, 25, 0.1],
    ['claude-opus-4-8', 'opus-4-8', 5, 25, 0.1], ['claude-opus-4-7', 'opus-4-7', 5, 25, 0.1],
    ['claude-fable-5-2', 'fable-5-2', 8, 40, 0.025], ['claude-fable-5-1', 'fable-5-1', 10, 50, 0.025],
    ['claude-fable-5', 'fable-5', 10, 50, 0.1],
    ['claude-sonnet-5', 'sonnet-5', 2, 10, 0.1], ['claude-sonnet-4-6', 'sonnet-4-6', 3, 15, 0.1],
    ['claude-haiku-5-5', 'haiku-5-5', 0.1, 0.5, 0.1], ['claude-haiku-4-5', 'haiku-4-5', 1, 5, 0.1],
  ];
  for (const [id, alias, i, o, r] of rows) {
    const c = classifyPricing(id);
    assert.deepEqual([c.alias, c.in, c.out, c.readMultiplier], [alias, i, o, r], id);
  }
});

test('an unlisted minor such as 5.7 is unpriced, never priced as the base model', () => {
  for (const id of ['claude-opus-5-7', 'claude-sonnet-5-7', 'claude-opus-5-7-20270101']) {
    assert.equal(classifyPricing(id).known, false, id);
    assert.equal(priceUsage({ input: 1000, output: 1000 }, id), null, id);
  }
});

test('5.6 ids have their own compaction window row (1M, compacting at 967K)', async () => {
  const { windowSpecFor } = await import('../scripts/lib/cache-advisor.mjs');
  for (const [id, alias] of [['claude-opus-5-6', 'opus-5-6'], ['claude-sonnet-5-6', 'sonnet-5-6']]) {
    const w = windowSpecFor(id);
    assert.equal(w.alias, alias, id);
    assert.equal(w.known, true, id);
    assert.deepEqual([w.contextWindow, w.defaultCompactAt], [1000000, 967000], id);
  }
});

test('dated Opus 5 and Sonnet 5 ids keep their own price and compaction rows', async () => {
  const { windowSpecFor } = await import('../scripts/lib/cache-advisor.mjs');
  for (const [id, alias, inUsd] of [['claude-opus-5-20260901', 'opus-5', 5], ['claude-sonnet-5-20260901', 'sonnet-5', 2]]) {
    const c = classifyPricing(id);
    assert.equal(c.known, true, id);
    assert.equal(c.alias, alias, id);
    assert.equal(c.in, inUsd, id);
    const w = windowSpecFor(id);
    assert.equal(w.known, true, id);
    assert.equal(w.alias, alias, id);
    assert.deepEqual([w.contextWindow, w.defaultCompactAt], [1000000, 967000], id);
  }
  // a single-digit minor still does not fall back to the base row
  assert.equal(windowSpecFor('claude-opus-5-7').alias === 'opus-5', false);
});
