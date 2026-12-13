// The resource queue ledger (scripts/ci-budget.mjs, acquireResources): atomic multi-resource
// grants, per-resource FIFO, exclusivity, reclaim of dead and stale holders, the rule clears
// (gone requester, max hold, idle) and their log, a cleared lease whose process is still alive,
// RAM admission and the bounded wait. Fake work only: every ledger is a fresh temp dir, the
// clock, cpu sampler, RAM and pid liveness are injected, and the one real child process is a
// sleeping node that the test itself ends. Spec: docs/resource-queue.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { existsSync, writeFileSync, readFileSync, utimesSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { resourceStatus, formatResourceStatus, isPidAlive, sweepLedger, budgetDir, acquire, releaseLease } from '../scripts/ci-budget.mjs';
import { writeProg } from '../scripts/lib/live-capacity.mjs';
import { makeWorld, baseRules, settle, GB, T0 } from './resource-queue-world.mjs';

const heldOf = (w, name) => resourceStatus({ ...w.opts }).resources.find((r) => r.name === name)?.held ?? 0;

// ---------------------------------------------------------------- atomic grant

test('a multi-resource request is granted in one lease, and a waiter holds nothing meanwhile', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'A' });
    let during = null;
    const b = await w.acq({
      box: 4, resources: { 'app-e2e': 1 }, label: 'B',
      delay: async (ms) => {
        w.t += ms;
        if (!during) during = { leases: w.leases().map((l) => l.label), box: heldOf(w, 'box'), tickets: w.tickets().length };
        a.release();
      },
    });
    assert.deepEqual(during, { leases: ['A'], box: 0, tickets: 1 }, 'while B waited it held no box units and no lease');
    const rec = w.leases().find((l) => l.label === 'B');
    assert.equal(rec.kind, 'run');
    assert.equal(rec.units, 4);
    assert.deepEqual(rec.resources, { 'app-e2e': 1 });
    assert.equal(w.tickets().length, 0, 'the ticket is gone once the lease exists');
    assert.equal(heldOf(w, 'box'), 4);
    b.release();
    assert.equal(w.leases().length, 0);
  } finally { w.done(); }
});

test('a full box blocks the whole request: the free named resource is not taken in part', async () => {
  const w = makeWorld({ budget: 4 });
  try {
    const hog = await w.acq({ box: 3, label: 'hog' });
    let seen = null;
    const b = await w.acq({
      box: 2, resources: { pool: 1 }, label: 'B',
      delay: async (ms) => {
        w.t += ms;
        if (!seen) seen = { pool: heldOf(w, 'pool'), box: heldOf(w, 'box') };
        hog.release();
      },
    });
    assert.deepEqual(seen, { pool: 0, box: 3 }, 'pool was free the whole time and still not taken');
    assert.equal(w.leases()[0].units, 2);
    assert.deepEqual(w.leases()[0].resources, { pool: 1 });
    b.release();
  } finally { w.done(); }
});

test('a request for more than exists is clamped (box to the budget, a resource to its capacity) with one warning each', async () => {
  const w = makeWorld({ budget: 4 });
  try {
    const l = await w.acq({ box: 9, resources: { pool: 3 } });
    assert.equal(l.units, 4);
    assert.deepEqual(w.leases()[0].resources, { pool: 2 });
    assert.equal(w.lines.filter((x) => /more than the whole budget/.test(x)).length, 1);
    assert.equal(w.lines.filter((x) => /more than its capacity/.test(x)).length, 1);
    l.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- FIFO

test('FIFO is per resource: a box waiter queues behind a box head, a named-only waiter behind a named head, unrelated ones pass', async () => {
  const w = makeWorld();
  try {
    const order = [];
    const watch = (name, p) => p.then((l) => { order.push(name); return l; });
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'A' });

    const pB = watch('B', w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'B' }));
    w.t += 1;
    const pC = watch('C', w.acq({ box: 2, label: 'C' })); // box is free and C cannot delay B (room for both): it backfills
    w.t += 1;
    const pD = watch('D', w.acq({ resources: { pool: 1 }, label: 'D' })); // shares nothing with B or C
    w.t += 1;
    const pE = watch('E', w.acq({ resources: { 'app-e2e': 1 }, label: 'E' })); // behind B on app-e2e
    await settle();
    assert.deepEqual([...order].sort(), ['C', 'D'], 'the unrelated request and the box backfill pass the blocked head');
    assert.equal(w.tickets().length, 2, 'B and E are queued');

    a.release();
    await settle();
    assert.deepEqual(order.slice(2), ['B'], 'B starts when app-e2e is free; E waits for B to let go of app-e2e');

    const b = await pB;
    b.release();
    await settle();
    assert.deepEqual(order.slice(2), ['B', 'E']);
    for (const p of [pB, pC, pD, pE]) (await p).release();
  } finally { w.done(); }
});

