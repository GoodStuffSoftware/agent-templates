// gpu-card.mjs: what the resource queue knows about the graphics card, as pure functions plus one shared sample file.
//
// A reading comes from the native helper (win-proc.mjs, request `gpu`): card total and used memory, and per process on
// that card its dedicated memory and the running time of each engine. Use is worked out as an average between two readings
// at least 5 s apart. One file in the ledger folder (gpu-sample.json) holds the latest reading and an older one, so many
// waiting wrappers share one reading. Every file or helper error means "unknown", never a thrown error.
//
// Sample shape: {v: 1, cur, prev}. A reading is {card: false, at} or
// {card: true, at, t, totalB, usedB, procs: [{pid, name, start, memB, eng: {engine: running time in 100 ns}}]};
// at = when we took it (ms), t = the counters' own time stamp (ms), memB = null when the counter value was bogus.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GPU_SAMPLE_FILE = 'gpu-sample.json';

// A reading stamped up to this far ahead of the clock that judges it (two clock calls a few ms apart) counts as taken now.
export const FUTURE_SKEW_MS = 5000;

/** now - at in ms, with a reading up to FUTURE_SKEW_MS in the future counted as age 0. Further ahead stays negative (unusable). */
export function ageOf(at, now) {
  const age = now - at;
  return age < 0 && age >= -FUTURE_SKEW_MS ? 0 : age;
}

const RENAME_WAIT_MS = [5, 10, 20, 40]; // about 75 ms in all
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ } };

/**
 * Rename that retries a few times (about 75 ms in all) when Windows says the target is busy (EPERM, EBUSY, EACCES: a reader has
 * it open at that moment). Any other error, or the last try failing, throws. Seams: opts.rename, opts.sleep, opts.platform.
 */
export function renameRetry(from, to, { rename = renameSync, sleep = sleepSync, platform = process.platform } = {}) {
  for (let i = 0; ; i += 1) {
    try { rename(from, to); return; } catch (err) {
      const busy = ['EPERM', 'EBUSY', ...(platform === 'win32' ? ['EACCES'] : [])].includes(err?.code);
      if (!busy || i >= RENAME_WAIT_MS.length) throw err;
      sleep(RENAME_WAIT_MS[i]);
    }
  }
}

// Programs that belong to the desktop: they never count as an outside user of the card (a video can read 20 to 30%).
export const DESKTOP_PROGRAMS = [
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'opera.exe', 'brave.exe', 'vivaldi.exe', 'iexplore.exe', 'msedgewebview2.exe',
  'dwm.exe', 'explorer.exe', 'csrss.exe', 'winlogon.exe', 'system', 'registry', 'taskmgr.exe', 'searchhost.exe',
  'startmenuexperiencehost.exe', 'shellexperiencehost.exe', 'textinputhost.exe', 'applicationframehost.exe', 'lockapp.exe',
  'claude.exe', 'code.exe',
  'nvidia overlay.exe', 'nvidia share.exe', 'nvcontainer.exe', 'gamebar.exe', 'gamebarftserver.exe',
  'discord.exe', 'slack.exe', 'teams.exe', 'ms-teams.exe', 'signal.exe', 'whatsapp.exe', 'telegram.exe', 'zoom.exe',
  'spotify.exe',
  'sunshine.exe', 'steamwebhelper.exe', 'streamdeck.exe',
];

// The defaults, in one place. Each can be replaced by the config object the caller passes.
export const GPU_DEFAULTS = Object.freeze({
  minMemMb: 500, // an outside program must hold at least this much card memory ...
  minUsePct: 20, // ... and use the card at least this much (highest single engine, averaged)
  marginMb: 1024, // free card memory must exceed the job's need by this
  holdMb: 1024, // a program that could go away counts as holding the card at this much memory (see fits, ownPids)
  needFraction: 0.5, // need when the caller has no figure: this part of the card
  quietMs: 120_000, // quiet time before a paused job continues
  minGapMs: 5000, // two readings must be at least this far apart to give a use figure
  maxSpanMs: 120_000, // and not further apart than this (an old pair says nothing about now)
  maxAgeMs: 5000, // a shared reading older than this is read again
  desktop: DESKTOP_PROGRAMS,
});

