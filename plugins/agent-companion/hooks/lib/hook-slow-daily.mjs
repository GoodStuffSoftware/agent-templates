// The daily summary per handler (telemetry/hook-slow-daily.json): for each day, plugin version and handler, how many runs,
// how many ran over 2 s, how many were cut off (time-out or aborted), and the slowest time. It outlasts hook-timing.jsonl
// (about 5 hours of history) by 60 days, so versions can be compared after the rows are gone.
//
// Who writes it. Never the hot path. hooks/lib/context.mjs rotateHookTiming() only checks, with one small read, that the
// oldest timing file is already counted (isFolded) and, when it is not, parks it under another name instead of overwriting
// it. The counting itself (foldHookTimingDaily) runs in something that already runs: the release watch tick (every 10
// minutes) and scripts/hook-timing.mjs. Reading and counting one full 8 MiB file took about 50 ms in a warm process, which is
// more than a hook should ever pay, so a hook never does it.
//
// No double counting. A rotated file is counted once, identified by its first line (the time and call id in it are unique to
// the file), so a rename from .1 to .2 and so on never makes it new. The live file is never counted; rows reach the
// summary about an hour after they are written. The list of counted files and the rows live in one JSON file, replaced as a
// whole (temp file, then rename), so a crash leaves the old summary with the old list, never one without the other.
//
// Two writers. One lock file (created exclusively; a lock older than 30 s is taken over). A process that finds it held
// counts nothing and returns; the next run picks the file up.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DAILY_FILE = 'hook-slow-daily.json';
export const DAILY_LOCK = 'hook-slow-daily.lock';
export const PARKED_PREFIX = 'hook-timing.parked.';
/** At most this many files are parked at once (3 x 8 MiB); a fourth is dropped by the next rotation. */
export const PARKED_MAX = 3;
export const KEEP_DAYS = 60;
export const SLOW_RUN_MS = 2000;
export const LOCK_STALE_MS = 30000;
const KEEP_FOLDED = 16;
const KEY_BYTES = 1024;
const KEY_CHARS = 200;

/** First line of a file, cut at 200 characters: what tells one rotated file from another. null when it cannot be read or is empty. */
export function fileKey(file) {
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(KEY_BYTES);
    const n = readSync(fd, buf, 0, KEY_BYTES, 0);
    if (n <= 0) return null;
    const key = buf.toString('utf8', 0, n).split('\n')[0].slice(0, KEY_CHARS);
    return key || null;
  } catch { return null; } finally { if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } } }
}
const keyOfText = (text) => (text.split('\n', 1)[0].slice(0, KEY_CHARS) || null);

const emptyData = () => ({ v: 1, folded: [], rows: [] });

// The file is two lines: a header (version, update time, the first lines of the files counted) and the rows. The header is small and
// first so that the check in a hook (context.mjs parkOldestUncounted) reads one 16 KiB block and never parses the rows.
export const HEADER_READ_BYTES = 16384;

/** The summary as stored: { v, folded: [first lines], rows: [[day, version, handler, runs, over, timeouts, slowestMs]] }. Empty when absent or malformed; `unreadable: true` (with no rows) when the file exists and could not be read. */
export function readDaily(dir) {
  let text;
  try { text = readFileSync(join(dir, DAILY_FILE), 'utf8'); } catch (e) {
    return e && e.code === 'ENOENT' ? emptyData() : { ...emptyData(), unreadable: true };
  }
  try {
    const cut = text.indexOf('\n');
    const head = JSON.parse(text.slice(0, cut));
    const rows = JSON.parse(text.slice(cut + 1));
    if (head && Array.isArray(head.folded) && Array.isArray(rows)) return { ...head, rows };
  } catch { /* none yet, or unreadable: start empty */ }
  return emptyData();
}

/** The counted files' first lines, from the header alone (one block read). null when the summary is absent or its header unreadable. */
export function foldedKeys(dir) {
  let fd = null;
  try {
    fd = openSync(join(dir, DAILY_FILE), 'r');
    const buf = Buffer.alloc(HEADER_READ_BYTES);
    const n = readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
    const text = buf.toString('utf8', 0, n);
    const cut = text.indexOf('\n');
    if (cut < 0) return null;
    const head = JSON.parse(text.slice(0, cut));
    return head && Array.isArray(head.folded) ? head.folded : null;
  } catch { return null; } finally { if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } } }
}

/** The summary rows as objects, oldest day first. */
export function dailyRows(dir) {
  return readDaily(dir).rows.map(([day, version, handler, runs, over, timeouts, slowest_ms]) => ({ day, version, handler, runs, over, timeouts, slowest_ms }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.handler < b.handler ? -1 : a.handler > b.handler ? 1 : String(a.version) < String(b.version) ? -1 : 1));
}

