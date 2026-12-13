// Seeded simulation of the resource queue's admission (not a test file: the suite globs *.test.mjs). It runs the real
// evaluateFit on in-memory state and a simulated clock: random jobs with box, RAM, named slots and run times, several slot
// holders (some bound to a pid and some that end early), several waiting jobs, a stream of small box-only jobs, outside load
// that changes, and missing RAM and CPU figures. `simulate(seed, shadowBackfill)` returns the start time of every job.
// `compare(seed)` runs it with and without the backfill rules (lane extra is part of them) and reports what the rule claims:
// no waiting job starts later with it than without it, and capacity is never exceeded.

import { evaluateFit } from '../scripts/ci-budget.mjs';

const MB = 1024 * 1024;
const STEP_MS = 10_000;
const HORIZON_MS = 1_500_000;
const BUDGET = 16;
const SLOTS = { 'app-e2e': 1, pool: 2 };

function rng(seed) {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The same random world for both runs of a seed: jobs, outside load and missing samples. */
export function makeScenario(seed) {
  const r = rng(seed);
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const jobs = [];
  let n = 0;
  const job = (o) => { n += 1; jobs.push({ id: `j${n}`, resources: {}, ramMb: 0, expCpu: null, expRamMb: 0, bound: false, ...o }); return jobs[jobs.length - 1]; };
  const cpuUse = (box, expCpu) => (expCpu ?? box) * (0.3 + 0.7 * r()); // within what it declared (or its history)
  // Holders that are running at the start: slot holders (several), plain ones, some bound to a pid, some that end early.
  let boxLeft = BUDGET; const slotLeft = { ...SLOTS };
  for (let i = 0, k = int(2, 5); i < k; i += 1) {
    const box = Math.min(boxLeft, int(2, 8)); if (box < 1) break;
    const slot = r() < 0.7 ? pick(Object.keys(SLOTS)) : null;
    if (slot && slotLeft[slot] < 1) continue;
    if (slot) slotLeft[slot] -= 1;
    boxLeft -= box;
    const expCpu = r() < 0.4 ? Math.max(1, box - int(0, 3)) : null;
    const dur = r() < 0.3 ? int(20, 120) * 1000 : int(100, 900) * 1000; // early ends
    job({ kind: 'holder', box, arrive: 0, dur, resources: slot ? { [slot]: 1 } : {}, ramMb: pick([0, 2000, 6000, 20000]), expCpu, bound: r() < 0.15, start0: true });
  }
  for (const j of jobs) { j.cpuUse = cpuUse(j.box, j.expCpu); j.ramUse = j.ramMb * (r() < 0.5 ? 0.1 : 0.9); j.measured = r() > 0.15; }
  for (let i = 0, k = int(2, 4); i < k; i += 1) { // waiting jobs: a box and a slot
    const slot = pick(Object.keys(SLOTS));
    const box = int(3, 14); const expCpu = r() < 0.4 ? Math.max(1, box - int(0, 4)) : null;
    job({ kind: 'wait', box, arrive: int(0, 60) * 1000, dur: int(60, 400) * 1000, resources: { [slot]: 1 }, ramMb: pick([0, 3000, 10000, 25000]), expCpu });
  }
  for (let i = 0, k = int(0, 2); i < k; i += 1) job({ kind: 'plain', box: int(3, 8), arrive: int(0, 300) * 1000, dur: int(60, 300) * 1000, ramMb: pick([0, 4000]) });
  for (let at = 0; at < 900_000; at += int(3, 20) * 1000) { // the stream of small jobs
    const box = int(1, 5);
    job({ kind: 'small', box, arrive: at, dur: int(20, 120) * 1000, ramMb: pick([0, 500, 3000]), expCpu: r() < 0.3 ? Math.max(0.5, box * 0.6) : null });
  }
  for (const j of jobs) if (j.cpuUse === undefined) { j.cpuUse = cpuUse(j.box, j.expCpu); j.ramUse = j.ramMb * (r() < 0.5 ? 0.1 : 0.9); j.measured = r() > 0.15; }
  const steps = HORIZON_MS / STEP_MS + 2;
  const outside = []; const outsideRam = []; const noSample = [];
  let o = int(0, 14); let orm = int(0, 15000); let left = 0;
  for (let i = 0; i < steps; i += 1) {
    if (left <= 0) { o = int(0, 18); orm = int(0, 25000); left = int(5, 30); }
    left -= 1; outside.push(o); outsideRam.push(orm); noSample.push(r() < 0.06);
  }
  jobs.sort((a, b) => a.arrive - b.arrive);
  return { jobs, outside, outsideRam, noSample };
}

/** Run one scenario. Returns {start: {id: ms}, grants: [{id, kind}], breaches: [text]}. */
export function simulate(sc, shadowBackfill) {
  let t = 0;
  const state = { leases: [], tickets: [], legacy: [], reservations: [] };
  const total = 64 * 1024; let outRam = 0; let busyNow = 0;
  const ctx = {
    heavyCost: 3, legacyUnits: 1, now: () => t, budget: BUDGET, cores: 32, reserve: 4, loadPct: Infinity, live: true, env: {},
    rules: { ram: { reserveMb: 1000, rampMs: 60_000 }, resources: { box: {}, 'app-e2e': { capacity: 1 }, pool: { capacity: 2 } }, rules: [], admission: { shadowBackfill } },
    totalmem: () => total * MB,
    freemem: () => (total - outRam - state.leases.reduce((a, l) => a + l.real.ram(), 0)) * MB,
  };
  const start = {}; const grants = []; const breaches = [];
  const byId = new Map(sc.jobs.map((j) => [j.id, j]));
  const ended = new Set();
  const grant = (j, kind) => {
    const age = () => t - lease.startedAt;
    const lease = {
      id: j.id, kind: 'run', pid: 1, units: j.box, heavy: 0, heavyCost: 3, startedAt: t, resources: { ...j.resources },
      ramMb: j.ramMb, expCpu: j.expCpu, expRamMb: j.expRamMb, boundPid: j.bound ? 99 : 0, measure: null, use: null,
      real: { cpu: () => j.cpuUse * Math.min(1, age() / 30_000), ram: () => j.ramUse * Math.min(1, age() / 60_000) },
      endsAt: t + j.dur,
    };
    state.leases.push(lease); start[j.id] = t; grants.push({ id: j.id, kind });
  };
  const used = () => {
    let box = 0; const slot = {};
    for (const l of state.leases) { box += l.units; for (const [k, v] of Object.entries(l.resources)) slot[k] = (slot[k] ?? 0) + v; }
    return { box, slot };
  };
  for (const j of sc.jobs) if (j.start0) grant(j, 'start');
  const pending = sc.jobs.filter((j) => !j.start0);
  for (let step = 0; step * STEP_MS <= HORIZON_MS; step += 1) {
    t = step * STEP_MS;
    for (const l of [...state.leases]) if (l.endsAt <= t) { state.leases.splice(state.leases.indexOf(l), 1); ended.add(l.id); }
    while (pending.length && pending[0].arrive <= t) {
      const j = pending.shift();
      state.tickets.push({
        id: j.id, kind: 'run', pid: 2, boxUnits: j.box, resources: { ...j.resources }, ramMb: j.ramMb, expCpu: j.expCpu, expRamMb: j.expRamMb,
        createdAt: j.arrive, passed: 0, lastShadowAt: 0, group: '', paused: false,
      });
    }
    outRam = sc.outsideRam[step];
    // The sample: the outside cores plus what the leases really use; missing on some steps. Leases the ledger has no figure for
    // (use null) still burn cpu and RAM on the machine.
    const busy = sc.outside[step] + state.leases.reduce((a, l) => a + l.real.cpu(), 0);
    for (const l of state.leases) l.use = byId.get(l.id).measured ? { cpu: l.real.cpu(), ramMb: l.real.ram() } : null;
    busyNow = sc.noSample[step] ? NaN : busy;
    for (let again = true; again;) {
      again = false;
      for (const tk of state.tickets) {
        const j = byId.get(tk.id);
        const held = state.leases.reduce((a, l) => a + l.units, 0); // live charges equal declared here: no history is warm
        const load = Number.isFinite(busyNow)
          ? { busy: busyNow, external: Math.max(0, Math.round(busyNow - chargeSum(ctx, state))), over: false }
          : { busy: NaN, external: 0, over: false };
        void held;
        const req = { box: j.box, named: { ...j.resources }, ramMb: j.ramMb, expCpu: j.expCpu, expRamMb: j.expRamMb, expDurMs: null, group: '' };
        const f = evaluateFit(ctx, state, req, tk.id, load.external, load);
        if (!f.ok) continue;
        state.tickets.splice(state.tickets.indexOf(tk), 1);
        grant(j, f.backfillKind ?? 'fifo');
        for (const ps of f.passes ?? []) {
          if (ps.kind === 'safe-extra' || ps.kind === 'lane-extra') continue;
          const h = state.tickets.find((q) => q.id === ps.id); if (h) h.passed += 1;
        }
        const u = used();
        const cb = chargeSum(ctx, state); if (cb > BUDGET + 1e-9 && state.leases.length > 1) breaches.push(`box ${cb} at ${t}`);
        for (const [k, v] of Object.entries(u.slot)) if (v > SLOTS[k]) breaches.push(`${k} ${v} at ${t}`);
        again = true; break;
      }
    }
  }
  return { start, grants, breaches };
}

function chargeSum(ctx, state) {
  // The ledger's own charge: declared, or the expected cpu while a lease with a history is warming up.
  let s = 0;
  for (const l of state.leases) {
    const warming = l.expCpu != null && ctx.now() - l.startedAt < 150_000 && !(l.boundPid > 0);
    s += warming ? Math.min(l.units, Math.max(1, Math.ceil(l.expCpu - 1e-9))) : l.units;
  }
  return s;
}

/**
 * One seed, both ways. `late`: jobs that are not small and start later with the rules than without (a job that never starts
 * within the horizon counts as starting at the horizon). `gain`: for the small jobs, how much sooner they start, in ms.
 */
export function compare(seed) {
  const sc = makeScenario(seed);
  const on = simulate(sc, true); const off = simulate(sc, false);
  const late = []; const gains = []; const laneGrants = on.grants.filter((g) => g.kind === 'lane-extra').length;
  for (const j of sc.jobs) {
    const a = on.start[j.id] ?? HORIZON_MS + STEP_MS; const b = off.start[j.id] ?? HORIZON_MS + STEP_MS;
    if (j.kind === 'small') { gains.push(b - a); continue; }
    if (j.start0) continue;
    if (a > b) late.push({ id: j.id, kind: j.kind, on: a, off: b });
  }
  return { seed, late, gains, laneGrants, breaches: [...on.breaches, ...off.breaches], kinds: on.grants.map((g) => g.kind) };
}
