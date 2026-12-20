// gpu-card.mjs: the pure rules (outside user, fit test, averages) and the shared sample file. Every fixture is built at run
// time from one base clock; nothing here reads the real card or the real ledger folder.

import test from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DESKTOP_PROGRAMS, FUTURE_SKEW_MS, GPU_DEFAULTS, GPU_SAMPLE_FILE, averageUse, fits, gpuConfig, hasPair, outsideReason, outsideUser,
  parseReading, readSample, takeSample, writeSample,
} from '../scripts/lib/gpu-card.mjs';

const MB = 1048576;
const GB = 1024 * MB;
const NOW = Date.now();
const dirOf = () => mkdtempSync(join(tmpdir(), 'gpu-card-'));

// A process row. busy = percent of the gap that its busiest engine ran, over `gapMs`; start = process start (ms), null allowed.
const proc = (pid, name, { memMb = 2000, start = NOW - 600_000, eng = {} } = {}) => ({
  pid, name, start, memB: memMb === null ? null : memMb * MB, eng,
});
const reading = ({ at, t = at, totalGb = 12, usedGb = 4, procs = [] } = {}) => ({
  card: true, at, t, totalB: totalGb * GB, usedB: usedGb * GB, procs,
});
// Two readings gapMs apart whose newest was taken at `end`. `build(pctAt)` makes the rows for the older and newer reading.
const pairOf = ({ gapMs = 10_000, end = NOW, rows }) => {
  const prev = reading({ at: end - gapMs, procs: rows.map((r) => proc(r.pid, r.name, { ...r.opts, eng: { '3D': 1_000_000 } })) });
  const cur = reading({
    at: end,
    procs: rows.map((r) => proc(r.pid, r.name, { ...r.opts, eng: { '3D': 1_000_000 + Math.round((r.pct / 100) * gapMs * 10_000) } })),
  });
  return { cur, prev };
};
const one = (over = {}) => pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct: 87, opts: {}, ...over }], gapMs: over.gapMs });

test('two readings 10 s apart: the average use of the busiest engine, as a percent', () => {
  const u = averageUse(one());
  assert.equal(u.size, 1);
  assert.ok(Math.abs(u.get(4242).usePct - 87) < 0.01, `${u.get(4242).usePct}`);
});

test('a pair too close (under 5 s) or too far apart (over 120 s) gives no average and "unknown"', () => {
  for (const gapMs of [1000, 4999, 120_001, 600_000]) {
    const s = pairOf({ gapMs, rows: [{ pid: 4242, name: 'bigapp.exe', pct: 90, opts: {} }] });
    assert.equal(hasPair(s), false, `gap ${gapMs}`);
    assert.equal(averageUse(s), null);
    assert.equal(outsideUser(s, { now: NOW }), 'unknown', `gap ${gapMs}`);
  }
  // positive control: at the edges the same data does decide
  for (const gapMs of [5000, 120_000]) {
    const s = pairOf({ gapMs, rows: [{ pid: 4242, name: 'bigapp.exe', pct: 90, opts: {} }] });
    assert.equal(hasPair(s), true, `gap ${gapMs}`);
    assert.equal(outsideUser(s, { now: NOW }).pid, 4242);
  }
  assert.equal(outsideUser({ cur: reading({ at: NOW }), prev: null }, { now: NOW }), 'unknown', 'one reading is not a pair');
});

test('a process replaced under the same pid is treated as new, not averaged against the old one', () => {
  const s = one({ pct: 10 }); // the old process: 10% busy
  s.cur.procs[0].start = s.prev.procs[0].start + 5000; // same pid, different start time: the old counters mean nothing
  s.cur.procs[0].eng['3D'] = 9_000_000; // new process: 900 ms of engine time since it started
  const u = averageUse(s).get(4242);
  assert.ok(Math.abs(u.usePct - 9) < 0.01, `all of its time counts, over the whole gap: ${u.usePct}`);
});

test('without a start time: a counter that only went up is the same process, one that went down is new (whole gap)', () => {
  const noStart = one();
  noStart.prev.procs[0].start = null; noStart.cur.procs[0].start = null;
  assert.ok(Math.abs(averageUse(noStart).get(4242).usePct - 87) < 0.01, 'same process: the difference');
  const was = noStart.cur.procs[0].eng['3D'];
  noStart.prev.procs[0].eng['3D'] = was + 5000; // counter went down: a different process
  const u = averageUse(noStart).get(4242);
  assert.ok(Math.abs(u.usePct - 88) < 0.01, `new: its whole running total over the gap: ${u.usePct}`);
});

