// gpu-wait.mjs: the card test of a waiting `gpu` job in the resource queue (docs/resource-queue.md, "Graphics-card jobs").
//
// The judging is gpu-card.mjs (outsideUser, fits, takeSample); this file only decides when to take a reading, whose processes
// are the queue's own, and what a waiting job should be told. Nothing here throws: every error is "the card could not be read".

import { readSample, takeSample, hasPair, outsideUser, fits, gpuConfig, parseReading, ageOf } from './gpu-card.mjs';
import { readTree } from './reaper.mjs';

export const CARD_READ_EVERY_MS = 15_000; // a job that waits for the card takes a new reading this often, at most ...
export const CARD_FAST_WINDOW_MS = 300_000; // ... in its first five minutes of waiting for the card,
export const CARD_READ_SLOW_MS = 60_000; // ... and this often after that
export const CARD_MARK_MS = 120_000; // a ticket's `cardWait` mark counts this long after its last refresh (the refresh is much shorter: see markRefreshMs)
export const CARD_TRIES = 3; // readings that failed in a row (or good readings without a use figure) before the job decides without the full test
export const CARD_READ_LIMIT_MS = 12_000; // a reader that has not answered by then has failed
export const READING_TEXT = 'reading the graphics card';

/** How often a waiting job writes its mark again: well inside CARD_MARK_MS also with a poll twice as long as `pollMs`. */
export const markRefreshMs = (pollMs) => Math.max(1000, Math.min(30_000, Math.floor((CARD_MARK_MS - 2 * (Number(pollMs) || 0)) / 2)));

const fresh = (t, now) => {
  const at = t?.cardWait?.at;
  if (!Number.isFinite(at)) return false;
  const age = now - at;
  return age > -CARD_MARK_MS && age < CARD_MARK_MS;
};
/** True while the ticket's `cardWait` mark is recent: the status shows its text (whatever the reason). */
export const cardShown = (t, now) => fresh(t, now);
/**
 * True while the mark is recent and stands for a real reason (an outside program uses the card, or too little memory): the
 * ticket is passed over and blocks nobody. A mark for "reading the graphics card" or a failed try never passes anyone.
 */
export const cardMarked = (t, now) => fresh(t, now) && t.cardWait.real === true;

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
    if (starts.some((s) => s === null || p.start === null || Math.abs(s - p.start) <= 2000)) pids.push(p.pid);
  }
  return pids;
}

/**
 * The card test of one waiting job. opts: {dir, read (async or sync, returns the helper's raw reply), own (array or function of
 * state: the queue's own processes), cfg (gpu-card config), limitMs, log, memMb (what the job needs, 0 = not known)}.
 * `test(state, now)` -> {wait: true, text, real} | {wait: false}; it never throws. `real` is true for an outside program or too
 * little memory (the reasons that let other jobs pass), false for "reading the graphics card" and a failed try.
 * Readings: at most one per 15 s in the first five minutes of waiting for the card, then one per 60 s. The one exception is the
 * first pair of readings (a use figure needs two, 5 s apart). While the shared reading is the one the last verdict came from,
 * that verdict is reused. A job that has given up the test (no reading three times in a row, or no card at all) says so once
 * through log and from then on is never held. Three good readings in a row without a use figure: it goes by memory alone.
 * `clear()` ends a stretch of waiting (the slot is held by another job, or it is not this job's turn).
 */