test('the tickets of one resource are served in arrival order', async () => {
  const w = makeWorld();
  try {
    const order = [];
    const a = await w.acq({ resources: { 'app-e2e': 1 } });
    const ps = [];
    for (const name of ['first', 'second', 'third']) {
      ps.push(w.acq({ resources: { 'app-e2e': 1 }, label: name }).then((l) => { order.push(name); l.release(); }));
      w.t += 1;
    }
    await settle();
    assert.deepEqual(order, []);
    a.release();
    await Promise.all(ps);
    assert.deepEqual(order, ['first', 'second', 'third']);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- exclusivity

test('a capacity-1 resource is never held twice, a capacity-2 resource twice but not three times', async () => {
  const w = makeWorld();
  try {
    const peak = { one: 0, two: 0 };
    const seen = () => { peak.one = Math.max(peak.one, heldOf(w, 'app-e2e')); peak.two = Math.max(peak.two, heldOf(w, 'pool')); };
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'a' });
    const p = w.acq({ resources: { 'app-e2e': 1 }, label: 'b', delay: async (ms) => { w.t += ms; seen(); if (w.polls++ >= 2) a.release(); } });
    const b = await p;
    seen();
    assert.equal(peak.one, 1);
    b.release();

    const p1 = await w.acq({ resources: { pool: 1 } });
    const p2 = await w.acq({ resources: { pool: 1 } });
    seen();
    assert.equal(peak.two, 2, 'two holders fit capacity 2');
    const third = await w.acq({
      resources: { pool: 1 }, label: 'third',
      delay: async (ms) => { w.t += ms; seen(); p1.release(); },
    });
    seen();
    assert.equal(peak.two, 2, 'the third waited for a release');
    for (const l of [p2, third]) l.release();
  } finally { w.done(); }
});

test('box units are exclusive up to the budget; alone on the box a request always progresses', async () => {
  const w = makeWorld({ budget: 4, cores: 4 }); // cores = budget: no headroom, so the outside load is charged and only the lone-run floor admits 'alone'
  try {
    w.busy = 4; // outside load fills the machine, but nothing of ours is held
    const alone = await w.acq({ box: 4, label: 'alone' });
    assert.equal(w.polls, 0, 'granted without waiting');
    w.busy = 0;
    const p = w.acq({ box: 3, label: 'second', delay: async (ms) => { w.t += ms; alone.release(); } });
    const second = await p;
    assert.ok(w.polls === 0, 'second used its own delay');
    assert.equal(second.units, 3);
    second.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- reclaim

test('a lease whose pid is dead is reclaimed at once, and the clear is logged', async () => {
  const w = makeWorld();
  try {
    await w.acq({ pid: 4242, resources: { 'app-e2e': 1 }, label: 'doomed', project: 'proj-x' });
    w.dead.add(4242);
    const b = await w.acq({ resources: { 'app-e2e': 1 }, label: 'B' });
    assert.equal(w.polls, 0, 'no wait: the dead holder was swept first');
    assert.ok(w.lines.some((l) => /cleared a stale lease \(process is gone\).*pid 4242/.test(l)));
    const [c] = w.clears();
    assert.equal(c.rule, 'pid-dead');
    assert.equal(c.type, 'lease');
    assert.equal(c.pid, 4242);
    assert.equal(c.label, 'doomed');
    assert.equal(c.project, 'proj-x');
    assert.deepEqual(c.resources, { 'app-e2e': 1 });
    b.release();
  } finally { w.done(); }
});

test('a lease with a stale heartbeat is reclaimed; a beat keeps it alive', async () => {
  const w = makeWorld({ staleMs: 90_000 });
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'A' });
    w.t += 60_000;
    a.beat();
    w.t += 60_000; // 120 s after the start, 60 s after the beat
    let released = false;
    const b = await w.acq({
      resources: { 'app-e2e': 1 }, label: 'B',
      delay: async (ms) => { w.t += ms; if (!released) { released = true; a.release(); } },
    });
    assert.equal(w.clears().length, 0, 'a beaten lease was not stale');
    b.release();

    const c = await w.acq({ resources: { 'app-e2e': 1 }, label: 'C' });
    w.t += 91_000; // no beat for 91 s, the pid is alive
    const d = await w.acq({ resources: { 'app-e2e': 1 }, label: 'D' });
    assert.equal(w.clears().length, 1);
    assert.equal(w.clears()[0].rule, 'heartbeat-stale');
    assert.equal(w.clears()[0].label, 'C');
    assert.ok(w.lines.some((l) => /heartbeat is stale/.test(l)));
    d.release();
    c.release();
  } finally { w.done(); }
});

test('gone-requester: a queued ticket whose pid is dead is cleared, and a ticket with a stale heartbeat too', async () => {
  const w = makeWorld({ staleMs: 90_000 });
  try {
    const ticket = (id, pid, at, label) => writeFileSync(join(w.dir, `ticket-${id}.json`), JSON.stringify({
      id, pid, createdAt: at, heartbeatAt: at, kind: 'run', boxUnits: 0, resources: { 'app-e2e': 1 }, ramMb: 0, label, desired: 1,
    }));
    ticket('aaaaaa' + 'aaaaaa', 5151, w.t - 1000, 'ghost');
    w.dead.add(5151);
    ticket('bbbbbb' + 'bbbbbb', process.pid, w.t - 200_000, 'frozen');
    const b = await w.acq({ resources: { 'app-e2e': 1 }, label: 'B' });
    assert.equal(w.polls, 0, 'neither ghost ticket held B back');
    const rules = Object.fromEntries(w.clears().map((c) => [c.label, c.rule]));
    assert.deepEqual(rules, { ghost: 'requester-gone', frozen: 'ticket-heartbeat-stale' });
    assert.ok(w.clears().every((c) => c.type === 'ticket'));
    b.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- rule clears: max-hold and idle

const EV = { n: 14, size: 7, shells: 2, links: 3, cpuMs: 12, dtMs: 30_000, pct: 0.04, kids: 0, ports: [], why: null };

test('max-hold on an exclusive resource: a live holder is flagged OVER TIME and kept, active or measured idle; a dead holder is reclaimed', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000, idleMs: 30_000 }, monitored: true, label: 'A' });
    w.t += 59_000;
    a.recordActivity(w.t, w.t); // the tree is working
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'under the limit');
    w.t += 2_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'over the limit but active: kept');
    const holderOf = () => resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0];
    assert.deepEqual(holderOf().overTime, { heldMs: 61_000, maxHoldMs: 60_000, activity: 'active' });
    assert.equal(w.clears().length, 0);
    w.t += 40_000;
    a.recordActivity(w.t, T0 + 59_000, EV); // sampled now, quiet for 42 s (over idleMs)
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'measured idle but alive: flagged, not released');
    const flagged = holderOf().overTime;
    assert.equal(flagged.activity, 'idle');
    assert.equal(flagged.heldMs, 101_000);
    assert.equal(flagged.sampleAgeMs, 0);
    assert.deepEqual(flagged.sample, EV, 'the last sample rides on the flag');
    assert.equal(w.clears().length, 0);
    assert.equal(w.leases().length, 1, 'the lease file is still there');
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.cleared`)), false, 'no tombstone');
    a.beat();
    assert.equal(w.leases().length, 1);
    // The holder dies: the dead-pid rule reclaims it as before.
    w.dead.add(w.leases()[0].pid);
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    assert.equal(w.clears()[0].rule, 'pid-dead');
    a.release();
  } finally { w.done(); }
});

test('max-hold falls back to the resource limit; a live holder with or without a probe, exclusive or box-only, is flagged and kept; a disabled rule flags nothing', async () => {
  const w = makeWorld();
  try {
    w.opts.rules.resources['app-e2e'].maxHoldMs = 30_000;
    const e = await w.acq({ resources: { 'app-e2e': 1 }, label: 'E' });
    w.t += 31_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'no probe on an exclusive holder: unknown means keep');
    const held = resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0];
    assert.equal(held.overTime.activity, 'unknown');
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /OVER TIME \(.* limit, unknown: kept, not released\)/);
    e.release();

    w.opts.rules.resources.box.maxHoldMs = 30_000;
    const a = await w.acq({ box: 1, label: 'A' });
    w.t += 31_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'a live box-only holder is flagged, never released');
    assert.equal(w.clears().length, 0);
    const boxHolder = resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'box').holders.find((h) => h.label === 'A');
    assert.equal(boxHolder.overTime.maxHoldMs, 30_000);
    assert.match(formatResourceStatus(resourceStatus({ ...w.opts })), /\[A\].*OVER TIME/);
    // Dead: reclaimed by pid-dead at once.
    w.dead.add(w.leases().find((l) => l.label === 'A').pid);
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    assert.equal(w.clears()[0].rule, 'pid-dead');
    a.release();
    w.dead.clear();

    w.opts.rules.rules.find((r) => r.id === 'max-hold').enabled = false;
    const b = await w.acq({ resources: { 'app-e2e': 1 }, label: 'B' });
    w.t += 3_600_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0);
    assert.equal(resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0].overTime, null);
    b.release();
  } finally { w.done(); }
});

test('max-hold flags a live holder whatever the resource capacity (CI_BUDGET_RESOURCES): none is released', async () => {
  for (const envCap of ['app-e2e=2', 'app-e2e=1', undefined]) {
    const w = makeWorld();
    try {
      if (envCap) w.opts.env.CI_BUDGET_RESOURCES = envCap;
      const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000, idleMs: 30_000 }, monitored: true, label: 'A' });
      w.t += 61_000;
      a.recordActivity(w.t, w.t); // the tree is working
      assert.equal(sweepLedger({ ...w.opts }).length, 0, 'env ' + envCap);
      assert.equal(w.clears().length, 0);
      assert.equal(resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0].overTime.activity, 'active');
      a.release();
    } finally { w.done(); }
  }
});

test('max-hold does not apply to a full or targeted ci-local lease', async () => {
  const w = makeWorld();
  try {
    w.opts.rules.resources.box.maxHoldMs = 1000;
    const { acquire } = await import('../scripts/ci-budget.mjs');
    const full = acquire({ ...w.opts, kind: 'full', desired: 2 });
    w.t += 3_600_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0);
    assert.equal(w.clears().length, 0);
    full.release();
  } finally { w.done(); }
});

test('idle never releases a live holder: a quiet sampler flags it IDLE? with the sample evidence; a dead holder is still reclaimed', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({
      resources: { 'app-e2e': 1 }, limits: { idleMs: 300_000, minHoldMs: 600_000 }, monitored: true, label: 'A',
    });
    w.t += 660_000; // 11 min
    a.recordActivity(w.t, T0, EV); // sampled now, last working at the start: the sampler reads a quiet tree
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'alive: flagged, not cleared');
    assert.equal(w.clears().length, 0);
    assert.equal(w.leases().length, 1);
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.cleared`)), false, 'no tombstone');
    const st = resourceStatus({ ...w.opts });
    const h = st.resources.find((r) => r.name === 'app-e2e').holders[0];
    assert.equal(h.overTime, null);
    assert.deepEqual(h.idleFlag, { idleMs: 660_000, idleLimitMs: 300_000, sampleAgeMs: 0, sample: EV });
    assert.match(formatResourceStatus(st), /\[A\].*IDLE\? \(quiet 11m.* holder alive: kept, not released\)/);
    // The same flag from a sidecar written without a sample record (older wrapper): no sample, still flagged.
    a.recordActivity(w.t, T0);
    assert.equal(sweepLedger({ ...w.opts }).length, 0);
    assert.equal(resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0].idleFlag.sample, null);
    // Only the holder's death ends it.
    w.dead.add(w.leases()[0].pid);
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    assert.equal(w.clears()[0].rule, 'pid-dead');
    a.release();
  } finally { w.done(); }
});