test('a program with a bogus memory figure (null) counts on its use alone, and its reason leaves the memory out', () => {
  const s = pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct: 70, opts: { memMb: null } }] });
  const r = outsideUser(s, { now: NOW });
  assert.equal(r.pid, 4242);
  assert.equal(r.memMb, null);
  assert.match(r.reason, /bigapp is using the graphics card \(70% busy\)$/);
  assert.doesNotMatch(r.reason, /MB|GB/);
  const low = pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct: 10, opts: { memMb: null } }] });
  assert.equal(outsideUser(low, { now: NOW }), null, 'a bogus figure does not make a quiet program count');
});

test('the reading turns a figure above the card total or below zero into null, never clamped', () => {
  const raw = {
    card: true, t: NOW, total: 12 * GB, used: 4 * GB,
    procs: [{ p: 7, n: 'a.exe', s: 1, m: 13 * GB, e: {} }, { p: 8, n: 'b.exe', s: 1, m: -1, e: {} }, { p: 9, n: 'c.exe', s: 1, m: 3 * GB, e: { '3D': 5 } }],
  };
  const r = parseReading(raw, NOW);
  assert.deepEqual(r.procs.map((p) => p.memB), [null, null, 3 * GB]);
  assert.equal(parseReading({ card: true, total: 0, used: 0, t: 1, procs: [] }, NOW), null);
  assert.equal(parseReading('x', NOW), null);
  assert.deepEqual(parseReading({ card: false, why: 'none' }, NOW), { card: false, at: NOW });
});

test('a desktop program at high use never counts, and the list holds the editor and the browsers', () => {
  for (const name of ['chrome.exe', 'DWM.EXE', 'code.exe', 'claude.exe']) {
    const s = pairOf({ rows: [{ pid: 4242, name, pct: 95, opts: { memMb: 3000 } }] });
    assert.equal(outsideUser(s, { now: NOW }), null, name);
  }
  assert.ok(DESKTOP_PROGRAMS.includes('code.exe'));
  // positive control: the same row under another name counts
  const s = pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct: 95, opts: { memMb: 3000 } }] });
  assert.equal(outsideUser(s, { now: NOW }).pid, 4242);
  // the caller can extend the list
  assert.equal(outsideUser(s, { now: NOW, cfg: { desktopAdd: ['BigApp.exe'] } }), null);
});

test('the queue\'s own pids and pids 4 and below never count', () => {
  const s = pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct: 90, opts: {} }, { pid: 4, name: 'system', pct: 90, opts: {} }, { pid: 0, name: 'x.exe', pct: 90, opts: {} }] });
  assert.equal(outsideUser(s, { now: NOW, ownPids: [4242] }), null);
  assert.equal(outsideUser(s, { now: NOW, ownPids: ['4242'] }), null, 'pids given as text still match');
  assert.equal(outsideUser(s, { now: NOW }).pid, 4242);
});

test('below either threshold a program does not count; at both it does (500 MB and 20%)', () => {
  const at = (memMb, pct) => outsideUser(pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct, opts: { memMb } }] }), { now: NOW });
  assert.equal(at(2000, 15), null, 'busy too little');
  assert.equal(at(200, 90), null, 'too little card memory');
  assert.equal(at(499, 90), null);
  assert.equal(at(500, 20)?.pid, 4242, 'exactly at both limits');
  assert.equal(at(8000, 100)?.pid, 4242);
  assert.equal(outsideUser(pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct: 40, opts: {} }] }), { now: NOW, cfg: { minUsePct: 50 } }), null, 'the limit is a setting');
});

test('the busiest qualifying program is the one named, with a plain reason', () => {
  const s = pairOf({ rows: [
    { pid: 11, name: 'one.exe', pct: 30, opts: { memMb: 1500 } },
    { pid: 12, name: 'Two Game.exe', pct: 80, opts: { memMb: 7680 } },
  ] });
  const r = outsideUser(s, { now: NOW });
  assert.equal(r.pid, 12);
  assert.equal(r.reason, 'Two Game is using the graphics card (80% busy, 7.5 GB)');
  assert.equal(outsideReason({ name: 'x.exe', usePct: 20.4, memMb: 620 }), 'x is using the graphics card (20% busy, 620 MB)');
});