/** The defaults with the caller's replacements. `desktop` replaces the list, `desktopAdd` extends it. Bad values keep the default. */
export function gpuConfig(cfg = {}) {
  const out = { ...GPU_DEFAULTS };
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  for (const k of Object.keys(GPU_DEFAULTS)) {
    if (k === 'desktop') continue;
    if (typeof c[k] === 'number' && Number.isFinite(c[k]) && c[k] >= 0) out[k] = c[k];
  }
  let list = Array.isArray(c.desktop) ? c.desktop : DESKTOP_PROGRAMS;
  if (Array.isArray(c.desktopAdd)) list = [...list, ...c.desktopAdd];
  out.desktop = list.filter((x) => typeof x === 'string').map((x) => x.toLowerCase());
  return out;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The helper's raw reply as a reading, or null when it is not one. `at` = when it was taken. */
export function parseReading(raw, at = Date.now()) {
  if (!raw || typeof raw !== 'object' || typeof raw.card !== 'boolean') return null;
  if (!raw.card) return { card: false, at };
  const totalB = num(raw.total); const usedB = num(raw.used); const t = num(raw.t);
  if (!totalB || totalB <= 0 || usedB === null || usedB < 0 || t === null || !Array.isArray(raw.procs)) return null;
  const procs = [];
  for (const p of raw.procs) {
    const pid = num(p?.p);
    if (!Number.isInteger(pid) || pid < 0) continue;
    let memB = num(p.m);
    if (memB === null || memB < 0 || memB > totalB) memB = null; // bogus counter value: dropped, never clamped
    const eng = {};
    for (const [k, v] of Object.entries(p.e && typeof p.e === 'object' ? p.e : {})) if (num(v) !== null && v >= 0) eng[k] = v;
    procs.push({ pid, name: typeof p.n === 'string' ? p.n : '', start: num(p.s), memB, eng });
  }
  return { card: true, at, t, totalB, usedB, procs };
}

// ---------------------------------------------------------------- the shared sample file

/** True when r has the shape of a reading (a card reading needs its numbers and process list). */
function validReading(r) {
  if (!r || typeof r !== 'object' || typeof r.card !== 'boolean' || !Number.isFinite(r.at)) return false;
  if (!r.card) return true;
  return Number.isFinite(r.t) && Number.isFinite(r.totalB) && r.totalB > 0 && Number.isFinite(r.usedB) && r.usedB >= 0
    && Array.isArray(r.procs) && r.procs.every((p) => p && Number.isInteger(p.pid) && p.eng && typeof p.eng === 'object');
}

/** The shared sample as {cur, prev}, or null (no file, unreadable, half written, wrong shape). */
export function readSample(dir) {
  try {
    const s = JSON.parse(readFileSync(join(dir, GPU_SAMPLE_FILE), 'utf8'));
    if (!s || s.v !== 1 || !validReading(s.cur)) return null;
    return { cur: s.cur, prev: validReading(s.prev) ? s.prev : null };
  } catch { return null; }
}

/** Write the sample atomically (temp file, rename). Last writer wins. False on any error. */
export function writeSample(dir, sample) {
  const file = join(dir, GPU_SAMPLE_FILE);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify({ v: 1, cur: sample.cur, prev: sample.prev ?? null }));
    renameRetry(tmp, file);
    return true;
  } catch { try { unlinkSync(tmp); } catch { /* none */ } return false; }
}

/** True when the reading was taken no further back than cfg.maxSpanMs (and not further in the future than FUTURE_SKEW_MS). */
function isFresh(reading, now, c) {
  const age = ageOf(reading.at, now);
  return age >= 0 && age <= c.maxSpanMs;
}

/**
 * The sample to decide on. A fresh reading is taken (read() resolves the helper's raw reply) only when the shared one is older
 * than cfg.maxAgeMs; the previous reading is kept as the older half of the pair unless it is too close in time to be useful.
 * Returns {cur, prev} or null (nothing shared and nothing readable, or the shared reading is older than cfg.maxSpanMs and a
 * new one failed): "unknown". An old pair never decides anything.
 */