test('idle never clears on weak evidence: a stale probe, recent activity, too young, or an unmonitored lease', async () => {
  const w = makeWorld();
  try {
    const limits = { idleMs: 300_000, minHoldMs: 600_000 };
    // 1. nobody sampled for 11 min (the sidecar still holds the start): "unknown", never "idle"
    const unknown = await w.acq({ resources: { 'app-e2e': 1 }, limits, monitored: true });
    w.t += 660_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'stale probe');
    // 2. sampled just now and active a second ago
    unknown.recordActivity(w.t, w.t - 1000);
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'recent activity');
    unknown.release();

    // 3. idle for 6 min but only held 6 min (under minHoldMs 10 min)
    const young = await w.acq({ resources: { 'app-e2e': 1 }, limits, monitored: true });
    w.t += 360_000;
    young.recordActivity(w.t, T0);
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'under minHoldMs');
    young.release();

    // 4. no monitoring: no sidecar, no idle verdict however long it sits
    const plain = await w.acq({ resources: { 'app-e2e': 1 }, limits });
    w.t += 7_200_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'unmonitored');
    plain.release();
    assert.equal(w.clears().length, 0);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- live-holder ceiling, stale heartbeat of a live pid, manual release

const CEIL = 4 * 3600_000;

test('live-holder ceiling: a flagged live holder is kept up to 4 h from the grant, then released with a loud clear that names the flag', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000, idleMs: 30_000 }, monitored: true, label: 'A', pid: 811 });
    w.t += CEIL - 1000; // 3 h 59 min 59 s
    a.recordActivity(w.t, w.t); // working, over the 60 s limit: flagged OVER TIME
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'under the ceiling: flagged and kept');
    assert.ok(resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0].overTime);
    w.t += 2000; // past 4 h
    a.recordActivity(w.t, w.t);
    const cleared = sweepLedger({ ...w.opts });
    assert.equal(cleared.length, 1);
    const c = w.clears()[0];
    assert.equal(c.rule, 'live-holder-ceiling');
    assert.equal(c.pid, 811);
    assert.equal(c.evidence.flaggedBy, 'max-hold');
    assert.equal(c.evidence.ceilingMs, CEIL);
    assert.equal(c.evidence.heldMs, CEIL + 1000);
    assert.equal(c.evidence.maxHoldMs, 60_000, 'the original flag evidence rides on the record');
    assert.ok(w.lines.some((l) => /RELEASED the lease of LIVE pid 811/.test(l) && /NOT touched/.test(l)), 'a loud line');
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.cleared`)), true, 'tombstone: the wrapper heartbeat does not put it back');
    assert.equal(w.leases().length, 0);
    a.release();
  } finally { w.done(); }
});

test('live-holder ceiling: idle-flagged holders too; configurable in the rules; null or 0 or disabled keeps the flag for ever', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { idleMs: 300_000, minHoldMs: 0 }, monitored: true, label: 'A' });
    w.t += 600_000;
    a.recordActivity(w.t, T0, EV);
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'IDLE? flagged and kept');
    w.opts.rules.rules.push({ id: 'live-holder-ceiling', enabled: true, ceilingMs: 500_000 });
    a.recordActivity(w.t, T0, EV);
    assert.equal(sweepLedger({ ...w.opts }).length, 1, 'a 500 s ceiling releases it at 600 s');
    assert.equal(w.clears()[0].rule, 'live-holder-ceiling');
    assert.equal(w.clears()[0].evidence.flaggedBy, 'idle');
    a.release();
    for (const off of [{ ceilingMs: null }, { ceilingMs: 0 }, { enabled: false }]) {
      const w2 = makeWorld();
      try {
        w2.opts.rules.rules.push({ id: 'live-holder-ceiling', enabled: true, ceilingMs: 120_000, ...off });
        const b = await w2.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000 }, label: 'B' });
        w2.t += 10 * 3600_000;
        assert.equal(sweepLedger({ ...w2.opts }).length, 0, JSON.stringify(off));
        assert.ok(w2.leases().length === 1);
        b.release();
      } finally { w2.done(); }
    }
  } finally { w.done(); }
});

test('a holder over time and quiet carries both flags; every flag names the release command', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000, idleMs: 30_000, minHoldMs: 0 }, monitored: true, label: 'A' });
    w.t += 120_000;
    a.recordActivity(w.t, T0, EV); // sampled now, quiet since the start
    assert.equal(sweepLedger({ ...w.opts }).length, 0);
    const st = resourceStatus({ ...w.opts });
    const h = st.resources.find((r) => r.name === 'app-e2e').holders[0];
    assert.equal(h.overTime.activity, 'idle');
    assert.ok(h.idleFlag, 'idleFlag is set beside overTime');
    assert.match(h.releaseCommand, new RegExp(`resource-queue\\.mjs" release ${a.id}$`));
    assert.equal(h.ceilingMs, CEIL);
    const text = formatResourceStatus(st);
    assert.match(text, /OVER TIME .*IDLE\? /);
    assert.match(text, new RegExp(`released by the sweep at 4h.*release by hand: node ".*resource-queue\\.mjs" release ${a.id}`));
    a.release();
  } finally { w.done(); }
});