test('no card: nothing outside to find and nothing to fit; an unreadable card or no sample is unknown', () => {
  const noCard = { cur: { card: false, at: NOW }, prev: null };
  assert.equal(outsideUser(noCard, { now: NOW }), null);
  const f = fits(noCard, 1000, undefined, NOW);
  assert.equal(f.fits, null);
  assert.match(f.reason, /no graphics card/);
  for (const bad of [null, undefined, {}, { cur: null }]) {
    assert.equal(outsideUser(bad, { now: NOW }), 'unknown');
    const g = fits(bad, 1000, undefined, NOW);
    assert.equal(g.fits, null);
    assert.match(g.reason, /could not be read/);
  }
});

test('fit test: need given (plus 1 GB to spare) and not given (half the card)', () => {
  const s = { cur: reading({ at: NOW, totalGb: 12, usedGb: 4 }), prev: null }; // 8 GB free
  assert.equal(fits(s, 7168, undefined, NOW).fits, true, '7 GB + 1 GB = 8 GB: fits exactly');
  assert.equal(fits(s, 7169, undefined, NOW).fits, false);
  const no = fits(s, 7169, undefined, NOW);
  assert.equal(no.reason, 'only 8 GB of the graphics card is free; the job needs 7 GB and 1 GB to spare');
  assert.equal(fits(s, 4096, undefined, NOW).fits, true);
  // need not given: half of 12 GB = 6 GB, so 7 GB must be free
  for (const none of [undefined, null, 0, -5, NaN]) {
    const r = fits(s, none, undefined, NOW);
    assert.equal(r.needMb, 6144, String(none));
    assert.equal(r.fits, true);
  }
  const tight = { cur: reading({ at: NOW, totalGb: 12, usedGb: 6 }), prev: null }; // 6 GB free, half-card need 6 GB + 1 GB margin
  assert.equal(fits(tight, undefined, undefined, NOW).fits, false);
  assert.equal(fits(tight, 5000, undefined, NOW).fits, true);
  assert.equal(fits(tight, 5000, { marginMb: 2048 }, NOW).fits, false, 'the margin is a setting');
  const full = { cur: reading({ at: NOW, totalGb: 12, usedGb: 12 }), prev: null };
  assert.equal(fits(full, 1, undefined, NOW).freeMb, 0);
});

test('a newest reading older than 120 s decides nothing: unknown for the outside test and the fit test', () => {
  const old = one(); // newest reading taken at NOW
  const later = NOW + GPU_DEFAULTS.maxSpanMs + 1;
  assert.equal(outsideUser(old, { now: NOW + GPU_DEFAULTS.maxSpanMs }).pid, 4242, 'still fresh at the limit');
  assert.equal(outsideUser(old, { now: later }), 'unknown');
  assert.equal(fits(old, 1000, undefined, NOW + GPU_DEFAULTS.maxSpanMs).fits, true);
  const f = fits(old, 1000, undefined, later);
  assert.equal(f.fits, null);
  assert.match(f.reason, /could not be read/);
  // a reading dated well in the future is not trusted either (a few seconds ahead is clock skew: see the skew tests)
  assert.equal(outsideUser(old, { now: NOW - FUTURE_SKEW_MS - 1 }), 'unknown');
  assert.equal(fits(old, 1000, undefined, NOW - FUTURE_SKEW_MS - 1).fits, null);
});

test('config: bad values keep the default, desktop replaces and desktopAdd extends the list', () => {
  const c = gpuConfig({ minMemMb: 'x', minUsePct: -1, quietMs: 5, desktop: ['A.exe', 7], desktopAdd: ['B.EXE'] });
  assert.equal(c.minMemMb, GPU_DEFAULTS.minMemMb);
  assert.equal(c.minUsePct, GPU_DEFAULTS.minUsePct);
  assert.equal(c.quietMs, 5);
  assert.deepEqual(c.desktop, ['a.exe', 'b.exe']);
  assert.deepEqual(gpuConfig(null).desktop, DESKTOP_PROGRAMS);
});

// ---------------------------------------------------------------- the shared sample file

const rawReply = (usedGb = 4) => ({ card: true, t: NOW, total: 12 * GB, used: usedGb * GB, procs: [{ p: 4242, n: 'bigapp.exe', s: 1, m: 2 * GB, e: { '3D': 10 } }] });

