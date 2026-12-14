// What the daily usage outputs say about a day computed without all its lead transcripts: the summary line (also the latest file, the CLI text and the
// session-start line), the dated report, the latest file, the status file and the scheduled run's JSON. A complete day prints nothing extra.
// Synthetic facts and transcripts in a temp dir; invented ids only.
import { makeFixture } from './helpers.mjs'; // sandboxes state paths first (see isolate.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAnalysis, readResult, readLatest, writeStatus, readStatus, resultPath, rerenderReport } from '../scripts/lib/usage/runner.mjs';
import { summaryLines, renderReport, incompleteLine } from '../scripts/lib/usage/report.mjs';
import { main } from '../scripts/usage-analysis.mjs';
import { pendingUsageSummary } from '../scripts/lib/usage/surface.mjs';

const SPEC = { inUsd: 1, outRatio: 5, r: 0.1, w5: 1.25, w1: 2, mult: 1 };
const OPUS = 'claude-opus-5-5';
const NOW = Date.parse('2026-12-14T12:00:00Z');
const zero = () => [0, 0, 0, 0, 0, 0];
const tok = (u) => [u, 0, 0, 0, 0, 1];
const boundary = (sid, ts) => JSON.stringify({
  type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', timestamp: ts, sessionId: sid, version: '2.1.326',
  compactMetadata: { trigger: 'auto', preTokens: 200000, postTokens: 20000 },
});
const nextDay = (day) => new Date(Date.parse(`${day}T08:00:00Z`) + 86400000).toISOString().slice(0, 10);
const DAYS = ['2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'];

function setup(fx, days) {
  const root = join(fx.dir, 'root');
  const factsDir = join(root, 'state', 'usage-facts');
  const tdir = join(fx.dir, 'transcripts');
  mkdirSync(factsDir, { recursive: true });
  mkdirSync(join(tdir, 'proj-a'), { recursive: true });
  for (const day of days) {
    writeFileSync(join(factsDir, `${day}.json`), JSON.stringify({
      schema: 'agent-companion/usage-facts', factsVersion: 1, extractorVersion: 2, day, from: `${day}T08:00:00.000Z`, to: `${nextDay(day)}T08:00:00.000Z`,
      dataThrough: `${nextDay(day)}T07:59:00.000Z`, scanFrom: `${day}T08:00:00.000Z`, computedAt: `${nextDay(day)}T09:00:00.000Z`, weightsUsed: { [OPUS]: SPEC },
      rows: [{
        hour: `${day}T10:00:00.000Z`, sid: `sess-${day}`, proj: 'proj-a', cwd: null, tok: { [OPUS]: { m: tok(20), s: zero() } },
        pr: { n: 1, len: [1, 0, 0, 0], corr: 0 }, ag: 0, sm: 0, gc: 0,
      }],
      spawns: [],
    }));
  }
  const tpath = (day) => join(tdir, 'proj-a', `sess-${day}.jsonl`);
  const compactions = (day, n) => writeFileSync(tpath(day), `${Array.from({ length: n }, (_, i) => boundary(`sess-${day}`, `${day}T1${i}:30:00Z`)).join('\n')}\n`);
  const run = (extra = {}) => runAnalysis({
    root, nowT: NOW, metrics: () => null, cwds: [],
    efficiency: { git: () => null, transcriptsRoot: tdir, accountHistory: [], pluginVersion: '0.31.58', spawnRows: new Map(), settings: () => ({ window: 250000 }) }, ...extra,
  });
  return { root, tdir, tpath, compactions, run };
}

const base = { day: '2026-12-10', regressions: [], scenarios: [], totals: { units: 12, pctOfWeeklyLimit: 0.5 } };

test('summary: a complete day has two lines and no mention of unread files', () => {
  assert.equal(summaryLines(base).length, 2);
  assert.equal(incompleteLine(base), '');
  assert.doesNotMatch(summaryLines(base).join('\n'), /not read|corrected|incomplete/);
});

