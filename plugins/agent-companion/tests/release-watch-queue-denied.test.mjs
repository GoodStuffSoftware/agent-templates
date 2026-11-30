// queue-denied (0.31.85): the share of resource-gate decisions that were denials, not a count per spawn.
// Counts only the gate's own `denied` event (not worktree-remove-denied), judges both windows per gated call, and leaves out a denial
// the same session's queue-wrapped retry (`rewritten`, same command class, within 5 minutes) already handled.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const MIN = 60e3; const HOUR = 3600e3; const DAY = 24 * HOUR;
const FROM = Date.parse('2026-12-10T00:00:00Z'); const NOW = FROM + 4 * HOUR;
const iso = (t) => new Date(t).toISOString();
const row = (o) => JSON.stringify(o) + '\n';

let tmp; let telDir; let projDir;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwq-'));
  telDir = join(tmp, 'tel'); projDir = join(tmp, 'projects');
  mkdirSync(join(tmp, 'ac', 'state'), { recursive: true }); mkdirSync(telDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  process.env.AGENT_COMPANION_STATE_DIR = join(tmp, 'ac'); process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
});

const W = await import('../scripts/release-watch.mjs');

// Gate rows: `list` is [[event, session, classes?, minutesAfterStart]] from `start`.
const gate = (start, list) => list.map(([event, session_id, classes, m]) => row({ at: iso(start + m * MIN), event, session_id, classes: classes || ['vitest'] })).join('');
// The window's decisions: `denied` unhandled denials (session x) and `rest` rewrites (session y), three minutes apart.
const mix = (start, denied, rest, gap = 3) => gate(start, [...Array(denied).fill(0).map((_, i) => ['denied', 'x', null, i * gap]), ...Array(rest).fill(0).map((_, i) => ['rewritten', 'y', null, (denied + i) * gap])]);
const spawns = (n) => Array.from({ length: n }, (_, i) => row({ at: iso(FROM + (i + 1) * 10 * MIN), session_id: 'lead' })).join('');
function put(winRows, baseRows, nSpawns = 3) {
  writeFileSync(join(telDir, 'resource-gate.jsonl'), baseRows + winRows);
  writeFileSync(join(telDir, 'spawns.jsonl'), spawns(nSpawns));
}
const T0 = FROM - 2 * DAY; // a baseline window that ends before the install
const run = (T = FROM - 1 * MIN) => W.analyze({ T, nowMs: NOW, baseFrom: T - 7 * DAY, baseTo: T, winFrom: FROM, telDir, projectsDir: projDir });
const qd = (m, extra = {}) => W.evaluate({ ...m, firstSeen: { 'queue-denied': 0 }, ...extra }, { minWorkers: 20 }).metrics.find((x) => x.name === 'queue-denied');
const baseRows = () => mix(T0, 25, 75, 5); // 25% denied, baseline

test('counts only resource-gate denials: worktree-remove-denied and the other guards are no denial and no gate decision', () => {
  put(gate(FROM, [['denied', 'x', null, 0], ['worktree-remove-denied', 'x', null, 1], ['worktree-remove-rewritten', 'x', null, 2], ['node-switch-rewritten', 'x', null, 3], ['wait-cap-rewritten', 'x', null, 4], ['hinted', 'x', null, 5], ['rewritten', 'y', null, 6]]), '');
  const m = run();
  assert.equal(m.queueDenied.since.denied, 1);
  assert.equal(m.queueDenied.since.decisions, 3, 'denied + hinted + rewritten');
});

test('the rate is per gated call, not per spawn: a test-heavy lead with few spawns stays inside the baseline share', () => {
  put(mix(FROM, 11, 29), baseRows(), 3); // 27.5% of 40 decisions over 3 spawns: 367 per 100 spawns the old way
  const m = run();
  assert.equal(m.queueDenied.since.decisions, 40); assert.equal(m.queueDenied.base.decisions, 100); assert.equal(m.queueDenied.base.denied, 25);
  const q = qd(m);
  assert.equal(q.unit, '%'); assert.equal(q.value, 27.5); assert.equal(q.base, 25); assert.equal(q.n, 40);
  assert.equal(q.status, 'ok');
});

test('a real rise in the denied share still flags, with the unit in percent and the minimum-events floor kept', () => {
  put(mix(FROM, 30, 10), baseRows(), 3); // 75% of 40
  const q = qd(run());
  assert.equal(q.value, 75); assert.equal(q.status, 'flag'); assert.ok(q.p < 0.01, 'the significance test runs on the share');
  put(mix(FROM, 4, 36), baseRows(), 3); // 10%, and only 4 events
  assert.equal(qd(run()).status, 'ok');
  put(mix(FROM, 4, 6), baseRows(), 3); // 40% but 4 events < the floor of 5, and 10 decisions < the denominator floor
  assert.equal(qd(run()).status, 'inconclusive');
});

test('a denial followed by a queue-wrapped retry of the same session and class within 5 minutes is handled, not an event', () => {
  const list = [];
  for (let i = 0; i < 6; i++) list.push(['denied', 'x', ['vitest'], i * 10], ['rewritten', 'x', ['vitest'], i * 10 + 2]); // handled
  list.push(['denied', 'x', ['vitest'], 100], ['rewritten', 'x', ['vitest'], 106]); // retry after 6 minutes: not handled
  list.push(['denied', 'x', ['lint'], 120], ['rewritten', 'x', ['vitest'], 122]); // other class
  list.push(['denied', 'x', ['install'], 140], ['rewritten', 'z', ['install'], 142]); // other session
  put(gate(FROM, list), '');
  const m = run();
  assert.deepEqual([m.queueDenied.since.denied, m.queueDenied.since.handled, m.queueDenied.since.decisions], [3, 6, 18]);
  assert.match(qd(m).detail, /3 denied of 18/);
});

test('a changed unit gets the new-metric grace: report-only for newMetricDays after the install, then judged', () => {
  put(mix(FROM, 30, 10), baseRows(), 3);
  const find = (m) => W.evaluate(m, { minWorkers: 20 }).metrics.find((x) => x.name === 'queue-denied');
  assert.equal(find(run()).status, 'flag', 'an install 8 or more days after the unit changed is judged');
  const g = find({ ...run(), T: '2026-12-03T00:00:00.000Z' }); // installed inside the grace after the unit changed: shown, never flagged
  assert.equal(g.status, 'ok'); assert.ok(g.newUntil, 'carries the date the grace ends');
});
