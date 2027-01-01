// A recompute of a usage day never replaces a stored part with one worked out from FEWER source files: the stored part stays, the other parts
// refresh, and the result says why. Synthetic facts and transcripts in a temp dir; invented ids only.
import { makeFixture } from './helpers.mjs'; // sandboxes state paths first (see isolate.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAnalysis, readResult, resultPath, RUNNER_VERSION } from '../scripts/lib/usage/runner.mjs';
import { readFewer, keepFewer, keptText, sourcesOf, carryStored } from '../scripts/lib/usage/keep.mjs';

const SPEC = { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 };
const OPUS = 'claude-opus-5-5';
const NOW = Date.parse('2026-12-14T12:00:00Z');
const DAY = '2026-12-12';
const zero = () => [0, 0, 0, 0, 0, 0];
const tok = (u) => [u, 0, 0, 0, 0, 1];
const boundary = (sid, ts) => JSON.stringify({
  type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', timestamp: ts, sessionId: sid, version: '2.1.326',
  compactMetadata: { trigger: 'auto', preTokens: 200000, postTokens: 20000 },
});

function setup(fx) {
  const root = join(fx.dir, 'root');
  const factsDir = join(root, 'state', 'usage-facts');
  const tdir = join(fx.dir, 'transcripts');
  mkdirSync(factsDir, { recursive: true });
  mkdirSync(join(tdir, 'proj-a'), { recursive: true });
  const writeFacts = (u = 20) => writeFileSync(join(factsDir, `${DAY}.json`), JSON.stringify({
    schema: 'agent-companion/usage-facts', factsVersion: 1, extractorVersion: 2, day: DAY, from: `${DAY}T08:00:00.000Z`, to: '2026-12-13T08:00:00.000Z',
    dataThrough: '2026-12-13T07:59:00.000Z', scanFrom: `${DAY}T08:00:00.000Z`, computedAt: '2026-12-13T09:00:00.000Z', weightsUsed: { [OPUS]: SPEC },
    rows: [{
      hour: `${DAY}T10:00:00.000Z`, sid: 'sess-a', proj: 'proj-a', cwd: null, tok: { [OPUS]: { m: tok(u), s: zero() } },
      pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0,
    }],
    spawns: [],
  }));
  writeFacts();
  const tpath = join(tdir, 'proj-a', 'sess-a.jsonl');
  const compactions = (n) => writeFileSync(tpath, `${Array.from({ length: n }, (_, i) => boundary('sess-a', `${DAY}T1${i}:30:00Z`)).join('\n')}\n`);
  const run = (extra = {}) => runAnalysis({
    root, nowT: NOW, metrics: () => null, cwds: [],
    efficiency: { git: () => null, transcriptsRoot: tdir, accountHistory: [], pluginVersion: '0.31.58', spawnRows: new Map(), settings: () => ({ window: 250000 }) }, ...extra,
  });
  return { root, tpath, compactions, run, writeFacts };
}

const edit = (root, fn) => {
  const p = resultPath(root, DAY);
  const r = JSON.parse(readFileSync(p, 'utf8'));
  fn(r);
  writeFileSync(p, `${JSON.stringify(r, null, 2)}\n`);
};

test('transcripts gone and the day recomputed because its input digest changed: the stored compactions stay, the other parts refresh, the result says why', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    const first = readResult(s.root, DAY);
    assert.equal(first.efficiency.compactions.total, 2);
    assert.equal(first.efficiency.compactions.sources.read, 1);
    assert.equal(first.kept, undefined);
    rmSync(s.tpath);
    s.writeFacts(40); // changes the digest
    const r = s.run();
    assert.deepEqual(r.computed, [DAY]);
    const now = readResult(s.root, DAY);
    assert.equal(now.efficiency.compactions.total, 2, 'the stored figure stays');
    assert.notEqual(now.totals.units, first.totals.units, 'the facts-based figures refresh');
    assert.equal(now.kept.length, 1);
    assert.equal(now.kept[0].part, 'efficiency.compactions');
    assert.equal(now.kept[0].gone, 1);
    assert.equal(now.kept[0].of, 1);
    assert.match(keptText(now.kept), /lead compaction counts kept: 1 of 1 source files are gone, stored value of 2026-12-14/);
    assert.ok(now.summary.lines.some((l) => /kept: 1 of 1 source files are gone/.test(l)), 'one line of the report');
  } finally { fx.cleanup(); }
});

