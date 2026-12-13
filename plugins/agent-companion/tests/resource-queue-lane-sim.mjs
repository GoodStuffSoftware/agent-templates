// Seeded simulation of the resource queue's admission (not a test file: the suite globs *.test.mjs). It runs the real
// evaluateFit on in-memory state and a simulated clock: random jobs with box, RAM, named slots and run times, several slot
// holders (some bound to a pid and some that end early), several waiting jobs, a stream of small box-only jobs, outside load
// that changes, and missing RAM and CPU figures.
//
// The property (lane extra): at every grant that passes a head by lane extra, copy the world and run both copies on with lane
// extra switched off (ctx.laneExtraOff, the 0.36.17 rules), one with the grant and one without it. No job that was ahead of the
// small job in the queue at that moment may start later in the copy with the grant. Arrivals, run times and the outside load
// are the same in both copies. Two things are kept out of the property because they are not the rule's doing: outside load
// that rises after the grant (in the copies the load can only fall from the grant on) and a job that uses more than it declared
// (every job here stays within its declared size).

import { evaluateFit as realEvaluateFit } from '../scripts/ci-budget.mjs';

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

/** The same random world for every run of a seed: jobs, outside load and missing samples. */
export function makeScenario(seed) {
  const r = rng(seed);
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const jobs = [];
  let n = 0;
  const job = (o) => {
    n += 1;
    const j = { id: `j${n}`, resources: {}, ramMb: 0, expCpu: null, expRamMb: 0, bound: false, ...o };
    j.cpuUse = (j.expCpu ?? j.box) * (0.3 + 0.7 * r()); // within what it declared (or its history)
    j.ramUse = j.ramMb * (r() < 0.5 ? 0.1 : 0.9);
    j.measured = r() > 0.15;
    jobs.push(j);
    return j;
  };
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
  const steps = HORIZON_MS / STEP_MS + 2;
  const outside = []; const outsideRam = []; const noSample = [];
  let o = int(0, 14); let orm = int(0, 15000); let left = 0;
  for (let i = 0; i < steps; i += 1) {
    if (left <= 0) { o = int(0, 18); orm = int(0, 25000); left = int(5, 30); }
    left -= 1; outside.push(o); outsideRam.push(orm); noSample.push(r() < 0.06);
  }
  jobs.sort((a, b) => a.arrive - b.arrive);
  return { jobs, pend: jobs.filter((j) => !j.start0), byId: new Map(jobs.map((j) => [j.id, j])), outside, outsideRam, noSample };
}

// The world is plain data (so structuredClone copies it); the ctx and the "real" usage are rebuilt from it.
function newWorld(sc) {
  const w = { t: 0, step: 0, next: 0, state: { leases: [], tickets: [], legacy: [], reservations: [] }, start: {}, grants: [], breaches: [],
    outRam: 0, busyNow: 0, clamp: false, minOut: Infinity, minRam: Infinity };
  for (const j of sc.jobs) if (j.start0) grantIn(w, sc, j, 'start');
  return w;
}

const realCpu = (sc, w, l) => sc.byId.get(l.id).cpuUse * Math.min(1, (w.t - l.startedAt) / 30_000);
const realRam = (sc, w, l) => sc.byId.get(l.id).ramUse * Math.min(1, (w.t - l.startedAt) / 60_000);

export function ctxFor(w, sc, laneOff) {
  const total = 64 * 1024;
  return {
    heavyCost: 3, legacyUnits: 1, now: () => w.t, budget: BUDGET, cores: 32, reserve: 4, loadPct: Infinity, live: true, env: {}, laneExtraOff: Boolean(laneOff),
    rules: { ram: { reserveMb: 1000, rampMs: 60_000 }, resources: { box: {}, 'app-e2e': { capacity: 1 }, pool: { capacity: 2 } }, rules: [], admission: { shadowBackfill: laneOff !== 'fifo' } },
    totalmem: () => total * MB,
    freemem: () => (total - w.outRam - w.state.leases.reduce((a, l) => a + realRam(sc, w, l), 0)) * MB,
  };
}

