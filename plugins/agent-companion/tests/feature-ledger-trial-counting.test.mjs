// A trial counts a session from the moment it is put in its arm (or from its first compaction after that), for the main session
// and its workers alike; a session that never reaches such a moment, and the rows of a hook that did not apply the arm, are left out.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdoutEstimates, scanTranscripts, trialView, HOLDOUT_ROW_REV_MIN, TRIAL_SLACK_MS } from '../scripts/lib/feature-ledger-lib.mjs';
import { HOLDOUT_ROW_REV } from '../hooks/lib/settings-journal.mjs';

const MIN = 6e4; const HOUR = 36e5;
const AT = Date.parse('2026-12-10T12:00:00Z'); // the assignment: the holdout row's time
const sumU = (tl, sub) => tl.filter((c) => c[2] === sub).reduce((s, c) => s + c[1], 0);

// calls: [ts, units, sub?]; opts.compacts: compaction times; opts.corr: operator-correction times
function sess(proj, calls, { compacts = [], corr = [] } = {}) {
  const tl = calls.map(([ts, u, sub = 0]) => [ts, u, sub]);
  return {
    proj, tl, compacts, ev: { corr, partial: [], deny: [], out: [] }, start: Math.min(...tl.map((c) => c[0])),
    mainUnits: sumU(tl, 0), subUnits: sumU(tl, 1), mainCalls: tl.filter((c) => !c[2]).length, subCalls: tl.filter((c) => c[2]).length,
    corrections: corr.length, partials: 0, denies: 0, outcomes: {},
  };
}
const scanOf = (map) => ({ sessions: new Map(Object.entries(map)), injections: [], totalUnits: 1000, files: 1, denyRows: [] });
const row = (sid, feature, arm, extra = {}) => ({ v: 2, rev: HOLDOUT_ROW_REV, session_id: sid, feature, arm, base: 'true', mode: arm === 'holdout' ? 'false' : 'true', _t: AT, ...extra });
const PROJ = ['p1', 'p2', 'p3', 'p4'];

test('a: usage before the assignment is not counted, workers included', () => {
  const map = {}; const rows = [];
  for (let i = 0; i < 8; i++) {
    for (const [arm, after] of [['holdout', 10], ['control', 5]]) {
      const sid = `${arm}-${i}`;
      // 100 units in the lead and 50 in a worker before the assignment, then the compaction, then the counted part
      map[sid] = sess(PROJ[i % 4], [[AT - 5 * HOUR, 100], [AT - 4 * HOUR, 50, 1], [AT + 20 * MIN, after / 2], [AT + 25 * MIN, after / 2, 1]], { compacts: [AT + 10 * MIN] });
      rows.push(row(sid, 'standing_rules', arm));
    }
  }
  const [e] = holdoutEstimates({ scan: scanOf(map), rows, total: 1000, minTreated: 5 });
  assert.equal(e.treated_n, 8); assert.equal(e.control_n, 8);
  assert.equal(e.usage.treated_mean, 10, 'treated: only what came after the compaction');
  assert.equal(e.usage.control_mean, 5);
});