test('a new runner version (same inputs) keeps the stored compactions and keeps it as stored', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    rmSync(s.tpath);
    edit(s.root, (r) => { r.runnerVersion = RUNNER_VERSION - 1; });
    s.run();
    const now = readResult(s.root, DAY);
    assert.equal(now.runnerVersion, RUNNER_VERSION);
    assert.equal(now.efficiency.compactions.total, 2);
    assert.ok(now.kept && now.kept.some((k) => k.part === 'efficiency.compactions' && k.gone === 1 && k.of === 1), 'the reused part is compared with the transcripts still there: the note appears');
  } finally { fx.cleanup(); }
});

test('a new runner version (same inputs) with the transcripts still there says nothing', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    edit(s.root, (r) => { r.runnerVersion = RUNNER_VERSION - 1; });
    s.run();
    const now = readResult(s.root, DAY);
    assert.equal(now.runnerVersion, RUNNER_VERSION);
    assert.equal(now.kept, undefined);
  } finally { fx.cleanup(); }
});

test('an earlier note stays while the transcript is gone, and a day whose transcript is back is read again and loses the note', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    const saved = readFileSync(s.tpath, 'utf8');
    rmSync(s.tpath);
    edit(s.root, (r) => { r.runnerVersion = RUNNER_VERSION - 1; });
    s.run();
    assert.ok(readResult(s.root, DAY).kept, 'noted once');
    edit(s.root, (r) => { r.runnerVersion = RUNNER_VERSION - 1; });
    s.run();
    let now = readResult(s.root, DAY);
    assert.ok(now.kept && now.kept.some((k) => k.part === 'efficiency.compactions'), 'the note is still there on the next run under a new version');
    assert.equal(now.efficiency.compactions.total, 2);
    writeFileSync(s.tpath, saved);
    edit(s.root, (r) => { r.runnerVersion = RUNNER_VERSION - 1; });
    s.run();
    now = readResult(s.root, DAY);
    assert.equal(now.kept, undefined, 'the sources are back: the part was read again and the note is gone');
    assert.equal(now.efficiency.compactions.unreadable, 0);
    assert.equal(now.efficiency.compactions.total, 2);
  } finally { fx.cleanup(); }
});

test('a kept compactions part and the build marker of the day agree', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    assert.equal(readResult(s.root, DAY).efficiency.markers.values.claudeCode, '2.1.326');
    rmSync(s.tpath);
    s.writeFacts(30);
    s.run();
    const now = readResult(s.root, DAY);
    assert.ok(now.kept && now.kept.some((k) => k.part === 'efficiency.compactions'));
    assert.deepEqual(now.efficiency.compactions.versions, { '2.1.326': 1 });
    assert.equal(now.efficiency.markers.values.claudeCode, '2.1.326', 'the marker names the builds of the kept part, not n/a');
  } finally { fx.cleanup(); }
});

test('--force keeps the stored compactions when the transcripts are gone; a second run does not compute the day again', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    rmSync(s.tpath);
    const r = s.run({ force: true });
    assert.deepEqual(r.computed, [DAY]);
    const now = readResult(s.root, DAY);
    assert.equal(now.efficiency.compactions.total, 2);
    assert.equal(now.kept.length, 1);
    const again = s.run();
    assert.deepEqual(again.computed, [], 'a kept day is not recomputed for nothing');
    assert.equal(again.retried, 0);
    const bytes = readFileSync(resultPath(s.root, DAY), 'utf8');
    s.run();
    assert.equal(readFileSync(resultPath(s.root, DAY), 'utf8'), bytes);
  } finally { fx.cleanup(); }
});

test('more transcripts readable than before: the new value wins and the old one goes to valueHistory', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.run(); // no transcript: 0 of 1 read, unreadable 1
    assert.equal(readResult(s.root, DAY).efficiency.compactions.total, 0);
    s.compactions(3);
    s.run({ force: true });
    const now = readResult(s.root, DAY);
    assert.equal(now.efficiency.compactions.total, 3);
    assert.equal(now.kept, undefined);
    assert.ok(Array.isArray(now.valueHistory) && now.valueHistory.length >= 1, 'the replaced value is kept in the history');
  } finally { fx.cleanup(); }
});