test('stale heartbeat, pid verified live (started no later than the grant): flagged HEARTBEAT STALE and kept; a reused pid or an unknown start is released; the 4 h ceiling applies', async () => {
  const w = makeWorld({ staleMs: 90_000 });
  try {
    w.starts[821] = T0 - 60_000; // the holder's process started before the grant
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'A', pid: 821 });
    w.t += 120_000; // no beat for 120 s
    // status never spawns and never writes: nothing verified yet, so it reads as stale
    assert.equal(resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0].stale, 'heartbeat is stale');
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.live`)), false);
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'verified live: kept');
    assert.equal(w.clears().length, 0);
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.live`)), true, 'the verification is cached beside the lease');
    const st = resourceStatus({ ...w.opts });
    const h = st.resources.find((r) => r.name === 'app-e2e').holders[0];
    assert.equal(h.stale, null);
    assert.equal(h.hbStale.staleMs, 90_000);
    assert.ok(h.hbStale.heartbeatAgeMs >= 120_000);
    assert.match(formatResourceStatus(st), /HEARTBEAT STALE \(no beat for 2m.*pid verified alive: kept, not released\).*release by hand: node ".*" release /);
    // it still holds the resource: a second request waits
    let polled = 0;
    const b = w.acq({ resources: { 'app-e2e': 1 }, label: 'B', delay: async (ms) => { w.t += ms; polled += 1; if (polled === 3) w.dead.add(821); } });
    const got = await b;
    assert.ok(polled >= 3, 'B waited behind the flagged holder');
    assert.equal(w.clears().find((c) => c.label === 'A').rule, 'pid-dead', 'a dead holder is still cleared at once');
    got.release();
    a.release();

    // past the ceiling
    const c = await w.acq({ resources: { 'app-e2e': 1 }, label: 'C', pid: 822 });
    w.starts[822] = w.t - 60_000;
    w.t += CEIL - 1000;
    assert.equal(sweepLedger({ ...w.opts }).length, 0, 'stale but verified live, under the ceiling');
    w.t += 2000;
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    const cc = w.clears().find((x) => x.label === 'C');
    assert.equal(cc.rule, 'live-holder-ceiling');
    assert.equal(cc.evidence.flaggedBy, 'heartbeat-stale');
    assert.equal(existsSync(join(w.dir, `lease-${c.id}.live`)), false, 'the cache file goes with the lease');
    c.release();

    // a reused pid (its process started after the grant) is not the holder: released as stale
    const d = await w.acq({ resources: { 'app-e2e': 1 }, label: 'D', pid: 823 });
    w.starts[823] = w.t + 30_000;
    w.t += 120_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    assert.equal(w.clears().find((x) => x.label === 'D').rule, 'heartbeat-stale');
    d.release();
    // an unknown start time: also released, as before
    const e = await w.acq({ resources: { 'app-e2e': 1 }, label: 'E', pid: 824 });
    w.t += 120_000;
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    assert.equal(w.clears().find((x) => x.label === 'E').rule, 'heartbeat-stale');
    e.release();
  } finally { w.done(); }
});

