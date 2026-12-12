// The queue raises its own alerts (scripts/lib/queue-alerts.mjs, wired into scripts/ci-budget.mjs): freeze, long-wait,
// outside-load and reap events. Pure rules first, then the two files in the ledger folder (alerts.jsonl,
// alerts-state.json), the once-a-minute guard, a corrupt state file, the waiter and status paths, and "spawns nothing".
// Fake clock and fake cpu only. Fixture names are generic.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALERT_DEFAULTS as CFG, evaluateAlerts, noteEvent, openAlerts, readAlertsState, writeAlertsState, runAlertCheck, recordAlertEvent,
  lastGrantAt, alertsFile, alertsStateFile, emptyState,
} from '../scripts/lib/queue-alerts.mjs';
import { readOpenAlerts, hasActivity, renderSharedResources } from '../hooks/lib/resource-line.mjs';
import { resourceStatus, formatResourceStatus } from '../scripts/ci-budget.mjs';
import { makeWorld } from './resource-queue-world.mjs';

const MIN = 60_000;
const T = 1_800_000_000_000;
const cpuOf = (outside, extra = {}) => ({
  busy: outside + 2, ours: 2, charged: 2, overage: 0, outside, sampleAgeMs: 0, top: [{ id: 'aa11', label: 'suite-x', declared: 2, measured: 2 }], ...extra,
});
const waiter = (waitedMs, over = {}) => ({ id: 'w1', label: 'suite-x', waitedMs, wantsBox: true, paused: false, ...over });
const inp = (now, over = {}) => ({
  now, box: { held: 4, capacity: 16 }, queue: [], cpu: null, lastGrantAt: null, ...over,
});
const withTmp = (fn) => { const dir = mkdtempSync(join(tmpdir(), 'rq-alerts-')); try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
const rowsOf = (dir) => (existsSync(alertsFile(dir)) ? readFileSync(alertsFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---------------------------------------------------------------- rules and their edges

test('freeze: opens at the threshold and not below it, and needs a half-empty box, little outside load and no recent grant', () => {
  const at = (over) => evaluateAlerts(inp(T, over), emptyState()).rows.filter((r) => r.kind === 'freeze');
  assert.equal(at({ queue: [waiter(10 * MIN - 1)] }).length, 0, 'a minute short of 10 min');
  const hit = at({ queue: [waiter(10 * MIN)], lastGrantAt: T - 15 * MIN });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].state, 'open');
  assert.match(hit[0].summary, /waited 10m with box 4\/16/);
  assert.equal(at({ queue: [waiter(15 * MIN)], box: { held: 8, capacity: 16 } }).length, 1, 'held at exactly half still counts');
  assert.equal(at({ queue: [waiter(15 * MIN)], box: { held: 8.5, capacity: 16 } }).length, 0, 'more than half held: not a freeze');
  assert.equal(at({ queue: [waiter(15 * MIN)], cpu: cpuOf(8) }).length, 0, 'outside 8 is the limit');
  assert.equal(at({ queue: [waiter(15 * MIN)], cpu: cpuOf(7.9) }).length, 1);
  assert.equal(at({ queue: [waiter(15 * MIN)], lastGrantAt: T - 5 * MIN }).length, 0, 'a grant 5 min ago');
  assert.equal(at({ queue: [waiter(15 * MIN, { paused: true })] }).length, 0, 'a paused ticket is not frozen');
  assert.equal(at({ queue: [waiter(15 * MIN, { wantsBox: false })] }).length, 0, 'a named-resource waiter is not a box freeze');
  assert.match(at({ queue: [waiter(15 * MIN)] })[0].summary, /outside unknown/, 'unknown outside load does not hide it');
});

test('long-wait: opens at 20 min and counts the tickets past it', () => {
  const at = (q) => evaluateAlerts(inp(T, { queue: q, box: { held: 16, capacity: 16 } }), emptyState()).rows.filter((r) => r.kind === 'long-wait');
  assert.equal(at([waiter(20 * MIN - 1)]).length, 0);
  const hit = at([waiter(25 * MIN), waiter(21 * MIN, { id: 'w2' }), waiter(5 * MIN, { id: 'w3' })]);
  assert.equal(hit.length, 1);
  assert.match(hit[0].summary, /^2 waiting 20m\+, longest 25m \[suite-x\]/);
  assert.equal(at([waiter(40 * MIN, { paused: true })]).length, 0);
});

test('every alert opens once, repeats only after the throttle, and resolves when the condition ends', () => {
  const q = [waiter(30 * MIN)];
  const box = { held: 16, capacity: 16 }; // long-wait only: the box is full
  let st = emptyState(); const all = [];
  const step = (min, queue) => { const r = evaluateAlerts(inp(T + min * MIN, { queue, box }), st); st = r.state; all.push(...r.rows); return r.rows; };
  assert.deepEqual(step(0, q).map((r) => r.state), ['open']);
  assert.deepEqual(step(1, q), [], 'still true a minute later: no row');
  assert.deepEqual(step(29, q), [], 'inside the 30 min throttle');
  const rep = step(31, q);
  assert.deepEqual(rep.map((r) => r.state), ['repeat']);
  assert.equal(rep[0].count, 4, 'count is the number of checks it was true');
  assert.deepEqual(step(40, q), [], 'the throttle restarts from the repeat');
  const res = step(41, []);
  assert.deepEqual(res.map((r) => r.state), ['resolved']);
  assert.equal(res[0].durationMs, 41 * MIN);
  assert.deepEqual(st.open, {});
  assert.deepEqual(step(42, []), [], 'nothing open, nothing to write');
  assert.ok(all.every((r) => r.v === 1 && r.kind === 'long-wait' && r.key === 'long-wait'));
});

test('freeze opens, repeats and resolves on its own key, beside a long-wait', () => {
  let st = emptyState();
  const q = [waiter(25 * MIN)];
  const r0 = evaluateAlerts(inp(T, { queue: q, lastGrantAt: T - 30 * MIN }), st); st = r0.state;
  assert.deepEqual(r0.rows.map((r) => `${r.key}:${r.state}`).sort(), ['freeze:open', 'long-wait:open']);
  const r1 = evaluateAlerts(inp(T + 31 * MIN, { queue: [waiter(56 * MIN)], lastGrantAt: T - 30 * MIN }), st); st = r1.state;
  assert.deepEqual(r1.rows.map((r) => `${r.key}:${r.state}`).sort(), ['freeze:repeat', 'long-wait:repeat']);
  const r2 = evaluateAlerts(inp(T + 32 * MIN, { queue: [waiter(57 * MIN)], lastGrantAt: T + 31 * MIN }), st); st = r2.state; // a grant just happened
  assert.deepEqual(r2.rows.map((r) => `${r.key}:${r.state}`), ['freeze:resolved']);
  assert.deepEqual(Object.keys(st.open), ['long-wait']);
});

test('outside-load needs two checks at least 50 s apart, records busy/ours/charged/overage/top, and resolves', () => {
  const queue = [waiter(2 * MIN)];
  const box = { held: 8, capacity: 16 };
  const cpu = (o) => cpuOf(o, { busy: o + 15, ours: 15, charged: 8, overage: 7 });
  let st = emptyState();
  const step = (sec, outside) => { const r = evaluateAlerts(inp(T + sec * 1000, { queue, box, cpu: outside == null ? null : cpu(outside) }), st); st = r.state; return r.rows; };
  assert.deepEqual(step(0, 17), [], 'one check is not sustained');
  assert.deepEqual(step(30, 17), [], 'a second check 30 s later is not a new check');
  const open = step(60, 17);
  assert.equal(open.length, 1);
  assert.equal(open[0].key, 'outside-load');
  assert.match(open[0].summary, /^outside ~17 cores on 2 checks, 1 waiting, box 8\/16$/);
  assert.deepEqual(Object.keys(open[0].evidence).sort(), ['busy', 'charged', 'ours', 'outside', 'overage', 'queue', 'sampleAgeMs', 'top']);
  assert.equal(open[0].evidence.busy, 32); assert.equal(open[0].evidence.ours, 15); assert.equal(open[0].evidence.charged, 8); assert.equal(open[0].evidence.overage, 7);
  assert.deepEqual(open[0].evidence.top, [{ id: 'aa11', label: 'suite-x', declared: 2, measured: 2 }]);
  assert.deepEqual(step(120, null), [], 'no cpu figure: neither confirmed nor resolved');
  assert.ok(st.open['outside-load']);
  const res = step(180, 3);
  assert.deepEqual(res.map((r) => r.state), ['resolved']);
  assert.deepEqual(st.streak, {});
});

test('outside-load: a dip, an empty queue, or a stale streak starts over', () => {
  const run = (steps) => {
    let st = emptyState(); const rows = [];
    for (const [sec, outside, queue] of steps) { const r = evaluateAlerts(inp(T + sec * 1000, { queue, box: { held: 8, capacity: 16 }, cpu: cpuOf(outside) }), st); st = r.state; rows.push(...r.rows); }
    return rows;
  };
  const q = [waiter(MIN)];
  assert.equal(run([[0, 15, q], [60, 3, q], [120, 15, q]]).length, 0, 'a dip resets the streak');
  assert.equal(run([[0, 15, q], [60, 15, []]]).length, 0, 'nothing waiting: not an alert');
  assert.equal(run([[0, 15, q], [11 * 60, 15, q]]).length, 0, 'ten minutes between checks: the first no longer counts');
  assert.equal(run([[0, 12, q], [60, 12, q]]).length, 1, '12 cores is the threshold');
  assert.equal(run([[0, 11.9, q], [60, 11.9, q]]).length, 0);
});

test('lease-over-declared: one alert per flagged lease, repeats only count, and it closes when the lease is no longer listed', () => {
  const over = (...ids) => ids.map((id) => ({ id, label: `suite-${id}`, declared: 1, measured: 6.04, triggered: 21.5, action: 'demoted (weight 1)' }));
  const a = evaluateAlerts(inp(T, { over: over('aa11', 'bb22') }), emptyState());
  assert.deepEqual(a.rows.map((r) => `${r.key}:${r.state}`), ['over:aa11:open', 'over:bb22:open']);
  assert.equal(a.rows[0].kind, 'lease-over-declared');
  assert.match(a.rows[0].summary, /lease \[suite-aa11\] ran at 21\.5 cores \(declared 1\), now 6: demoted \(weight 1\)/);
  assert.equal(a.rows[0].evidence.triggered, 21.5);
  assert.equal(a.rows[0].evidence.action, 'demoted (weight 1)');
  const again = evaluateAlerts(inp(T + MIN, { over: over('aa11', 'bb22') }), a.state);
  assert.deepEqual(again.rows, [], 'still over: no new row inside the repeat window');
  assert.equal(again.state.open['over:aa11'].count, 2);
  const one = evaluateAlerts(inp(T + 2 * MIN, { over: over('bb22') }), again.state);
  assert.deepEqual(one.rows.map((r) => `${r.key}:${r.state}`), ['over:aa11:resolved']);
  assert.deepEqual(Object.keys(one.state.open), ['over:bb22']);
  const none = evaluateAlerts(inp(T + 3 * MIN, { over: [] }), one.state);
  assert.deepEqual(none.rows.map((r) => `${r.key}:${r.state}`), ['over:bb22:resolved']);
  assert.deepEqual(none.state.open, {});
  assert.deepEqual(evaluateAlerts(inp(T), emptyState()).rows, [], 'an input without a lease list raises nothing');
  const keep = evaluateAlerts(inp(T + 4 * MIN), a.state);
  assert.deepEqual(Object.keys(keep.state.open).sort(), ['over:aa11', 'over:bb22'], 'no list: undecided, left as is');
  assert.equal(openAlerts(a.state, T)[0].kind, 'lease-over-declared');
});

test('a reap is an event: it opens once, a second reap of the same lease only counts, and it closes after 15 min', () => {
  let r = noteEvent(emptyState(), { key: 'reap:ab12', summary: 'sweep reap of lease ab12: stopped 2', evidence: { killed: 2 } }, T);
  assert.deepEqual(r.rows.map((x) => `${x.key}:${x.state}`), ['reap:ab12:open']);
  assert.equal(r.state.open['reap:ab12'].expiresAt, T + 15 * MIN);
  const again = noteEvent(r.state, { key: 'reap:ab12', summary: 'sweep reap of lease ab12: stopped 3' }, T + MIN);
  assert.deepEqual(again.rows, []);
  assert.equal(again.state.open['reap:ab12'].count, 2);
  assert.equal(openAlerts(again.state, T + 14 * MIN).length, 1);
  assert.equal(openAlerts(again.state, T + 15 * MIN).length, 0, 'hidden at the TTL');
  const closed = evaluateAlerts(inp(T + 16 * MIN), again.state);
  assert.deepEqual(closed.rows.map((x) => `${x.state}:${x.reason}`), ['resolved:expired']);
  assert.deepEqual(closed.state.open, {});
});

test('openAlerts: most severe first, then oldest; a condition nobody re-checked for 2 h is not shown', () => {
  const st = { ...emptyState(), open: {
    'reap:x': { kind: 'reap', firstAt: T - MIN, lastAt: T - MIN, summary: 'r' },
    'long-wait': { kind: 'long-wait', firstAt: T - 5 * MIN, lastAt: T, summary: 'l' },
    freeze: { kind: 'freeze', firstAt: T - 3 * MIN, lastAt: T, summary: 'f' },
    'outside-load': { kind: 'outside-load', firstAt: T - 9 * MIN, lastAt: T - 2 * 3600_000, summary: 'o' },
  } };
  assert.deepEqual(openAlerts(st, T).map((a) => a.key), ['freeze', 'long-wait', 'reap:x']);
});

test('maxOpen: the state file never holds more than the cap, oldest-checked entries leave first', () => {
  let st = emptyState();
  for (let i = 0; i < CFG.maxOpen + 5; i += 1) st = noteEvent(st, { key: `reap:${i}`, summary: 's' }, T + i * 1000).state;
  assert.equal(Object.keys(st.open).length, CFG.maxOpen);
  assert.ok(!st.open['reap:0'] && st.open[`reap:${CFG.maxOpen + 4}`]);
});

test('rows hold no absolute paths of the machine they were written on', () => {
  const r = evaluateAlerts(inp(T, { queue: [waiter(30 * MIN)], lastGrantAt: T - 40 * MIN }), emptyState());
  assert.ok(r.rows.length >= 2);
  assert.doesNotMatch(JSON.stringify(r.rows), /[A-Za-z]:\\|\/Users\/|\/home\//);
});

// ---------------------------------------------------------------- the files

test('state file: written atomically, no temp file left, and the shape the session-line hook reads', () => withTmp((dir) => {
  const queue = [waiter(30 * MIN)];
  const res = runAlertCheck({ dir, now: T, build: () => inp(T, { queue, lastGrantAt: T - 40 * MIN }) });
  assert.equal(res.ran, true);
  assert.deepEqual(readdirSync(dir).sort(), ['alerts-state.json', 'alerts.jsonl']);
  const st = JSON.parse(readFileSync(alertsStateFile(dir), 'utf8'));
  assert.equal(st.v, 1);
  assert.equal(st.checkedAt, T);
  for (const key of ['freeze', 'long-wait']) {
    const a = st.open[key];
    assert.equal(a.kind, key); assert.equal(a.firstAt, T); assert.equal(a.lastAt, T); assert.equal(typeof a.summary, 'string');
  }
  // the hook's own reader sees them, most severe first
  assert.deepEqual(readOpenAlerts(dir, T + MIN).map((a) => a.key), ['freeze', 'long-wait']);
  assert.deepEqual(readOpenAlerts(dir, T + 3 * 3600_000), [], 'hidden after 2 h without a re-check');
}));

test('the hook reads the outside figure from the outside-load summary, and a reap hides 15 min after it opened', () => withTmp((dir) => {
  const queue = [waiter(MIN)];
  const b = (now) => () => inp(now, { queue, box: { held: 8, capacity: 16 }, cpu: cpuOf(17, { busy: 32, ours: 15 }) });
  runAlertCheck({ dir, now: T, build: b(T), withCpu: true });
  runAlertCheck({ dir, now: T + MIN, build: b(T + MIN), withCpu: true });
  recordAlertEvent({ dir, now: T + MIN, event: { key: 'reap:ab12', summary: 'sweep reap of lease ab12: stopped 2' } });
  const al = readOpenAlerts(dir, T + 2 * MIN);
  assert.deepEqual(al.map((a) => a.kind), ['outside-load', 'reap']);
  assert.match(al[0].summary, /outside ~17/);
  assert.deepEqual(readOpenAlerts(dir, T + 17 * MIN).map((a) => a.kind), ['outside-load'], 'the reap is gone after its 15 min');
}));

test('alerts.jsonl: one open row, one repeat per 30 min, one resolved row, over a sequence of guarded checks', () => withTmp((dir) => {
  const run = (min, queue) => runAlertCheck({ dir, now: T + min * MIN, build: () => inp(T + min * MIN, { queue, box: { held: 16, capacity: 16 } }) });
  const q = [waiter(30 * MIN)];
  for (const min of [0, 1, 2, 10, 20, 31, 32, 62]) run(min, q);
  run(63, []);
  const rows = rowsOf(dir);
  assert.deepEqual(rows.map((r) => `${r.state}@${(r.at - T) / MIN}`), ['open@0', 'repeat@31', 'repeat@62', 'resolved@63']);
  assert.ok(rows.every((r) => r.key === 'long-wait' && r.v === 1));
  assert.deepEqual(readAlertsState(dir).open, {});
}));

test('the guard: a second check inside a minute does not build the input, evaluate or write', () => withTmp((dir) => {
  let built = 0;
  const build = () => { built += 1; return inp(T, { queue: [waiter(30 * MIN)] }); };
  assert.equal(runAlertCheck({ dir, now: T, build }).ran, true);
  const mtime = readFileSync(alertsStateFile(dir), 'utf8');
  assert.equal(runAlertCheck({ dir, now: T + 59_999, build }).ran, false);
  assert.equal(runAlertCheck({ dir, now: T + 30_000, build }).ran, false);
  assert.equal(built, 1);
  assert.equal(readFileSync(alertsStateFile(dir), 'utf8'), mtime, 'the state file is untouched by a guarded call');
  assert.equal(runAlertCheck({ dir, now: T + 60_000, build }).ran, true);
  assert.equal(built, 2);
}));

test('the guard: a check without cpu does not stop one that has it, but two with cpu in a minute are one', () => withTmp((dir) => {
  const q = [waiter(MIN)];
  let built = 0;
  const mk = (now, cpu) => () => { built += 1; return inp(now, { queue: q, cpu }); };
  assert.equal(runAlertCheck({ dir, now: T, build: mk(T, null), withCpu: false }).ran, true);
  assert.equal(runAlertCheck({ dir, now: T + 1000, build: mk(T + 1000, null), withCpu: false }).ran, false);
  assert.equal(runAlertCheck({ dir, now: T + 2000, build: mk(T + 2000, cpuOf(3)), withCpu: true }).ran, true, 'the waiter can still bring a cpu figure');
  assert.equal(runAlertCheck({ dir, now: T + 3000, build: mk(T + 3000, cpuOf(3)), withCpu: true }).ran, false);
  assert.equal(built, 2);
}));

test('a corrupt, empty, wrongly shaped or half-valid state file recovers: the queue goes on and the file is valid again', () => withTmp((dir) => {
  const q = [waiter(30 * MIN)];
  let n = 0;
  for (const junk of ['{"v":1,"checkedAt":', '', 'null', '[1,2]', '{"open":"x","streak":5,"checkedAt":"soon"}', '\u0000\u0000\u0000']) {
    writeFileSync(alertsStateFile(dir), junk);
    assert.deepEqual(readAlertsState(dir), emptyState(), `reads as empty: ${JSON.stringify(junk)}`);
    const now = T + n * 10 * MIN; n += 1;
    const res = runAlertCheck({ dir, now, build: () => inp(now, { queue: q, box: { held: 16, capacity: 16 } }) });
    assert.equal(res.ran, true);
    const st = JSON.parse(readFileSync(alertsStateFile(dir), 'utf8'));
    assert.equal(st.v, 1); assert.equal(st.checkedAt, now); assert.deepEqual(Object.keys(st.open), ['long-wait']);
  }
  writeFileSync(alertsStateFile(dir), JSON.stringify({ v: 1, checkedAt: T, open: { bad: 3, ok: { kind: 'freeze', firstAt: T, summary: 's' } } }));
  assert.deepEqual(Object.keys(readAlertsState(dir).open), ['ok'], 'one bad entry does not cost the good one');
  assert.equal(writeAlertsState(join(dir, 'no-such', 'deeper'), emptyState()), true, 'a missing folder is created');
  assert.equal(writeAlertsState(join(dir, 'alerts.jsonl', 'under-a-file'), emptyState()), false, 'an unwritable target is a false, not a throw');
}));

test('a state file that cannot be written: no rows are appended, the check does not count as run, and an event leaves nothing behind', () => withTmp((dir) => {
  mkdirSync(alertsStateFile(dir)); // a folder where the state file belongs: the replace fails every time
  const q = [waiter(30 * MIN)];
  for (let i = 0; i < 3; i += 1) {
    const res = runAlertCheck({ dir, now: T + i * 5 * MIN, build: () => inp(T + i * 5 * MIN, { queue: q, box: { held: 16, capacity: 16 } }) });
    assert.equal(res.ran, false, 'a check whose state did not land did not run');
    assert.deepEqual(res.rows, []);
  }
  assert.equal(existsSync(alertsFile(dir)), false, 'no duplicate open rows while the state is stuck');
  const ev = recordAlertEvent({ dir, now: T, event: { key: 'reap:ab12', summary: 'sweep reap of lease ab12: stopped 2' } });
  assert.deepEqual(ev.rows, []);
  assert.equal(existsSync(alertsFile(dir)), false);
  rmSync(alertsStateFile(dir), { recursive: true });
  assert.equal(runAlertCheck({ dir, now: T, build: () => inp(T, { queue: q, box: { held: 16, capacity: 16 } }) }).ran, true, 'writable again: it runs and writes once');
  assert.equal(rowsOf(dir).length, 1);
}));

test('a recorded time in the future (clock stepped back, corrupt value) cannot pin an alert or stop one from opening', () => withTmp((dir) => {
  const FUTURE = T + 3 * 3600_000;
  writeFileSync(alertsStateFile(dir), JSON.stringify({
    v: 1, checkedAt: FUTURE, cpuAt: FUTURE, streak: { 'outside-load': { n: 1, lastAt: FUTURE }, keep: { n: 1, lastAt: T - MIN } },
    open: {
      'reap:ab12': { kind: 'reap', firstAt: FUTURE, lastAt: FUTURE, lastWrittenAt: FUTURE, count: 1, summary: 's', expiresAt: FUTURE + CFG.eventTtlMs },
      'reap:cd34': { kind: 'reap', firstAt: T - MIN, lastAt: T - MIN, count: 1, summary: 's', expiresAt: T + 10 * MIN },
    },
  }));
  assert.equal(readAlertsState(dir).checkedAt, FUTURE, 'without a clock the file is read as is');
  const st = readAlertsState(dir, T);
  assert.equal(st.checkedAt, 0); assert.equal(st.cpuAt, 0);
  assert.deepEqual(Object.keys(st.streak), ['keep'], 'a streak from the future is dropped, a sane one kept');
  assert.equal(st.open['reap:ab12'].firstAt, T); assert.equal(st.open['reap:ab12'].lastAt, T);
  assert.equal(st.open['reap:ab12'].expiresAt, T + CFG.eventTtlMs + 60_000, 'an expiry further out than an event can live is pulled in');
  assert.equal(st.open['reap:cd34'].expiresAt, T + 10 * MIN, 'a sane expiry is untouched');
  // Once the repaired state is written back, the pinned reap closes after its TTL; the future checkedAt no longer blocks a check, and a streak can start.
  writeAlertsState(dir, st);
  const later = T + CFG.eventTtlMs + 2 * MIN;
  assert.deepEqual(openAlerts(readAlertsState(dir, later), later).map((a) => a.key), []);
  const res = runAlertCheck({ dir, now: T, build: () => inp(T, { queue: [waiter(30 * MIN)], box: { held: 16, capacity: 16 } }) });
  assert.equal(res.ran, true, 'a future checkedAt does not make the check look fresh forever');
  const cpuCheck = (now) => runAlertCheck({ dir, now, withCpu: true, build: () => inp(now, { cpu: cpuOf(20), queue: [waiter(MIN)] }) });
  cpuCheck(T + 2 * MIN);
  assert.ok(cpuCheck(T + 4 * MIN).rows.some((r) => r.kind === 'outside-load' && r.state === 'open'), 'outside load opens on the second sighting');
}));

test('a build that throws leaves both files as they were', () => withTmp((dir) => {
  writeAlertsState(dir, evaluateAlerts(inp(T, { queue: [waiter(30 * MIN)] }), emptyState()).state);
  const before = readFileSync(alertsStateFile(dir), 'utf8');
  assert.throws(() => runAlertCheck({ dir, now: T + 5 * MIN, build: () => { throw new Error('boom'); } }), /boom/);
  assert.equal(readFileSync(alertsStateFile(dir), 'utf8'), before);
  assert.equal(existsSync(alertsFile(dir)), false);
}));

test('lastGrantAt reads the newest row from the tail of grants.jsonl and tolerates a torn or missing file', () => withTmp((dir) => {
  assert.equal(lastGrantAt(dir), null);
  writeFileSync(join(dir, 'grants.jsonl'), `${'x'.repeat(40_000)}\n${JSON.stringify({ ts: 111 })}\n${JSON.stringify({ ts: 222 })}\n{"ts":3`);
  assert.equal(lastGrantAt(dir), 222);
}));

// ---------------------------------------------------------------- wired into the queue

/** A world with one holder and a waiter that waits on a named resource the holder has, so only time and cpu vary. */
async function blockedWaiter(w, { polls = 6, stepMs = 5 * MIN, onLast = null } = {}) {
  const held = await w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'holder', project: 'proj-a' });
  let n = 0;
  const got = await w.acq({
    box: 2, resources: { 'app-e2e': 1 }, label: 'suite-x', project: 'proj-b',
    delay: async (ms) => { n += 1; w.t += stepMs; if (n === polls) { onLast?.(); held.release(); } else w.t += ms; },
  });
  got.release();
  return n;
}

