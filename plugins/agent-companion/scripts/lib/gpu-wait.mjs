// gpu-wait.mjs: the card test of a waiting `gpu` job in the resource queue (docs/resource-queue.md, "Graphics-card jobs").
//
// The judging is gpu-card.mjs (outsideUser, fits, takeSample); this file only decides when to take a reading, whose processes
// are the queue's own, and what a waiting job should be told. Nothing here throws: every error is "the card could not be read".

import { readSample, takeSample, hasPair, outsideUser, fits, gpuConfig, parseReading } from './gpu-card.mjs';
import { readTree } from './reaper.mjs';

export const CARD_READ_EVERY_MS = 15_000; // a job that waits for the card takes a new reading this often, at most
export const CARD_MARK_MS = 60_000; // a ticket's `cardWait` mark counts this long after its last verdict
export const CARD_TRIES = 3; // readings that failed in a row before the job starts without the test
export const CARD_READ_LIMIT_MS = 12_000; // a reader that has not answered by then has failed
export const READING_TEXT = 'reading the graphics card';

/** True while the ticket's `cardWait` mark is younger than CARD_MARK_MS: the ticket is passed over and blocks nobody. */
export function cardMarked(t, now) {
  const at = t?.cardWait?.at;
  if (!Number.isFinite(at)) return false;
  const age = now - at;
  return age > -CARD_MARK_MS && age < CARD_MARK_MS;
}

// One read at a time per ledger folder inside this process, and the time of the last failed read per folder (all jobs of a
// process together never read a card that just failed more often than once per gap).
const inflight = new Map();
const failedAt = new Map();

function withLimit(make, ms) {
  let timer;
  const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); timer.unref?.(); });
  let p;
  try { p = Promise.resolve(make()); } catch { p = Promise.resolve(null); }
  return Promise.race([p.catch(() => null), limit]).finally(() => clearTimeout(timer));
}

/** The processes of every live lease (the recorded tree: pid and start time) as [{pid, start}]. */
export function ownProcessesOf(ctx, state) {
  const out = [];
  for (const l of state?.leases ?? []) {
    if (Number.isInteger(l.pid) && l.pid > 0) out.push({ pid: l.pid, start: null });
    let tree = null;
    try { tree = readTree(ctx.dir, l.id); } catch { tree = null; }
    if (!tree) continue;
    for (const p of [tree.root, ...(Array.isArray(tree.procs) ? tree.procs : [])]) {
      if (p && Number.isInteger(p.pid) && p.pid > 0) out.push({ pid: p.pid, start: Number.isFinite(p.creationTime) ? p.creationTime : null });
    }
  }
  return out;
}

/** Pids in the reading that belong to the queue's own jobs: same number and, when both are known, the same start time. */
function ownPidsIn(sample, own) {
  const byPid = new Map();
  for (const o of own) {
    const e = typeof o === 'number' ? { pid: o, start: null } : o;
    if (!e || !Number.isInteger(e.pid)) continue;
    if (!byPid.has(e.pid)) byPid.set(e.pid, []);
    byPid.get(e.pid).push(e.start ?? null);
  }
  const pids = [];
  for (const p of sample?.cur?.procs ?? []) {
    const starts = byPid.get(p.pid);
    if (!starts) continue;
    if (starts.some((s) => s === null || p.start === null || Math.abs(s - p.start) <= 1000)) pids.push(p.pid);
  }
  return pids;
}

/**
 * The card test of one waiting job. opts: {dir, read (async or sync, returns the helper's raw reply), own (array or function of
 * state: the queue's own processes), cfg (gpu-card config), limitMs, log, memMb (what the job needs, 0 = not known)}.
 * `test(state, now)` -> {wait: true, text} | {wait: false}; it never throws. A job that has given up the test (no reading three
 * times in a row, or no card at all) says so once through log and from then on is never held.
 */
export function makeCardGate({ dir, read, own, cfg, limitMs = CARD_READ_LIMIT_MS, log = () => {}, memMb = 0 } = {}) {
  const c = gpuConfig(cfg);
  let fails = 0; let gaveUp = false;

  const giveUp = (why) => {
    gaveUp = true;
    try { log(`resource-queue: ${why}; this job starts without the graphics-card test.`); } catch { /* never from the log */ }
  };

  // A shared reading, or a new one when the rules for the number of readings say so. {sample, attempted, got}.
  async function sampleFor(now, own2, judge) {
    const shared = readSample(dir);
    const age = shared ? now - shared.cur.at : Infinity;
    const take = async () => {
      const lastFail = failedAt.get(dir);
      if (lastFail !== undefined && now >= lastFail && now - lastFail < c.minGapMs) return { sample: shared, tried: false, got: false };
      let tried = false; let got = false;
      const wrapped = async () => {
        tried = true;
        const raw = await withLimit(() => read(), limitMs);
        got = parseReading(raw, now) !== null;
        return raw;
      };
      let p = inflight.get(dir);
      let mine = false;
      if (!p) {
        mine = true;
        p = takeSample({ dir, read: wrapped, now, cfg: { ...cfg, maxAgeMs: 0 } }).catch(() => null).finally(() => inflight.delete(dir));
        inflight.set(dir, p);
      }
      const sample = await p;
      return { sample, tried: mine && tried, got: mine ? got : sample !== null };
    };
    if (!shared) return take();
    if (age < 0 || age >= CARD_READ_EVERY_MS) return take();
    if (!hasPair(shared, cfg)) return age >= c.minGapMs ? take() : { sample: shared, tried: false, got: false };
    const v = judge(shared);
    if (v.wait) return { sample: shared, tried: false, got: false };
    return age > c.maxAgeMs ? take() : { sample: shared, tried: false, got: false };
  }

  return {
    get gaveUp() { return gaveUp; },
    async test(state, now) {
      try {
        if (gaveUp) return { wait: false };
        const ownList = typeof own === 'function' ? await own(state) : (Array.isArray(own) ? own : []);
        const judge = (sample) => {
          if (!sample) return { wait: true, text: READING_TEXT, unreadable: true };
          if (!sample.cur.card) return { wait: false, noCard: true };
          const o = outsideUser(sample, { ownPids: ownPidsIn(sample, ownList ?? []), cfg, now });
          if (o && o !== 'unknown') return { wait: true, text: o.reason };
          const f = fits(sample, memMb, cfg, now);
          if (f.fits === false) return { wait: true, text: f.reason };
          if (o === 'unknown' || f.fits === null) return { wait: true, text: READING_TEXT, noPair: true };
          return { wait: false };
        };
        const r = await sampleFor(now, ownList, judge);
        if (r.tried) {
          if (r.got) fails = 0;
          else { fails += 1; failedAt.set(dir, now); }
        } else if (r.got) fails = 0;
        let v = judge(r.sample);
        if (!v.wait && !v.noCard && r.sample && now - r.sample.cur.at > c.maxAgeMs) v = { wait: true, text: READING_TEXT, unreadable: true }; // never start on an old reading
        if (v.noCard) { giveUp('this machine has no graphics card to read'); return { wait: false }; }
        if (v.unreadable) {
          if (fails >= CARD_TRIES) { giveUp('the graphics card could not be read'); return { wait: false }; }
          return { wait: true, text: fails > 0 ? `the graphics card could not be read yet (try ${fails} of ${CARD_TRIES})` : READING_TEXT };
        }
        return v.wait ? { wait: true, text: v.text } : { wait: false };
      } catch {
        fails += 1;
        if (fails >= CARD_TRIES) { giveUp('the graphics card could not be read'); return { wait: false }; }
        return { wait: true, text: READING_TEXT };
      }
    },
  };
}
