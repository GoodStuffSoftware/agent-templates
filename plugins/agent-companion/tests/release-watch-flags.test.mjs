// 0.36.20 release-watch flags: each open flag names the release whose window it was found in, and its own start.
// A check of the older release used to lend its label to a number measured on the newer one, and every later flag showed the start of the first.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const HOUR = 3600e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const T2 = T + 3 * HOUR;
const iso = (t) => new Date(t).toISOString();

let tmp; let state; let claude;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwf-'));
  state = join(tmp, 'ac'); claude = join(tmp, 'claude');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk'); delete process.env.AGENT_COMPANION_FAKE_NOW;
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_MIN_WINDOW_MINUTES = '20';
});
const W = await import('../scripts/release-watch.mjs');
const S = await import('../hooks/lib/release-watch-state.mjs');
const file = (n) => join(state, 'state', n);
const inst = (version, at) => ({ plugins: { 'agent-companion@x': [{ version, lastUpdated: iso(at) }] } });
const none = () => null;

// Invented metrics: a clean release, one with a queue-denied flag, one with a no-final-status flag as well.
const base = { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 0.8, p90: 2 }, peakCtxP90: 100000, over110kPct: 10, over150kPct: 0, noStatusPct: 5, noStatusFinished: 40, partialPct: 10, blockedPct: 1, hookErrorWorkersPct: 40, apiErrorWorkers: 0, apiNonUsageWorkers: 0 };
const gate = (denied, decisions) => ({ 'gate:denied': { since: denied, base: 10, per100spawns: { since: 0, base: 0 } }, 'gate:rewritten': { since: decisions - denied, base: 30, per100spawns: { since: 0, base: 0 } } });
function metrics({ denied = 0, noStatus = 5 } = {}) {
  const w = { ...base, noStatusPct: noStatus };
  return {
    spawns: { since: 100, base: 700, perHour: { since: 10, base: 10 } }, span: { since: 10, base: 168 },
    telemetry: denied ? gate(denied, 40) : {}, bash: { since: { n: 300, realFails: 12, realFailPct: 4, refusals: 0, refusalPer100: 0 }, base: { n: 500, realFails: 20, realFailPct: 4, refusals: 0, refusalPer100: 0 } }, bashExit: {}, activeHours: { since: 10, base: 100 },
    queueClears: { since: 0, base: 5, perHour: { since: 0, base: 0.03 } },
    workers: { since: { ...w }, base: { ...base } }, hookSignatures: { since: {}, base: {} },
  };
}
// The chain's analysis: the whole chain, and the same numbers split by release (only the newer release's own window carries the problem).
const chain = (over, newer) => ({ ...metrics(over), byVersion: { '1.0.0': metrics(), '1.1.0': metrics(newer) } });

// ---- 1 new flags: the release whose own window flagged them, and their own start ----
test('1a a number measured on the newer release is listed under the newer release, though only the older release had a check due', () => {
  W.tick({ at: T + HOUR, installed: inst('1.0.0', T), run: none, standingRun: none });
  const at = T2 + 40 * 60e3; // the newer release has no check due yet; the older one's +2h check is
  const r = W.tick({ at, installed: inst('1.1.0', T2), run: () => chain({ denied: 25 }, { denied: 25 }), standingRun: none });
  assert.equal(r.verdict, 'flag');
  const f = S.readFlag();
  const q = f.flags.find((x) => x.name === 'queue-denied');
  assert.deepEqual(q.flaggedOn, ['1.1.0']); assert.equal(q.version, '1.1.0'); assert.equal(q.raisedAt, iso(at));
  const row = S.readRows().filter((x) => x.event === 'check').pop();
  assert.deepEqual(row.releases.map((x) => x.version), ['1.0.0'], 'only the older release had a check due');
  assert.equal(f.version, '1.0.0', 'the episode keeps the release the check belonged to');
  assert.deepEqual(row.flags.find((x) => x.name === 'queue-denied').flaggedOn, ['1.1.0']);
  const d = W.statusData(at + 1000);
  assert.deepEqual(d.versions.find((v) => v.version === '1.1.0').flags.map((x) => x.kind), ['queue-denied']);
  assert.deepEqual(d.versions.find((v) => v.version === '1.0.0').flags, [], 'nothing under the older release');
});