test('shared file missing: a new reading is taken and written; unreadable helper and no file is unknown (null)', async () => {
  const dir = dirOf();
  assert.equal(readSample(dir), null);
  assert.equal(readSample(join(dir, 'no-such-folder')), null);
  let reads = 0;
  const s = await takeSample({ dir, now: NOW, read: async () => { reads += 1; return rawReply(); } });
  assert.equal(reads, 1);
  assert.equal(s.cur.at, NOW);
  assert.equal(s.prev, null);
  assert.deepEqual(readSample(dir).cur, s.cur, 'the reading was shared through the file');
  const empty = dirOf();
  assert.equal(await takeSample({ dir: empty, now: NOW, read: async () => null }), null);
  assert.equal(await takeSample({ dir: empty, now: NOW, read: async () => { throw new Error('helper crashed'); } }), null);
  assert.equal(await takeSample({ dir: empty, now: NOW }), null);
});

test('two readers sharing one reading: the second finds the first one\'s file and does not read again', async () => {
  const dir = dirOf();
  let reads = 0;
  const read = async () => { reads += 1; return rawReply(); };
  const a = await takeSample({ dir, now: NOW, read });
  const b = await takeSample({ dir, now: NOW + 3000, read });
  assert.equal(reads, 1, 'one helper call for two waiting wrappers');
  assert.deepEqual(b, a);
  // after the shared reading is older than 5 s a new one is taken and the old one becomes the older half of the pair
  const c = await takeSample({ dir, now: NOW + 6000, read });
  assert.equal(reads, 2);
  assert.equal(c.prev.at, NOW);
  assert.equal(c.cur.at, NOW + 6000);
  // a reading under 5 s after the previous keeps the older half instead of replacing it by a too-close one
  const d = await takeSample({ dir, now: NOW + 12_000, read });
  assert.equal(d.prev.at, NOW + 6000);
  assert.equal(readSample(dir).prev.at, NOW + 6000);
});

test('a half written or wrong-shaped file is unknown, not an error; a failed reading beside it stays unknown', async () => {
  const dir = dirOf();
  const file = join(dir, GPU_SAMPLE_FILE);
  const good = JSON.stringify({ v: 1, cur: reading({ at: NOW, procs: [proc(4242, 'a.exe')] }), prev: null });
  for (const text of [good.slice(0, 40), '', '{', 'null', '[]', JSON.stringify({ v: 2, cur: reading({ at: NOW }) }),
    JSON.stringify({ v: 1, cur: { card: true, at: NOW } }), JSON.stringify({ v: 1, cur: { card: true, at: NOW, t: NOW, totalB: 1, usedB: 0, procs: 'x' } })]) {
    writeFileSync(file, text);
    assert.equal(readSample(dir), null, text.slice(0, 30));
    assert.equal(await takeSample({ dir, now: NOW, read: async () => null }), null);
  }
  writeFileSync(file, good);
  assert.ok(readSample(dir), 'positive control: the whole file reads');
  assert.equal(readSample(dir).prev, null);
});

test('an old shared reading is never returned when a new reading fails; one within 120 s still is', async () => {
  const dir = dirOf();
  const pair = pairOf({ rows: [{ pid: 4242, name: 'bigapp.exe', pct: 90, opts: {} }], end: NOW });
  assert.equal(writeSample(dir, pair), true);
  const failing = async () => null;
  assert.equal(await takeSample({ dir, now: NOW + 121_000, read: failing }), null, 'older than 120 s: unknown');
  assert.equal(await takeSample({ dir, now: NOW + 600_000, read: async () => { throw new Error('x'); } }), null);
  const kept = await takeSample({ dir, now: NOW + 60_000, read: failing });
  assert.equal(kept.cur.at, NOW, 'a reading from a minute ago may still decide');
  assert.equal(outsideUser(kept, { now: NOW + 60_000 }).pid, 4242);
  const fresh = await takeSample({ dir, now: NOW + 1000, read: failing });
  assert.equal(fresh.cur.at, NOW, 'a fresh shared reading needs no new one');
  // a clock that went backwards: the shared reading is in the future, so it is not trusted when the new one fails
  assert.equal(await takeSample({ dir, now: NOW - FUTURE_SKEW_MS - 1, read: failing }), null);
});