test('a day stored before the count existed is protected from what it holds (its unreadable count)', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    edit(s.root, (r) => { for (const k of Object.keys(r.efficiency)) if (r.efficiency[k] && r.efficiency[k].sources) delete r.efficiency[k].sources; });
    rmSync(s.tpath);
    s.run({ force: true });
    const now = readResult(s.root, DAY);
    assert.equal(now.efficiency.compactions.total, 2);
    assert.equal(now.kept[0].gone, 1);
    assert.equal(typeof now.kept[0].storedAt === 'string' || now.kept[0].storedAt === null, true);
  } finally { fx.cleanup(); }
});

test('a day with nothing stored is computed as before, with its incomplete mark and no kept note', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.run();
    const now = readResult(s.root, DAY);
    assert.equal(now.kept, undefined);
    assert.equal(now.incomplete.files, 1);
    assert.equal(now.efficiency.compactions.unreadable, 1);
  } finally { fx.cleanup(); }
});

test('the count of each part: landings, opus rows, handoff rows and accounts; fewer keeps the stored part and only that part', () => {
  const repos = (n, bad = 0) => ({ repos: Array.from({ length: n }, (_, i) => ({ label: `r${i}`, landings: i < bad ? null : 2 })), totalLandings: 4 });
  assert.deepEqual(sourcesOf('landings', repos(3)), { read: 3, total: 3 });
  assert.equal(readFewer('landings', repos(3), repos(2)), true);
  assert.equal(readFewer('landings', repos(3), repos(3, 1)), true, 'a repository that could not be read counts as fewer');
  assert.equal(readFewer('landings', repos(2), repos(3)), false);
  assert.equal(readFewer('landings', repos(2), repos(2)), false);
  assert.equal(readFewer('landings', repos(2), { gap: 'could not be measured' }), true);
  assert.equal(readFewer('landings', repos(2), { deferred: true }), false, 'a run that ran out of time says nothing');
  assert.equal(readFewer('landings', { gap: 'x' }, repos(0)), false, 'nothing stored: the new value wins');
  assert.equal(readFewer('opus', { opusSpawns: 4, spawnsWithoutGuardRow: 0 }, { opusSpawns: 4, spawnsWithoutGuardRow: 2 }), true);
  assert.equal(readFewer('handoff', { rows: 9 }, { rows: 4 }), true);
  assert.equal(readFewer('handoff', { rows: 9 }, { gap: 'no handoff-limit.jsonl' }), true);
  assert.equal(readFewer('accounts', { single: false, rows: [{ account: 'a1' }] }, { single: true }), true);
  // a stored block that cannot be counted: a new reading with a gap or unreadable sources where the stored one had none counts as fewer
  assert.equal(readFewer('compactions', { total: 2 }, { gap: 'no transcripts folder' }), true);
  assert.equal(readFewer('compactions', { total: 2 }, { total: 2, unreadable: 1 }), true);
  assert.equal(readFewer('compactions', { total: 2 }, { total: 2 }), false);
  const prior = { runnerVersion: 3, efficiency: { landings: { ...repos(3), sources: { read: 3, total: 3, at: '2026-12-01' } }, handoff: { rows: 5 } } };
  const fresh = { landings: repos(1), handoff: { rows: 7 } };
  const kept = keepFewer(fresh, prior, { runner: 5 });
  assert.deepEqual(kept.map((k) => k.part), ['efficiency.landings']);
  assert.equal(fresh.landings, prior.efficiency.landings);
  assert.deepEqual(fresh.handoff, { rows: 7 }, 'the other parts refresh');
  assert.equal(keptText(kept), 'landings per repository kept: 2 of 3 source files are gone, stored value of 2026-12-01 (runner version 3); deleting that day\'s stored file rebuilds it from the files that are left, and the kept figure is lost');
});

// ------------------------------------------------------------------ scenarios that read records beyond the day's facts --
import { keepScenarios, keptWords } from '../scripts/lib/usage/keep.mjs';
import { regressionsOf, summaryLines } from '../scripts/lib/usage/report.mjs';

const drift = (value, pinned, extra = {}) => ({
  id: 'drift', metric: 'routine.modelDrift', severity: 'alert',
  comparisons: [{ compare: 'trailing', status: value > 10 ? 'regression' : 'ok', current: { value, sample: pinned, detail: { fires: 40, pinnedFires: pinned } }, baseline: { value: 5 } }],
  ...extra,
});
const KINDS = new Map([['drift', 'routines'], ['spawny', 'spawns'], ['hist', 'history']]);
const run = (fresh, stored, { same = () => true, histPresent = false } = {}) => {
  const scenarios = [fresh];
  const kept = keepScenarios(scenarios, { runnerVersion: RUNNER_VERSION, scenarios: stored ? [stored] : [], computedAt: '2026-12-13T09:00:00Z' }, {
    kinds: KINDS, same, histPresent, nowT: NOW, runner: RUNNER_VERSION,
  });
  return { scenarios, kept };
};