test('summary: an incomplete day says how many files were not read and that only the lead compaction counts are too low', () => {
  const res = { ...base, incomplete: { fields: ['efficiency.compactions'], files: 2, unread: [{ sid: 'a', proj: 'p', why: 'missing', state: 'missing' }, { sid: 'b', proj: 'p', why: 'read error', state: 'x' }] } };
  const l = summaryLines(res);
  assert.equal(l.length, 3);
  assert.equal(l[2], 'data: 2 transcript files not read (1 missing, 1 read error): lead compaction counts too low');
});

test('summary: a day stored by older code (the count only) is still reported', () => {
  const res = { ...base, efficiency: { compactions: { unreadable: 1, total: 0 } } };
  assert.equal(summaryLines(res)[2], 'data: 1 transcript file not read: lead compaction counts too low');
});

test('summary: a corrected day says was X, now Y once; a corrected complete day has only that', () => {
  const res = { ...base, valueHistory: [
    { at: '2026-12-01T00:00:00Z', reason: 'r', version: 1, was: { 'compactions.total': 9 }, now: { 'compactions.total': 8 } },
    { at: '2026-12-12T10:00:00Z', reason: 'r', version: 2, was: { 'compactions.total': 2 }, now: { 'compactions.total': 5 } },
  ] };
  const l = summaryLines(res);
  assert.equal(l.length, 3);
  assert.equal(l[2], 'data: corrected 2026-12-12: compactions.total was 2, now 5');
});

test('summary: a combined figure names how many incomplete days it uses and which', () => {
  const res = { ...base, combinedIncomplete: { days: ['2026-12-07', '2026-12-08'], fields: ['efficiency.compactions'], trailing7: ['2026-12-07'] } };
  assert.equal(summaryLines(res)[2], 'data: uses 2 incomplete days (2026-12-07, 2026-12-08); lead compaction counts there are too low');
});

const fullRes = (extra) => ({
  ...base, revision: 1, summary: { lines: [] }, facts: { from: 'a', to: 'b' }, runnerVersion: 1, inputsDigest: 'x', inputs: {}, windows: {}, gaps: [],
  exclusions: { rows: [], unobservable: {}, undefinedRules: [] }, weights: {}, ...extra,
});

test('report: nothing extra for a complete day; notes for an incomplete, a corrected and a combined day', () => {
  const plain = renderReport(fullRes({}));
  assert.doesNotMatch(plain, /Incomplete day|Corrected values|incomplete/);
  const text = renderReport(fullRes({
    incomplete: { fields: ['efficiency.compactions'], files: 1, unread: [{ sid: 'a', proj: 'p', why: 'missing', state: 'missing' }] },
    valueHistory: [{ at: '2026-12-12T10:00:00Z', reason: 'r', version: 2, was: { 'compactions.total': 2 }, now: { 'compactions.total': 5 } }],
    vsTrailing7: { pct: 3, days: 5, incompleteDays: ['2026-12-07'] },
    combinedIncomplete: { days: ['2026-12-07'], fields: ['efficiency.compactions'], trailing7: ['2026-12-07'] },
  }));
  assert.match(text, /Incomplete day: 1 transcript file not read \(1 missing\): lead compaction counts too low\./);
  assert.match(text, /Corrected values: corrected 2026-12-12: compactions\.total was 2, now 5\./);
  assert.match(text, /Trailing-7 uses 1 incomplete day \(2026-12-07\)/);
  assert.doesNotMatch(text, /Of these|comparisons in/, 'scenario comparisons carry no note');
});