export async function takeSample({ dir, read, now = Date.now(), cfg } = {}) {
  const c = gpuConfig(cfg);
  const shared = dir ? readSample(dir) : null;
  const sharedAge = shared ? ageOf(shared.cur.at, now) : null;
  if (shared && sharedAge >= 0 && sharedAge <= c.maxAgeMs) return shared;
  let cur = null;
  try { cur = typeof read === 'function' ? parseReading(await read(), now) : null; } catch { cur = null; }
  if (!cur) return shared && isFresh(shared.cur, now, c) ? shared : null;
  let prev = null;
  if (shared) prev = sharedAge >= c.minGapMs ? shared.cur : shared.prev;
  const next = { cur, prev };
  if (dir) writeSample(dir, next);
  return next;
}

// ---------------------------------------------------------------- averages

function sameProcess(a, b) {
  if (a.start !== null && b.start !== null) return a.start === b.start;
  const shared = Object.keys(b.eng).filter((k) => k in a.eng);
  return shared.length > 0 && shared.every((k) => b.eng[k] >= a.eng[k]); // no start time: only a counter that never went down says so
}

/** True when the sample holds two card readings far enough apart (and not too far) for an average. */
export function hasPair(sample, cfg) {
  const c = gpuConfig(cfg);
  const { prev, cur } = sample ?? {};
  if (!prev?.card || !cur?.card) return false;
  const dt = cur.t - prev.t;
  return dt >= c.minGapMs && dt <= c.maxSpanMs;
}

/**
 * Average use per process between the two readings: Map pid -> {pid, name, start, memB, usePct}. usePct is the busiest single
 * engine, averaged over the gap. The engine figures are running totals per process, so a process that is not in the older
 * reading, or is a different process under the same pid (start time differs, or no start time and a counter went down), is new:
 * all its work was done since the older reading. Its use is averaged from the later of (older reading, its start time) to the
 * newer reading, never over less than cfg.minGapMs (a half-second-old process does not read as 100%). With no start time the
 * whole gap is used. null when there is no usable pair.
 */
export function averageUse(sample, cfg) {
  if (!hasPair(sample, cfg)) return null;
  const c = gpuConfig(cfg);
  const { prev, cur } = sample;
  const gap = cur.t - prev.t;
  const before = new Map(prev.procs.map((p) => [p.pid, p]));
  const out = new Map();
  for (const p of cur.procs) {
    const q = before.get(p.pid);
    const same = !!q && sameProcess(q, p);
    const base = same ? q.eng : {};
    let span = gap;
    if (!same && p.start !== null) span = Math.min(gap, Math.max(cur.t - Math.max(prev.t, p.start), c.minGapMs));
    const dt100 = span * 10_000;
    let best = 0;
    for (const [k, v] of Object.entries(p.eng)) {
      if (same && !(k in base) && p.start === null) continue;
      const d = v - (base[k] ?? 0);
      if (d > 0) best = Math.max(best, Math.min(100, (d / dt100) * 100));
    }
    out.set(p.pid, { pid: p.pid, name: p.name, start: p.start, memB: p.memB, usePct: best });
  }
  return out;
}

// ---------------------------------------------------------------- reason texts

const trim1 = (n) => String(Math.round(n * 10) / 10);
/** 7680 -> "7.5 GB", 620 -> "620 MB". */
export const formatMb = (mb) => (mb >= 1024 ? `${trim1(mb / 1024)} GB` : `${Math.round(mb)} MB`);
/** Program name without ".exe". */
export const programName = (name) => String(name || 'a program').replace(/\.exe$/i, '');

// ---------------------------------------------------------------- rules 2 and 3

/**
 * Rule 2: the program outside the queue that counts, or null (none, or no card), or "unknown" (no usable pair of readings yet,
 * or the newest reading is older than cfg.maxSpanMs at `now`).
 * It counts when it is not one of ownPids, not on the desktop list, holds at least cfg.minMemMb of card memory and averages at
 * least cfg.minUsePct (see averageUse: a program that started since the older reading counts too). A program whose memory figure is unreadable (null: a bogus counter value) counts on its use alone.
 * The busiest such program is returned as {pid, name, memMb (null when unreadable), usePct, reason}.
 */
