// A due check held back by the minimum window says so (status, JSON), each tick leaves one small record, and one analysis reads each large log once.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const W = await import('../scripts/release-watch.mjs');
const S = await import('../hooks/lib/release-watch-state.mjs');
const HOUR = 3600e3; const MIN = 60e3;
const T = Date.parse('2026-03-01T10:00:00Z');
const T2 = T + 90 * MIN; // a second install, 90 minutes after the first
const iso = (t) => new Date(t).toISOString();
const inst = (...ts) => ({ plugins: { 'agent-companion@x': ts.map((t, i) => ({ version: `1.0.${i}`, lastUpdated: iso(t) })) } });
const quiet = () => {
  const w = { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 0.8, p90: 2 }, peakCtxP90: 100000, over110kPct: 10, over150kPct: 0, noStatusPct: 5, partialPct: 10, blockedPct: 1, hookErrorWorkersPct: 40, apiErrorWorkers: 0, apiNonUsageWorkers: 0 };
  return {
    spawns: { since: 100, base: 700, perHour: { since: 10, base: 10 } }, span: { since: 10, base: 168 }, telemetry: {},
    bash: { since: { n: 300, realFails: 12, realFailPct: 4, refusals: 0, refusalPer100: 0 }, base: { n: 500, realFails: 20, realFailPct: 4, refusals: 0, refusalPer100: 0 } }, bashExit: {}, activeHours: { since: 10, base: 100 },
    queueClears: { since: 0, base: 5, perHour: { since: 0, base: 0.03 } }, workers: { since: { ...w }, base: { ...w } }, hookSignatures: { since: {}, base: {} },
  };
};

