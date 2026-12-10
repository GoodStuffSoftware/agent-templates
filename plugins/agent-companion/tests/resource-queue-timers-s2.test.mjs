// Queue timers, stage 2: the waiter poll back-off, the helper's console host kept out of the recorded tree, and
// the real snapshot cost recorded by track(). No real sleeps: a fake clock and an injected delay throughout.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { withoutHelper, nextPollMs } from '../scripts/ci-budget.mjs';
import { readTree } from '../scripts/lib/reaper.mjs';
import { sharedSnapshot } from '../scripts/lib/win-proc.mjs';
import { makeWorld } from './resource-queue-world.mjs';

const WRAPPER = 9000; const CHILD = 9001; const HELPER = 9100; const CONHOST = 9101; const LEFTOVER = 9200;
const row = (pid, ppid, name, ct) => ({ pid, ppid, name, exe: `C:\\fake\\${name}`, cmd: name, creationTime: ct, memMb: 10 });
const procs = () => [
  row(WRAPPER, 1, 'node.exe', 1000),
  row(CHILD, WRAPPER, 'worker.exe', 2000),
  row(HELPER, WRAPPER, 'ac-proc.exe', 1500), // the wrapper's native helper
  row(CONHOST, HELPER, 'conhost.exe', 1501), // the console host the helper gets
  row(LEFTOVER, CHILD, 'leftover.exe', 3000), // a real leftover under the command
];

// ---------------------------------------------------------------- C.4 helper console host

test('withoutHelper drops the helper and its children only, and leaves the table alone with no helper pid', () => {
  const t = procs();
  assert.deepEqual(withoutHelper(t, HELPER).map((r) => r.pid), [WRAPPER, CHILD, LEFTOVER]);
  assert.equal(withoutHelper(t, 0), t);
  // The one-shot snapshot at lease end: an ac-proc image under the wrapper, found by name, with its console host.
  const shot = [...t.filter((r) => r.pid !== HELPER && r.pid !== CONHOST), row(9300, WRAPPER, 'ac-proc-abc123.exe', 4000), row(9301, 9300, 'conhost.exe', 4001), row(9302, CHILD, 'ac-proc-x.exe', 4002)];
  assert.deepEqual(withoutHelper(shot, 0, WRAPPER).map((r) => r.pid), [WRAPPER, CHILD, LEFTOVER, 9302], 'only an ac-proc directly under the wrapper, and its children');
  assert.equal(withoutHelper(null, HELPER), null);
});

test('track(): the helper and its console host are not in the recorded tree, a real leftover is, jobReap or not', async () => {
  for (const jobReap of [false, true]) {
    const w = makeWorld();
    try {
      const a = await w.acq({
        box: 4, label: 'helper host', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: procs, kill: () => ({ ok: true }) },
        helperPid: () => HELPER, jobCpu: () => ({ pids: [CHILD, HELPER, CONHOST, LEFTOVER], cpuMs: 0 }), jobReap,
      });
      a.track();
      const pids = (readTree(w.dir, a.id)?.procs ?? []).map((p) => p.pid).sort();
      assert.deepEqual(pids, [CHILD, LEFTOVER], `jobReap ${jobReap}: only the command's own processes are recorded`);
      a.release();
    } finally { w.done(); }
  }
});

test('track(): with no helper pid, an ac-proc image directly under the wrapper and its console host are still left out (the one-shot snapshot at lease end)', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ box: 4, label: 'no helper', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: procs, kill: () => ({ ok: true }) } });
    a.track();
    const pids = (readTree(w.dir, a.id)?.procs ?? []).map((p) => p.pid).sort();
    assert.deepEqual(pids, [CHILD, LEFTOVER]);
    a.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- C.5 real snapshot cost

test('sharedSnapshot: lastSnapMs is null before a snap and the snap wall time after it', async () => {
  let t = 1000;
  const helper = { snap: async () => { t += 37; return []; }, ports: async () => [] };
  const s = sharedSnapshot(helper, { now: () => t });
  assert.equal(s.lastSnapMs, null);
  await s.refresh();
  assert.equal(s.lastSnapMs, 37);
});

test('track(): costMs is the supplied snapshot cost, else the time of the table read', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ box: 4, label: 'cost', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: procs, kill: () => ({ ok: true }) }, snapCostMs: () => 42 });
    a.track();
    assert.equal(readTree(w.dir, a.id).costMs, 42);
    a.release();
    const b = await w.acq({ box: 4, label: 'cost2', cls: 'tests', pid: WRAPPER, reap: { policy: 'on' }, reapSeams: { table: procs, kill: () => ({ ok: true }) }, snapCostMs: () => null });
    b.track();
    assert.ok(readTree(w.dir, b.id).costMs >= 0);
    b.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- C.3 waiter poll

test('nextPollMs: head or changed polls at the base, a quiet waiter further back at twice it', () => {
  assert.equal(nextPollMs(1500, 0, 'a', 'a'), 1500, 'head, nothing changed');
  assert.equal(nextPollMs(1500, 1, 'b', 'a'), 1500, 'changed');
  assert.equal(nextPollMs(1500, 1, null, null), 3000);
  assert.equal(nextPollMs(1500, 2, 'a', 'a'), 3000, 'quiet, not at the head');
  assert.equal(nextPollMs(200, 1, 'a', 'a'), 400, 'the base comes from the pollMs setting');
});

test('waiter at position 2 polls every 3 s while nothing changes, 1.5 s after a change; the head always polls at 1.5 s', async () => {
  const w = makeWorld({ budget: 4 });
  try {
    const hog = await w.acq({ box: 4, label: 'hog' });
    const never = () => new Promise(() => {}); // the head waits forever
    w.t += 1;
    w.acq({ box: 2, label: 'head', delay: never }).catch(() => {});
    w.t += 1;
    const seen = [];
    let z = false;
    const y = await w.acq({
      box: 2, label: 'second',
      delay: async (ms) => {
        seen.push(ms); w.t += ms;
        if (seen.length === 3 && !z) { z = true; w.acq({ box: 1, label: 'third', delay: never }).catch(() => {}); } // a new ticket: the picture changed
        if (seen.length === 6) hog.release();
      },
    });
    assert.deepEqual(seen, [1500, 3000, 3000, 1500, 3000, 3000]);
    y.release();
  } finally { w.done(); }
});

test('the head of the queue polls every 1.5 s however long nothing changes', async () => {
  const w = makeWorld({ budget: 4 });
  try {
    const hog = await w.acq({ box: 4, label: 'hog' });
    const seen = [];
    const h = await w.acq({ box: 2, label: 'head', delay: async (ms) => { seen.push(ms); w.t += ms; if (seen.length === 5) hog.release(); } });
    assert.deepEqual(seen, [1500, 1500, 1500, 1500, 1500]);
    h.release();
  } finally { w.done(); }
});
