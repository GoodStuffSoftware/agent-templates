// The daily usage run and a stored day whose lead transcripts were not all read (incomplete): marked, recomputed by itself once per reason and
// within a bound (also past the 8-day window), kept when the source is gone, and every recompute keeps the value it replaced (valueHistory).
// Synthetic facts and transcripts in a temp dir; invented ids only; a missing file or a folder in a file's place stands for an unreadable transcript.
import { makeFixture } from './helpers.mjs'; // sandboxes state paths first (see isolate.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAnalysis, readResult, resultPath, MAX_INCOMPLETE_RETRIES, RUNNER_VERSION } from '../scripts/lib/usage/runner.mjs';
import { incompleteOf, retryReason, headlineOf, changedHeadlines } from '../scripts/lib/usage/incomplete.mjs';

const SPEC = { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 };
const OPUS = 'claude-opus-5-5';
const USED = { [OPUS]: SPEC };
const NOW = Date.parse('2026-12-14T12:00:00Z');
const zero = () => [0, 0, 0, 0, 0, 0];
const tok = (u) => [u, 0, 0, 0, 0, 1];
const boundary = (sid, ts) => JSON.stringify({
  type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', timestamp: ts, sessionId: sid, version: '2.1.326',
  compactMetadata: { trigger: 'auto', preTokens: 200000, postTokens: 20000 },
});
const nextDay = (day) => new Date(Date.parse(`${day}T08:00:00Z`) + 86400000).toISOString().slice(0, 10);

function setup(fx, days, { units = 20 } = {}) {
  const root = join(fx.dir, 'root');
  const factsDir = join(root, 'state', 'usage-facts');
  const tdir = join(fx.dir, 'transcripts');
  mkdirSync(factsDir, { recursive: true });
  mkdirSync(join(tdir, 'proj-a'), { recursive: true });
  const writeFacts = (day, u = units) => writeFileSync(join(factsDir, `${day}.json`), JSON.stringify({
    schema: 'agent-companion/usage-facts', factsVersion: 1, extractorVersion: 2, day, from: `${day}T08:00:00.000Z`, to: `${nextDay(day)}T08:00:00.000Z`,
    dataThrough: `${nextDay(day)}T07:59:00.000Z`, scanFrom: `${day}T08:00:00.000Z`, computedAt: `${nextDay(day)}T09:00:00.000Z`, weightsUsed: USED,
    rows: [{
      hour: `${day}T10:00:00.000Z`, sid: `sess-${day}`, proj: 'proj-a', cwd: null, tok: { [OPUS]: { m: tok(u), s: zero() } },
      pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0,
    }],
    spawns: [],
  }));
  for (const d of days) writeFacts(d);
  const tpath = (day) => join(tdir, 'proj-a', `sess-${day}.jsonl`);
  const compactions = (day, n) => writeFileSync(tpath(day), `${Array.from({ length: n }, (_, i) => boundary(`sess-${day}`, `${day}T1${i}:30:00Z`)).join('\n')}\n`);
  const run = (extra = {}) => runAnalysis({
    root, nowT: NOW, metrics: () => null, cwds: [],
    efficiency: { git: () => null, transcriptsRoot: tdir, accountHistory: [], pluginVersion: '0.31.58', spawnRows: new Map(), settings: () => ({ window: 250000 }) }, ...extra,
  });
  return { root, tdir, tpath, compactions, run, writeFacts };
}

// what an older version stored: the count of unread transcripts, no mark, no list of files
function asOldCode(root, day) {
  const p = resultPath(root, day);
  const r = JSON.parse(readFileSync(p, 'utf8'));
  delete r.incomplete; delete r.valueHistory;
  delete r.efficiency.compactions.unreadFiles;
  writeFileSync(p, `${JSON.stringify(r, null, 2)}\n`);
}

const D = ['2026-12-10', '2026-12-11', '2026-12-12'];

test('a day computed with an unread transcript is marked: fields, count, why and the files; a day with every transcript read has no mark', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, D);
    s.compactions(D[0], 1); // read
    mkdirSync(s.tpath(D[1]), { recursive: true }); // a folder where the file should be: a read error
    // D[2]: no file at all
    const r = s.run();
    assert.equal(r.error, undefined);
    assert.deepEqual(r.computed, D);
    const ok = readResult(s.root, D[0]);
    assert.equal(ok.incomplete, undefined);
    assert.equal(ok.valueHistory, undefined);
    assert.equal(incompleteOf(ok), null);
    const gone = readResult(s.root, D[2]);
    assert.deepEqual(gone.incomplete.fields, ['efficiency.compactions']);
    assert.equal(gone.incomplete.files, 1);
    assert.match(gone.incomplete.why, /1 lead transcript not read \(1 missing\)/);
    assert.deepEqual(gone.incomplete.unread, [{ sid: `sess-${D[2]}`, proj: 'proj-a', why: 'missing', state: 'missing' }]);
    const bad = readResult(s.root, D[1]);
    assert.equal(bad.incomplete.files, 1);
    assert.equal(bad.incomplete.unread[0].why, 'read error');
  } finally { fx.cleanup(); }
});

