// Two review points on the on/off trials: the code index and lesson recall readers do not use the shared trial rules yet, so they cannot
// give a verdict; and the normal group needs the same minimum as the held-out group, counted from projects that have both groups.
// Synthetic sessions only.
import './helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { holdoutEstimates, codeIndexReader, lessonRecallReader } from '../scripts/lib/feature-ledger-lib.mjs';

const MIN = 6e4;
const AT = Date.parse('2026-12-10T12:00:00Z');
const PROJ = ['p1', 'p2', 'p3', 'p4'];
function sess(proj, u) {
  return { proj, tl: [[AT + MIN, u, 0]], compacts: [], ev: { corr: [], partial: [], deny: [], out: [] }, start: AT + MIN, mainUnits: u, subUnits: 0, mainCalls: 1, subCalls: 0, corrections: 0, partials: 0, denies: 0, outcomes: {} };
}
const row = (sid, feature, arm) => ({ v: 2, rev: 2, session_id: sid, feature, arm, base: 'true', mode: arm === 'holdout' ? 'false' : 'true', _t: AT });

// n sessions per arm in four projects; the held-out arm runs 500 tokens of discovery, the normal arm 1000: a clear, tight difference.
function ciSample(feature, n = 30) {
  const sessions = new Map(); const calls = {}; const rows = [];
  for (let i = 0; i < n; i++) {
    for (const arm of ['holdout', 'control']) {
      const sid = `${arm}-${i}`; sessions.set(sid, sess(PROJ[i % 4], 100));
      const chars = (arm === 'holdout' ? 1200 : 2400) + (i % 3);
      calls[sid] = feature === 'code_index'
        ? [{ t: AT + MIN, k: 'g', c: chars }]
        : [{ t: AT + MIN, k: 'e', f: 'a.js', c: 0 }, ...(arm === 'holdout' ? [] : [{ t: AT + MIN + 1, k: 'e', f: 'a.js', c: 0 }, { t: AT + MIN + 2, k: 'e', f: 'a.js', c: 0 }])];
      rows.push(row(sid, feature, arm));
    }
  }
  return { scan: { sessions, calls, injections: [], meanMainCall: 10, meanSubCall: 2 }, telemetry: { holdout: rows, codeIndex: feature === 'code_index' ? [] : [{ action: 'recall', path: 'a.js', lessons: 1 }], bashExit: [] } };
}

test('point 1: the code index reader cannot give a verdict until it uses the shared trial rules', () => {
  const r = codeIndexReader(ciSample('code_index'));
  assert.equal(r.treated_n, 30); assert.equal(r.control_n, 30);
  assert.equal(r.status, 'cant-tell', 'a clear, tight difference used to read proven');
  assert.equal(r.mature, false);
  assert.match(r.reason, /can't tell: this trial does not yet count sessions from their assignment/);
});

test('point 1: the lesson recall reader cannot give a verdict until it uses the shared trial rules', () => {
  const r = lessonRecallReader(ciSample('lesson_recall'));
  assert.equal(r.treated_n, 30); assert.equal(r.control_n, 30);
  assert.equal(r.status, 'cant-tell');
  assert.equal(r.mature, false);
  assert.match(r.reason, /can't tell/);
});

// 30 held-out sessions, `nC` normal ones, both in projects p1 and p2; the held-out arm uses clearly less.
function usageSample(nC, { nT = 30, treatedProj = (i) => PROJ[i % 2], controlProj = (i) => PROJ[i % 2] } = {}) {
  const map = new Map(); const rows = [];
  for (let i = 0; i < nT; i++) { const sid = `holdout-${i}`; map.set(sid, sess(treatedProj(i), 1000 + (i % 3))); rows.push(row(sid, 'standing_rules', 'holdout')); }
  for (let i = 0; i < nC; i++) { const sid = `control-${i}`; map.set(sid, sess(controlProj(i), 1100 + (i % 3))); rows.push(row(sid, 'standing_rules', 'control')); }
  const total = [...map.values()].reduce((s, x) => s + x.mainUnits, 0);
  return { scan: { sessions: map, injections: [], totalUnits: total, files: 1, denyRows: [] }, rows, total };
}
const estimate = (s) => holdoutEstimates({ scan: s.scan, rows: s.rows, total: s.total })[0];

test('point 2: 30 held-out sessions and 2 normal sessions are too few: no verdict, both counts shown', () => {
  const e = estimate(usageSample(2));
  assert.equal(e.enough_sessions, false);
  assert.equal(e.mature, false);
  assert.equal(e.status, 'unproven', 'the same status as too few held-out sessions');
  assert.match(e.reason, /30 of 30 held-out sessions, 2 of 30 normal sessions/);
});

test('point 2: sessions in projects without the other group do not count', () => {
  // 30 held-out sessions of which 20 sit in projects with no normal session; 30 normal sessions in p1 and p2
  const e = estimate(usageSample(30, { treatedProj: (i) => (i < 10 ? PROJ[i % 2] : 'p3'), controlProj: (i) => PROJ[i % 2] }));
  assert.equal(e.treated_n, 30);
  assert.deepEqual(e.paired, { treated: 10, control: 30 });
  assert.equal(e.enough_sessions, false);
  assert.match(e.reason, /10 of 30 held-out sessions, 30 of 30 normal sessions/);
});

test('point 2: 30 and 30 in shared projects still reach a verdict', () => {
  const e = estimate(usageSample(30));
  assert.equal(e.enough_sessions, true);
  assert.deepEqual(e.paired, { treated: 30, control: 30 });
});