test('through a run: complete day prints nothing extra; unread day shows in latest, report, status and the JSON of main()', async () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, DAYS);
    DAYS.forEach((d, i) => { if (i !== 1) s.compactions(d, 1); }); // the second day has no transcript
    const r = s.run();
    assert.equal(r.error, undefined);
    const clean = readResult(s.root, DAYS[0]);
    assert.equal(clean.summary.lines.length, 2);
    assert.equal(clean.combinedIncomplete, undefined);
    const gone = readResult(s.root, DAYS[1]);
    assert.equal(gone.summary.lines[2], 'data: 1 transcript file not read (1 missing): lead compaction counts too low');
    // the latest day (2026-12-10) uses the incomplete day in its trailing-7 figure
    const last = readResult(s.root, DAYS[5]);
    assert.equal(last.vsTrailing7.incompleteDays.length, 1);
    assert.equal(last.combinedIncomplete.days[0], DAYS[1]);
    const latest = readLatest(s.root);
    assert.match(latest.lines.join('\n'), /data: uses 1 incomplete day \(2026-12-06\); lead compaction counts there are too low/);
    assert.equal(latest.incomplete, undefined, 'the latest day itself was read');
    const shown = pendingUsageSummary({ root: s.root, nowT: Date.parse(`${latest.day}T08:00:00Z`) + 30 * 3600000 });
    assert.ok(shown, 'the summary is pending for the next session start');
    assert.ok(!shown.lines.some((l) => l.startsWith('data: ')), 'the unread-files line stays out of the session-start text');
    const st = writeStatus(s.root, { out: { ...r, retried: 2 }, run: { scheduled: true }, nowT: NOW });
    assert.equal(st.days[DAYS[1]].incompleteFiles, 1);
    assert.equal(st.days[DAYS[0]].incompleteFiles, undefined);
    assert.equal(st.lastRun.retried, 2);
    assert.equal(readStatus(s.root).lastRun.retried, 2);
    const noRetry = writeStatus(s.root, { out: { ...r, retried: 0 }, run: { scheduled: true }, nowT: NOW });
    assert.equal('retried' in noRetry.lastRun, false);
    const rep = rerenderReport(s.root, DAYS[1], { dryRun: true });
    assert.match(rep.text, /Incomplete day: 1 transcript file not read \(1 missing\)/);

    // the scheduled run's JSON and the CLI text name the incomplete day; main() reads the state root from the environment
    const lines = [];
    const code = await main(['run', '--root', s.root, '--transcripts', s.tdir, '--no-scan', '--no-register', '--force', '--day', DAYS[1], '--json', '--now', new Date(NOW).toISOString()], { out: (x) => lines.push(x) });
    assert.ok(code === 0 || code === 1, `exit ${code}: ${lines.join(' ')}`);
    const j = JSON.parse(lines.join('\n'));
    assert.deepEqual(j.incomplete, [{ day: DAYS[1], files: 1 }]);
    const human = [];
    await main(['run', '--root', s.root, '--transcripts', s.tdir, '--no-scan', '--no-register', '--force', '--day', DAYS[1], '--now', new Date(NOW).toISOString()], { out: (x) => human.push(x) });
    assert.match(human.join('\n'), /2026-12-06: 1 transcript file not read; lead compaction counts too low/);
    const clean2 = [];
    await main(['run', '--root', s.root, '--transcripts', s.tdir, '--no-scan', '--no-register', '--force', '--day', DAYS[0], '--json', '--now', new Date(NOW).toISOString()], { out: (x) => clean2.push(x) });
    assert.equal('incomplete' in JSON.parse(clean2.join('\n')), false);
    assert.equal('retried' in JSON.parse(clean2.join('\n')), false);
    assert.ok(resultPath(s.root, DAYS[0]));
  } finally { fx.cleanup(); }
});

test('through a run: a corrected day says was X, now Y in its summary line and report', () => {
  const fx = makeFixture();
  try {
    const s = setup(fx, [DAYS[1]]);
    s.run();
    assert.equal(readResult(s.root, DAYS[1]).efficiency.compactions.total, 0);
    s.compactions(DAYS[1], 2);
    s.run();
    const res = readResult(s.root, DAYS[1]);
    assert.equal(res.incomplete, undefined);
    assert.match(res.summary.lines[2], /^data: corrected 2026-12-14: compactions\.medianPreTokens was n\/a, now 200000; .* was 0, now 1; \+2 more$/);
    assert.match(renderReport(res), /Corrected values: corrected 2026-12-14: .*compactions\.total was 0, now 2/);
  } finally { fx.cleanup(); }
});

test('summary: an incomplete day that also uses incomplete days names the figures once', () => {
  const res = { ...base, incomplete: { fields: ['efficiency.compactions'], files: 1, unread: [] }, combinedIncomplete: { days: ['2026-12-07'], fields: ['efficiency.compactions'], trailing7: [] } };
  assert.equal(summaryLines(res)[2], 'data: 1 transcript file not read: lead compaction counts too low; uses 1 incomplete day (2026-12-07)');
});