function grantIn(w, sc, j, kind) {
  w.state.leases.push({
    id: j.id, kind: 'run', pid: 1, units: j.box, heavy: 0, heavyCost: 3, startedAt: w.t, resources: { ...j.resources },
    ramMb: j.ramMb, expCpu: j.expCpu, expRamMb: j.expRamMb, boundPid: j.bound ? 99 : 0, measure: null, use: null, endsAt: w.t + j.dur,
  });
  w.start[j.id] = w.t; w.grants.push({ id: j.id, kind });
}

// The ledger's own charge: declared, or the expected cpu while a lease with a history is warming up.
export function chargeSum(w) {
  let s = 0;
  for (const l of w.state.leases) {
    const warming = l.expCpu != null && w.t - l.startedAt < 150_000 && !(l.boundPid > 0);
    s += warming ? Math.min(l.units, Math.max(1, Math.ceil(l.expCpu - 1e-9))) : l.units;
  }
  return s;
}

// Count the pass on every head the grant went ahead of (the starvation bound), as the ledger does.
function bump(w, f) {
  const ps = f.passes ?? [];
  for (const p of ps) {
    if (p.kind === "safe-extra" || p.kind === "lane-extra") continue;
    const h = w.state.tickets.find((q) => q.id === p.id); if (h) h.passed += 1;
  }
}

/** Move to step `step`: leases end, jobs arrive, the outside load and the sample change. */
function begin(w, sc, step) {
  w.step = step; w.t = step * STEP_MS;
  w.state.leases = w.state.leases.filter((l) => l.endsAt > w.t);
  while (w.next < sc.pend.length && sc.pend[w.next].arrive <= w.t) {
    const j = sc.pend[w.next]; w.next += 1;
    w.state.tickets.push({
      id: j.id, kind: 'run', pid: 2, boxUnits: j.box, resources: { ...j.resources }, ramMb: j.ramMb, expCpu: j.expCpu, expRamMb: j.expRamMb,
      createdAt: j.arrive, passed: 0, lastShadowAt: 0, group: '', paused: false,
    });
  }
  let out = sc.outside[step]; let ram = sc.outsideRam[step];
  if (w.clamp) { w.minOut = Math.min(w.minOut, out); w.minRam = Math.min(w.minRam, ram); out = w.minOut; ram = w.minRam; } // load only falls
  w.outRam = ram;
  // The sample: the outside cores plus what the leases really use; missing on some steps. Leases the ledger has no figure for
  // (use null) still burn cpu and RAM on the machine.
  const busy = out + w.state.leases.reduce((a, l) => a + realCpu(sc, w, l), 0);
  for (const l of w.state.leases) l.use = sc.byId.get(l.id).measured ? { cpu: realCpu(sc, w, l), ramMb: realRam(sc, w, l) } : null;
  w.busyNow = sc.noSample[step] ? NaN : busy;
}

/**
 * Grant every ticket that fits, in queue order, until none does. `onLane(tk, f, aheadIds)` is called before a grant that passed a
 * head by lane extra is applied (the world is still as the check saw it).
 */
function admit(w, sc, fn, laneOff, onLane) {
  const ctx = ctxFor(w, sc, laneOff);
  const { state } = w;
  for (let again = true; again;) {
    again = false;
    for (let i = 0; i < state.tickets.length; i += 1) {
      const tk = state.tickets[i];
      const j = sc.byId.get(tk.id);
      const load = Number.isFinite(w.busyNow)
        ? { busy: w.busyNow, external: Math.max(0, Math.round(w.busyNow - chargeSum(w))), over: false }
        : { busy: NaN, external: 0, over: false };
      const req = { box: j.box, named: { ...j.resources }, ramMb: j.ramMb, expCpu: j.expCpu, expRamMb: j.expRamMb, expDurMs: null, group: '' };
      const f = fn(ctx, state, req, tk.id, load.external, load);
      if (!f.ok) continue;
      if (onLane && (f.passes ?? []).some((p) => p.kind === 'lane-extra')) onLane(tk, f, state.tickets.slice(0, i).map((q) => q.id));
      state.tickets.splice(i, 1);
      grantIn(w, sc, j, f.backfillKind ?? 'fifo');
      bump(w, f);
      const cb = chargeSum(w); if (cb > BUDGET + 1e-9 && state.leases.length > 1) w.breaches.push(`box ${cb} at ${w.t}`);
      const slot = {};
      for (const l of state.leases) for (const [k, v] of Object.entries(l.resources)) slot[k] = (slot[k] ?? 0) + v;
      for (const [k, v] of Object.entries(slot)) if (v > SLOTS[k]) w.breaches.push(`${k} ${v} at ${w.t}`);
      again = true; break;
    }
  }
}