test('a long wait on a mostly empty box: the waiter\'s own tick opens freeze and long-wait, once each', async () => {
  const w = makeWorld({ budget: 16 });
  try {
    let snap = null;
    await blockedWaiter(w, { onLast: () => { snap = resourceStatus({ ...w.opts, alerts: false }); } });
    const rows = rowsOf(w.dir);
    assert.deepEqual(rows.filter((r) => r.state === 'open').map((r) => r.key).sort(), ['freeze', 'long-wait']);
    assert.equal(rows.filter((r) => r.state === 'open' && r.key === 'freeze').length, 1, 'one open row per key');
    assert.match(rows.find((r) => r.key === 'freeze').summary, /\[suite-x\] waited \d+m with box 2\/16/);
    assert.deepEqual(snap.alerts.map((a) => a.kind), ['freeze', 'long-wait'], 'status lists what is open (alerts:false reads, never evaluates)');
    assert.ok(snap.alerts.every((a) => a.ageMs >= 0 && a.since > 0));
    const text = formatResourceStatus(snap);
    assert.match(text, /Alerts \(2 open\):\n {2}freeze \d+m \(since \d\d:\d\d UTC\): oldest waiter \[suite-x\]/);
    assert.match(text, /\n {2}long-wait \d+m/);
  } finally { w.done(); }
});