test('release by hand: by id or unique prefix, logged as a clear by "manual", the tombstone stops the wrapper, the process is not touched', async () => {
  const { releaseLease } = await import('../scripts/ci-budget.mjs');
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'A', project: 'proj-a', pid: 831 });
    const b = await w.acq({ resources: { pool: 1 }, label: 'B', pid: 832 });
    assert.equal(releaseLease({ ...w.opts, id: 'zz' }).ok, false);
    assert.match(releaseLease({ ...w.opts, id: 'beef01' }).error, /no lease with id/);
    const r = releaseLease({ ...w.opts, id: a.id.slice(0, 6) });
    assert.equal(r.ok, true);
    assert.equal(r.released.id, a.id);
    assert.equal(r.released.wasAlive, true);
    const c = w.clears()[0];
    assert.equal(c.rule, 'manual');
    assert.equal(c.evidence.by, 'manual');
    assert.equal(c.label, 'A');
    assert.equal(c.pid, 831);
    assert.deepEqual(c.resources, { 'app-e2e': 1 });
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.cleared`)), true);
    assert.deepEqual(w.leases().map((l) => l.label), ['B'], 'only A went');
    assert.equal(resourceStatus({ ...w.opts }).resources.find((x) => x.name === 'app-e2e').held, 0);
    assert.equal(releaseLease({ ...w.opts, id: a.id }).ok, false, 'already gone');
    b.release(); a.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- cleared but alive

test('a cleared lease whose process is alive is never signalled or killed, and its CPU still counts as outside load', async () => {
  const w = makeWorld({ budget: 8, cores: 8, isAlive: isPidAlive, staleMs: 60_000 }); // cores = budget: no headroom, all outside load counts
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const realKill = process.kill;
  const signals = [];
  let exited = false;
  child.on('exit', () => { exited = true; });
  try {
    await new Promise((r) => { child.once('spawn', r); });
    const other = await w.acq({ box: 1, label: 'other' });
    const runaway = await w.acq({ box: 4, pid: child.pid, label: 'runaway' }); // its heartbeat goes stale: the clear that can still leave a live process
    w.busy = 5; // the runaway's 4 cores plus the other's one: nothing is idle
    process.kill = (pid, sig) => { signals.push(sig); return realKill.call(process, pid, sig); };

    w.t += 61_000;
    other.beat();
    const cleared = sweepLedger({ ...w.opts });
    assert.equal(cleared.length, 1);
    assert.equal(w.clears()[0].rule, 'heartbeat-stale');
    assert.equal(w.clears()[0].pid, child.pid);

    assert.deepEqual(signals.filter((s) => s !== 0 && s !== undefined), [], 'only liveness probes (signal 0), never a real signal');
    assert.equal(isPidAlive(child.pid), true);
    assert.equal(exited, false, 'the process runs on');

    // The lease is gone, so its four cores are not "held" any more: they read as outside load.
    const st = resourceStatus({ ...w.opts, sample: true });
    assert.equal(st.machine.busyCores, 5);
    assert.equal(st.machine.externalCores, 4, 'busy 5 minus held 1');
    assert.equal(st.resources[0].held, 1);

    let line = '';
    const d = await w.acq({
      box: 4, label: 'D',
      delay: async (ms) => {
        w.t += ms;
        line = w.lines.find((l) => /outside load ~4/.test(l)) ?? line;
        w.busy = 1; // the runaway finally stops
      },
    });
    assert.match(line, /box:4 wanted, 3 available of 8 \(1 held, outside load ~4 cores; 4 count against the budget after 0 cores of headroom\)/, 'D waited on the cleared process load');
    assert.ok(d.units === 4);
    d.release();
    other.release();
    runaway.release();
  } finally {
    process.kill = realKill;
    child.kill();
    w.done();
  }
});

// ---------------------------------------------------------------- outside load past the budget's headroom

// The box budget is already a share of the cores (the rest is headroom for outside work), so only outside
// load beyond that headroom is charged against it. 0.31.51 charged all of it: on a 32-core desktop with 9-17
// busy outside cores, a 12-slot head job never fitted behind a 1-slot holder and the whole queue waited out
// the 30-minute bound.

async function admitWithOutside(w, outside, box, held = 1) {
  const other = await w.acq({ box: held, label: 'holder' });
  w.busy = held + outside; // our held units plus the outside load
  let polled = 0;
  const lease = await w.acq({
    box, label: 'head',
    delay: async (ms) => { polled += 1; w.t += ms; w.busy = 0; other.release(); }, // the wait ends: the holder and the load go
  });
  const result = { immediately: polled === 0 && !lease.off, polled, lines: w.lines.slice() };
  lease.release(); other.release();
  return result;
}

test('box admission: the stall case (32 cores, budget 16, 1 held, outside load 9-17) admits the 12-slot head job at once', async () => {
  for (const outside of [9, 12, 16, 17]) {
    const w = makeWorld({ budget: 16, cores: 32 });
    try {
      const r = await admitWithOutside(w, outside, 12);
      assert.equal(r.immediately, true, `outside load ${outside}: admitted without waiting`);
    } finally { w.done(); }
  }
});

test('box admission: outside load beyond the headroom still holds a job back, with the reason in the wait line', async () => {
  const w = makeWorld({ budget: 16, cores: 32 });
  try {
    // 20 outside cores: 4 past the 16 of headroom, so 16 - 1 - 4 = 11 available < 12 wanted
    const r = await admitWithOutside(w, 20, 12);
    assert.equal(r.immediately, false);
    assert.ok(r.polled >= 1);
    assert.match(r.lines.join('\n'), /box:12 wanted, 11 available of 16 \(1 held, outside load ~20 cores; 4 count against the budget after 16 cores of headroom\)/);
  } finally { w.done(); }
  const w2 = makeWorld({ budget: 16, cores: 32 });
  try {
    assert.equal((await admitWithOutside(w2, 19, 11)).immediately, true, 'exactly at the limit: 16 - 1 - 3 = 12 >= 11');
  } finally { w2.done(); }
});

test('box admission: the budget is never exceeded, whatever the headroom', async () => {
  const w = makeWorld({ budget: 16, cores: 32 });
  try {
    // no outside load at all, but 5 held + 12 wanted > 16: held back
    const r = await admitWithOutside(w, 0, 12, 5);
    assert.equal(r.immediately, false);
  } finally { w.done(); }
});

// live: false: this is the budget-headroom arithmetic; the live free-CPU test is covered in resource-queue-live.test.mjs.
test('box admission, small host: 4 cores with budget 2 has 2 cores of headroom; budget >= cores has none', async () => {
  const small = makeWorld({ budget: 2, cores: 4, live: false });
  try {
    assert.equal((await admitWithOutside(small, 2, 1)).immediately, true, 'outside 2 is within the 2 cores of headroom');
  } finally { small.done(); }
  const small2 = makeWorld({ budget: 2, cores: 4, live: false });
  try {
    assert.equal((await admitWithOutside(small2, 3, 1)).immediately, false, 'outside 3: 1 counts, 2 - 1 - 1 = 0 available');
  } finally { small2.done(); }
  for (const cores of [2, 1]) { // budget at or above the cores: no headroom, never a negative one
    const w = makeWorld({ budget: 2, cores, live: false });
    try {
      assert.equal((await admitWithOutside(w, 1, 1)).immediately, false, `${cores} cores: every outside core counts`);
    } finally { w.done(); }
  }
});

// ---------------------------------------------------------------- RAM admission

test('RAM admission: free RAM minus the reserve minus leases still ramping must cover the request', async () => {
  const w = makeWorld({ totalmem: () => 64 * GB });
  try {
    w.free = 24 * GB; // 24576 MB; reserve 1000 -> 23576
    const a = await w.acq({ box: 1, ramMb: 4000, label: 'A' });
    let firstWait = '';
    const b = await w.acq({
      box: 1, ramMb: 23_000, label: 'B', // 23576 - 4000 ramping = 19576 < 23000
      delay: async (ms) => {
        w.t += ms;
        if (!firstWait) { firstWait = w.lines.find((l) => /RAM/.test(l)) ?? ''; w.t += 61_000; } // A is past its ramp
      },
    });
    assert.match(firstWait, /RAM 23000 MB needed, 19576 MB free after a 1000 MB reserve and 4000 MB still ramping up/);
    assert.equal(b.units, 1, 'granted once A finished ramping (23576 >= 23000)');
    a.release();
    b.release();
  } finally { w.done(); }
});

test('RAM admission: low free RAM holds a request back, a freeing machine lets it in; alone and no-ram requests skip the check', async () => {
  const w = makeWorld();
  try {
    w.free = 1 * GB;
    const alone = await w.acq({ box: 1, ramMb: 50_000, label: 'alone' });
    assert.equal(w.polls, 0, 'nothing else is held: always progress');
    const noRam = await w.acq({ box: 1, label: 'no ram request' });
    assert.equal(w.polls, 0, 'ramMb 0 is not checked');
    noRam.release();

    w.t += 61_000; // alone is past its ramp
    let blocked = 0;
    const b = await w.acq({
      box: 1, ramMb: 8000, label: 'B',
      delay: async (ms) => { w.t += ms; blocked += 1; if (blocked === 3) w.free = 20 * GB; },
    });
    assert.equal(blocked, 3, 'three polls under the reserve, then in');
    b.release();
    alone.release();
  } finally { w.done(); }
});

test('RAM reserve: the shipped default is max(2 GB, 12.5% of total RAM) and a user value overrides it', async () => {
  const { loadRules } = await import('../scripts/lib/resource-rules.mjs');
  const { ramReserveMb } = await import('../scripts/lib/resource-rules.mjs');
  const shipped = loadRules({ AC_RESOURCE_RULES: join(process.cwd(), 'no-such-rules.json'), CLAUDE_CONFIG_DIR: join(process.cwd(), 'no-such-dir') });
  const at = (gb) => ramReserveMb(shipped, gb * 1024);
  assert.equal(at(64), 8192, '64 GB machine: 8 GB');
  assert.equal(at(32), 4096);
  assert.equal(at(16), 2048, '12.5% of 16 GB is exactly the 2 GB floor');
  assert.equal(at(8), 2048, 'small machine: the floor');
  assert.equal(at(128), 16384);
  assert.equal(ramReserveMb({ ram: { reserveMb: 3000 } }, 64 * 1024), 3000, 'an explicit number wins');
  assert.equal(ramReserveMb({ ram: { reserveMb: 0 } }, 64 * 1024), 0, 'zero turns the reserve off');
  assert.equal(ramReserveMb({}, 64 * 1024), 8192, 'no rules at all: the same default');
});

// ---------------------------------------------------------------- bounded wait, fail open

test('the wait is bounded: past maxWait a shared (capacity > 1) resource goes over capacity, logged as an over-capacity grant', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { pool: 2 }, label: 'A' });
    const b = await w.acq({ resources: { pool: 1 }, label: 'B', maxWaitMs: 5000 });
    assert.equal(heldOf(w, 'pool'), 3, 'over capacity, logged');
    assert.equal(w.lines.filter((l) => /OVER-CAPACITY grant.*pool 2\+1\/2/.test(l)).length, 1);
    assert.equal(w.tickets().length, 0);
    a.release();
    b.release();
  } finally { w.done(); }
});

test('an exclusive lane (app-e2e, capacity 1) is never granted over capacity, not even after the wait bound', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'A', pid: 9001 });
    let b = null;
    const pb = w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'B', pid: 9002, maxWaitMs: 5000 }).then((l) => { b = l; });
    await settle(40);
    w.t += 60_000;
    await settle(40);
    assert.equal(b, null, 'still queued past the bound');
    assert.equal(heldOf(w, 'app-e2e'), 1);
    assert.equal(w.lines.filter((l) => /waiting past the 5 s bound for exclusive app-e2e/.test(l)).length >= 1, true, 'said');
    assert.ok(!w.lines.some((l) => /OVER-CAPACITY/.test(l)));
    a.release();
    await settle(40);
    await pb;
    assert.ok(b && !b.off);
    assert.equal(heldOf(w, 'app-e2e'), 1);
    b.release();
  } finally { w.done(); }
});

// ---------------------------------------------------------------- two ledgers (MSIX split)

test('a live lease in an older ledger (foreignDirs) counts toward capacity; a dead one does not; it is never written', async () => {
  const w = makeWorld();
  const old = makeWorld();
  try {
    const legacyLease = await old.acq({ resources: { 'app-e2e': 1 }, box: 4, label: 'legacy holder', pid: 7001 });
    const before = old.files(/./).sort().map((n) => [n, readFileSync(join(old.dir, n), 'utf8')]);
    let got = null;
    const p = w.acq({ resources: { 'app-e2e': 1 }, label: 'new', pid: 7002, foreignDirs: [old.dir] }).then((l) => { got = l; });
    await settle(40);
    assert.equal(got, null, 'blocked by the lease only the old ledger knows');
    assert.ok(w.lines.some((l) => /app-e2e 1\/1 held by pid 7001/.test(l)));
    assert.equal(resourceStatus({ ...w.opts, foreignDirs: [old.dir] }).resources.find((r) => r.name === 'app-e2e').held, 1);
    w.dead.add(7001);
    await settle(40);
    await p;
    assert.ok(got && !got.off, 'a dead pid in the old ledger stops counting');
    assert.deepEqual(old.files(/./).sort().map((n) => [n, readFileSync(join(old.dir, n), 'utf8')]), before, 'the old ledger is untouched');
    got.release();
    legacyLease.release();
  } finally { w.done(); old.done(); }
});

test('the default ledger is outside AppData on Windows, CI_BUDGET_DIR still wins', () => {
  assert.equal(budgetDir({ CI_BUDGET_DIR: 'X:/o' }), 'X:/o');
  if (process.platform === 'win32') {
    const d = budgetDir({ LOCALAPPDATA: 'C:/u/AppData/Local', CLAUDE_CONFIG_DIR: 'C:/u/.claude' });
    assert.doesNotMatch(d, /AppData/i);
    assert.match(d.replace(/\\/g, '/'), /^C:\/u\/\.claude\/agent-companion\/ci-budget$/);
  }
});

// ---------------------------------------------------------------- admit lock

test('the admit lock of a live holder is not stolen after 15 s; one of a dead process is taken over at once', async () => {
  const w = makeWorld();
  try {
    const lock = join(w.dir, 'admit.lock');
    writeFileSync(lock, JSON.stringify({ pid: 4242, at: w.t - 15_000, token: 'held' }));
    const start = w.t;
    const l = await w.acq({
      resources: { pool: 1 }, label: 'blocked', pid: 7100,
      sleep: (ms) => { w.t += ms; if (w.t - start > 30_000) throw new Error('gave up waiting on a live lock'); },
    });
    assert.equal(l.off, true, 'failed open (stopped by the test) instead of stealing the live lock');
    assert.equal(JSON.parse(readFileSync(lock, 'utf8')).token, 'held', "the live holder's lock file is untouched");
    w.dead.add(4242);
    const ok = await w.acq({ resources: { pool: 1 }, label: 'after death', pid: 7101 });
    assert.ok(!ok.off);
    ok.release();
  } finally { w.done(); }
});

test('an unusable ledger directory fails open with a no-op lease; off:true touches nothing', async () => {
  const w = makeWorld();
  try {
    const file = join(w.dir, 'a-file');
    writeFileSync(file, 'x');
    const l = await w.acq({ dir: join(file, 'sub'), box: 2, resources: { 'app-e2e': 1 } });
    assert.equal(l.off, true);
    assert.ok(w.lines.some((x) => /unusable/.test(x)));
    l.release();

    const off = await w.acq({ off: true, box: 2, resources: { 'app-e2e': 1 } });
    assert.equal(off.off, true);
    assert.equal(w.files(/^(lease|ticket)-/).length, 0);
  } finally { w.done(); }
});

test('lease heartbeat: the sidecar file is rewritten by a beat and the lease record carries the run fields', async () => {
  const w = makeWorld();
  try {
    const l = await w.acq({ box: 2, resources: { pool: 1 }, ramMb: 1500, label: 'fields', project: 'p1', session: 's1', limits: { maxHoldMs: 5000 }, monitored: true });
    const rec = w.leases()[0];
    for (const [k, v] of Object.entries({ kind: 'run', units: 2, heavy: 0, ramMb: 1500, label: 'fields', project: 'p1', session: 's1', monitored: true })) {
      assert.deepEqual(rec[k], v, k);
    }
    assert.deepEqual(rec.resources, { pool: 1 });
    assert.deepEqual(rec.limits, { maxHoldMs: 5000 });
    w.t += 5000;
    l.beat();
    assert.equal(Number(readFileSync(join(w.dir, `lease-${l.id}.hb`), 'utf8')), w.t);
    assert.ok(existsSync(join(w.dir, `lease-${l.id}.act`)), 'monitored leases get an activity sidecar');
    l.release();
    assert.equal(w.files(/^lease-/).length, 0, 'release removes the record and every sidecar');
  } finally { w.done(); }
});

// ---------------------------------------------------------------- leg 2: backfill, sweep on status, tombstone

import * as fs0 from 'node:fs';
import { readdirSync as lsDir, writeFileSync as putFile } from 'node:fs';
import { join as joinPath } from 'node:path';
import { BACKFILL_MAX_PASSES } from '../scripts/ci-budget.mjs';

const headTicket = (w) => lsDir(w.dir).find((n) => /^ticket-[0-9a-f]+\.json$/.test(n)).replace(/^ticket-|\.json$/g, '');

test('backfill: a small box ticket goes first when the blocked head still fits afterwards; not when it would delay it', async () => {
  const w = makeWorld({ budget: 10 });
  try {
    const a = await w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'A' });
    const pB = w.acq({ box: 4, resources: { 'app-e2e': 1 }, label: 'B' }); // blocked on app-e2e
    w.t += 1;
    const c = await w.acq({ box: 3, label: 'C' }); // 10 - 2 - 3 = 5 >= 4: cannot delay B
    assert.equal(c.units, 3, 'C backfilled');
    c.release();
    const pD = w.acq({ box: 7, label: 'D' }); // fits now (8 free), but A gives back its box 2 with the slot: 10 - 7 = 3 < 4, would delay B
    await settle();
    assert.equal(w.tickets().length, 2, 'D waits behind B');
    a.release();
    const b = await pB; b.release();
    (await pD).release();
  } finally { w.done(); }
});

test('backfill: an exclusive lane stays strict FIFO, and a box job that cannot delay a head at the pass bound still goes ahead', async () => {
  const w = makeWorld({ budget: 10 });
  try {
    const order = [];
    const a = await w.acq({ box: 1, resources: { 'app-e2e': 1 }, label: 'A' });
    const pB = w.acq({ box: 1, resources: { 'app-e2e': 1 }, label: 'B' }).then((l) => { order.push('B'); return l; });
    w.t += 1;
    const pC = w.acq({ box: 1, resources: { 'app-e2e': 1 }, label: 'C' }).then((l) => { order.push('C'); return l; });
    await settle();
    a.release();
    await settle();
    assert.deepEqual(order, ['B'], 'C waits for B on the exclusive lane');
    (await pB).release(); (await pC).release();
    const a2 = await w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'A2' });
    const pH = w.acq({ box: 2, resources: { 'app-e2e': 1 }, label: 'H' });
    await settle();
    const headId = headTicket(w);
    putFile(joinPath(w.dir, `ticket-${headId}.passed`), String(BACKFILL_MAX_PASSES));
    w.t += 1;
    const pS = w.acq({ box: 1, label: 'S' });
    await settle();
    // S cannot delay H (a2 gives back its box 2 with the slot, so H still has its box), so the pass cap does not stop it.
    const s = await pS;
    assert.equal(s.units, 1, 'S is granted while H still waits');
    assert.equal(w.tickets().length, 1, 'only H is still waiting');
    assert.equal(Number(fs0.readFileSync(joinPath(w.dir, `ticket-${headId}.passed`), 'utf8')), BACKFILL_MAX_PASSES, 'H passed count stays at the bound');
    s.release();
    a2.release();
    (await pH).release();
  } finally { w.done(); }
});

test('a status call sweeps an over-ceiling lease and a dead-pid lease with nobody waiting', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000 }, monitored: true, label: 'A', pid: 901 });
    await w.acq({ box: 1, label: 'Z', pid: 902 });
    w.dead.add(902);
    assert.equal(w.leases().length, 2);
    w.t += CEIL + 1000;
    a.recordActivity(w.t, w.t);
    resourceStatus({ ...w.opts });
    assert.equal(w.leases().length, 0, 'both swept by status alone');
  } finally { w.done(); }
});

test('a heartbeat after a clear does not put the lease back, even after 300 s', async () => {
  const w = makeWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, limits: { maxHoldMs: 60_000 }, monitored: true, label: 'A', pid: 903 });
    w.t += CEIL + 1000;
    a.recordActivity(w.t, w.t);
    resourceStatus({ ...w.opts });
    assert.equal(w.leases().length, 0, 'cleared');
    w.t += 6 * 60_000;
    // The old orphan pass aged files by real mtime: age the tombstone's, so the 300 s rule would fire on it.
    for (const n of w.files(/\.cleared$/)) { const old = new Date(Date.now() - 600_000); utimesSync(join(w.dir, n), old, old); }
    sweepLedger({ ...w.opts }); // the tombstone survives while pid 903 lives
    a.beat();
    assert.equal(w.leases().length, 0, 'not resurrected');
  } finally { w.done(); }
});

test('two concurrent sweeps of one dead lease write exactly one clears row, and only the winner reports it', async () => {
  const w = makeWorld();
  try {
    await w.acq({ pid: 7777, resources: { 'app-e2e': 1 }, label: 'doomed' });
    w.dead.add(7777);
    // Process B has read the entry and asks whether its pid lives; at that moment process A sweeps the same entry first.
    let raced = false;
    const optsB = {
      ...w.opts,
      isAlive: (pid) => {
        if (!raced) { raced = true; sweepLedger({ ...w.opts }); }
        return !w.dead.has(pid);
      },
    };
    const reclaimedB = sweepLedger(optsB);
    assert.equal(raced, true, 'the race happened');
    assert.equal(w.clears().length, 1, 'one row, not one per sweeper');
    assert.equal(w.clears()[0].rule, 'pid-dead');
    assert.equal(reclaimedB.length, 0, 'the loser reports nothing');
    assert.equal(w.leases().length, 0);
  } finally { w.done(); }
});

// ---------------------------------------------------------------- stuck holders (leg 4b): policy flag vs release, release sticks

const STUCK_RULE = { id: 'stuck', enabled: true, appliesTo: ['run'], quietMs: 120_000, defaultHoldMs: 240_000 };
const stuckWorld = (over = {}) => makeWorld({ rules: { ...baseRules(), rules: [...baseRules().rules, STUCK_RULE] }, ...over });
/** The wrapper's progress sidecar as the sampler writes it: read at "now", last sign of work at `lastAt`. */
const putProg = (w, lease, over = {}) => writeProg(w.dir, lease.id, {
  v: 1, at: w.t, n: 6, lastAt: T0, sig: { cpu: 0, io: 0, spawn: 0, out: 0 }, cpuMs: 1000, ioBytes: 5000, outBytes: 0, ...over,
});
const stuckHolder = (w) => resourceStatus({ ...w.opts }).resources.find((r) => r.name === 'app-e2e').holders[0];

test('stuck: needs every signal silent AND a hold past the expected one, and a witness beyond tree cpu', async () => {
  const w = stuckWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'quiet job' });
    w.t += 300_000; // quiet 5 min (limit 2), held 5 min (expected 4)
    putProg(w, a);
    const h = stuckHolder(w);
    assert.equal(h.stuck.quietMs, 300_000);
    assert.equal(h.stuck.quietLimitMs, 120_000);
    assert.equal(h.stuck.heldMs, 300_000);
    assert.equal(h.stuck.expectedHoldMs, 240_000);
    assert.equal(h.stuck.policy, 'flag');
    assert.equal(h.progress.stuck, true);
    // tree cpu alone is never a verdict: with no io counters and no output the same silence is not stuck
    putProg(w, a, { ioBytes: null });
    assert.equal(stuckHolder(w).stuck, null, 'cpu alone');
    assert.equal(stuckHolder(w).progress.stuck, false);
    // a recent io tick is progress
    putProg(w, a, { lastAt: w.t - 20_000, sig: { cpu: 0, io: w.t - 20_000, spawn: 0, out: 0 } });
    assert.equal(stuckHolder(w).stuck, null, 'io moved 20 s ago');
    assert.equal(stuckHolder(w).progress.quietMs, 20_000);
    // a stale record (the wrapper stopped ticking) is not trusted
    putProg(w, a, { at: w.t - 200_000 });
    assert.equal(stuckHolder(w).stuck, null);
    assert.equal(stuckHolder(w).progress, null);
    a.release();
  } finally { w.done(); }
});

test('stuck: quiet but not past the expected hold is not stuck', async () => {
  const w = stuckWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'young job' });
    w.t += 200_000; // quiet 200 s (over the 120 s limit), held 200 s (under the 240 s expected hold)
    putProg(w, a);
    assert.equal(stuckHolder(w).stuck, null);
    w.t += 60_000;
    putProg(w, a);
    assert.ok(stuckHolder(w).stuck, 'past the expected hold now');
    a.release();
  } finally { w.done(); }
});

test('stuck policy flag: the sweep keeps the lease and nothing is cleared; unknown policy text means flag', async () => {
  for (const policy of [undefined, 'flag', 'nonsense']) {
    const w = stuckWorld({ ...(policy === undefined ? {} : { stuck: { policy } }) });
    try {
      const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'stuck job' });
      w.t += 300_000;
      putProg(w, a);
      assert.equal(sweepLedger({ ...w.opts }).length, 0, String(policy));
      assert.equal(w.leases().length, 1);
      assert.equal(w.clears().length, 0);
      assert.ok(stuckHolder(w).stuck, 'still shown as STUCK');
      a.release();
    } finally { w.done(); }
  }
});

test('stuck policy release: the lease is freed with a tombstone and a clears row, the process is never signalled', async () => {
  const w = stuckWorld({ stuck: { policy: 'release' } });
  const realKill = process.kill;
  const signals = [];
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'stuck job', pid: 4711 });
    w.t += 300_000;
    putProg(w, a);
    process.kill = (pid, sig) => { signals.push(sig); return realKill.call(process, pid, sig); };
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    process.kill = realKill;
    const c = w.clears()[0];
    assert.equal(c.rule, 'stuck-holder');
    assert.equal(c.pid, 4711);
    assert.equal(c.evidence.policy, 'release');
    assert.equal(c.evidence.quietMs, 300_000);
    assert.equal(w.leases().length, 0, 'capacity freed');
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.cleared`)), true, 'tombstone');
    assert.equal(existsSync(join(w.dir, `lease-${a.id}.prog`)), false, 'sidecar removed with the lease');
    assert.ok(w.lines.some((l) => /RELEASED the lease of pid 4711/.test(l) && /STUCK/.test(l) && /NOT touched/.test(l)), 'one loud line');
    assert.deepEqual(signals.filter((s) => s !== 0 && s !== undefined), [], 'never a real signal');
    // a progressing holder is not released even with the policy on
    const b = await w.acq({ resources: { 'app-e2e': 1 }, label: 'busy job', pid: 4712 });
    w.t += 300_000;
    putProg(w, b, { lastAt: w.t - 10_000, sig: { cpu: 0, io: w.t - 10_000, spawn: 0, out: 0 } });
    assert.equal(sweepLedger({ ...w.opts }).length, 0);
    assert.equal(w.leases().length, 1);
    b.release();
  } finally { process.kill = realKill; w.done(); }
});