export function outsideUser(sample, { ownPids = [], cfg, now = Date.now() } = {}) {
  const c = gpuConfig(cfg);
  if (!sample?.cur || !isFresh(sample.cur, now, c)) return 'unknown';
  if (!sample.cur.card) return null;
  const use = averageUse(sample, c);
  if (!use) return 'unknown';
  const own = new Set([...ownPids].map(Number));
  const desktop = new Set(c.desktop);
  let top = null;
  for (const u of use.values()) {
    if (own.has(u.pid) || u.pid <= 4) continue;
    if (desktop.has(String(u.name).toLowerCase())) continue;
    const memMb = u.memB === null ? null : u.memB / 1048576;
    if (u.usePct < c.minUsePct || (memMb !== null && memMb < c.minMemMb)) continue;
    if (!top || u.usePct > top.usePct) top = { pid: u.pid, name: programName(u.name), memMb, usePct: u.usePct };
  }
  if (!top) return null;
  return { ...top, reason: outsideReason(top) };
}

/** "the game is using the graphics card: 87% busy, 7.5 GB". */
export function outsideReason(u) {
  const mem = typeof u.memMb === 'number' ? `, ${formatMb(u.memMb)}` : '';
  return `${programName(u.name)} is using the graphics card (${Math.round(u.usePct)}% busy${mem})`;
}

/**
 * Rule 3 (memory part): free card memory (total minus used) must be at least need + margin. need = needMb, else half the card.
 * Returns {fits: true|false|null, freeMb, needMb, reason}; null = the card could not be read (or there is none, or the newest
 * reading is older than cfg.maxSpanMs at `now`).
 * Last argument {ownPids} (optional; without it the rule above is all there is): a job must not wait for memory that no waiting
 * can free. When the memory does not fit but no other program that could go away holds cfg.holdMb (1024) or more on the card (not
 * on the desktop list, not in ownPids; other queue jobs are not in ownPids and so count), the result is {fits: true, tight: true}
 * with a plain reason. A program with no readable memory figure is not counted as holding.
 */
export function fits(sample, needMb, cfg, now = Date.now(), opts) {
  const c = gpuConfig(cfg);
  const cur = sample?.cur;
  if (!cur || !isFresh(cur, now, c)) return { fits: null, freeMb: null, needMb: null, reason: 'the graphics card could not be read' };
  if (!cur.card) return { fits: null, freeMb: null, needMb: null, reason: 'this machine has no graphics card to read' };
  const totalMb = cur.totalB / 1048576;
  const freeMb = Math.max(0, (cur.totalB - cur.usedB) / 1048576);
  const need = typeof needMb === 'number' && Number.isFinite(needMb) && needMb > 0 ? needMb : totalMb * c.needFraction;
  const ok = freeMb >= need + c.marginMb;
  if (!ok && opts && typeof opts === 'object' && !holder(cur, opts.ownPids, c)) {
    // No waiting can free more: what is left is the desktop and the job's own processes. The job starts, tight.
    return {
      fits: true, tight: true, freeMb, needMb: need,
      reason: `only ${formatMb(freeMb)} of the graphics card is free, less than the job asks for, but no other program holds ${formatMb(c.holdMb)} or more, so waiting would not free more`,
    };
  }
  return {
    fits: ok, freeMb, needMb: need,
    reason: ok ? `${formatMb(freeMb)} of the graphics card is free` : fitsReason({ freeMb, needMb: need }, c),
  };
}

/** A program that could go away and holds cfg.holdMb or more: not the desktop, not one of ownPids (other queue jobs are not). */
function holder(cur, ownPids, c) {
  const own = new Set([...(Array.isArray(ownPids) ? ownPids : [])].map(Number));
  const desktop = new Set(c.desktop);
  return cur.procs.find((p) => p.pid > 4 && !own.has(p.pid) && !desktop.has(String(p.name).toLowerCase())
    && p.memB !== null && p.memB !== undefined && p.memB / 1048576 >= c.holdMb) ?? null;
}

/** "only 2.5 GB of the graphics card is free; the job needs 4 GB and 1 GB to spare". */
export function fitsReason({ freeMb, needMb }, cfg) {
  const c = gpuConfig(cfg);
  return `only ${formatMb(freeMb)} of the graphics card is free; the job needs ${formatMb(needMb)} and ${formatMb(c.marginMb)} to spare`;
}