test('1b a flag raised later has its own start, not the start of the first; an open flag keeps its own', () => {
  W.tick({ at: T + HOUR, installed: inst('1.0.0', T), run: none, standingRun: none });
  const a1 = T2 + 40 * 60e3; const a2 = T2 + 5 * HOUR;
  W.tick({ at: a1, installed: inst('1.1.0', T2), run: () => chain({ denied: 25 }, { denied: 25 }), standingRun: none });
  W.tick({ at: a2, installed: inst('1.1.0', T2), run: () => chain({ denied: 25, noStatus: 40 }, { denied: 25, noStatus: 40 }), standingRun: none });
  const by = Object.fromEntries(S.readFlag().flags.map((x) => [x.name, x]));
  assert.equal(by['queue-denied'].raisedAt, iso(a1), 'the first flag keeps its start');
  assert.equal(by['no-final-status'].raisedAt, iso(a2), 'the later flag starts when it was raised');
  const v = W.statusData(a2 + 1000).versions.find((x) => x.version === '1.1.0');
  assert.deepEqual(Object.fromEntries(v.flags.map((x) => [x.kind, x.since])), { 'queue-denied': iso(a1), 'no-final-status': iso(a2) });
  assert.match(W.status(a2 + 1000), new RegExp(`no-final-status=40[^;]*raised ${iso(a2).slice(0, 16)}Z`));
});