/** Hot path, one small read of the summary: is this file already counted? A file that cannot be keyed counts as folded (nothing to keep). */
export function isFolded(dir, file) {
  const key = fileKey(file);
  if (key === null) return true;
  const keys = foldedKeys(dir);
  return !!keys && keys.includes(key);
}

/** The handler name a row is counted under. */
export function handlerOf(r) {
  if (r.hook === 'dispatch' || r.hook === 'dispatch-aborted' || r.handler === 'dispatch-aborted') return '(dispatch)';
  if (typeof r.handler === 'string' && r.handler) return r.handler;
  return typeof r.hook === 'string' && r.hook ? r.hook : '(unknown)';
}

/** Add one parsed row to a Map keyed day|version|handler. Rows that are not runs (cut-off notices) and rows without a time are left out. */
export function addRow(map, r, cutoffDay) {
  if (!r || typeof r !== 'object' || r.hook === 'cutoff-notice') return false;
  if (typeof r.at !== 'string' || r.at.length < 10) return false;
  const day = r.at.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoffDay) return false;
  const version = typeof r.hook_version === 'string' && r.hook_version ? r.hook_version : 'unknown';
  const handler = handlerOf(r);
  const key = `${day}|${version}|${handler}`;
  let e = map.get(key);
  if (!e) { e = [day, version, handler, 0, 0, 0, 0]; map.set(key, e); }
  e[3] += 1;
  const wall = Number.isFinite(r.wall_ms) ? r.wall_ms : 0;
  if (wall > SLOW_RUN_MS) e[4] += 1;
  if (r.outcome === 'timeout' || r.outcome === 'aborted') e[5] += 1;
  if (wall > e[6]) e[6] = Math.round(wall * 10) / 10;
  return true;
}

const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);

function takeLock(dir, now) {
  const lock = join(dir, DAILY_LOCK);
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(lock, `${process.pid} ${now}`, { flag: 'wx' }); return lock; } catch (e) {
      if (!e || e.code !== 'EEXIST') return null;
      try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock); else return null; } catch { /* gone or taken: try again once */ }
    }
  }
  return null;
}

/** The rotated timing files and the parked ones in `dir`, oldest first. The live file is not among them. */
export function foldCandidates(dir) {
  const out = [];
  try {
    for (const n of readdirSync(dir)) if (n.startsWith(PARKED_PREFIX) && n.endsWith('.jsonl')) out.push(join(dir, n));
  } catch { /* no directory */ }
  out.sort();
  for (let n = 5; n >= 1; n--) out.push(join(dir, `hook-timing.${n}.jsonl`));
  return out;
}

/**
 * Count the rotated timing files that are not counted yet into the daily summary, drop days older than 60, write the summary
 * and delete the parked files that are now counted. Returns { folded, rows, skipped? }. Never throws.
 * Test seams: files, now.
 */
export function foldHookTimingDaily(dir, { files = foldCandidates(dir), now = Date.now() } = {}) {
  let lock = null;
  try {
    lock = takeLock(dir, now);
    if (!lock) return { folded: 0, rows: 0, skipped: 'locked' };
    const data = readDaily(dir);
    if (data.unreadable) return { folded: 0, rows: 0, skipped: 'unreadable' }; // folding into an empty summary would overwrite up to 60 days
    const cutoffDay = dayStr(now - KEEP_DAYS * 86400000);
    const map = new Map();
    for (const row of data.rows) map.set(`${row[0]}|${row[1]}|${row[2]}`, row.slice());
    const done = [];
    const parked = [];
    for (const f of files) {
      if (!existsSync(f)) continue;
      let text;
      try { text = readFileSync(f, 'utf8'); } catch { continue; }
      const key = keyOfText(text);
      if (key === null) continue;
      if (data.folded.includes(key) || done.some((d) => d.key === key)) { if (f.includes(PARKED_PREFIX)) parked.push(f); continue; }
      for (const line of text.split('\n')) {
        if (!line) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; } // a torn or foreign line
        addRow(map, r, cutoffDay);
      }
      done.push({ key, file: f });
      if (f.includes(PARKED_PREFIX)) parked.push(f);
    }
    if (!done.length) {
      for (const f of parked) { try { unlinkSync(f); } catch { /* gone */ } }
      return { folded: 0, rows: data.rows.length };
    }
    const rows = [...map.values()].filter((r) => r[0] >= cutoffDay).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : a[1] < b[1] ? -1 : 1));
    const head = { v: 1, updated: new Date(now).toISOString(), folded: [...data.folded, ...done.map((d) => d.key)].slice(-KEEP_FOLDED) };
    const target = join(dir, DAILY_FILE);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(head)}\n${JSON.stringify(rows)}\n`);
    renameSync(tmp, target);
    for (const f of parked) { try { unlinkSync(f); } catch { /* gone */ } }
    return { folded: done.length, rows: rows.length };
  } catch { return { folded: 0, rows: 0, skipped: 'error' }; } finally {
    if (lock) { try { unlinkSync(lock); } catch { /* gone */ } }
  }
}