test('a day stored by older code (the count only) is recognised as incomplete without being rewritten, and retried once', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, [D[2]]);
    s.run();
    asOldCode(s.root, D[2]);
    const before = readFileSync(resultPath(s.root, D[2]), 'utf8');
    const old = readResult(s.root, D[2]);
    assert.equal(old.incomplete, undefined);
    assert.equal(incompleteOf(old).legacy, true);
    assert.match(retryReason(old, s.tdir), /kept only the count/);
    // nothing changes on disk until a run recomputes it; here the transcript is still missing, so the one retry still finds it unread
    const r1 = s.run();
    assert.deepEqual(r1.computed, [D[2]], 'retried although its inputs did not change');
    assert.equal(r1.retried, 1);
    const after = readResult(s.root, D[2]);
    assert.equal(after.incomplete.legacy, undefined);
    assert.equal(after.incomplete.files, 1);
    assert.equal(after.incomplete.unread.length, 1, 'now it says which file');
    assert.notEqual(readFileSync(resultPath(s.root, D[2]), 'utf8'), before);
    // not again: the mark lists the file and nothing about it changed
    const r2 = s.run();
    assert.deepEqual(r2.computed, []);
    assert.equal(r2.retried, 0);
  } finally { fx.cleanup(); }
});

test('an incomplete day is recomputed once when its transcript appears or changes, and not again; the old value stays', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, [D[2]]);
    s.run();
    assert.equal(readResult(s.root, D[2]).efficiency.compactions.total, 0);
    assert.deepEqual(s.run().computed, [], 'still missing: no retry');
    s.compactions(D[2], 2);
    const r = s.run();
    assert.deepEqual(r.computed, [D[2]]);
    const res = readResult(s.root, D[2]);
    assert.equal(res.incomplete, undefined, 'complete now: no mark');
    assert.equal(res.efficiency.compactions.total, 2);
    assert.equal(res.valueHistory.length, 1);
    const h = res.valueHistory[0];
    assert.equal(h.was['compactions.total'], 0);
    assert.equal(h.now['compactions.total'], 2);
    assert.equal(h.was['compactions.unreadable'], 1);
    assert.equal(h.now['compactions.unreadable'], 0);
    assert.equal(h.version, RUNNER_VERSION);
    assert.match(h.reason, /sess-/i);
    assert.match(h.at, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(s.run().computed, [], 'not again');
    assert.equal(readResult(s.root, D[2]).valueHistory.length, 1);
  } finally { fx.cleanup(); }
});

test('an incomplete day older than the 8-day window is recomputed too; a complete one of that age is not', () => {
  const fx = makeFixture();
  try {
    const old = ['2026-11-20', '2026-11-21']; // 23 and 22 days before the run
    const s = setup(fx, [...old, D[2]]);
    s.compactions(old[1], 1);
    s.compactions(D[2], 1);
    s.run({ maxDays: 5 });
    assert.ok(readResult(s.root, old[0]).incomplete);
    assert.equal(readResult(s.root, old[1]).incomplete, undefined);
    assert.deepEqual(s.run().computed, []);
    s.compactions(old[0], 3);
    const r = s.run();
    assert.deepEqual(r.computed, [old[0]]);
    assert.equal(readResult(s.root, old[0]).efficiency.compactions.total, 3);
    assert.equal(readResult(s.root, old[0]).incomplete, undefined);
  } finally { fx.cleanup(); }
});

test('at most the bound of incomplete days a run, newest first, each once; the default bound is the measured constant', () => {
  const fx = makeFixture();
  try {
    assert.ok(MAX_INCOMPLETE_RETRIES >= 1);
    const days = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'];
    const s = setup(fx, days);
    s.run();
    for (const d of days) s.compactions(d, 1);
    const r1 = s.run({ maxIncompleteRetries: 2 });
    assert.deepEqual(r1.computed.sort(), ['2026-11-04', '2026-11-05'], 'the newest two');
    assert.equal(r1.retried, 2);
    const r2 = s.run({ maxIncompleteRetries: 2 });
    assert.deepEqual(r2.computed.sort(), ['2026-11-02', '2026-11-03']);
    const r3 = s.run({ maxIncompleteRetries: 2 });
    assert.deepEqual(r3.computed, ['2026-11-01']);
    assert.deepEqual(s.run({ maxIncompleteRetries: 2 }).computed, []);
    for (const d of days) assert.equal(readResult(s.root, d).incomplete, undefined);
  } finally { fx.cleanup(); }
});