test('sustained outside load on a waiting queue opens outside-load on the second check, with the split in the row', async () => {
  const w = makeWorld({ budget: 16 });
  try {
    w.busy = 20; // our one holder is charged 2, so about 18 cores are outside
    await blockedWaiter(w, { polls: 4, stepMs: 2 * MIN });
    const rows = rowsOf(w.dir);
    const open = rows.filter((r) => r.key === 'outside-load');
    assert.deepEqual(open.map((r) => r.state), ['open']);
    assert.match(open[0].summary, /^outside ~18 cores on 2 checks, 1 waiting, box 2\/16$/);
    assert.equal(open[0].evidence.busy, 20); assert.equal(open[0].evidence.ours, 2); assert.equal(open[0].evidence.charged, 2); assert.equal(open[0].evidence.overage, 0);
    assert.equal(open[0].evidence.top[0].label, 'holder');
    assert.ok(!rows.some((r) => r.key === 'freeze'), 'a loud machine is not a frozen queue');
  } finally { w.done(); }
});

test('status: evaluates at most once a minute, lists the open alerts, writes a valid state file; alerts:false writes nothing', () => {
  const w = makeWorld({ budget: 16 });
  try {
    const off = resourceStatus({ ...w.opts, alerts: false });
    assert.deepEqual(off.alerts, []);
    assert.equal(existsSync(alertsStateFile(w.dir)), false, 'alerts:false evaluates and writes nothing');
    assert.match(formatResourceStatus(off), /\nAlerts: none open/);
    const on = resourceStatus({ ...w.opts });
    assert.deepEqual(on.alerts, []);
    assert.equal(readAlertsState(w.dir).checkedAt, w.t);
    // seed an open alert checked just now: the next status inside the minute lists it and does not re-evaluate
    const seeded = { ...emptyState(), checkedAt: w.t, open: { freeze: { kind: 'freeze', firstAt: w.t - 14 * MIN, lastAt: w.t, lastWrittenAt: w.t - 14 * MIN, count: 3, summary: 'oldest waiter [suite-x] waited 14m' } } };
    writeAlertsState(w.dir, seeded);
    w.t += 20_000;
    const again = resourceStatus({ ...w.opts });
    assert.deepEqual(again.alerts.map((a) => [a.kind, a.since, a.count]), [['freeze', seeded.open.freeze.firstAt, 3]]);
    assert.deepEqual(readAlertsState(w.dir).open, seeded.open, 'inside the minute the state is not rewritten');
    // a minute later with an empty queue the condition is false: resolved
    w.t += 61_000;
    assert.deepEqual(resourceStatus({ ...w.opts }).alerts, []);
    assert.deepEqual(rowsOf(w.dir).map((r) => r.state), ['resolved']);
  } finally { w.done(); }
});