test('scenario: records gone keeps the stored entry whole with its reason, and the same call is made under --force (no force input at all)', () => {
  const stored = drift(30, 36, { sources: { read: 36, total: 40, at: '2026-12-01' } });
  const { scenarios, kept } = run(drift(8, 32), stored);
  assert.equal(scenarios[0], stored);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].part, 'scenarios[drift]');
  assert.equal(kept[0].gone, 4);
  assert.equal(kept[0].of, 36);
  assert.match(keptWords(kept[0]), /scenario drift kept/);
});

test('scenario: the day facts changed and the records are fewer: the stored entry still stays', () => {
  // the caller no longer asks about the facts; only the scenario definition decides
  const stored = drift(30, 36, { sources: { read: 36, total: 40, at: '2026-12-01' } });
  const { scenarios, kept } = run(drift(8, 20), stored);
  assert.equal(scenarios[0], stored);
  assert.equal(kept[0].gone, 16);
});

test('scenario: records grown, the new value wins and gets the new count stamp', () => {
  const stored = drift(30, 20, { sources: { read: 20, total: 40, at: '2026-12-01' } });
  const { scenarios, kept } = run(drift(12, 31), stored);
  assert.equal(kept.length, 0);
  assert.equal(scenarios[0].comparisons[0].current.value, 12);
  assert.deepEqual({ read: scenarios[0].sources.read, total: scenarios[0].sources.total }, { read: 31, total: 40 });
});

test('scenario: an old entry without a count is counted from what it holds', () => {
  const stored = drift(30, 36); // no sources stamp
  const { scenarios, kept } = run(drift(8, 32), stored);
  assert.equal(scenarios[0], stored);
  assert.equal(kept[0].of, 36);
});

test('scenario: nothing that day (no records) keeps a stored entry that had a value', () => {
  const stored = drift(30, 36, { sources: { read: 36, total: 40, at: '2026-12-01' } });
  const empty = { id: 'drift', metric: 'routine.modelDrift', severity: 'alert', comparisons: [{ compare: 'trailing', status: 'no-data', current: { value: null, sample: 0 } }] };
  const { scenarios, kept } = run(empty, stored);
  assert.equal(scenarios[0], stored);
  assert.equal(kept[0].gone, 36);
  // and with no stored value either, nothing is kept and nothing is stamped
  const none = run(empty, null);
  assert.equal(none.kept.length, 0);
  assert.equal(none.scenarios[0].sources, undefined);
});

test('scenario: a routine entry stored before runner 5 counted record copies, so a smaller count replaces it; no records keeps it', () => {
  const stored = drift(30, 36, { sources: { read: 36, total: 40, at: '2026-12-01' } });
  const keep = (fresh) => {
    const scenarios = [fresh];
    const kept = keepScenarios(scenarios, { runnerVersion: 4, scenarios: [stored] }, { kinds: KINDS, same: () => true, histPresent: false, nowT: NOW, runner: RUNNER_VERSION });
    return { scenarios, kept };
  };
  const smaller = keep(drift(8, 9));
  assert.equal(smaller.kept.length, 0);
  assert.equal(smaller.scenarios[0].comparisons[0].current.value, 8);
  const empty = { id: 'drift', metric: 'routine.modelDrift', severity: 'alert', comparisons: [{ compare: 'trailing', status: 'no-data', current: { value: null, sample: 0 } }] };
  const held = keep(empty).scenarios[0];
  assert.deepEqual(held, { ...stored, countedCopies: true });
  // a later runner still knows the held reading counted copies: a smaller real count replaces it, no records keeps it
  const later = run(drift(8, 9), held);
  assert.equal(later.kept.length, 0);
  assert.equal(later.scenarios[0].comparisons[0].current.value, 8);
  assert.deepEqual(run(empty, held).scenarios[0], held);
});

test('scenario: a changed scenario definition replaces the stored entry (another figure)', () => {
  const stored = drift(30, 36, { sources: { read: 36, total: 40, at: '2026-12-01' } });
  const { scenarios, kept } = run(drift(8, 32), stored, { same: () => false });
  assert.equal(kept.length, 0);
  assert.equal(scenarios[0].comparisons[0].current.value, 8);
});