test('retries are not counted in the ordinary day limit and do not run on an explicit selection', () => {
  const fx = makeFixture();
  try {
    const old = ['2026-11-01'];
    const s = setup(fx, [...old, D[2]]);
    s.run();
    s.compactions(old[0], 1);
    // an explicit day is the user's choice: no retry beside it
    const r1 = s.run({ days: [D[2]] });
    assert.deepEqual(r1.computed, []);
    assert.equal(r1.retried, 0);
    assert.equal(readResult(s.root, old[0]).incomplete.files, 1);
    // the scheduled run's day limit does not block the retry of an older day
    const r2 = s.run({ maxDays: 1 });
    assert.deepEqual(r2.computed, old);
  } finally { fx.cleanup(); }
});

test('source gone: a retry that can read fewer transcripts than the earlier computation keeps the earlier value and its mark, and is not retried again', () => {
  const fx = makeFixture();
  try {
    const day = D[2];
    const s = setup(fx, [day]);
    // a second lead session of the day, whose transcript was never there
    const factsPath = join(s.root, 'state', 'usage-facts', `${day}.json`);
    const f = JSON.parse(readFileSync(factsPath, 'utf8'));
    f.rows.push({ ...f.rows[0], sid: 'sess-other' });
    writeFileSync(factsPath, JSON.stringify(f));
    s.compactions(day, 2);
    s.run();
    const first = readResult(s.root, day);
    assert.equal(first.efficiency.compactions.total, 2);
    assert.equal(first.efficiency.compactions.unreadable, 1);
    asOldCode(s.root, day);
    rmSync(s.tpath(day)); // the one transcript that was read is gone too
    const r = s.run();
    assert.deepEqual(r.computed, [day], 'retried as a legacy day');
    const res = readResult(s.root, day);
    assert.equal(res.efficiency.compactions.total, 2, 'the value of the earlier computation is kept');
    assert.equal(res.efficiency.compactions.unreadable, 1);
    assert.equal(res.incomplete.files, 1);
    assert.match(res.incomplete.kept, /kept/);
    assert.equal(res.valueHistory, undefined, 'nothing changed');
    assert.deepEqual(s.run().computed, [], 'not retried on every run');
    // --force on the same day keeps it as well
    s.run({ days: [day], force: true });
    assert.equal(readResult(s.root, day).efficiency.compactions.total, 2);
    assert.ok(readResult(s.root, day).incomplete);
  } finally { fx.cleanup(); }
});

test('the old value is kept through two recomputes, and through --force, --day, --from/--to and an ordinary revision', () => {
  const fx = makeFixture();
  try {
    const day = D[2];
    const s = setup(fx, [day]);
    s.run();
    const hist = () => readResult(s.root, day).valueHistory || [];
    const total = () => readResult(s.root, day).efficiency.compactions.total;
    // 1: the transcript appears (a retry)
    s.compactions(day, 1);
    s.run();
    assert.equal(hist().length, 1);
    assert.equal(total(), 1);
    const first = JSON.parse(JSON.stringify(hist()[0]));
    // 2: the file grows, then a forced run reads it (the stored block is NOT reused)
    s.compactions(day, 2);
    s.run({ force: true });
    assert.equal(total(), 2, '--force really recomputes');
    assert.equal(hist().length, 2);
    assert.deepEqual(hist()[0], first, 'the earlier entry is untouched');
    assert.equal(hist()[1].was['compactions.total'], 1);
    assert.equal(hist()[1].now['compactions.total'], 2);
    assert.match(hist()[1].reason, /forced/);
    // 3: --day with --force
    s.compactions(day, 3);
    s.run({ days: [day], force: true });
    assert.equal(total(), 3);
    assert.equal(hist().length, 3);
    // 4: --from/--to with --force
    s.compactions(day, 4);
    s.run({ from: day, to: day, force: true });
    assert.equal(total(), 4);
    assert.equal(hist().length, 4);
    // 5: an ordinary revision (the facts changed: more units); the history grows and keeps the earlier entries
    s.writeFacts(day, 50);
    s.run({ days: [day] });
    const after = readResult(s.root, day);
    assert.equal(after.revision >= 2, true);
    assert.equal(after.valueHistory.length, 5);
    assert.match(after.valueHistory[4].reason, /facts for/);
    assert.ok('units' in after.valueHistory[4].was);
    assert.deepEqual(after.valueHistory[0], first);
    // a forced run that changes nothing adds nothing and loses nothing
    const text = readFileSync(resultPath(s.root, day), 'utf8');
    s.run({ days: [day], force: true });
    assert.equal(readResult(s.root, day).valueHistory.length, 5);
    assert.equal(readFileSync(resultPath(s.root, day), 'utf8').includes('"valueHistory"'), true);
    void text;
  } finally { fx.cleanup(); }
});