test('b: a session already running when assigned counts only from its first compaction after the assignment', () => {
  const fresh = sess('p1', [[AT + MIN, 7]]);
  const running = sess('p1', [[AT - 2 * HOUR, 40], [AT + 5 * MIN, 40]]); // no compaction: its context carries the rules
  const compacted = sess('p1', [[AT - 2 * HOUR, 40], [AT + 5 * MIN, 40], [AT + 30 * MIN, 3]], { compacts: [AT + 20 * MIN] });
  const old = sess('p1', [[AT - 2 * HOUR, 40], [AT + 30 * MIN, 9]], { compacts: [AT - HOUR] }); // compacted, but before the assignment
  assert.equal(trialView(fresh, AT).view.mainUnits, 7);
  assert.equal(trialView(running, AT).reason, 'running-at-assignment');
  assert.equal(trialView(compacted, AT).view.mainUnits, 3, 'from the compaction on');
  assert.equal(trialView(old, AT).reason, 'running-at-assignment', 'a compaction before the assignment does not reset it');
  // a compaction that starts the session in its arm (SessionStart after compact) lands just before the row: it counts
  const atCompact = sess('p1', [[AT - 2 * HOUR, 40], [AT + MIN, 4]], { compacts: [AT - 5e3] });
  assert.equal(trialView(atCompact, AT).view.mainUnits, 4);
  assert.ok(TRIAL_SLACK_MS >= 5e3);

  const map = { t1: running, t2: compacted, c1: fresh, c2: running, c3: old };
  const rows = [row('t1', 'standing_rules', 'holdout'), row('t2', 'standing_rules', 'holdout'), row('c1', 'standing_rules', 'control'), row('c2', 'standing_rules', 'control'), row('c3', 'standing_rules', 'control')];
  const [e] = holdoutEstimates({ scan: scanOf(map), rows, total: 1000, minTreated: 5 });
  assert.equal(e.treated_n, 1); assert.equal(e.control_n, 1);
  assert.equal(e.left_out.total, 3);
  assert.deepEqual(e.left_out.reasons, { 'running-at-assignment': { treated: 1, control: 2 } });
  assert.match(e.reason, /left out 3 \(3 already running when assigned/);
});

test('b: a session with no activity after its starting moment, or none at all, is left out and said so', () => {
  const quiet = sess('p1', [[AT - HOUR, 5]], { compacts: [AT + 10 * MIN] }); // compacts, then nothing
  const map = { t1: quiet, c1: sess('p1', [[AT + MIN, 2]]) };
  const rows = [row('t1', 'standing_rules', 'holdout'), row('t2', 'standing_rules', 'holdout'), row('c1', 'standing_rules', 'control')];
  const [e] = holdoutEstimates({ scan: scanOf(map), rows, total: 1000, minTreated: 5 });
  assert.deepEqual(e.left_out.reasons, { 'nothing-after': { treated: 1, control: 0 }, 'no-transcript': { treated: 1, control: 0 } });
  assert.equal(e.treated_missing, 1);
});

test('b: corrections and review rows before the starting moment are not counted either', () => {
  const rev = (sid) => [AT - HOUR, AT + 20 * MIN, AT + 40 * MIN].map((t) => ({ sid, t }));
  const mk = (n) => sess('p1', [[AT - 3 * HOUR, 9], [AT + 20 * MIN, 1]], { compacts: [AT + 10 * MIN], corr: [AT - HOUR, AT - 30 * MIN, ...Array.from({ length: n }, (_, i) => AT + (11 + i) * MIN)] });
  const map = {}; const rows = [];
  for (let i = 0; i < 6; i++) { map[`t${i}`] = mk(2); map[`c${i}`] = mk(1); rows.push(row(`t${i}`, 'standing_rules', 'holdout'), row(`c${i}`, 'standing_rules', 'control')); }
  const [e] = holdoutEstimates({ scan: scanOf(map), rows, total: 1000, minTreated: 5 });
  assert.equal(e.outcomes.corrections.treated_mean, 2, 'the two before the compaction are not the arm\'s');
  assert.equal(e.outcomes.corrections.control_mean, 1);
  // review rows: a list of times; only those from the starting moment on make the denominator
  const reviews = new Map([...Object.keys(map)].map((sid) => [sid, rev(sid).map((x) => x.t)]));
  const [r] = holdoutEstimates({ scan: scanOf(map), rows: rows.map((x) => ({ ...x, feature: 'self_review_parity' })), total: 1000, minTreated: 5, reviews });
  assert.ok(r.outcome, 'the review outcome ran'); assert.equal(r.outcome.kind, 'rate');
});

test('c: rows of git_brief and struggle_detector from hooks that did not apply the arm are left out', () => {
  assert.ok(HOLDOUT_ROW_REV >= HOLDOUT_ROW_REV_MIN.git_brief && HOLDOUT_ROW_REV >= HOLDOUT_ROW_REV_MIN.struggle_detector, 'the hook writes a revision the ledger accepts');
  for (const feature of ['git_brief', 'struggle_detector']) {
    const map = {}; const rows = [];
    for (let i = 0; i < 6; i++) {
      for (const arm of ['holdout', 'control']) {
        const sid = `${arm}-${i}`; map[sid] = sess(PROJ[i % 4], [[AT + MIN, 10]]);
        rows.push(row(sid, feature, arm, { rev: undefined })); // the old rows carry no revision
      }
    }
    const [old] = holdoutEstimates({ scan: scanOf(map), rows, total: 1000, minTreated: 5 });
    assert.equal(old.treated_n, 0, feature); assert.equal(old.control_n, 0, feature);
    assert.deepEqual(old.left_out.reasons, { 'rows-before-fix': { treated: 6, control: 6 } }, feature);
    assert.match(old.reason, /left out 12/);
    // the same sessions with rows from the fixed hooks count
    const [now] = holdoutEstimates({ scan: scanOf(map), rows: rows.map((r) => ({ ...r, rev: HOLDOUT_ROW_REV })), total: 1000, minTreated: 5 });
    assert.equal(now.treated_n, 6, feature); assert.equal(now.control_n, 6, feature); assert.equal(now.left_out.total, 0);
  }
  // other features are not held to the revision
  const [other] = holdoutEstimates({ scan: scanOf({ t: sess('p1', [[AT + MIN, 1]]), c: sess('p1', [[AT + MIN, 1]]) }), rows: [row('t', 'checkpoint', 'holdout', { rev: undefined }), row('c', 'checkpoint', 'control', { rev: undefined })], total: 1000 });
  assert.equal(other.treated_n + other.control_n, 2);
});

test('a real difference between the arms still shows', () => {
  const map = {}; const rows = [];
  for (let i = 0; i < 40; i++) {
    // sessions of about 1000 units: the default size that matters is 2% of that, which a sample this tight can show
    for (const [arm, base] of [['holdout', 1030], ['control', 1010]]) {
      const sid = `${arm}-${i}`; map[sid] = sess(PROJ[i % 4], [[AT + 2 * MIN, base + (i % 5)]]);
      rows.push(row(sid, 'standing_rules', arm));
    }
  }
  const [e] = holdoutEstimates({ scan: scanOf(map), rows, total: 4000 });
  assert.equal(e.treated_n, 40); assert.equal(e.control_n, 40); assert.equal(e.left_out.total, 0);
  assert.ok(Math.abs(e.usage.diff - 20) < 1e-9, `difference ${e.usage.diff}`);
  assert.ok(e.usage.lo > 0, 'the interval excludes 0');
  assert.equal(e.mature, true);
});

test('the scan keeps the compaction times and per-call timeline the trial counts from', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-trial-'));
  try {
    const root = join(dir, 'projects'); mkdirSync(join(root, 'projA', 's1', 'subagents'), { recursive: true });
    const iso = (t) => new Date(t).toISOString();
    const call = (id, t) => `{"type":"assistant","timestamp":"${iso(t)}","message":{"model":"claude-sonnet-5-5","id":"${id}","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":50}}}\n`;
    const boundary = (t) => `{"type":"system","subtype":"compact_boundary","timestamp":"${iso(t)}","content":"Conversation compacted"}\n`;
    writeFileSync(join(root, 'projA', 's1.jsonl'), call('m1', AT - 2 * HOUR) + boundary(AT + 10 * MIN) + call('m2', AT + 20 * MIN));
    writeFileSync(join(root, 'projA', 's1', 'subagents', 'agent-w1.jsonl'), call('w1', AT - HOUR) + call('w2', AT + 30 * MIN));
    const scan = await scanTranscripts({ root, since: AT - 24 * HOUR, until: AT + 24 * HOUR });
    const s = scan.sessions.get('s1');
    assert.deepEqual(s.compacts, [AT + 10 * MIN]);
    assert.equal(s.tl.length, 4); assert.equal(s.tl.filter((c) => c[2] === 1).length, 2);
    const v = trialView(s, AT).view; // running at assignment, compacted after: counts from the compaction
    assert.equal(v.mainCalls, 1); assert.equal(v.subCalls, 1);
    const rows = [row('s1', 'standing_rules', 'holdout'), row('s1x', 'standing_rules', 'control')];
    const [e] = holdoutEstimates({ scan, rows, total: 100 });
    assert.equal(e.treated_n, 1);
    assert.equal(e.left_out.reasons['no-transcript'].control, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