test('scenario: the history source keeps a stored entry when the checkup record is gone, not when it is there', () => {
  const h = (v) => ({ id: 'hist', metric: 'totals.week', severity: 'info', comparisons: [{ compare: 'week', status: 'ok', current: { value: v, sample: 1 } }] });
  const gone = run(h(null), h(40), { histPresent: false });
  assert.equal(gone.kept.length, 1);
  assert.equal(gone.kept[0].part, 'scenarios[hist]');
  const there = run(h(41), h(40), { histPresent: true });
  assert.equal(there.kept.length, 0);
  assert.equal(there.scenarios[0].comparisons[0].current.value, 41);
});

test('scenario: regressions and the summary are worked out from what is kept', () => {
  const stored = drift(30, 36, { sources: { read: 36, total: 40, at: '2026-12-01' } }); // a regression at 30
  const { scenarios } = run(drift(8, 32), stored); // the new reading alone would be ok
  assert.deepEqual(regressionsOf(scenarios).map((r) => [r.id, r.value]), [['drift', 30]]);
  const fresh = run(drift(8, 32), null); // nothing stored: the new reading stands, no regression
  assert.equal(regressionsOf(fresh.scenarios).length, 0);
  assert.equal(typeof summaryLines({ day: DAY, totals: null, scenarios }), 'object');
});

test('scenario: missed runs with nothing stored yet is computed as before and stamped when it saw tasks', () => {
  const missed = (seen) => ({ id: 'missed', metric: 'routine.missedRuns', severity: 'info', comparisons: [{ compare: 'day', status: 'ok', current: { value: 0, sample: seen, detail: { tasks: { 'task-a': { seen } } } } }] });
  const scenarios = [missed(3)];
  const kept = keepScenarios(scenarios, null, { kinds: new Map([['missed', 'routines']]), same: () => false, histPresent: false, nowT: NOW, runner: RUNNER_VERSION });
  assert.equal(kept.length, 0);
  assert.equal(scenarios[0].sources.read, 3);
});

// ------------------------------------------------------------------ a part the run's time did not reach --

test('a day recomputed under a spent time budget keeps the stored compactions inside its placeholder; the later reading with the transcripts gone does not store the worse figure', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx);
    s.compactions(2);
    s.run();
    assert.equal(readResult(s.root, DAY).efficiency.compactions.total, 2);
    s.writeFacts(40); // changes the digest, so nothing is reused
    let calls = 0;
    const clock = () => (calls++ === 0 ? 0 : 5_000_000); // the budget is spent as soon as the day starts to be worked out
    s.run({ maxSeconds: 1, clock });
    const deferred = readResult(s.root, DAY).efficiency.compactions;
    assert.equal(deferred.deferred, true, 'the part was not reached');
    assert.equal(deferred.stored.total, 2, 'the placeholder carries the stored block');
    rmSync(s.tpath); // the sources are gone before the next run
    s.run();
    const now = readResult(s.root, DAY);
    assert.equal(now.efficiency.compactions.total, 2, 'the stored figure is not lost');
    assert.equal(now.efficiency.compactions.deferred, undefined);
    assert.ok(now.kept.some((k) => k.part === 'efficiency.compactions'), 'and the result says it was kept');
  } finally { fx.cleanup(); }
});

test('a deferred landings part carries the stored block, and a later reading of fewer repositories is compared with it', () => {
  const repos = (n) => ({ repos: Array.from({ length: n }, (_, i) => ({ label: `r${i}`, landings: 2 })), totalLandings: 2 * n });
  const stored = { ...repos(3), sources: { read: 3, total: 3, at: '2026-12-01' } };
  const placeholder = carryStored({ deferred: true, gap: 'time' }, stored);
  assert.equal(placeholder.stored, stored);
  assert.equal(carryStored({ deferred: true, gap: 'time' }, placeholder).stored, stored, 'a placeholder of a placeholder does not nest');
  assert.equal(carryStored({ deferred: true }, { gap: 'x' }).stored, undefined, 'nothing usable to carry');
  const fresh = { landings: repos(1) };
  const kept = keepFewer(fresh, { efficiency: { landings: placeholder } }, { runner: RUNNER_VERSION });
  assert.deepEqual(kept.map((k) => k.part), ['efficiency.landings']);
  assert.equal(fresh.landings, stored, 'the stored block stands in, not the placeholder');
  const more = { landings: repos(4) };
  assert.deepEqual(keepFewer(more, { efficiency: { landings: placeholder } }, { runner: RUNNER_VERSION }), []);
});
