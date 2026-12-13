// code_index use figures for the feature ledger: share answered, repeat searches by the same agent, characters returned, rewrites.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { codeIndexUse } from '../scripts/lib/feature-ledger-ci-use.mjs';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const q = (sec, extra) => ({ action: 'query', session: 's1', _t: T0 + sec * 1000, source: 'cli', ...extra });

test('searches: share answered, characters, worker and main come from the matched transcript call', () => {
  const calls = { s1: [
    { t: T0, k: 'i', s: 0, w: ['alpha'] },
    { t: T0 + 20000, k: 'i', s: 1, a: 'w1', w: ['beta'] },
    { t: T0 + 40000, k: 'i', s: 1, a: 'w1', w: ['gamma'] },
  ] };
  const rows = [
    q(0, { outcome: 'answered', out_chars: 300, ms: 10 }),
    q(20, { outcome: 'empty', out_chars: 40, ms: 30 }),
    q(40, { outcome: 'ambiguous', out_chars: 600, ms: 20 }),
    q(500, { outcome: 'off', out_chars: 90, ms: 1 }),
  ];
  const u = codeIndexUse({ calls, rows });
  assert.deepEqual([u.searches.n, u.searches.answered, u.searches.ambiguous, u.searches.empty, u.searches.off], [4, 1, 1, 1, 1]);
  assert.equal(u.searches.share_answered, 1 / 3, 'a store-off query is not a search');
  assert.equal(u.searches.chars_returned, 1030);
  assert.equal(u.searches.by_source.main.n, 1);
  assert.equal(u.searches.by_source.worker.n, 2);
  assert.equal(u.searches.by_source.unknown.n, 1);
  assert.match(u.saving, /^not measured/);
});

test('repeat: only the same agent counts, only the same term, only the next five calls', () => {
  const g = (sec, a, w) => ({ t: T0 + sec * 1000, k: 'g', s: a ? 1 : 0, a, w });
  const calls = { s1: [
    { t: T0, k: 'i', s: 1, a: 'w1', w: ['alpha'] },
    g(1, 'w2', ['alpha']), // another agent's grep: not a repeat
    g(2, 'w1', ['other']), // other term
    g(3, 'w1', ['alpha']), // the same agent, the same term: a repeat
    { t: T0 + 100000, k: 'i', s: 1, a: 'w1', w: ['beta'] },
    ...[101, 102, 103, 104, 105].map((s) => ({ t: T0 + s * 1000, k: 'r', s: 1, a: 'w1' })),
    g(106, 'w1', ['beta']), // the sixth call after the query: too late
  ] };
  const rows = [q(0, { outcome: 'answered' }), q(100, { outcome: 'answered' })];
  const u = codeIndexUse({ calls, rows });
  assert.equal(u.repeat.events, 1);
  assert.equal(u.repeat.opportunities, 2);
  assert.equal(u.repeat.rate, 0.5);
});

test('rewrites: the hook row joins the CLI rows by command key; fallbacks keep their reason', () => {
  const hook = (cmd, agent) => ({ action: 'rewrite', kind: 'grep-compat', outcome: 'rewritten', session: 's1', agent, cmd, _t: T0 });
  const rows = [
    hook('k1', ''), hook('k2', 'w9'), hook('k3', ''), hook('k4', ''),
    { action: 'query', source: 'rewrite', session: 's1', cmd: 'k1', out_chars: 250, _t: T0 },
    { action: 'query', source: 'rewrite', session: 's1', cmd: 'k2', out_chars: 50, _t: T0 },
    { action: 'fallback-exec', source: 'rewrite', session: 's1', cmd: 'k3', reason: 'pass:too-broad', _t: T0 },
    { action: 'rewrite', kind: 'grep-compat', outcome: 'pass:stale', session: 's1', _t: T0 },
  ];
  const w = codeIndexUse({ rows }).rewrites;
  assert.deepEqual([w.rewritten, w.answered, w.fell_back, w.unjoined, w.chars_returned, w.workers], [4, 2, 1, 1, 300, 1]);
  assert.deepEqual(w.fallback_reasons, { 'pass:too-broad': 1 });
});

test('no rows and no calls: zeros and nulls, never a throw', () => {
  const u = codeIndexUse({});
  assert.equal(u.searches.n, 0);
  assert.equal(u.searches.share_answered, null);
  assert.equal(u.repeat.rate, null);
});