/**
 * The property at one grant: copy the world, run both copies on with lane extra off (with the grant and without it) until every
 * job that was ahead has started in the copy without it. Returns the jobs that started later with the grant, or never.
 */
function checkGrant(sc, fn, w, tk, f, aheadIds, copies) {
  const A = structuredClone(w); const B = structuredClone(w); // A: with the grant, B: without it
  const j = sc.byId.get(tk.id);
  A.state.tickets.splice(A.state.tickets.findIndex((q) => q.id === tk.id), 1);
  grantIn(A, sc, j, 'lane-extra');
  bump(A, f);
  for (const x of [A, B]) { x.clamp = true; x.minOut = sc.outside[w.step]; x.minRam = sc.outsideRam[w.step]; }
  const late = [];
  for (let step = w.step; step * STEP_MS <= HORIZON_MS; step += 1) {
    if (step > w.step) { begin(A, sc, step); begin(B, sc, step); }
    admit(A, sc, fn, copies); admit(B, sc, fn, copies);
    let open = false;
    for (const id of aheadIds) {
      if (id in B.start) { if (!(id in A.start) && !late.some((x) => x.id === id)) late.push({ id, kind: sc.byId.get(id).kind, b: B.start[id], a: null }); } else open = true;
    }
    if (late.length && sc.trace) sc.trace.push({ A: structuredClone(A), B: structuredClone(B), late });
    if (late.length || !open) break;
  }
  return late.map((x) => ({ ...x, small: tk.id, at: w.t }));
}

/** One run of a scenario. `check`: test the property at every lane extra grant. */
export function run(sc, fn = realEvaluateFit, { laneOff = false, check = false, copies = true } = {}) {
  const w = newWorld(sc);
  const violations = []; let forks = 0;
  const onLane = check ? (tk, f, ahead) => {
    forks += 1;
    for (const v of checkGrant(sc, fn, w, tk, f, ahead, copies)) violations.push(v);
  } : null;
  for (let step = 0; step * STEP_MS <= HORIZON_MS; step += 1) {
    begin(w, sc, step);
    admit(w, sc, fn, laneOff, onLane);
  }
  return { start: w.start, grants: w.grants, breaches: w.breaches, violations, forks };
}

/** The property for one seed. */
export function property(seed, fn = realEvaluateFit, copies = true) {
  const sc = makeScenario(seed);
  const r = run(sc, fn, { check: true, copies });
  return { seed, violations: r.violations, forks: r.forks, breaches: r.breaches, laneGrants: r.grants.filter((g) => g.kind === 'lane-extra').length };
}

/**
 * The gain for one seed: the small jobs' start with the rules against the 0.36.17 rules (lane extra off). `gains` is per small job,
 * in ms (positive = sooner with lane extra); `laneGains` is the same for the small jobs lane extra itself let through.
 */
export function gain(seed, fn = realEvaluateFit) {
  const sc = makeScenario(seed);
  const on = run(sc, fn); const off = run(sc, fn, { laneOff: true });
  const never = HORIZON_MS + STEP_MS;
  const gains = []; const laneGains = [];
  const laneIds = new Set(on.grants.filter((g) => g.kind === 'lane-extra').map((g) => g.id));
  for (const j of sc.jobs) {
    if (j.kind !== 'small') continue;
    const g = (off.start[j.id] ?? never) - (on.start[j.id] ?? never);
    gains.push(g); if (laneIds.has(j.id)) laneGains.push(g);
  }
  return { seed, gains, laneGains, breaches: [...on.breaches, ...off.breaches] };
}