// ---- 2 flags stored before 0.36.20: read right, never rewritten ----
const rowAt = (at, label, flags, over = {}) => ({ at: iso(at), event: 'check', T: iso(T), version: '1.0.0', check: 1, label, verdict: 'flag', flags, window: { from: iso(at - HOUR), to: iso(at) }, byVersion: { '1.0.0': {}, '1.1.0': {} }, ...over });
const legacy = (name, value, versions, extra = {}) => ({ name, value, level: value, limit: 1, detail: '', n: 40, events: 9, base: 1, versions, confirmed: false, version: '1.0.0', check: '+4h', ...extra });
function storeLegacy() {
  const r1 = T2 + 1 * HOUR; const r2 = T2 + 2 * HOUR; const r3 = T2 + 3 * HOUR;
  // a flag stored by the old check: the oldest due release as `version`, the numbers per release in `versions`, no window, no start of its own
  const stored = { v: 2, version: '1.0.0', T: iso(T), chain: iso(T), check: '+4h', flags: [legacy('no-final-status', 20, { '1.1.0': 20 }), legacy('units-p90', 2.8, { '1.0.0': 1.1, '1.1.0': 2.8 })], openedAt: iso(r1), notifiedAt: null, ackedAt: null, clearedAt: null, cooldown: {} };
  writeFileSync(file('release-watch-flag.json'), JSON.stringify(stored));
  const rows = [
    rowAt(r1, '+1h', [{ name: 'no-final-status', value: 18, versions: { '1.0.0': 18 } }], { version: '1.0.0' }),
    rowAt(r2, '+2h', [{ name: 'no-final-status', value: 20, versions: { '1.1.0': 20 } }], { version: '1.0.0' }),
    rowAt(r3, '+4h', [{ name: 'units-p90', value: 2.8, versions: { '1.0.0': 1.1, '1.1.0': 2.8 } }, { name: 'no-final-status', value: 20, versions: { '1.1.0': 20 } }], { version: '1.0.0' }),
  ];
  writeFileSync(file('release-watch-checks.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
  writeFileSync(file('release-watch-run.json'), JSON.stringify({ v: 2, baseAnchor: T, status: 'watching', releases: [{ version: '1.0.0', T, due: [T + HOUR], done: [], status: 'watching' }, { version: '1.1.0', T: T2, due: [T2 + HOUR], done: [], status: 'watching' }] }));
  return { r1, r2, r3 };
}

test('2a a flag stored with the older release is read under the release its numbers came from, with the window and start of that release', () => {
  const { r2, r3 } = storeLegacy();
  const rs = Object.fromEntries(S.resolveFlags(S.readFlag(), S.readRows()).map((x) => [x.name, x]));
  assert.equal(rs['no-final-status'].release, '1.1.0');
  assert.equal(rs['no-final-status'].raisedAt, iso(r2), 'the first check that raised it on 1.1.0 (the 1.0.0 check before it was a different release)');
  assert.deepEqual(rs['no-final-status'].window, { from: iso(r3 - HOUR), to: iso(r3) }, 'the window of the check that raised this value');
  assert.equal(rs['no-final-status'].check, '+4h');
  assert.equal(rs['units-p90'].release, '1.1.0', 'the release with the highest value');
});

test('2b status and the data list a stored flag under its own release with its own start, and the stored file is not rewritten', () => {
  const { r2, r3 } = storeLegacy();
  const before = readFileSync(file('release-watch-flag.json'), 'utf8');
  const d = W.statusData(r3 + 1000);
  const v11 = d.versions.find((v) => v.version === '1.1.0'); const v10 = d.versions.find((v) => v.version === '1.0.0');
  assert.deepEqual(v11.flags.map((x) => x.kind).sort(), ['no-final-status', 'units-p90']); assert.deepEqual(v10.flags, []);
  assert.equal(v11.flags.find((x) => x.kind === 'no-final-status').since, iso(r2));
  assert.match(v11.flags.find((x) => x.kind === 'no-final-status').detail, new RegExp(`window ${iso(r3 - HOUR).slice(0, 16)}Z to ${iso(r3).slice(0, 16)}Z`));
  assert.match(W.status(r3 + 1000), new RegExp(`no-final-status=20[^;]*\\[1\\.1\\.0, \\+4h, window[^\\]]*raised ${iso(r2).slice(0, 16)}Z\\]`));
  assert.equal(readFileSync(file('release-watch-flag.json'), 'utf8'), before, 'reading never writes the flag file');
});

test('2c a stored flag that carries no number per release, from a check that covered several releases, is said to be unplaced, not put under the check\'s lead', () => {
  const r1 = T2 + HOUR;
  const f = { v: 2, version: '1.0.0', T: iso(T), chain: iso(T), check: '+1h', flags: [{ name: 'queue-denied', value: 62.5, level: 62.5, detail: 'x', confirmed: false, version: '1.0.0', check: '+1h' }], openedAt: iso(r1), clearedAt: null, ackedAt: null, cooldown: {} };
  writeFileSync(file('release-watch-flag.json'), JSON.stringify(f));
  writeFileSync(file('release-watch-checks.jsonl'), JSON.stringify(rowAt(r1, '+1h', [{ name: 'queue-denied', value: 62.5 }])) + '\n');
  writeFileSync(file('release-watch-run.json'), JSON.stringify({ v: 2, baseAnchor: T, status: 'watching', releases: [{ version: '1.0.0', T, due: [T + HOUR], done: [], status: 'watching' }, { version: '1.1.0', T: T2, due: [T2 + HOUR], done: [], status: 'watching' }] }));
  const x = S.resolveFlags(S.readFlag(), S.readRows())[0];
  assert.equal(x.release, null); assert.equal(x.releaseBasis, 'unplaced');
  const d = W.statusData(r1 + 1000);
  assert.deepEqual(d.versions.flatMap((v) => v.flags), [], 'under no release');
  assert.deepEqual(d.unplaced.map((y) => y.kind), ['queue-denied']);
  assert.match(W.status(r1 + 1000), /queue-denied=62\.5[^;]*release not known/);
  assert.match(W.flagsOnlyText(d), /^\?: queue-denied /);
});

test('2d a stored flag from a single-release check keeps the release it was stored with (nothing to doubt)', () => {
  const r1 = T + HOUR;
  const f = { v: 2, version: '1.0.0', T: iso(T), chain: iso(T), check: '+1h', flags: [{ name: 'queue-denied', value: 62.5, level: 62.5, detail: 'x', confirmed: false }], openedAt: iso(r1), clearedAt: null, ackedAt: null, cooldown: {} };
  writeFileSync(file('release-watch-flag.json'), JSON.stringify(f));
  writeFileSync(file('release-watch-checks.jsonl'), JSON.stringify(rowAt(r1, '+1h', [{ name: 'queue-denied', value: 62.5 }], { byVersion: undefined })) + '\n');
  writeFileSync(file('release-watch-run.json'), JSON.stringify({ v: 2, baseAnchor: T, status: 'watching', releases: [{ version: '1.0.0', T, due: [T + HOUR], done: [], status: 'watching' }] }));
  const x = S.resolveFlags(S.readFlag(), S.readRows())[0];
  assert.equal(x.release, '1.0.0'); assert.equal(x.releaseBasis, 'stored'); assert.equal(x.raisedAt, iso(r1));
  assert.deepEqual(W.statusData(r1 + 1000).versions[0].flags.map((y) => y.kind), ['queue-denied']);
});