export function makeCardGate({ dir, read, own, cfg, limitMs = CARD_READ_LIMIT_MS, log = () => {}, memMb = 0 } = {}) {
  const c = gpuConfig(cfg);
  let fails = 0; let gaveUp = false;
  let since = null; // when this stretch of waiting for the card began
  let memo = null; // {at: the shared reading's time, v: the verdict taken from it}
  let noFigure = 0; let lastCounted = null; let saidMemory = false;

  const say = (text) => { try { log(`resource-queue: ${text}`); } catch { /* never from the log */ } };
  const giveUp = (why) => { gaveUp = true; say(`${why}; this job starts without the graphics-card test.`); };

  // A new reading, shared through the ledger folder. {sample, tried, got}.
  async function take(now, shared) {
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
  }

  return {
    get gaveUp() { return gaveUp; },
    clear() { since = null; memo = null; },
    async test(state, now) {
      try {
        if (gaveUp) return { wait: false };
        since ??= now;
        const every = now - since < CARD_FAST_WINDOW_MS ? CARD_READ_EVERY_MS : CARD_READ_SLOW_MS;
        const shared = readSample(dir);
        const age = shared ? ageOf(shared.cur.at, now) : Infinity; // a reading a few ms ahead of this clock counts as age 0
        if (memo && shared && memo.at === shared.cur.at && age >= 0 && age < every) return memo.v; // the same reading: the same answer

        let ownList = null;
        const own2 = async () => {
          if (ownList === null) { try { ownList = typeof own === 'function' ? await own(state) : (Array.isArray(own) ? own : []); } catch { ownList = []; } if (!Array.isArray(ownList)) ownList = []; }
          return ownList;
        };
        const judge = async (sample) => {
          if (!sample) return { wait: true, text: READING_TEXT, unreadable: true };
          if (!sample.cur.card) return { wait: false, noCard: true };
          const o = outsideUser(sample, { ownPids: ownPidsIn(sample, await own2()), cfg, now });
          if (o && o !== 'unknown') return { wait: true, text: o.reason, real: true };
          if (o === 'unknown' && noFigure < CARD_TRIES) return { wait: true, text: READING_TEXT, noPair: true };
          const f = fits(sample, memMb, cfg, now, { ownPids: [] }); // with no use figure for three readings, the memory decides alone
          if (f.fits === false) return { wait: true, text: f.reason, real: true };
          if (f.fits === null) return { wait: true, text: READING_TEXT, noPair: true };
          return { wait: false };
        };

        let takeNew = !shared || age < 0 || age >= every;
        if (!takeNew && !hasPair(shared, cfg) && age >= c.minGapMs && noFigure < CARD_TRIES) takeNew = true; // the first pair of readings
        let r = { sample: shared, tried: false, got: false };
        let v = null;
        if (!takeNew) {
          v = await judge(shared);
          if (!v.wait && age > c.maxAgeMs) { takeNew = true; v = null; } // the last test before a start needs a young reading
        }
        if (takeNew) r = await take(now, shared);
        if (r.tried) {
          if (r.got) fails = 0;
          else { fails += 1; failedAt.set(dir, now); }
        } else if (r.got) fails = 0;
        const sample = r.sample;
        // Good readings in a row without a use figure (one count per reading).
        if (sample?.cur?.card && sample.cur.at !== lastCounted && ageOf(sample.cur.at, now) >= 0 && ageOf(sample.cur.at, now) <= c.maxSpanMs) {
          lastCounted = sample.cur.at;
          if (outsideUser(sample, { cfg, now }) === 'unknown') noFigure += 1; else noFigure = 0;
          if (noFigure >= CARD_TRIES && !saidMemory) { saidMemory = true; say('the graphics card gives no use figure here; this job goes by free card memory alone.'); }
        }
        v = await judge(sample);
        if (!v.wait && !v.noCard && sample && ageOf(sample.cur.at, now) > c.maxAgeMs) v = { wait: true, text: READING_TEXT, unreadable: true }; // never start on an old reading
        if (v.noCard) { giveUp('this machine has no graphics card to read'); return { wait: false }; }
        if (v.unreadable) {
          if (fails >= CARD_TRIES) { giveUp('the graphics card could not be read'); return { wait: false }; }
          return { wait: true, text: fails > 0 ? `the graphics card could not be read yet (try ${fails} of ${CARD_TRIES})` : READING_TEXT, real: false };
        }
        if (!v.wait) { since = null; memo = null; return { wait: false }; }
        const out = { wait: true, text: v.text, real: v.real === true };
        memo = out.real && sample ? { at: sample.cur.at, v: out } : null;
        return out;
      } catch {
        fails += 1;
        if (fails >= CARD_TRIES) { giveUp('the graphics card could not be read'); return { wait: false }; }
        return { wait: true, text: READING_TEXT, real: false };
      }
    },
  };
}