let tmp; let state;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rw-wait-'));
  state = join(tmp, 'ac'); mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(tmp, 'claude', 'plugins'), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude'); process.env.AGENT_COMPANION_STATE_DIR = state; delete process.env.AGENT_COMPANION_FAKE_NOW;
});
const file = (n) => join(state, 'state', n);
const rec = () => JSON.parse(readFileSync(file('release-watch-tick.json'), 'utf8'));
const rows = () => (existsSync(file('release-watch-checks.jsonl')) ? readFileSync(file('release-watch-checks.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
// First release checked at +1h (conclusive), a second one installed at +90 min: the first release's check 2 (due +2h) must wait for +150 min.
const armed = () => {
  W.tick({ at: T + HOUR, installed: inst(T), run: quiet });
  W.tick({ at: T + 95 * MIN, installed: inst(T, T2), run: quiet });
};

test('waiting: status and JSON say a due check is held back, with the times', () => {
  armed();
  const at = T + 130 * MIN;
  const txt = W.status(at);
  assert.match(txt, /release 1\.0\.0 installed 2026-03-01T10:00:00\.000Z: .*check 2 due since 12:00Z, waiting until 12:30Z \(less than 60 minutes since the last check or the newest install\)/);
  assert.doesNotMatch(txt.split('\n').find((l) => l.startsWith('release 1.0.1')), /waiting/, 'its own first check is not due yet');
  const j = JSON.parse(W.status(at, { json: true }));
  assert.deepEqual(j.waiting, [{ version: '1.0.0', check: 2, dueSince: iso(T + 2 * HOUR), until: iso(T2 + HOUR), minutes: 60 }]);
  const d = W.statusData(at);
  assert.deepEqual(d.versions[0].check.waiting, { dueSince: iso(T + 2 * HOUR), until: iso(T2 + HOUR), minutes: 60 });
  assert.match(W.summaryText(d), /check 2 of 8 next 2026-03-01T12:00Z, check 2 due since 12:00Z, waiting until 12:30Z/);
  assert.equal(d.versions[1].check.waiting, undefined);
});

test('waiting: the first tick after the window runs the check; nothing waits then', () => {
  armed();
  assert.equal(W.tick({ at: T + 149 * MIN, installed: inst(T, T2), run: quiet }).ran, false);
  const r = W.tick({ at: T + 150 * MIN, installed: inst(T, T2), run: quiet });
  assert.equal(r.ran, true); assert.ok(r.checks.length > 0);
  assert.deepEqual(JSON.parse(W.status(T + 151 * MIN, { json: true })).waiting, []);
});

test('waiting: an install moves the waiting time of an older release', () => {
  W.tick({ at: T + HOUR, installed: inst(T), run: quiet });
  const run = JSON.parse(readFileSync(file('release-watch-run.json'), 'utf8'));
  assert.equal(W.checkWait(run, T + 2 * HOUR).waiting, false, 'an hour after the last check, no later install: the check runs');
  const T3 = T + 125 * MIN;
  W.tick({ at: T3 + MIN, installed: inst(T, T3), run: quiet }); // a newer install joins the chain; the older release's check 2 has just come due
  const run2 = JSON.parse(readFileSync(file('release-watch-run.json'), 'utf8'));
  const w = W.checkWait(run2, T3 + 5 * MIN);
  assert.equal(w.waiting, true); assert.equal(w.until, T3 + HOUR);
  assert.equal(W.waitingCheck(run2, run2.releases[0], T3 + 5 * MIN).until, iso(T3 + HOUR));
});

test('tick record: a waiting tick, a checking tick', () => {
  armed();
  W.tick({ at: T + 130 * MIN, installed: inst(T, T2), run: quiet });
  let r = rec();
  assert.equal(r.startedAt, iso(T + 130 * MIN)); assert.equal(r.pid, process.pid); assert.equal(r.analyses, 0);
  assert.equal(r.did, `waiting until ${iso(T2 + HOUR)}`); assert.ok(r.endedAt && r.ms >= 0); assert.deepEqual(r.checks, []);
  W.tick({ at: T + 150 * MIN, installed: inst(T, T2), run: quiet });
  r = rec();
  assert.equal(r.did, 'checked'); assert.equal(r.analyses, 1); assert.ok(r.checks.length > 0);
  W.tick({ at: T + 160 * MIN, installed: inst(T, T2), run: quiet });
  assert.equal(rec().did, 'no check due');
  assert.match(W.tickLine(rec()), /^last tick 2026-03-01T12:40Z: \d+ ms, 0 analyses, no check due$/);
  assert.match(W.status(T + 161 * MIN), /last tick 2026-03-01T12:40Z/);
  assert.equal(rows().filter((x) => x.event === 'tick-unfinished').length, 0, 'no row per tick');
});

test('tick record: no install is "not watching"', () => {
  W.tick({ at: T, installed: {}, run: quiet });
  assert.equal(rec().did, 'not watching');
});

test('tick record: an unfinished tick is kept once and logged once', () => {
  writeFileSync(file('release-watch-tick.json'), JSON.stringify({ startedAt: iso(T), pid: 2147483000, version: '9.9.9' })); // a process that does not exist
  W.tick({ at: T + 10 * MIN, installed: inst(T), run: quiet });
  let r = rec();
  assert.deepEqual(r.unfinished, { startedAt: iso(T), pid: 2147483000, version: '9.9.9', neverFinished: true });
  assert.equal(rows().filter((x) => x.event === 'tick-unfinished').length, 1);
  W.tick({ at: T + 20 * MIN, installed: inst(T), run: quiet });
  r = rec();
  assert.equal(r.unfinished.startedAt, iso(T), 'the fact stays in the record');
  assert.equal(rows().filter((x) => x.event === 'tick-unfinished').length, 1, 'logged once');
  assert.match(W.tickLine(r), /an earlier tick started 2026-03-01T10:00Z never finished/);
  // a record older than 30 minutes counts even when its process is alive (this one)
  writeFileSync(file('release-watch-tick.json'), JSON.stringify({ startedAt: iso(T), pid: process.ppid, version: '1' }));
  W.tick({ at: T + 45 * MIN, installed: inst(T), run: quiet });
  assert.equal(rows().filter((x) => x.event === 'tick-unfinished').length, 2);
  // a recent record of a live process is a tick still running: not reported
  writeFileSync(file('release-watch-tick.json'), JSON.stringify({ startedAt: iso(T + 50 * MIN), pid: process.ppid, version: '1' }));
  W.tick({ at: T + 55 * MIN, installed: inst(T), run: quiet });
  assert.equal(rows().filter((x) => x.event === 'tick-unfinished').length, 2);
});

test('tick record: an unwritable state folder never breaks the tick', () => {
  const blocker = join(tmp, 'blocker'); writeFileSync(blocker, 'x');
  process.env.AGENT_COMPANION_STATE_DIR = blocker; // a file where the folder should be: every write fails
  let r;
  assert.doesNotThrow(() => { r = W.tick({ at: T + HOUR, installed: inst(T), run: quiet }); });
  assert.equal(r.installed, true);
  assert.equal(S.writeJson(S.paths().tick, { a: 1 }), false);
});

test('analyze reads each large log once for three releases', () => {
  const tel = join(tmp, 'tel'); mkdirSync(tel); mkdirSync(join(tmp, 'proj'));
  const t0 = T - 3 * 24 * HOUR;
  const row = (i, extra) => JSON.stringify({ at: iso(t0 + i * HOUR), session_id: `s${i % 3}`, ...extra });
  writeFileSync(join(tel, 'bash-exit.jsonl'), [0, 1, 2, 30, 80].map((i) => row(i, { caller_is_subagent: false })).join('\n') + '\n');
  writeFileSync(join(tel, 'git-brief.jsonl'), [0, 5, 40].map((i) => row(i, { event: 'inject-session' })).join('\n') + '\n');
  const releases = [{ version: 'a', T: T - 2 * HOUR }, { version: 'b', T: T - HOUR }, { version: 'c', T }];
  const before = W.leadReads.n;
  const m = W.analyze({ T, nowMs: T + 5 * HOUR, winFrom: T - 2 * HOUR, baseFrom: t0, baseTo: T - 2 * HOUR, releases, telDir: tel, projectsDir: join(tmp, 'proj'), clearsFiles: [], holds: [] });
  assert.equal(W.leadReads.n - before, 2, 'one read of bash-exit and one of git-brief, not one per release');
  assert.ok(m.delegationLead && m.delegationLead.sources.length === 2);
  assert.ok(Object.keys(m.byVersion || {}).length >= 2, 'the per-release blocks ran');
});

test('status CLI: the default text prints the tick line and the waiting fact', async () => {
  const { spawnSync } = await import('node:child_process');
  armed();
  W.tick({ at: T + 130 * MIN, installed: inst(T, T2), run: quiet });
  writeFileSync(join(tmp, 'claude', 'plugins', 'installed_plugins.json'), JSON.stringify(inst(T, T2)));
  const env = { ...process.env, AGENT_COMPANION_FAKE_NOW: iso(T + 131 * MIN) };
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'release-watch.mjs'), 'status'], { env, encoding: 'utf8', windowsHide: true });
  assert.match(r.stdout, /waiting until 12:30Z/); assert.match(r.stdout, /last tick 2026-03-01T12:10Z: \d+ ms, 0 analyses, waiting until 2026-03-01T12:30:00\.000Z/);
});