test('writeSample is atomic text: the file holds version 1, the newest and the older reading, and a bad folder is false', () => {
  const dir = dirOf();
  const pair = pairOf({ rows: [{ pid: 1, name: 'a.exe', pct: 1, opts: {} }] });
  assert.equal(writeSample(dir, pair), true);
  const text = JSON.parse(readFileSync(join(dir, GPU_SAMPLE_FILE), 'utf8'));
  assert.equal(text.v, 1);
  assert.equal(text.cur.at, pair.cur.at);
  assert.equal(text.prev.at, pair.prev.at);
  assert.equal(writeSample(join(dir, GPU_SAMPLE_FILE, 'inside-a-file'), pair), false);
});

// ---- a job must not wait for memory that no waiting can free -------------------------------------------------------

const cardOf = (procs, usedGb = 15.5) => ({ cur: reading({ at: NOW, totalGb: 16, usedGb, procs }), prev: null });
const need155 = 15.5 * 1024;

test('fit test: a job needing 15.5 GB of 16 GB, with only the desktop and its own processes on the card, starts tight', () => {
  const s = cardOf([proc(300, 'dwm.exe', { memMb: 1500 }), proc(7001, 'job.exe', { memMb: 14000 })]);
  assert.equal(fits(s, need155, undefined, NOW).fits, false, 'without ownPids the old rule holds');
  const r = fits(s, need155, undefined, NOW, { ownPids: [7001] });
  assert.equal(r.fits, true);
  assert.equal(r.tight, true);
  assert.match(r.reason, /no other program holds 1 GB or more/);
  assert.equal(fits(cardOf([proc(300, 'dwm.exe', { memMb: 1500 })]), need155, undefined, NOW, { ownPids: [] }).tight, true, 'the desktop never holds a job back');
});

test('fit test: an idle program that could go away and holds 1 GB or more still holds the job back; one under 1 GB does not', () => {
  const idle = cardOf([proc(300, 'dwm.exe', { memMb: 1500 }), proc(7001, 'job.exe', { memMb: 4000 }), proc(8001, 'bigapp.exe', { memMb: 10000 })]);
  const a = fits(idle, need155, undefined, NOW, { ownPids: [7001] });
  assert.equal(a.fits, false);
  assert.equal(a.tight, undefined);
  assert.match(a.reason, /^only /);
  const edge = (mb) => cardOf([proc(300, 'dwm.exe', { memMb: 1500 }), proc(7001, 'job.exe', { memMb: 13000 }), proc(8001, 'bigapp.exe', { memMb: mb })]);
  assert.equal(fits(edge(1024), need155, undefined, NOW, { ownPids: [7001] }).fits, false, '1024 MB holds');
  assert.equal(fits(edge(1023), need155, undefined, NOW, { ownPids: [7001] }).tight, true, 'under 1024 MB does not');
  assert.equal(fits(edge(1024), need155, { holdMb: 2048 }, NOW, { ownPids: [7001] }).tight, true, 'the limit is a setting');
});

test('fit test: another queue job (not in ownPids) counts as holding the card; a program with no memory figure does not', () => {
  const s = cardOf([proc(300, 'dwm.exe', { memMb: 1500 }), proc(7001, 'job.exe', { memMb: 9000 }), proc(7002, 'python.exe', { memMb: 5000 })]);
  assert.equal(fits(s, need155, undefined, NOW, { ownPids: [7001] }).fits, false);
  assert.equal(fits(s, need155, undefined, NOW, { ownPids: [7001, 7002] }).tight, true);
  const odd = cardOf([proc(300, 'dwm.exe', { memMb: 1500 }), proc(7001, 'job.exe', { memMb: 14000 }), proc(8001, 'bigapp.exe', { memMb: null })]);
  assert.equal(fits(odd, need155, undefined, NOW, { ownPids: [7001] }).tight, true);
});

test('fit test: when the memory is free, the result is plain true without tight; an unreadable card stays null', () => {
  const free = cardOf([proc(300, 'dwm.exe', { memMb: 1500 })], 1.5);
  const r = fits(free, 4096, undefined, NOW, { ownPids: [] });
  assert.equal(r.fits, true);
  assert.equal(r.tight, undefined);
  assert.equal(fits({ cur: null }, 4096, undefined, NOW, { ownPids: [] }).fits, null);
});