test('status: a dead poller is still reported, because status evaluates the queue it reads', async () => {
  const w = makeWorld({ budget: 16 });
  try {
    await w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'holder' });
    w.t += 30 * MIN; // the holder's grant is long ago
    // a ticket nobody polls any more (its poller is gone): written straight to the ledger, 25 min old
    const id = 'a1b2c3';
    writeFileSync(join(w.dir, `ticket-${id}.json`), JSON.stringify({
      id, pid: 4242, createdAt: w.t - 25 * MIN, heartbeatAt: w.t, repo: 'r', worktree: 'wt', kind: 'run', desired: 2, boxUnits: 2, resources: { 'app-e2e': 1 }, ramMb: 0, label: 'suite-x',
    }));
    const st = resourceStatus({ ...w.opts });
    assert.equal(st.queue.length, 1);
    assert.deepEqual(st.alerts.map((a) => a.kind), ['freeze', 'long-wait']);
  } finally { w.done(); }
});

test('status uses a fresh shared cpu sample for outside-load and never samples; with no sample it leaves outside-load alone', async () => {
  const w = makeWorld({ budget: 16 });
  try {
    let sampled = 0;
    const sampler = () => { sampled += 1; return 30; };
    await w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'holder' });
    const id = 'd4e5f6';
    writeFileSync(join(w.dir, `ticket-${id}.json`), JSON.stringify({
      id, pid: 4242, createdAt: w.t - 2 * MIN, heartbeatAt: w.t, repo: 'r', worktree: 'wt', kind: 'run', desired: 2, boxUnits: 2, resources: { 'app-e2e': 1 }, ramMb: 0, label: 'suite-x',
    }));
    for (const k of [0, 1, 2]) { // a fresh sample file each minute, as admission leaves it
      writeFileSync(join(w.dir, 'cpu-sample.json'), JSON.stringify({ v: 1, ts: w.t, busy: 30, ewma: 30 }));
      resourceStatus({ ...w.opts, sampler });
      w.t += 61_000 + k;
    }
    assert.equal(sampled, 0);
    const rows = rowsOf(w.dir).filter((r) => r.key === 'outside-load');
    assert.deepEqual(rows.map((r) => r.state), ['open']);
    assert.match(rows[0].summary, /^outside ~28 cores on 2 checks/);
    // no sample file now: outside-load stays as it is (not resolved by ignorance)
    rmSync(join(w.dir, 'cpu-sample.json'));
    resourceStatus({ ...w.opts, sampler });
    assert.ok(readAlertsState(w.dir).open['outside-load']);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- nothing is spawned

test('no spawn: the module imports no process API, and a waiter plus status run starts nothing', async () => {
  const src = readFileSync(fileURLToPath(new URL('../scripts/lib/queue-alerts.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ''), /child_process|\bspawn|\bexecSync|\bexecFile|\bfork\(|powershell/i);
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const spies = names.map((n) => mock.method(childProcess, n, () => { throw new Error(`spawned via ${n}`); }));
  syncBuiltinESMExports();
  const w = makeWorld({ budget: 16 });
  try {
    w.busy = 20;
    await blockedWaiter(w, { polls: 4, stepMs: 12 * MIN });
    resourceStatus({ ...w.opts }); resourceStatus({ ...w.opts, sample: true });
    assert.ok(rowsOf(w.dir).length > 0, 'alerts were evaluated');
    assert.deepEqual(spies.map((s) => s.mock.callCount()), names.map(() => 0));
  } finally {
    for (const s of spies) s.mock.restore();
    syncBuiltinESMExports();
    w.done();
  }
});

// ---------------------------------------------------------------- the lock (queue sizing plan, stage 2)

const lockPath = (dir) => join(dir, 'alerts-state.lock');
const aged = (file, ms) => { const t = new Date(Date.now() - ms); utimesSync(file, t, t); };
const buildWaiter = (now) => () => inp(now, { queue: [waiter(30 * MIN)], lastGrantAt: now - 40 * MIN });

test('lock: a check that finds the lock held skips its turn, writes nothing and does not wait', () => withTmp((dir) => {
  writeFileSync(lockPath(dir), 'other 1');
  let built = false;
  const res = runAlertCheck({ dir, now: T, build: () => { built = true; return buildWaiter(T)(); } });
  assert.equal(res.ran, false);
  assert.equal(built, false, 'it does not even build the input');
  assert.equal(existsSync(alertsStateFile(dir)), false);
  assert.deepEqual(rowsOf(dir), []);
  assert.equal(existsSync(lockPath(dir)), true, 'the other holder\'s lock is left alone');
}));

test('lock: two checks at the same moment write one opening row and one resolved row', () => withTmp((dir) => {
  // B starts inside A's build: A holds the lock, so B skips. After A finishes, B's turn is throttled by A's state.
  let inner = null;
  const a = runAlertCheck({ dir, now: T, build: () => { inner = runAlertCheck({ dir, now: T, build: buildWaiter(T) }); return buildWaiter(T)(); } });
  assert.equal(a.ran, true);
  assert.equal(inner.ran, false);
  assert.equal(runAlertCheck({ dir, now: T, build: buildWaiter(T) }).ran, false, 'and a later one in the same minute is throttled');
  const later = T + 2 * MIN;
  runAlertCheck({ dir, now: later, build: () => inp(later) });
  runAlertCheck({ dir, now: later, build: () => inp(later) });
  assert.deepEqual(rowsOf(dir).filter((r) => r.key === 'freeze').map((r) => r.state), ['open', 'resolved']);
}));

test('lock: a lock left by a crash is broken after 10 s, and no lock is left after a check, a failed build or an event', () => withTmp((dir) => {
  writeFileSync(lockPath(dir), 'crashed 1');
  aged(lockPath(dir), 5_000);
  assert.equal(runAlertCheck({ dir, now: T, build: buildWaiter(T) }).ran, false, 'a young lock still holds');
  aged(lockPath(dir), 11_000);
  assert.equal(runAlertCheck({ dir, now: T, build: buildWaiter(T) }).ran, true, 'an old lock is a crash: broken, alerts go on');
  assert.equal(existsSync(lockPath(dir)), false);
  assert.throws(() => runAlertCheck({ dir, now: T + 5 * MIN, build: () => { throw new Error('boom'); } }), /boom/);
  assert.equal(existsSync(lockPath(dir)), false, 'released when build throws');
  recordAlertEvent({ dir, now: T, event: { key: 'reap:ab12', summary: 'reap', evidence: null } });
  assert.equal(existsSync(lockPath(dir)), false);
}));

test('lock: an event that finds a fresh lock gives up without waiting; with an old lock it is recorded', () => withTmp((dir) => {
  writeFileSync(lockPath(dir), 'other 1');
  const lost = recordAlertEvent({ dir, now: T, event: { key: 'reap:ab12', summary: 'reap', evidence: null } });
  assert.deepEqual(lost.rows, []);
  assert.equal(existsSync(alertsStateFile(dir)), false);
  aged(lockPath(dir), 11_000);
  assert.equal(recordAlertEvent({ dir, now: T, event: { key: 'reap:ab12', summary: 'reap', evidence: null } }).rows.length, 1);
}));

// ---------------------------------------------------------------- quiet alerts (stage 3)

const overInp = (now, over, extra = {}) => inp(now, { over: [{ id: 'aa11', label: 'suite', declared: 8, measured: 20, triggered: 22, action: 'demoted (weight 1)', ...over }], overloadThreshold: 28, ...extra });
const quietOf = (input) => evaluateAlerts(input, emptyState()).state.open['over:aa11'];

test('quiet: a classed over-declared run on a calm machine is quiet; unclassed or overloaded is not; no cpu figure keeps a class quiet', () => {
  assert.equal(quietOf(overInp(T, { cls: 'vitest-full' }, { cpu: cpuOf(3, { busy: 20 }) })).quiet, true);
  assert.equal(quietOf(overInp(T, { cls: 'vitest-full' }, { cpu: cpuOf(3, { busy: 20 }) })).cls, 'vitest-full');
  assert.equal(quietOf(overInp(T, { cls: 'vitest-full' }, { cpu: cpuOf(3, { busy: 28 }) })).quiet, true, 'at the threshold is not over it');
  assert.equal(quietOf(overInp(T, { cls: 'vitest-full' }, { cpu: cpuOf(3, { busy: 29 }) })).quiet, undefined, 'overloaded: shown to sessions');
  assert.equal(quietOf(overInp(T, {}, { cpu: cpuOf(3, { busy: 10 }) })).quiet, undefined, 'no class: always shown');
  assert.equal(quietOf(overInp(T, { cls: 'vitest-full' })).quiet, true, 'no cpu figure: a known class is quiet');
});

test('quiet: every row still goes to alerts.jsonl, and the flag follows the load on the next check', () => withTmp((dir) => {
  runAlertCheck({ dir, now: T, build: () => overInp(T, { cls: 'vitest-full' }, { cpu: cpuOf(3, { busy: 10 }) }) });
  assert.equal(rowsOf(dir).filter((r) => r.key === 'over:aa11' && r.state === 'open').length, 1);
  assert.equal(openAlerts(readAlertsState(dir, T), T)[0].quiet, true);
  const t2 = T + 2 * MIN;
  runAlertCheck({ dir, now: t2, build: () => overInp(t2, { cls: 'vitest-full' }, { cpu: cpuOf(3, { busy: 30 }) }) });
  assert.equal(openAlerts(readAlertsState(dir, t2), t2)[0].quiet, undefined, 'the machine is now loaded: it reaches sessions');
}));

test('quiet: the session line skips quiet alerts, shows the others, and an old state file without the flag shows as before', () => {
  const now = Date.now();
  const row = (extra) => ({ kind: 'lease-over-declared', firstAt: now - 5 * MIN, lastAt: now, lastWrittenAt: now, count: 2, summary: 'lease [x] ran at 20 cores', ...extra });
  const dir = mkdtempSync(join(tmpdir(), 'rq-quiet-'));
  try {
    writeFileSync(join(dir, 'alerts-state.json'), JSON.stringify({ v: 1, checkedAt: now, open: { 'over:q': row({ cls: 'vitest-full', quiet: true }), 'over:n': row({}) } }));
    const al = readOpenAlerts(dir, now);
    assert.equal(al.length, 2, 'the reader keeps both; the line decides');
    const st = { ok: true, resources: [], queue: [], recentClears: [], alerts: al.filter((a) => a.key === 'over:q') };
    assert.equal(hasActivity(st, now), false);
    assert.doesNotMatch(String(renderSharedResources(st, { now }) ?? ''), /ALERT/);
    assert.match(renderSharedResources({ ...st, alerts: al }, { now }), /ALERT: lease-over-declared 5m/);
    assert.match(renderSharedResources({ ...st, alerts: al.filter((a) => a.key === 'over:n') }, { now }), /ALERT: lease-over-declared 5m/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
