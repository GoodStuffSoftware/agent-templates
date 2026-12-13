// Both arms of a trial should lose about the same share of their sessions. When the shares differ by more than chance the trial says
// "can't tell" and shows both shares; equal shares change nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { holdoutEstimates, leftOutBalance, CANT_TELL } from '../scripts/lib/feature-ledger-lib.mjs';
import { HOLDOUT_ROW_REV } from '../hooks/lib/settings-journal.mjs';

const MIN = 6e4; const HOUR = 36e5;
const AT = Date.parse('2026-12-10T12:00:00Z');
const PROJ = ['p1', 'p2', 'p3', 'p4'];
const sess = (proj, calls) => {
  const tl = calls.map(([ts, u]) => [ts, u, 0]);
  return { proj, tl, compacts: [], ev: { corr: [], partial: [], deny: [], out: [] }, start: Math.min(...tl.map((c) => c[0])), first: Math.min(...tl.map((c) => c[0])), mainUnits: tl.reduce((s, c) => s + c[1], 0), subUnits: 0, mainCalls: tl.length, subCalls: 0, corrections: 0, partials: 0, denies: 0, outcomes: {} };
};
const row = (sid, arm) => ({ v: 2, rev: HOLDOUT_ROW_REV, session_id: sid, feature: 'standing_rules', arm, base: 'true', mode: arm === 'holdout' ? 'false' : 'true', _t: AT });
const SIZE = () => ({ value: 5, source: 'cost' }); // a size the sample can show, so only the left-out shares are in question

// per arm: n sessions, `running` of them already running at the assignment with no compaction (left out)
function trial({ treated: [nT, runT], control: [nC, runC] }) {
  const map = {}; const rows = [];
  for (const [arm, n, running, base] of [['holdout', nT, runT, 30], ['control', nC, runC, 10]]) {
    for (let i = 0; i < n; i++) {
      const sid = `${arm}-${i}`;
      map[sid] = i < running ? sess(PROJ[i % 4], [[AT - HOUR, 1], [AT + 2 * MIN, base + (i % 5)]]) : sess(PROJ[i % 4], [[AT + 2 * MIN, base + (i % 5)]]);
      rows.push(row(sid, arm));
    }
  }
  const scan = { sessions: new Map(Object.entries(map)), injections: [], totalUnits: 4000, files: 1, denyRows: [] };
  return holdoutEstimates({ scan, rows, total: 4000, minTreated: 10, sizeOf: SIZE })[0];
}

test('arms that lose very different shares of their sessions say can\'t tell, with both shares', () => {
  const e = trial({ treated: [60, 24], control: [60, 0] }); // 40% of the held-out sessions left out, none of the normal ones
  assert.equal(e.status, CANT_TELL);
  assert.equal(e.mature, false);
  assert.equal(e.left_out.skewed, true);
  assert.match(e.reason, /share of sessions left out differs between the arms/);
  assert.match(e.reason, /share left out: treated 40% \(24 of 60\), control 0% \(0 of 60\)/);
  assert.deepEqual(e.left_out.share, { treated: 0.4, control: 0 });
});

test('the same loss in both arms changes nothing: the verdict stands and the shares are shown', () => {
  const e = trial({ treated: [60, 24], control: [60, 24] });
  assert.equal(e.left_out.skewed, false);
  assert.equal(e.mature, true);
  assert.equal(e.status, 'proven'); // a real difference of 20 units, 36 sessions each
  assert.match(e.reason, /share left out: treated 40% \(24 of 60\), control 40% \(24 of 60\)/);
});

test('a gap inside chance does not stop a verdict', () => {
  const e = trial({ treated: [60, 8], control: [60, 5] }); // 13% against 8%: well inside chance with these sizes
  assert.equal(e.left_out.skewed, false);
  assert.equal(e.status, 'proven');
});

test('no sessions left out: no shares to compare', () => {
  const e = trial({ treated: [40, 0], control: [40, 0] });
  assert.equal(e.left_out.skewed, false);
  assert.equal(e.status, 'proven');
  assert.doesNotMatch(e.reason, /share left out/);
});

test('leftOutBalance: two-proportion z test', () => {
  const b = leftOutBalance({ treated: 12, control: 3 }, { treated: 30, control: 30 });
  assert.equal(b.skewed, true); assert.ok(b.z > 1.96);
  assert.equal(leftOutBalance({ treated: 6, control: 6 }, { treated: 30, control: 30 }).skewed, false);
  assert.equal(leftOutBalance({ treated: 0, control: 0 }, { treated: 30, control: 30 }).skewed, false);
  assert.equal(leftOutBalance({ treated: 30, control: 30 }, { treated: 30, control: 30 }).skewed, false); // everything lost in both: equal
  assert.equal(leftOutBalance({ treated: 3, control: 0 }, { treated: 0, control: 0 }).skewed, false); // an empty arm: nothing to compare
});