test('headline values: the changed ones only', () => {
  const a = { totals: { units: 10 }, efficiency: { compactions: { total: 1, unreadable: 1 }, landings: { gap: 'x' } } };
  const b = { totals: { units: 10 }, efficiency: { compactions: { total: 2, unreadable: 0 }, landings: { gap: 'x' } } };
  assert.deepEqual(headlineOf(a)['compactions.total'], 1);
  assert.deepEqual(changedHeadlines(a, b), { was: { 'compactions.total': 1, 'compactions.unreadable': 1 }, now: { 'compactions.total': 2, 'compactions.unreadable': 0 } });
  assert.equal(changedHeadlines(a, a), null);
});

test('a complete day: no new fields, the file is the same bytes after a rerun and after a forced rerun of unchanged inputs', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, D);
    for (const d of D) s.compactions(d, 1);
    s.run();
    const files = D.map((d) => readFileSync(resultPath(s.root, d), 'utf8'));
    for (const t of files) assert.equal(/"incomplete"|"valueHistory"/.test(t), false);
    s.run();
    D.forEach((d, i) => assert.equal(readFileSync(resultPath(s.root, d), 'utf8'), files[i], 'a plain rerun writes nothing'));
    s.run({ force: true });
    D.forEach((d, i) => assert.equal(readFileSync(resultPath(s.root, d), 'utf8'), files[i], 'a forced rerun of unchanged inputs gives the same bytes'));
  } finally { fx.cleanup(); }
});

// A day with more unread transcripts than the mark lists (20): a transcript the mark does not list that becomes readable still gets the day retried.
function manySessions(s, day, n) {
  const p = join(s.root, 'state', 'usage-facts', `${day}.json`);
  const f = JSON.parse(readFileSync(p, 'utf8'));
  f.rows = Array.from({ length: n }, (_, i) => ({ ...f.rows[0], sid: `many-${String(i).padStart(2, '0')}` }));
  writeFileSync(p, JSON.stringify(f));
  return (i) => join(s.tdir, 'proj-a', `many-${String(i).padStart(2, '0')}.jsonl`);
}

test('more unread transcripts than the mark lists: one that is not listed becoming readable retries the day, once; the stored list stays capped', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, [D[2]]);
    const at = manySessions(s, D[2], 25);
    s.run();
    const first = readResult(s.root, D[2]);
    assert.equal(first.incomplete.files, 25);
    assert.equal(first.incomplete.unread.length, 20, 'the stored list stays capped');
    assert.deepEqual(s.run().computed, [], 'nothing changed: no retry');
    writeFileSync(at(24), `${boundary('many-24', `${D[2]}T10:30:00Z`)}\n`); // the last one, not among the 20 listed
    assert.deepEqual(s.run().computed, [D[2]], 'an unlisted transcript appeared: retried');
    const res = readResult(s.root, D[2]);
    assert.equal(res.incomplete.files, 24);
    assert.equal(res.efficiency.compactions.total, 1);
    assert.deepEqual(s.run().computed, [], 'not again');
  } finally { fx.cleanup(); }
});

test('a truncated mark stored by an older version (no fingerprint) loads and is not retried on its own', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, [D[2]]);
    const at = manySessions(s, D[2], 25);
    s.run();
    const p = resultPath(s.root, D[2]);
    const r = JSON.parse(readFileSync(p, 'utf8'));
    delete r.incomplete.statesDigest; delete r.efficiency.compactions.statesDigest;
    writeFileSync(p, `${JSON.stringify(r, null, 2)}\n`);
    assert.equal(incompleteOf(readResult(s.root, D[2])).files, 25);
    writeFileSync(at(24), `${boundary('many-24', `${D[2]}T10:30:00Z`)}\n`);
    assert.deepEqual(s.run().computed, [], 'no fingerprint to compare with: left alone');
  } finally { fx.cleanup(); }
});

test('more unread transcripts than the mark lists: a readable transcript that keeps growing does not retry the day', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, [D[2]]);
    const at = manySessions(s, D[2], 25);
    s.run();
    writeFileSync(at(24), `${boundary('many-24', `${D[2]}T10:30:00Z`)}\n`);
    assert.deepEqual(s.run().computed, [D[2]], 'it became readable: retried');
    writeFileSync(at(24), `${boundary('many-24', `${D[2]}T10:30:00Z`)}\n${boundary('many-24', `${D[2]}T10:40:00Z`)}\n`);
    assert.deepEqual(s.run().computed, [], 'it only grew: left alone');
  } finally { fx.cleanup(); }
});