test('release sticks: a released holder\'s next heartbeat does not re-take the lease and logs one line', async () => {
  const w = stuckWorld({ stuck: { policy: 'release' } });
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'stuck job', pid: 4713 });
    w.t += 300_000;
    putProg(w, a);
    assert.equal(sweepLedger({ ...w.opts }).length, 1);
    assert.equal(a.disowned, false, 'not yet noticed');
    a.beat();
    assert.equal(w.leases().length, 0, 'the lease file is not written back');
    assert.equal(a.disowned, true);
    assert.equal(a.trackable, false);
    const said = () => w.lines.filter((l) => /was released \(by hand or by a rule/.test(l) && /keeps running without it/.test(l));
    assert.equal(said().length, 1);
    w.t += 60_000;
    a.beat(); a.beat();
    assert.equal(w.leases().length, 0);
    assert.equal(said().length, 1, 'said once');
    a.release(); // only tidies
    assert.equal(w.leases().length, 0);
  } finally { w.done(); }
});

test('release sticks for a hand release too: the wrapper timer notices through checkCleared', async () => {
  const { releaseLease } = await import('../scripts/ci-budget.mjs');
  const w = stuckWorld();
  try {
    const a = await w.acq({ resources: { 'app-e2e': 1 }, label: 'by hand job', pid: 4714 });
    assert.equal(a.checkCleared(), false, 'nothing released yet');
    assert.equal(releaseLease({ ...w.opts, id: a.id }).ok, true);
    assert.equal(a.checkCleared(), true);
    a.beat();
    assert.equal(w.leases().length, 0);
    a.release();
  } finally { w.done(); }
});

