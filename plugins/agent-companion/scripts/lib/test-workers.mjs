// How many test workers (vitest, Playwright) a queued run may start, from the cores that are free when it is granted.
// Pure formula plus a small reader for its inputs. The queue computes it once per lease and exports AC_TEST_WORKERS.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const TEST_WORKERS_DEFAULTS = Object.freeze({ enabled: true, reserve: 4, floor: 4 });
export const TEST_WORKERS_ENV = 'AC_TEST_WORKERS';

// A number, or null: null, '', booleans and anything not finite are "not set" (Number(null) would be 0).
const finite = (v) => {
  if (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The rule `cpu.testWorkers` with defaults filled in: { enabled, reserve, floor }. */
export function testWorkersRule(rules) {
  const r = rules?.cpu?.testWorkers ?? {};
  const reserve = finite(r.reserve);
  const floor = finite(r.floor);
  return {
    enabled: r.enabled !== false,
    reserve: reserve !== null && reserve >= 0 ? reserve : TEST_WORKERS_DEFAULTS.reserve,
    floor: floor !== null && floor >= 1 ? Math.trunc(floor) : TEST_WORKERS_DEFAULTS.floor,
  };
}

/**
 * workers = clamp(cores - reserve - others, max(floor, box), cores - reserve), rounded; the lower bound wins when the
 * machine is too small for both, but never more than vitest's own default of cores - 1 (a small box is not given more
 * workers than the runner would pick alone). `others` is the larger of the machine's fresh busy-core sample (`busy`, null when
 * there is none) and the cores the other live leases use (`leaseSum`).
 */
export function testWorkers({ cores, box = 0, busy = null, leaseSum = 0, reserve = TEST_WORKERS_DEFAULTS.reserve, floor = TEST_WORKERS_DEFAULTS.floor } = {}) {
  const c = finite(cores) ?? 0;
  const lo = Math.max(1, Math.trunc(floor), Math.trunc(finite(box) ?? 0));
  const hi = c - reserve;
  const others = Math.max(finite(busy) ?? 0, finite(leaseSum) ?? 0, 0);
  return Math.min(Math.max(lo, Math.round(Math.min(hi, hi - others))), Math.max(1, Math.trunc(c) - 1));
}

/**
 * What the formula needs, read from a resource status (`resourceStatus` of ci-budget.mjs, no sweep, no alerts):
 * { cores, busy, leaseSum }. The other leases are the live holders of the box except `ownId`; each counts its warm, fresh
 * measured cpu or its charge, whichever is larger (a lease not yet warm also counts a fresh reading, its expected cpu and the
 * workers it was granted, `testWorkers` on the holder; a holder without that field, from an older version, counts as before). `busy` is the smoothed busy-core figure in the ledger folder when
 * it is younger than `staleS`, else null (no fresh sample: the lease sum alone).
 */
export function testWorkersInputs(status, { ownId = '', now = Date.now(), staleS = 30, readFile = readFileSync } = {}) {
  const cores = finite(status?.machine?.cores) ?? 0;
  const holders = (status?.resources ?? []).find((r) => r.name === 'box')?.holders ?? [];
  let leaseSum = 0;
  for (const h of holders) {
    if (h.id === ownId || h.alive === false || h.stale) continue;
    const m = h.measured && h.measured.fresh ? finite(h.measured.cpu) ?? 0 : 0;
    const ch = finite(h.charged) ?? finite(h.units) ?? 0;
    // A lease with no warm, fresh measure may already use far more than its charge (it has just started): count the
    // largest of its charge, any fresh reading, what past runs of the same job used and the workers it was told to start.
    const settled = Boolean(h.measured && h.measured.fresh && h.measured.warm);
    leaseSum += settled ? Math.max(m, ch) : Math.max(m, ch, finite(h.expected?.cpu) ?? 0, finite(h.testWorkers) ?? 0);
  }
  let busy = null;
  try {
    const d = JSON.parse(readFile(join(status.dir, 'cpu-sample.json'), 'utf8'));
    const age = now - Number(d.ts);
    if (d.v === 1 && finite(d.ewma) !== null && age >= 0 && age <= staleS * 1000) busy = Number(d.ewma);
  } catch { /* no fresh sample */ }
  return { cores, busy, leaseSum };
}

/** A valid worker count from an inherited AC_TEST_WORKERS value, else 0. */
export function inheritedWorkers(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
