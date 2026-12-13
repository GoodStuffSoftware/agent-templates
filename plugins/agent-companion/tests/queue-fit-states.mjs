// A fixed set of queue states for the admission decision test (queue-reason-hold.test.mjs). Not a test file.
// Each state is written into its own temp ledger (a holder lease through acquireResources, tickets by hand, the side files the
// queue app writes), read back with readState, and judged by evaluateFit. decisions() returns what admission decides for the last
// ticket of each state; nothing here samples the cpu or touches the real ledger.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acquireResources, readState, makeCtx, evaluateFit } from '../scripts/ci-budget.mjs';

const T = 1_700_000_000_000;
const MIN = 60_000;
const RULES = { version: 1, resources: { r: { capacity: 1 } }, classes: [], rules: [] };

const opts = (dir, o = {}) => ({
  dir, now: () => T, delay: () => new Promise(() => {}), sleep: () => {}, isAlive: () => true, sampler: () => 0, budget: 8, cores: 8, staleMs: 1e12,
  rules: RULES, env: {}, legacyDir: join(dir, 'legacy'), log: () => {}, registerExit: false, heartbeat: 'off', session: '', project: 'p', repo: 'r',
  worktree: dir, freemem: () => 64 * 1024 ** 3, totalmem: () => 64 * 1024 ** 3, ...o,
});

function ticket(dir, n, t) {
  const id = idOf(n);
  writeFileSync(join(dir, `ticket-${id}.json`), JSON.stringify({
    id, pid: 7000 + n, createdAt: T - t.ageMin * MIN, heartbeatAt: T, repo: 'r', worktree: dir, kind: 'run', ctl: 1, desired: Math.max(1, t.box),
    boxUnits: t.box, resources: t.res ?? {}, ramMb: 0, label: `t${n}`, ...(t.expCpu != null ? { expCpu: t.expCpu } : {}),
  }));
  if (t.front || t.sortAt) writeFileSync(join(dir, `ticket-${id}.order`), JSON.stringify({ at: T, ...(t.sortAt ? { sortAt: T - t.sortAt * MIN } : {}), front: Boolean(t.front) }));
  if (t.paused) writeFileSync(join(dir, `ticket-${id}.paused`), JSON.stringify({ by: t.paused, at: T, until: T + 60 * MIN }));
  return id;
}

const idOf = (n) => `${String(n).padStart(2, '0')}${'a'.repeat(10)}`;
const HELD = [0, 4, 8];
const SLOT = [false, true];
const HEAD = [
  { box: 4, ageMin: 1 }, { box: 8, ageMin: 20 }, { box: 8, ageMin: 1, front: true }, { box: 4, ageMin: 2, sortAt: 5 },
  { box: 1, ageMin: 1, res: { r: 1 } }, { box: 8, ageMin: 20, res: { r: 1 } }, { box: 4, ageMin: 1, paused: 'operator' }, { box: 0, ageMin: 1, res: { r: 1 } },
];
const ME = [{ box: 1, ageMin: 0, expCpu: 1 }, { box: 2, ageMin: 0 }, { box: 1, ageMin: 0, res: { r: 1 } }, { box: 4, ageMin: 30 }];
const LOAD = [null, { busy: 0.5, external: 0 }, { busy: 7, external: 3 }, { busy: 7.5, external: 6 }];

/** Every state as {name, run()}; run() returns the decision of the last ticket plus the shown texts (undefined before the reason change). */
export function* states(mod = { acquireResources, readState, makeCtx, evaluateFit }) {
  const { acquireResources: acq, readState: rs, makeCtx: mk, evaluateFit: ef } = mod;
  for (const held of HELD) for (const slot of SLOT) for (const hd of HEAD) for (const me of ME) for (const ld of LOAD) {
    yield {
      name: `held${held}-slot${slot ? 1 : 0}-head${JSON.stringify(hd)}-me${JSON.stringify(me)}-load${JSON.stringify(ld)}`,
      async run() {
        const dir = mkdtempSync(join(tmpdir(), 'rq-fit-'));
        try {
          const leases = [];
          if (held > 0 || slot) leases.push(await acq(opts(dir, { box: held, resources: slot ? { r: 1 } : {}, pid: 6001 })));
          const ctx = mk(opts(dir));
          ticket(dir, 1, hd);
          const myId = ticket(dir, 2, me);
          const state = rs(ctx, { reclaim: false });
          const req = { box: me.box, named: me.res ?? {}, ramMb: 0, group: '', expCpu: me.expCpu ?? null, expRamMb: 0 };
          const f = ef(ctx, state, req, myId, ld ? ld.external : null, ld ? { busy: ld.busy, external: ld.external } : null);
          for (const l of leases) l.release();
          const label = (v) => JSON.parse(JSON.stringify(v).replace(/\b1700\d{9}\b/g, (m) => String(Number(m) - T)).replaceAll(idOf(1), 'ID1').replaceAll(idOf(2), 'ID2').replace(/"[0-9a-f]{12}"/g, '"LEASE"')); // ids out of the golden file
          return {
            decision: label({
              ok: f.ok, policy: f.policy, passed: f.passed, passes: f.passes, blockedBy: f.blockedBy, agedHead: f.agedHead, needsSample: f.needsSample,
              backfillKind: f.backfillKind, shadowAt: f.shadowAt, reasons: f.reasons.map((r) => [r.resource, r.kind ?? '']),
            }),
            shown: f.shown ? f.shown.map((r) => r.text) : null,
          };
        } finally { rmSync(dir, { recursive: true, force: true }); }
      },
    };
  }
}