test('resize on a lease released from outside does not write the lease file back', () => {
  const w = makeWorld({ cores: 64, budget: 16 });
  try {
    const a = acquire({ ...w.opts, kind: 'full', desired: 4 });
    const [e] = w.leases();
    assert.equal(a.resize(2).units, 2);
    // released by hand: tombstone plus the lease file gone
    writeFileSync(join(w.dir, `lease-${e.id}.cleared`), JSON.stringify({ by: 'manual', at: w.t }));
    rmSync(join(w.dir, `lease-${e.id}.json`), { force: true });
    const got = a.resize(3, { resample: true });
    assert.equal(got.units, 2, 'nothing granted, nothing written');
    assert.equal(w.leases().length, 0, 'the release is not undone');
    assert.equal(a.disowned, true);
    a.release();
  } finally { w.done(); }
});

test('Windows rollout: each lease is mirrored into the old ledger (stub with units and heartbeat) and removed with it; never when the mirror is the ledger', () => {
  const w = makeWorld({ cores: 64, budget: 16 });
  const old = mkdtempSync(join(tmpdir(), 'rq-oldpath-'));
  try {
    const a = acquire({ ...w.opts, mirrorDir: old, kind: 'full', desired: 5 });
    const [e] = w.leases();
    const stub = () => JSON.parse(readFileSync(join(old, `lease-${e.id}.json`), 'utf8'));
    assert.equal(stub().units, 5); assert.equal(stub().id, e.id); assert.equal(stub().repo, e.repo);
    assert.ok(existsSync(join(old, `lease-${e.id}.hb`)), 'heartbeat file beside it');
    a.resize(2);
    assert.equal(stub().units, 2, 'a resize refreshes the stub');
    a.release();
    assert.equal(existsSync(join(old, `lease-${e.id}.json`)), false);
    assert.equal(existsSync(join(old, `lease-${e.id}.hb`)), false);
    // a hand release removes the stub too
    const b = acquire({ ...w.opts, mirrorDir: old, kind: 'full', desired: 3 });
    const id = w.leases()[0].id;
    assert.ok(existsSync(join(old, `lease-${id}.json`)));
    releaseLease({ ...w.opts, mirrorDir: old, id });
    assert.equal(existsSync(join(old, `lease-${id}.json`)), false);
    b.release();
    // the mirror folder equal to the ledger writes nothing extra
    const c = acquire({ ...w.opts, mirrorDir: w.dir, kind: 'full', desired: 1 });
    assert.equal(w.leases().length, 1);
    c.release();
    assert.equal(w.leases().length, 0);
  } finally { w.done(); rmSync(old, { recursive: true, force: true }); }
});
