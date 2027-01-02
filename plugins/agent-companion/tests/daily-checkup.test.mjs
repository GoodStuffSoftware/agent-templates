// The daily checkup (scripts/lib/daily-checkup.mjs, scripts/daily-checkup.mjs), the scout
// launch, and the SessionStart line (hooks/scout-surface.mjs). Fixtures are synthetic
// transcripts in a temp root with fixed 2026 timestamps; nothing reads the operator's
// real transcripts and nothing touches the network.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdirSync, readFileSync, existsSync, statSync, utimesSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixture, runHook, runScript } from './helpers.mjs';
import { _resetPlanWeightsForTests, unitsPerPercent, weeklyLimitUnits } from '../hooks/lib/plan-allowance.mjs';
import {
  unitsOf, dayStartMs, weekStartMs, dayKeyOf, runCheckup, readHistory, checkupPaths, buildDayRecord,
  scanTranscripts, readRollout, countCeilingNudges, launchCheckup, checkupDue, pendingSurface, markSurfaced,
  formatLine, resetUnitCache, DAY_MS, checkupOptions, rebuildHistoryDays,
} from '../scripts/lib/daily-checkup.mjs';

const T = (s) => Date.parse(s);
const NOW = T('2026-10-10T09:00:00Z'); // 09:00Z: the day 2026-10-09 (08:00Z to 08:00Z) is closed
const DAY = '2026-10-09';

// One assistant line. `cr` is cache-read tokens; the other fields default to 0.
function asst(id, ts, model, u = {}, extra = {}) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    requestId: id,
    uuid: extra.uuid || `u-${id}-${ts}`,
    message: {
      id: `msg_${id}`,
      model,
      usage: {
        input_tokens: u.i || 0,
        output_tokens: u.o || 0,
        cache_read_input_tokens: u.cr || 0,
        cache_creation_input_tokens: (u.w5 || 0) + (u.w1 || 0),
        cache_creation: { ephemeral_5m_input_tokens: u.w5 || 0, ephemeral_1h_input_tokens: u.w1 || 0 },
      },
    },
  });
}
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';
// 10M cache-read tokens: 2.0 units on Sonnet, 3.0 on Opus, 1.0 on Haiku.
const TEN_M = { cr: 10_000_000 };

function put(file, lines, { append = false } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const text = `${lines.join('\n')}\n`;
  if (append) appendFileSync(file, text); else writeFileSync(file, text);
}

function subFile(root, sess, agent, agentType, promptText, lines) {
  const f = join(root, 'projA', sess, 'subagents', `agent-${agent}.jsonl`);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType, description: 'x', model: 'sonnet' }));
  const first = JSON.stringify({ type: 'user', timestamp: '2026-10-09T10:00:00Z', uuid: `prompt-${agent}`, message: { role: 'user', content: promptText } });
  put(f, [first, ...lines]);
  return f;
}

function mk() {
  const fx = makeFixture();
  const root = join(fx.dir, 'transcripts');
  mkdirSync(root, { recursive: true });
  return { fx, root };
}

const run = (root, nowT = NOW, extra = {}) => runCheckup({ root, nowT, holdMs: 0, ...extra });
const record = (day = DAY) => readHistory().find((r) => r.day === day);

test('unit maths: the Sonnet price vector times the plan weight', () => {
  resetUnitCache();
  // 1000 in, 500 out, 2000 5m write, 1000 1h write, 100000 read:
  // (1000*2 + 500*10 + 2000*2.5 + 1000*4 + 100000*0.2) / 1e6 = 0.036 on Sonnet
  const u = { input: 1000, output: 500, cacheRead: 100000, cacheWrite: 3000, cacheWrite5m: 2000, cacheWrite1h: 1000 };
  assert.ok(Math.abs(unitsOf(u, SONNET) - 0.036) < 1e-9);
  assert.ok(Math.abs(unitsOf(u, OPUS) - 0.036 * 1.36) < 1e-9, 'Opus is 1.36x (plan-weights.json)');
  assert.ok(Math.abs(unitsOf(u, 'claude-haiku-4-5') - 0.018) < 1e-9, 'Haiku is 0.5x (plan-weights.json)');
  assert.ok(Math.abs(unitsOf(u, 'claude-fable-5-1') - 0.036 * 2.75) < 1e-9, 'Fable is 2.75x (plan-weights.json)');
  assert.ok(Math.abs(unitsOf(u, 'claude-mystery-9') - 0.036 * 1.36) < 1e-9, 'an unplaced model counts as Opus');
  // a flat cache write with no 5m/1h split is priced as 5m
  const flat = { input: 0, output: 0, cacheRead: 0, cacheWrite: 4_000_000, cacheWrite5m: 0, cacheWrite1h: 0 };
  assert.ok(Math.abs(unitsOf(flat, SONNET) - 10) < 1e-9);
  assert.equal(unitsOf(u, ''), unitsOf(u, 'unknown-thing'), 'no model: same as unplaced');
});

test('the checkup reads model weights from plan-weights (the shared helper): an override moves them, and no weight constants stay in its source', () => {
  const fx = makeFixture();
  try {
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(join(fx.stateDir, 'plan-weights.json'), JSON.stringify({ models: { opus: { weight: 2 }, haiku: { weight: 0.25 } } }));
    _resetPlanWeightsForTests(); resetUnitCache();
    const u = { input: 1000, output: 500, cacheRead: 100000, cacheWrite: 3000, cacheWrite5m: 2000, cacheWrite1h: 1000 };
    assert.ok(Math.abs(unitsOf(u, OPUS) - 0.036 * 2) < 1e-9, 'Opus follows the override');
    assert.ok(Math.abs(unitsOf(u, 'claude-haiku-4-5') - 0.036 * 0.25) < 1e-9, 'Haiku follows the override');
    assert.ok(Math.abs(unitsOf(u, 'claude-fable-5-1') - 0.036 * 2.75) < 1e-9, 'Fable keeps the shipped weight');
    assert.ok(Math.abs(unitsOf(u, SONNET) - 0.036) < 1e-9);
    const root = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const src = readFileSync(join(root, 'scripts/lib/daily-checkup.mjs'), 'utf8');
    assert.doesNotMatch(src, /FALLBACK_MULT|UNKNOWN_MULT/);
    assert.match(src, /modelWeight/);
  } finally { _resetPlanWeightsForTests(); resetUnitCache(); fx.cleanup(); }
});

test('day and week boundaries: 08:00Z days, Friday 16:00Z weeks', () => {
  assert.equal(new Date(dayStartMs(T('2026-10-09T07:59:59Z'))).toISOString(), '2026-10-08T08:00:00.000Z');
  assert.equal(new Date(dayStartMs(T('2026-10-09T08:00:00Z'))).toISOString(), '2026-10-09T08:00:00.000Z');
  assert.equal(new Date(dayStartMs(T('2026-10-10T07:59:59.999Z'))).toISOString(), '2026-10-09T08:00:00.000Z');
  assert.equal(dayKeyOf(dayStartMs(T('2026-10-10T08:00:00Z'))), '2026-10-10');
  assert.equal(new Date(weekStartMs(T('2026-10-09T15:59:59Z'))).toISOString(), '2026-10-02T16:00:00.000Z');
  assert.equal(new Date(weekStartMs(T('2026-10-09T16:00:00Z'))).toISOString(), '2026-10-09T16:00:00.000Z');
});

test('a request belongs to the day its own timestamp is in; the week resets Friday 16:00Z inside that day', () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 's1.jsonl'), [
      asst('a1', '2026-10-09T07:59:59Z', SONNET, TEN_M), // previous day (2.0)
      asst('a2', '2026-10-09T08:00:00Z', SONNET, TEN_M), // this day, before the week reset (2.0)
      asst('a3', '2026-10-09T15:59:59Z', SONNET, TEN_M), // this day, last second of the old week (2.0)
      asst('a4', '2026-10-09T16:00:00Z', OPUS, TEN_M), // this day, first second of the new week (2.72)
      asst('a5', '2026-10-10T07:59:59Z', SONNET, TEN_M), // this day, new week (2.0)
      asst('a6', '2026-10-10T08:00:00Z', SONNET, TEN_M), // next day (2.0)
    ]);
    run(root);
    const r = record();
    assert.ok(r, 'the 2026-10-09 line was written');
    assert.equal(r.units.main, 8.7);
    assert.equal(r.units.subagent, 0);
    assert.equal(r.from, '2026-10-09T08:00:00.000Z');
    assert.equal(r.to, '2026-10-10T08:00:00.000Z');
    assert.equal(r.week.start, '2026-10-09T16:00:00.000Z');
    assert.equal(r.week.units, 4.7, 'week so far counts from the 16:00Z reset only (2.72 Opus + 2)');
    assert.equal(r.pct.total, Math.round((8.72 / 2860) * 10000) / 100);
    assert.equal(r.targetPct, 14);
    // 4.7 units (rounded) is 0.17% of 2860; the week is 16 of 168 hours old at the end of the day
    assert.equal(r.week.elapsedPct, 9.5);
    assert.equal(r.week.paceAtResetPct, Math.round(((4.8 / 2860) * 100 / (16 / 168)) * 10) / 10);
    assert.equal(record('2026-10-08').units.total, 2, 'the 07:59:59Z request is in the previous day');
    assert.equal(readHistory().find((x) => x.day === '2026-10-10'), undefined, 'the open day is not written');
  } finally { fx.cleanup(); }
});

test('the weekly limit and pace target are options', () => {
  const { fx, root } = mk();
  const keep = { l: process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS, t: process.env.CLAUDE_PLUGIN_OPTION_DAILY_PACE_TARGET_PCT };
  try {
    process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = '100';
    process.env.CLAUDE_PLUGIN_OPTION_DAILY_PACE_TARGET_PCT = '10';
    put(join(root, 'projA', 's1.jsonl'), [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    run(root);
    const r = record();
    assert.equal(r.limitUnits, 100);
    assert.equal(r.targetPct, 10);
    assert.equal(r.pct.total, 2);
    assert.equal(r.vsTargetPct, -8);
  } finally {
    for (const [k, v] of [['CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS', keep.l], ['CLAUDE_PLUGIN_OPTION_DAILY_PACE_TARGET_PCT', keep.t]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fx.cleanup();
  }
});

test('one weekly-limit figure: unset or 0 derives 100 x units per 1% from plan-weights; no copy of the number stays in the sources', () => {
  const keep = process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS;
  try {
    _resetPlanWeightsForTests();
    assert.equal(weeklyLimitUnits(), Math.round(100 * unitsPerPercent() * 1e6) / 1e6);
    assert.equal(weeklyLimitUnits(), 2860);
    delete process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS;
    assert.equal(checkupOptions().limit, weeklyLimitUnits());
    process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = '0';
    assert.equal(checkupOptions().limit, weeklyLimitUnits(), '0 means derive');
    process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = '1234';
    assert.equal(checkupOptions().limit, 1234, 'a user override still wins');
    assert.equal(weeklyLimitUnits(), 1234, 'the shared helper (session notice, usage runner) follows the option too');
    const root = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    for (const f of ['scripts/lib/daily-checkup.mjs', 'scripts/lib/usage/runner.mjs']) {
      assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), /\b2677\b/, f);
    }
    assert.doesNotMatch(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'), /\b2677\b/);
  } finally {
    if (keep === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS; else process.env.CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS = keep;
  }
});

test('incremental cursor: a later run reads only the new bytes, and no line is written twice', () => {
  const { fx, root } = mk();
  try {
    const f = join(root, 'projA', 's1.jsonl');
    put(f, [asst('a1', '2026-10-08T12:00:00Z', SONNET, TEN_M), asst('a2', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    const first = run(root, T('2026-10-10T09:00:00Z'));
    assert.ok(first.written.includes('2026-10-09'));
    assert.equal(record('2026-10-09').units.total, 2);
    const before = readHistory().length;

    const idle = run(root, T('2026-10-10T10:00:00Z'));
    assert.equal(idle.filesRead, 0, 'nothing grew: nothing is read');
    assert.equal(idle.bytesRead, 0);
    assert.deepEqual(idle.written, []);

    const size0 = statSync(f).size;
    put(f, [asst('a3', '2026-10-10T12:00:00Z', SONNET, TEN_M), asst('a4', '2026-10-10T13:00:00Z', OPUS, TEN_M)], { append: true });
    const added = statSync(f).size - size0;
    const second = run(root, T('2026-10-11T09:00:00Z'));
    assert.equal(second.filesRead, 1);
    assert.equal(second.bytesRead, added, 'exactly the appended bytes');
    assert.deepEqual(second.written, ['2026-10-10']);
    assert.equal(record('2026-10-10').units.total, 4.7);
    assert.equal(record('2026-10-09').units.total, 2, 'an earlier line is untouched');
    assert.equal(readHistory().length, before + 1);
    const state = JSON.parse(readFileSync(checkupPaths().state, 'utf8'));
    assert.equal(Object.values(state.files)[0].o, statSync(f).size);
  } finally { fx.cleanup(); }
});

test('a half-written last line is not consumed until it is complete', () => {
  const { fx, root } = mk();
  try {
    const f = join(root, 'projA', 's1.jsonl');
    put(f, [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    const line2 = asst('a2', '2026-10-09T13:00:00Z', SONNET, TEN_M);
    appendFileSync(f, line2.slice(0, 40)); // no newline: a write in progress
    run(root);
    assert.equal(record().units.total, 2);
    appendFileSync(f, `${line2.slice(40)}\n`);
    // the day is already written; read the totals from the scan state instead
    const scan = scanTranscripts({ root, nowT: NOW, holdMs: 0 });
    const rec = buildDayRecord(scan.state, dayStartMs(T('2026-10-09T12:00:00Z')));
    assert.equal(rec.units.total, 4, 'the completed line is counted once, at its turn');
  } finally { fx.cleanup(); }
});

test('the first run looks back at most 8 days', () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 's1.jsonl'), [
      asst('old', '2026-09-20T12:00:00Z', SONNET, TEN_M),
      asst('edge', '2026-10-02T12:00:00Z', SONNET, TEN_M), // 8d 21h before now: outside
      asst('in', '2026-10-04T12:00:00Z', SONNET, TEN_M),
    ]);
    run(root);
    const days = readHistory().map((r) => r.day);
    assert.equal(days[0], '2026-10-03', 'the first whole day inside the 8 days');
    assert.ok(NOW - T(`${days[0]}T08:00:00Z`) <= 8 * DAY_MS);
    assert.equal(record('2026-10-03').units.total, 0);
    assert.equal(record('2026-10-04').units.total, 2);
    assert.equal(readHistory().reduce((a, r) => a + r.units.total, 0), 2, 'older requests are not counted');
    const state = JSON.parse(readFileSync(checkupPaths().state, 'utf8'));
    assert.equal(new Date(state.scanFromMs).toISOString(), '2026-10-03T08:00:00.000Z');
  } finally { fx.cleanup(); }
});

test('a request is counted once: its streamed lines (max output) and its copies in other files', () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 's1.jsonl'), [
      asst('r1', '2026-10-09T12:00:00Z', SONNET, { o: 1 }),
      asst('r1', '2026-10-09T12:00:01Z', SONNET, { o: 1_000_000 }),
      asst('r1', '2026-10-09T12:00:02Z', SONNET, { o: 400_000 }),
    ]);
    // a forked session copies the request into a new file (same id, same timestamp)
    put(join(root, 'projA', 's2.jsonl'), [asst('r1', '2026-10-09T12:00:00Z', SONNET, { o: 1_000_000 })]);
    run(root);
    assert.equal(record().units.main, 10, '1M output tokens at 10 units per million, once');
  } finally { fx.cleanup(); }
});

test('a file written to in the last 2 minutes holds its trailing request back until the next run', () => {
  const { fx, root } = mk();
  try {
    const f = join(root, 'projA', 's1.jsonl');
    put(f, [
      asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M),
      JSON.stringify({ type: 'user', timestamp: '2026-10-09T12:00:05Z', uuid: 'tr1', message: { role: 'user', content: 'x' } }),
      asst('a2', '2026-10-09T12:01:00Z', SONNET, { o: 1 }),
    ]);
    const held = runCheckup({ root, nowT: NOW, holdMs: 10 * 60 * 1000 }); // the file was just written
    assert.equal(record().units.main, 2, 'a2 (still streaming) is not counted yet');
    const state = JSON.parse(readFileSync(checkupPaths().state, 'utf8'));
    assert.ok(Object.values(state.files)[0].o < statSync(f).size, 'the cursor stops before the trailing run');
    assert.ok(held.filesRead >= 1);
    // later the request is complete: its final line grows
    put(f, [asst('a2', '2026-10-09T12:01:02Z', SONNET, { o: 1_000_000 })], { append: true });
    const scan = scanTranscripts({ root, nowT: NOW, holdMs: 0 });
    assert.equal(buildDayRecord(scan.state, dayStartMs(T('2026-10-09T12:00:00Z'))).units.main, 12, 'a2 counted once, with its final output');
  } finally { fx.cleanup(); }
});

test('spawns by TYPE:/ROLE:/rung with units per spawn; compactions and the share above 150K', () => {
  const { fx, root } = mk();
  try {
    subFile(root, 'sess1', 'w1', 'agent-companion:ac-sonnet-high', 'TYPE: bounded-feature\nROLE: writer\n\nDo the thing.', [
      asst('w1a', '2026-10-09T10:01:00Z', SONNET, { cr: 100_000_000 }), // ctx 100M: above 150K, 20 units
      asst('w1b', '2026-10-09T10:02:00Z', SONNET, { cr: 50_000 }), // ctx 50K: 0.01 units
      JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-10-09T10:03:00Z', uuid: 'cb1', compactMetadata: { trigger: 'auto', preTokens: 217000 } }),
    ]);
    subFile(root, 'sess1', 'r1', 'agent-companion:ac-opus-medium', 'TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\n', [
      asst('r1a', '2026-10-09T11:00:00Z', OPUS, { cr: 10_000_000 }), // 3 units, ctx 10M
    ]);
    subFile(root, 'sess1', 'x1', 'Explore', 'Look around, no declarations here.', [
      asst('x1a', '2026-10-09T11:30:00Z', 'claude-haiku-4-5', { cr: 100_000 }), // 0.01 units
    ]);
    put(join(root, 'projA', 'sess1.jsonl'), [asst('m1', '2026-10-09T09:00:00Z', SONNET, TEN_M)]);
    run(root);
    const r = record();
    assert.equal(r.units.main, 2);
    assert.equal(r.spawns.total, 3);
    assert.equal(r.spawns.byType['bounded-feature'].n, 1);
    assert.equal(r.spawns.byType['code-review'].n, 1);
    assert.equal(r.spawns.byType.none.n, 1);
    assert.equal(r.spawns.byRole.writer.n, 1);
    assert.equal(r.spawns.byRole.reviewer.n, 1);
    assert.equal(r.spawns.byRung['sonnet/high'].n, 1);
    assert.equal(r.spawns.byRung['opus/medium'].n, 1);
    assert.equal(r.spawns.byRung.Explore.n, 1);
    assert.equal(r.spawns.byRung['sonnet/high'].units, 20);
    assert.equal(r.spawns.byRung['sonnet/high'].unitsPerSpawn, 20.01);
    assert.equal(r.spawns.byRung['opus/medium'].unitsPerSpawn, 2.72);
    assert.equal(r.spawns.byType['code-review'].units, 2.7);
    assert.equal(r.subagent.compactions, 1);
    assert.equal(r.subagent.compactionsPer100Spawns, 33.3);
    // above 150K: w1a (20) and r1a (2.72) of 22.74 subagent units
    assert.equal(r.subagent.unitsOver150k, 22.7);
    assert.equal(r.subagent.shareOver150kPct, Math.round((22.72 / 22.74) * 1000) / 10);
  } finally { fx.cleanup(); }
});

// Four subagent requests of ~10 units each (1M output on Sonnet) at 100K, 160K, 180K and 220K context.
function ceilingDay(root) {
  subFile(root, 'sess1', 'c1', 'agent-companion:ac-sonnet-high', 'TYPE: bounded-feature\nROLE: writer\n', [
    asst('c1a', '2026-10-09T10:01:00Z', SONNET, { cr: 100_000, o: 1_000_000 }),
    asst('c1b', '2026-10-09T10:02:00Z', SONNET, { cr: 160_000, o: 1_000_000 }),
    asst('c1c', '2026-10-09T10:03:00Z', SONNET, { cr: 180_000, o: 1_000_000 }),
    asst('c1d', '2026-10-09T10:04:00Z', SONNET, { cr: 220_000, o: 1_000_000 }),
  ]);
}
const CEILING_ENV = 'CLAUDE_PLUGIN_OPTION_SUBAGENT_CEILING_TOKENS';
function withCeiling(value, fn) {
  const before = process.env[CEILING_ENV];
  if (value === undefined) delete process.env[CEILING_ENV]; else process.env[CEILING_ENV] = String(value);
  try { return fn(); } finally { if (before === undefined) delete process.env[CEILING_ENV]; else process.env[CEILING_ENV] = before; }
}

for (const [label, value, ceiling, over, share] of [
  ['a 150K ceiling', 150000, 150000, 30.1, 75],
  ['the 175K measuring line (option unset, the shipped default is off)', undefined, 175000, 20.1, 50],
  ['a custom 200K ceiling', 200000, 200000, 10, 25],
  ['an off ceiling (0) measured against the 175K line', 0, 175000, 20.1, 50],
]) {
  test(`share over the active context ceiling: ${label}, beside the fixed 150K share`, () => {
    const { fx, root } = mk();
    try {
      ceilingDay(root);
      withCeiling(value, () => run(root));
      const r = record();
      assert.equal(r.units.subagent, 40.1);
      assert.equal(r.subagent.ceilingTokens, ceiling);
      assert.equal(r.subagent.unitsOverCeiling, over);
      assert.equal(r.subagent.shareOverCeilingPct, share);
      // the fixed 150K series is unchanged whatever the ceiling
      assert.equal(r.subagent.unitsOver150k, 30.1);
      assert.equal(r.subagent.shareOver150kPct, 75);
    } finally { fx.cleanup(); }
  });
}

test('share over the ceiling: a day counted against two ceilings has no share and no ceiling, the 150K share stays', () => {
  const { fx, root } = mk();
  try {
    const f = subFile(root, 'sess1', 'c1', 'agent-companion:ac-sonnet-high', 'TYPE: bounded-feature\nROLE: writer\n', [
      asst('c1a', '2026-10-09T10:01:00Z', SONNET, { cr: 180_000, o: 1_000_000 }),
    ]);
    // the option changes between two scans of the same open day: the hour mixes two lines
    const first = withCeiling(175000, () => scanTranscripts({ root, nowT: NOW, holdMs: 0 }));
    put(f, [asst('c1b', '2026-10-09T10:05:00Z', SONNET, { cr: 160_000, o: 1_000_000 })], { append: true });
    const scan = withCeiling(150000, () => scanTranscripts({ root, nowT: NOW, holdMs: 0, state: first.state }));
    const r = buildDayRecord(scan.state, dayStartMs(T('2026-10-09T12:00:00Z')));
    assert.equal(r.subagent.ceilingTokens, null);
    assert.equal(r.subagent.unitsOverCeiling, null);
    assert.equal(r.subagent.shareOverCeilingPct, null);
    assert.equal(r.subagent.shareOver150kPct, 100);
    // a day on one ceiling, hours apart from the change, keeps its share: only mixed hours drop it
    const g = subFile(root, 'sess2', 'c2', 'agent-companion:ac-sonnet-high', 'TYPE: bounded-feature\nROLE: writer\n', [
      asst('c2a', '2026-10-10T09:30:00Z', SONNET, { cr: 160_000, o: 1_000_000 }),
    ]);
    assert.ok(g);
    const next = withCeiling(150000, () => scanTranscripts({ root, nowT: NOW + DAY_MS, holdMs: 0, state: scan.state }));
    const r2 = buildDayRecord(next.state, dayStartMs(T('2026-10-10T12:00:00Z')));
    assert.equal(r2.subagent.ceilingTokens, 150000);
    assert.equal(r2.subagent.shareOverCeilingPct, 100);
  } finally { fx.cleanup(); }
});

test('share over the ceiling: an hour from a state written before 0.31.24 (no per-hour ceiling) leaves the day without a share', () => {
  const { fx, root } = mk();
  try {
    const f = subFile(root, 'sess1', 'c1', 'agent-companion:ac-sonnet-high', 'TYPE: bounded-feature\nROLE: writer\n', [
      asst('c1a', '2026-10-09T10:01:00Z', SONNET, { cr: 180_000, o: 1_000_000 }),
    ]);
    const first = scanTranscripts({ root, nowT: NOW, holdMs: 0, ceiling: 175000 });
    for (const b of Object.values(first.state.hours)) b.length = 3; // the old three-slot bucket
    put(f, [asst('c1b', '2026-10-09T10:05:00Z', SONNET, { cr: 190_000, o: 1_000_000 })], { append: true });
    const scan = scanTranscripts({ root, nowT: NOW, holdMs: 0, state: first.state, ceiling: 175000 });
    const rec = buildDayRecord(scan.state, dayStartMs(T('2026-10-09T12:00:00Z')));
    assert.equal(rec.subagent.ceilingTokens, null);
    assert.equal(rec.subagent.shareOverCeilingPct, null);
    assert.equal(rec.subagent.shareOver150kPct, 100);
  } finally { fx.cleanup(); }
});

test('a later run adds units to a subagent file without counting its spawn again', () => {
  const { fx, root } = mk();
  try {
    const f = subFile(root, 'sess1', 'w1', 'agent-companion:ac-sonnet-low', 'TYPE: mechanical-edit\nROLE: fixer\n', [
      asst('w1a', '2026-10-09T10:01:00Z', SONNET, TEN_M),
    ]);
    run(root);
    put(f, [asst('w1b', '2026-10-09T10:05:00Z', SONNET, TEN_M)], { append: true });
    const scan = scanTranscripts({ root, nowT: NOW, holdMs: 0 });
    const rec = buildDayRecord(scan.state, dayStartMs(T('2026-10-09T12:00:00Z')));
    assert.equal(rec.spawns.total, 1);
    assert.equal(rec.spawns.byRole.fixer.units, 4);
    assert.equal(rec.spawns.byRole.fixer.unitsPerSpawn, 4);
  } finally { fx.cleanup(); }
});

test('rollout tagging: active and switched-on changes; a missing, corrupt or odd rollout file records none', () => {
  const { fx, root } = mk();
  try {
    const rollout = join(fx.stateDir, 'rollout.json');
    assert.deepEqual(readRollout(), [], 'absent');
    mkdirSync(fx.stateDir, { recursive: true });
    writeFileSync(rollout, '{ not json');
    assert.deepEqual(readRollout(), [], 'corrupt');
    writeFileSync(rollout, '["a"]');
    assert.deepEqual(readRollout(), [], 'wrong shape');
    // a BOM (PowerShell 5.1) is tolerated; a zoneless time is UTC; junk values are skipped
    writeFileSync(rollout, `﻿${JSON.stringify({
      'earlier-change': '2026-10-08T08:00:00Z',
      'this-day-change': '2026-10-09T08:00:00Z',
      'zoneless-change': '2026-10-09T20:00:00',
      'next-day-change': '2026-10-10T08:00:00Z',
      'bad-change': 'soon',
      'number-change': 5,
    })}`);
    put(join(root, 'projA', 's1.jsonl'), [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    run(root);
    const r = record();
    assert.deepEqual(r.changes.active.map((c) => c.id), ['earlier-change', 'this-day-change', 'zoneless-change']);
    assert.deepEqual(r.changes.switchedOn, ['this-day-change', 'zoneless-change']);
    assert.equal(r.changes.active[2].activeFrom, '2026-10-09T20:00:00.000Z');
    assert.deepEqual(record('2026-10-08').changes.switchedOn, ['earlier-change']);
    assert.deepEqual(record('2026-10-04').changes.active, []);
  } finally { fx.cleanup(); }
});

test('no rollout file: the record names no changes', () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 's1.jsonl'), [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    run(root);
    assert.deepEqual(record().changes, { active: [], switchedOn: [] });
  } finally { fx.cleanup(); }
});

test('context-ceiling nudges are counted from the telemetry log; a missing or damaged log is 0 or skipped', () => {
  const { fx, root } = mk();
  try {
    const a = T('2026-10-09T08:00:00Z');
    assert.equal(countCeilingNudges(a, a + DAY_MS), 0, 'missing log');
    const log = join(fx.stateDir, 'telemetry', 'context-ceiling.jsonl');
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, [
      JSON.stringify({ at: '2026-10-09T07:59:59Z', agent_id: 'a' }),
      JSON.stringify({ at: '2026-10-09T08:00:00Z', agent_id: 'b', tier: 1 }),
      'not json',
      JSON.stringify({ at: '2026-10-09T20:00:00Z', agent_id: 'c', tier: 2 }),
      JSON.stringify({ at: '2026-10-10T08:00:00Z', agent_id: 'd' }),
      JSON.stringify({ agent_id: 'no time' }),
    ].join('\n'));
    assert.equal(countCeilingNudges(a, a + DAY_MS), 2);
    put(join(root, 'projA', 's1.jsonl'), [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    run(root);
    assert.equal(record().ceilingNudges, 2);
    assert.equal(record('2026-10-08').ceilingNudges, 1);
  } finally { fx.cleanup(); }
});

test('missing or corrupt input stays quiet: no transcripts, a bad state file, a bad seen file, junk lines', () => {
  const { fx, root } = mk();
  try {
    // corrupt state and seen files: treated as a first run, never thrown
    mkdirSync(dirname(checkupPaths().state), { recursive: true });
    writeFileSync(checkupPaths().state, '{{{ broken');
    writeFileSync(checkupPaths().seen, Buffer.from([1, 2, 3]));
    put(join(root, 'projA', 's1.jsonl'), [
      'garbage that is not json',
      '{"type":"assistant","message":{"usage":{}}}',
      asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M),
      '{"type":"assistant","timestamp":"2026-10-09T12:00:00Z","message":{"model":"<synthetic>","usage":{"input_tokens":5}}}',
      '{"type":"assistant", broken "usage"',
    ]);
    assert.doesNotThrow(() => run(root));
    assert.equal(record().units.total, 2);
  } finally { fx.cleanup(); }
});

test('an empty machine (no transcripts root) writes zero days and throws nothing', () => {
  const { fx } = mk();
  try {
    const empty = run(join(fx.dir, 'no-such-root'));
    assert.equal(empty.filesSeen, 0);
    assert.ok(readHistory().length >= 7);
    assert.ok(readHistory().every((r) => r.units.total === 0));
  } finally { fx.cleanup(); }
});

test('the CLI writes the history and exits 0 even when the transcripts root is missing', () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 's1.jsonl'), [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    const ok = runScript('scripts/daily-checkup.mjs', ['--root', root, '--now', '2026-10-10T09:00:00Z', '--hold-ms', '0']);
    assert.equal(ok.status, 0);
    assert.ok(ok.json.written.includes('2026-10-09'));
    assert.equal(record().units.total, 2);
    assert.ok(!existsSync(checkupPaths().lock), 'the lock is released');
    const bad = runScript('scripts/daily-checkup.mjs', ['--root', join(fx.dir, 'nope'), '--now', '2026-10-12T09:00:00Z']);
    assert.equal(bad.status, 0);
  } finally { fx.cleanup(); }
});

// --- launch -------------------------------------------------------------------------------

function withLaunchEnabled(fn) {
  const keep = process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH;
  delete process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH;
  try { return fn(); } finally { if (keep !== undefined) process.env.AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH = keep; }
}

test('launch: one detached, hidden, ignored-stdio process, only when due, at most once per 3 hours', () => {
  const { fx } = mk();
  try {
    const calls = [];
    const spawnFn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() { calls.at(-1).unref = true; } }; };
    withLaunchEnabled(() => {
      assert.equal(checkupDue(NOW), true);
      const a = launchCheckup({ nowT: NOW, spawnFn });
      assert.equal(a.launched, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, process.execPath);
      assert.match(calls[0].args[0], /daily-checkup\.mjs$/);
      assert.equal(calls[0].opts.detached, true);
      assert.equal(calls[0].opts.windowsHide, true);
      assert.equal(calls[0].opts.stdio, 'ignore');
      assert.equal(calls[0].unref, true);
      assert.equal(launchCheckup({ nowT: NOW + 60 * 60 * 1000, spawnFn }).launched, false, 'within 3 hours of the attempt');
      assert.equal(launchCheckup({ nowT: NOW + 4 * 60 * 60 * 1000, spawnFn }).launched, true, 'a failed run is retried later');
    });
    // a finished run for the latest closed day makes it not due
    withLaunchEnabled(() => {
      runCheckup({ root: join(fx.dir, 'nope'), nowT: NOW, holdMs: 0 });
      assert.equal(checkupDue(NOW + 5 * 60 * 60 * 1000), false);
      assert.equal(launchCheckup({ nowT: NOW + 5 * 60 * 60 * 1000, spawnFn }).launched, false);
      assert.equal(checkupDue(NOW + DAY_MS), true, 'the next closed day is due');
    });
  } finally { fx.cleanup(); }
});

test('launch: off by option and by environment', () => {
  const { fx } = mk();
  const keep = process.env.CLAUDE_PLUGIN_OPTION_DAILY_CHECKUP;
  try {
    const calls = [];
    const spawnFn = () => { calls.push(1); return { unref() {} }; };
    assert.equal(launchCheckup({ nowT: NOW, spawnFn }).launched, false, 'the suite environment forbids it');
    withLaunchEnabled(() => {
      process.env.CLAUDE_PLUGIN_OPTION_DAILY_CHECKUP = 'false';
      assert.equal(launchCheckup({ nowT: NOW, spawnFn }).launched, false);
    });
    assert.equal(calls.length, 0);
  } finally {
    if (keep === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_DAILY_CHECKUP; else process.env.CLAUDE_PLUGIN_OPTION_DAILY_CHECKUP = keep;
    fx.cleanup();
  }
});

test('a main session start launches the checkup in the background and does not wait for it', async () => {
  const { fx, root } = mk();
  try {
    const t0 = Date.now();
    const res = runHook('hooks/scout-surface.mjs', { session_id: 's-main', cwd: fx.dir }, {
      cwd: fx.dir,
      env: { AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH: '', AGENT_COMPANION_TRANSCRIPTS_ROOT: root },
    });
    assert.equal(res.status, 0);
    assert.ok(Date.now() - t0 < 10000);
    // the detached child writes its status when it finishes
    const deadline = Date.now() + 20000;
    let status = null;
    while (Date.now() < deadline) {
      try { status = JSON.parse(readFileSync(checkupPaths().status, 'utf8')); } catch { /* not yet */ }
      if (status && status.lastRunMs) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(status && status.lastRunMs, 'the background run finished');
    assert.ok(existsSync(checkupPaths().history));
  } finally { fx.cleanup(); }
});

test('a subagent session start launches nothing', () => {
  const { fx, root } = mk();
  try {
    const res = runHook('hooks/scout-surface.mjs', { session_id: 's', agent_id: 'agent-x', cwd: fx.dir }, {
      cwd: fx.dir,
      env: { AGENT_COMPANION_DAILY_CHECKUP_NO_LAUNCH: '', AGENT_COMPANION_TRANSCRIPTS_ROOT: root },
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '');
    assert.ok(!existsSync(checkupPaths().status), 'no attempt was recorded');
  } finally { fx.cleanup(); }
});

// --- the SessionStart line -----------------------------------------------------------------

function seedHistory(fx, rows) {
  mkdirSync(dirname(checkupPaths().history), { recursive: true });
  writeFileSync(checkupPaths().history, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
}

function recFor(day, total, extra = {}) {
  const start = T(`${day}T08:00:00Z`);
  return {
    v: 1, day, from: new Date(start).toISOString(), to: new Date(start + DAY_MS).toISOString(),
    pct: { main: 1, subagent: total - 1, total }, targetPct: 14, vsTargetPct: Math.round((total - 14) * 100) / 100,
    week: { pctSoFar: 30.4, paceAtResetPct: 98.1 }, changes: { active: [], switchedOn: [] }, ...extra,
  };
}

const hookEnv = (fx) => ({ cwd: fx.dir });

test('SessionStart: one line for a main session, once per day, naming the day, target, week, changes and history path', () => {
  const { fx } = mk();
  try {
    seedHistory(fx, [recFor('2026-10-08', 9), recFor(DAY, 17.25, { changes: { active: [], switchedOn: ['ceiling-hook', 'sonnet-medium'] } })]);
    const fake = { AGENT_COMPANION_FAKE_NOW: '2026-10-10T09:00:00Z' };
    const first = runHook('hooks/scout-surface.mjs', { session_id: 's1', cwd: fx.dir }, { ...hookEnv(fx), env: fake });
    assert.equal(first.status, 0);
    const ctx = first.json.hookSpecificOutput.additionalContext;
    assert.equal(ctx.split('\n').length, 1, 'one line');
    assert.match(ctx, /Daily checkup 2026-10-09/);
    assert.match(ctx, /17\.3% of the weekly limit against the 14% target \(\+3\.3\)/);
    assert.match(ctx, /week so far 30\.4%, pace at reset 98\.1%/);
    assert.match(ctx, /switched on that day: ceiling-hook, sonnet-medium/);
    assert.ok(ctx.includes(checkupPaths().history), 'names the history path');
    const second = runHook('hooks/scout-surface.mjs', { session_id: 's2', cwd: fx.dir }, { ...hookEnv(fx), env: fake });
    assert.equal(second.stdout.trim(), '', 'already shown today');
    seedHistory(fx, [recFor('2026-10-08', 9), recFor(DAY, 17.25), recFor('2026-10-10', 6)]);
    const next = runHook('hooks/scout-surface.mjs', { session_id: 's3', cwd: fx.dir }, { ...hookEnv(fx), env: { AGENT_COMPANION_FAKE_NOW: '2026-10-11T09:00:00Z' } });
    assert.match(next.json.hookSpecificOutput.additionalContext, /Daily checkup 2026-10-10.*6% of the weekly limit.*\(-8\)/);
    assert.doesNotMatch(next.json.hookSpecificOutput.additionalContext, /switched on/, 'no changes that day: no clause');
  } finally { fx.cleanup(); }
});

test('SessionStart: a subagent gets nothing and does not use up the day', () => {
  const { fx } = mk();
  try {
    seedHistory(fx, [recFor(DAY, 17)]);
    const fake = { AGENT_COMPANION_FAKE_NOW: '2026-10-10T09:00:00Z' };
    const sub = runHook('hooks/scout-surface.mjs', { session_id: 's1', agent_id: 'agent-abc', cwd: fx.dir }, { ...hookEnv(fx), env: fake });
    assert.equal(sub.stdout.trim(), '');
    const viaPath = runHook('hooks/scout-surface.mjs', { session_id: 's1', transcript_path: join(fx.dir, 'p', 's', 'subagents', 'agent-q.jsonl'), cwd: fx.dir }, { ...hookEnv(fx), env: fake });
    assert.equal(viaPath.stdout.trim(), '');
    const main = runHook('hooks/scout-surface.mjs', { session_id: 's2', cwd: fx.dir }, { ...hookEnv(fx), env: fake });
    assert.match(main.json.hookSpecificOutput.additionalContext, /Daily checkup 2026-10-09/);
  } finally { fx.cleanup(); }
});

test('SessionStart: a missing, empty or corrupt history is silent; an old line is not news', () => {
  const { fx } = mk();
  try {
    const fake = { AGENT_COMPANION_FAKE_NOW: '2026-10-10T09:00:00Z' };
    const go = (id) => runHook('hooks/scout-surface.mjs', { session_id: id, cwd: fx.dir }, { ...hookEnv(fx), env: fake });
    assert.equal(go('a').stdout.trim(), '', 'no history file');
    seedHistory(fx, ['']);
    assert.equal(go('b').stdout.trim(), '', 'empty');
    seedHistory(fx, ['{ not json', 'also not', '[1,2]', '{"day":"2026-10-09"}', '{"day":"2026-10-09","pct":{"total":"x"},"week":{}}']);
    assert.equal(go('c').stdout.trim(), '', 'garbage and records without numbers');
    seedHistory(fx, [recFor('2026-10-01', 12)]);
    assert.equal(go('d').stdout.trim(), '', 'a line more than 3 days old');
    // a damaged last line falls back to the last good one
    seedHistory(fx, [recFor(DAY, 12), '{"day":"2026-10-1']);
    assert.match(go('e').json.hookSpecificOutput.additionalContext, /Daily checkup 2026-10-09/);
    // corrupt surfaced marker: the line shows again rather than failing
    writeFileSync(checkupPaths().surfaced, 'garbage');
    assert.match(go('f').json.hookSpecificOutput.additionalContext, /Daily checkup 2026-10-09/);
  } finally { fx.cleanup(); }
});

test('SessionStart: the daily_checkup option off silences the line', () => {
  const { fx } = mk();
  try {
    seedHistory(fx, [recFor(DAY, 17)]);
    const res = runHook('hooks/scout-surface.mjs', { session_id: 's1', cwd: fx.dir }, {
      ...hookEnv(fx), env: { AGENT_COMPANION_FAKE_NOW: '2026-10-10T09:00:00Z', CLAUDE_PLUGIN_OPTION_DAILY_CHECKUP: 'false' },
    });
    assert.equal(res.stdout.trim(), '');
  } finally { fx.cleanup(); }
});

test('pendingSurface / markSurfaced / formatLine in-process', () => {
  const { fx } = mk();
  try {
    seedHistory(fx, [recFor(DAY, 20)]);
    const p = pendingSurface({ nowT: NOW });
    assert.equal(p.rec.day, DAY);
    assert.match(p.line, /^\[agent-companion\] Daily checkup 2026-10-09 \(08:00Z to 08:00Z\): 20% of the weekly limit against the 14% target \(\+6\)/);
    markSurfaced(DAY);
    assert.equal(pendingSurface({ nowT: NOW }), null);
    assert.equal(formatLine(recFor(DAY, 5), '/h').endsWith('History: /h'), true);
    assert.equal(dayKeyOf(dayStartMs(NOW)), '2026-10-10');
  } finally { fx.cleanup(); }
});

test('a transcript older than the 16-day keep window is not re-read on every later run', () => {
  const { fx, root } = mk();
  try {
    const f = join(root, 'projA', 's1.jsonl');
    put(f, [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    utimesSync(f, new Date(T('2026-10-09T13:00:00Z')), new Date(T('2026-10-09T13:00:00Z')));
    const first = run(root, T('2026-10-10T09:00:00Z'));
    assert.equal(first.filesRead, 1);
    // 20 days on the file is past the keep window: forgotten, and not rediscovered
    for (const day of ['2026-10-30', '2026-10-31', '2026-11-05']) {
      const later = run(root, T(`${day}T09:00:00Z`));
      assert.equal(later.filesRead, 0, `${day}: an unchanged old file is never read again`);
      assert.equal(later.bytesRead, 0);
    }
  } finally { fx.cleanup(); }
});

test('losing the state file rebuilds the days; the seen-requests file does not zero them', () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 's1.jsonl'), [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    run(root);
    assert.equal(record().units.total, 2);
    assert.ok(existsSync(checkupPaths().seen), 'the seen file exists after a run');
    rmSync(checkupPaths().state);
    rmSync(checkupPaths().history);
    run(root);
    assert.equal(record().units.total, 2, 'the same request is counted again, not skipped as already seen');
  } finally { fx.cleanup(); }
});

// A synthetic assistant line the harness writes when it refuses a request: model
// `<synthetic>`, all-zero usage, the notice as text content.
function synth(uuid, ts, text) {
  return JSON.stringify({
    type: 'assistant', timestamp: ts, uuid,
    message: {
      id: `msg_${uuid}`, model: '<synthetic>', role: 'assistant',
      content: [{ type: 'text', text }],
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
}

test('a usage-limit lockout: the zero day says why (limit.hits, limit.firstAt), once per message, and the line mentions it', () => {
  const { fx, root } = mk();
  try {
    const f = join(root, 'projA', 's1.jsonl');
    const LIMIT_TEXT = "You've hit your monthly spend limit · raise it at the usage settings";
    put(f, [
      asst('a1', '2026-10-07T12:00:00Z', SONNET, TEN_M), // the day before: real work
      synth('l1', '2026-10-08T10:56:00Z', LIMIT_TEXT), // the lockout day
      synth('l2', '2026-10-08T12:50:00Z', LIMIT_TEXT),
      synth('n1', '2026-10-08T13:00:00Z', 'Request interrupted by user'), // synthetic, but not a limit notice
    ]);
    run(root, T('2026-10-10T09:00:00Z'));
    const prev = record('2026-10-07');
    const d = record('2026-10-08');
    const next = record('2026-10-09');
    assert.ok(prev.units.total > 0);
    assert.deepEqual(prev.limit, { hits: 0, firstAt: null });
    assert.equal(d.units.total, 0);
    assert.deepEqual(d.limit, { hits: 2, firstAt: '2026-10-08T10:56:00.000Z' });
    assert.equal(next.units.total, 0);
    assert.deepEqual(next.limit, { hits: 0, firstAt: null });
    assert.match(formatLine(d, '/h'), /; usage limit hit that day \(first at 2026-10-08T10:56:00\.000Z\)\. History: \/h$/);
    assert.doesNotMatch(formatLine(prev, '/h'), /usage limit/);
    assert.doesNotMatch(formatLine({ ...prev, limit: undefined }, '/h'), /usage limit/, 'an older record without the field');

    // The same message appearing again (same uuid) is not counted twice.
    put(f, [synth('l1', '2026-10-08T10:56:00Z', LIMIT_TEXT)], { append: true });
    run(root, T('2026-10-10T10:00:00Z'));
    const state = JSON.parse(readFileSync(checkupPaths().state, 'utf8'));
    assert.equal(state.days['2026-10-08'].limitHits, 2);
  } finally { fx.cleanup(); }
});

// ---- per-account weeks (option claude_accounts, 0.31.76): fake ids, two resets, a mid-week switch, a plan change ----
test('accounts: each account has its own week, limit and pace; an hour goes to the account active then; unset = no weeks key', async () => {
  const { configuredAccounts, weekStartAt, accountLimitAt } = await import('../hooks/lib/account.mjs');
  const accounts = configuredAccounts(JSON.stringify([
    { id: 'acct-fake-aaa', label: 'first', weekResetUtc: 'Fri 16:00' },
    { id: 'acct-fake-bbb', label: 'second', weekResetUtc: 'Wed 22:00', weeklyLimitUnits: 1300, limitChanges: [{ from: '2026-11-26T01:37:00Z', weeklyLimitUnits: 2860 }] },
    { id: 'bad', weekResetUtc: 'nonsense' },
  ]));
  assert.equal(accounts.length, 2, 'a malformed entry is dropped');
  assert.deepEqual(configuredAccounts(''), []);
  assert.equal(configuredAccounts(JSON.stringify([{ id: 'ACCT-Fake-CCC', weekResetUtc: 'Fri 16:00' }]))[0].id, 'acct-fake-ccc', 'an id typed in capitals is normalised like the history ids');
  assert.equal(new Date(weekStartAt('Wed 22:00', T('2026-11-27T08:00:00Z'))).toISOString(), '2026-11-25T22:00:00.000Z');
  assert.equal(new Date(weekStartAt('Fri 16:00', T('2026-11-27T07:59:00Z'))).toISOString(), '2026-11-20T16:00:00.000Z');
  assert.equal(accountLimitAt(accounts[1], T('2026-11-25T23:00:00Z'), 2860), 1300, 'before the plan change');
  assert.equal(accountLimitAt(accounts[1], T('2026-11-27T00:00:00Z'), 2860), 2860, 'after it');
  assert.equal(accountLimitAt(accounts[0], T('2026-11-27T00:00:00Z'), 2860), 2860, 'no limit of its own: the single-account limit');

  const history = [{ at: '2026-11-20T18:09:00Z', acct: 'acct-fake-aaa' }, { at: '2026-11-25T04:42:00Z', acct: 'acct-fake-bbb' }];
  const hours = {};
  const add = (iso, m) => { hours[Date.parse(iso) / 3600000] = [m, 0, 0, 0, 0]; };
  add('2026-11-21T10:00:00Z', 100); // first account, inside its week
  add('2026-11-25T03:00:00Z', 50); // first account, just before the switch
  add('2026-11-25T10:00:00Z', 999); // second account, before ITS week starts (Wed 22:00): in neither week
  add('2026-11-25T23:00:00Z', 200); // second account, its week
  add('2026-11-26T10:00:00Z', 300);
  const state = { hours, days: {}, scanFromMs: T('2026-11-01T00:00:00Z'), dataThroughMs: T('2026-11-27T08:00:00Z') };
  const start = dayStartMs(T('2026-11-26T12:00:00Z'));
  const rec = buildDayRecord(state, start, { limit: 2860, accounts, history });
  const [a, b] = rec.weeks;
  assert.deepEqual([a.id, a.label, a.start, a.units, a.limitUnits], ['acct-fake-aaa', 'first', '2026-11-20T16:00:00.000Z', 150, 2860]);
  assert.equal(a.pctSoFar, 5.24);
  assert.equal(a.elapsedPct, 95.2);
  assert.deepEqual([b.id, b.start, b.units, b.limitUnits, b.pctSoFar, b.elapsedPct, b.paceAtResetPct], ['acct-fake-bbb', '2026-11-25T22:00:00.000Z', 500, 2860, 17.48, 20.2, 86.4]);
  const line = formatLine(rec, 'h.jsonl');
  assert.match(line, /first week so far 5\.2%, pace at reset 5\.5%; second week so far 17\.5%, pace at reset 86\.4%/);
  // unset: the record and the line are what they were
  const plain = buildDayRecord(state, start, { limit: 2860, computedAt: NOW });
  assert.equal('weeks' in plain, false);
  assert.deepEqual(buildDayRecord(state, start, { limit: 2860, computedAt: NOW, accounts: [], history }), plain);
  assert.match(formatLine(plain, 'h.jsonl'), /; week so far \d/);
});

// ---- 0.31.77: per-account gaps (a switch inside an hour, uncovered hours, unlisted accounts, rebuilding a day) ----
const ACCTS_JSON = JSON.stringify([
  { id: 'acct-fake-aaa', label: 'first', weekResetUtc: 'Fri 16:00' },
  { id: 'acct-fake-bbb', label: 'second', weekResetUtc: 'Wed 22:00', weeklyLimitUnits: 1300, limitChanges: [{ from: '2026-10-10T12:00:00Z', weeklyLimitUnits: 2860 }] },
]);
const withAccounts = (fn) => async () => {
  const saved = process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS;
  process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = ACCTS_JSON;
  try { await fn(); } finally { if (saved === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS; else process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = saved; }
};

test('accounts: a switch inside an hour splits it by minute; hours no history covers and unlisted accounts are unattributed; plan change moves the limit', async () => {
  const { configuredAccounts } = await import('../hooks/lib/account.mjs');
  const accounts = configuredAccounts(ACCTS_JSON);
  const history = [
    { at: '2026-10-09T00:00:00Z', acct: 'acct-fake-aaa' }, { at: '2026-10-10T14:30:00Z', acct: 'acct-fake-bbb' }, { at: '2026-10-10T22:30:00Z', acct: 'acct-fake-zzz' },
  ];
  const hours = {};
  const add = (iso, m) => { hours[T(iso) / 3600000] = [m, 0, 0, 0, 0]; };
  add('2026-10-08T12:00:00Z', 30); // before the first history entry: no account
  add('2026-10-10T10:00:00Z', 100); // first account
  add('2026-10-10T14:00:00Z', 60); // the switch is at 14:30
  add('2026-10-10T20:00:00Z', 200); // second account
  add('2026-10-10T22:00:00Z', 10); // the next switch is at 22:30 but nothing says when in the hour: the account at the hour start
  add('2026-10-10T23:00:00Z', 25); // an account the option does not list
  const fine = { [T('2026-10-10T14:00:00Z') / 3600000]: { 10: 20, 40: 40 } };
  const state = { hours, fine, days: {}, scanFromMs: T('2026-10-01T00:00:00Z'), dataThroughMs: T('2026-10-11T07:00:00Z') };
  const start = T('2026-10-10T08:00:00Z');
  const rec = buildDayRecord(state, start, { limit: 2860, accounts, history });
  const [a, b] = rec.weeks;
  assert.deepEqual([a.units, a.dayUnits, a.limitUnits], [120, 120, 2860], 'first: 100 plus the 20 sent before the switch');
  assert.deepEqual([b.units, b.dayUnits, b.limitUnits], [250, 250, 2860], 'second: 40 after the switch, 200, 10; its limit after the plan change');
  assert.deepEqual(rec.unattributed, { units: 55, pct: 1.92, from: '2026-10-07T22:00:00.000Z' });
  assert.match(formatLine(rec, 'h.jsonl'), /55 units \(1\.9%\) in hours no switch history covers/);
  // without the per-minute split (a state written before the option was set) the hour goes whole to the account at its start
  const coarse = buildDayRecord({ ...state, fine: undefined }, start, { limit: 2860, accounts, history });
  assert.deepEqual([coarse.weeks[0].units, coarse.weeks[1].units], [160, 210]);
  // the day before the plan change: the second account's own limit
  const before = buildDayRecord(state, T('2026-10-09T08:00:00Z'), { limit: 2860, accounts, history });
  assert.equal(before.weeks[1].limitUnits, 1300);
  assert.equal(before.weeks[1].units, 0);
  // everything attributed: no `unattributed` key
  const clean = buildDayRecord({ ...state, hours: { [T('2026-10-10T10:00:00Z') / 3600000]: [100, 0, 0, 0, 0] }, fine: {} }, start, { limit: 2860, accounts, history });
  assert.equal('unattributed' in clean, false);
});

test('accounts: a scan keeps units by minute, a session across the switch splits at it, and rebuildHistoryDays re-derives a closed day from the saved state', withAccounts(async () => {
  const { fx, root } = mk();
  try {
    const switchFile = join(fx.dir, '.claude', 'session-sync', 'accounts', 'switch-history.json');
    const writeSwitch = (at) => { mkdirSync(dirname(switchFile), { recursive: true }); writeFileSync(switchFile, JSON.stringify([{ at: '2026-10-08T00:00:00.000Z', acct: 'acct-fake-aaa' }, { at, acct: 'acct-fake-bbb' }])); };
    writeSwitch('2026-10-09T17:30:00.000Z');
    put(join(root, 'projA', 'sess-fake.jsonl'), [asst('r1', '2026-10-09T17:10:00Z', SONNET, TEN_M), asst('r2', '2026-10-09T17:50:00Z', SONNET, TEN_M)]);
    run(root);
    const st = JSON.parse(readFileSync(checkupPaths().state, 'utf8'));
    const h = T('2026-10-09T17:00:00Z') / 3600000;
    assert.deepEqual(st.fine[h], { 10: 2, 50: 2 }, 'units by minute of the hour');
    let r = record();
    assert.deepEqual(r.weeks.map((w) => [w.id, w.units, w.dayUnits]), [['acct-fake-aaa', 2, 2], ['acct-fake-bbb', 2, 2]]);
    assert.equal('unattributed' in r, false);

    // move the switch to 17:55: both requests were the first account's. Only a forced rebuild re-derives the closed day.
    const other = '{"v":1,"day":"2026-10-08","units":{"total":1}}';
    writeFileSync(checkupPaths().history, `${other}\n${readFileSync(checkupPaths().history, 'utf8').split('\n').filter((l) => l.includes('"day":"2026-10-09"')).join('\n')}\n`);
    writeSwitch('2026-10-09T17:55:00.000Z');
    assert.deepEqual(rebuildHistoryDays([DAY, '2026-09-01'], { nowT: NOW }), [DAY], 'a day before the scan start is left alone');
    r = record();
    assert.deepEqual(r.weeks.map((w) => [w.units, w.dayUnits]), [[4, 4], [0, 0]]);
    const lines = readFileSync(checkupPaths().history, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines[0], other, 'another day line is not touched');
    assert.equal(lines.length, 2);
    // no state, no history: fail-open
    rmSync(checkupPaths().state);
    assert.deepEqual(rebuildHistoryDays([DAY], { nowT: NOW }), []);
  } finally { fx.cleanup(); }
}));

test('accounts: unsetting the option drops a per-minute map left in the scan state', async () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 'sess-fake.jsonl'), [asst('r1', '2026-10-09T17:10:00Z', SONNET, TEN_M)]);
    await withAccounts(async () => { run(root); })();
    assert.ok(JSON.parse(readFileSync(checkupPaths().state, 'utf8')).fine, 'the option set writes the map');
    run(root);
    assert.ok(!('fine' in JSON.parse(readFileSync(checkupPaths().state, 'utf8'))), 'the option unset removes it');
  } finally { fx.cleanup(); }
});

test('accounts unset: the checkup record, scan state, session-budget scan and notice are byte-identical to what origin/main produced', async () => {
  const { scenario } = await import('./fixtures/accounts-unset-scenario.mjs');
  const expected = JSON.parse(readFileSync(new URL('./fixtures/accounts-unset-main.json', import.meta.url), 'utf8'));
  const got = JSON.parse(JSON.stringify(await scenario(join(dirname(fileURLToPath(import.meta.url)), '..'))));
  assert.equal(got.history, expected.history);
  assert.equal(got.state, expected.state);
  assert.equal(got.budget, expected.budget);
  assert.equal(got.notice, expected.notice);
  assert.deepEqual(got.written, expected.written);
  assert.ok(!('fine' in JSON.parse(got.state)), 'no per-minute map without the option');
});

test('accounts: rebuildHistoryDays leaves a day the saved scan state cannot fully cover (older than its retention, and the edge)', withAccounts(async () => {
  const { fx } = mk();
  try {
    const { configuredAccounts, weekStartAt } = await import('../hooks/lib/account.mjs');
    const { SCHEMA, KEEP_DAYS } = await import('../scripts/lib/daily-checkup.mjs');
    const p = checkupPaths();
    mkdirSync(dirname(p.state), { recursive: true });
    const saveState = (lastScanMs) => writeFileSync(p.state, JSON.stringify({ v: SCHEMA, scanFromMs: T('2026-08-01T00:00:00Z'), lastScanMs, dataThroughMs: NOW, days: {}, facts: {}, hours: { [T('2026-10-09T10:00:00Z') / 3600000]: [10, 0, 0, 0, 0], [T('2026-09-01T10:00:00Z') / 3600000]: [10, 0, 0, 0, 0] } }));
    const OLD = '2026-09-01';
    const oldLine = JSON.stringify({ v: 1, day: OLD, units: { total: 99 } });
    const dayLine = JSON.stringify({ v: 1, day: DAY, units: { total: 99 } });
    writeFileSync(p.history, `${oldLine}\n${dayLine}\n`);
    const before = readFileSync(p.history, 'utf8');

    // a day older than the retention: its week's hours are gone, so the line stays and the reason is given
    saveState(NOW);
    const refused = [];
    assert.deepEqual(rebuildHistoryDays([OLD], { nowT: NOW, refused }), []);
    assert.equal(readFileSync(p.history, 'utf8'), before, 'the history file is not touched');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].day, OLD);
    assert.match(refused[0].why, /before the oldest hour the scan state keeps/);

    // the edge: the day's earliest week start is exactly the oldest kept hour (rebuilt), one ms older (left alone)
    const endMs = T(`${DAY}T08:00:00Z`) + DAY_MS;
    const earliest = Math.min(weekStartMs(endMs - 1), ...configuredAccounts().map((a) => weekStartAt(a.weekResetUtc, endMs - 1)));
    saveState(earliest + KEEP_DAYS * DAY_MS + 1);
    const r2 = [];
    assert.deepEqual(rebuildHistoryDays([DAY], { nowT: NOW, refused: r2 }), []);
    assert.equal(r2.length, 1);
    assert.equal(readFileSync(p.history, 'utf8'), before);
    saveState(earliest + KEEP_DAYS * DAY_MS);
    assert.deepEqual(rebuildHistoryDays([DAY], { nowT: NOW }), [DAY]);
    const lines = readFileSync(p.history, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines[0], oldLine, 'the old line is untouched');
    assert.ok(JSON.parse(lines[1]).weeks, 'the day at the edge was rebuilt with its per-account weeks');
  } finally { fx.cleanup(); }
}));

test('accounts: rebuildHistoryDays takes the checkup lock: a live holder blocks the rewrite, its own lock is released, lockHeld skips the take', withAccounts(async () => {
  const { fx } = mk();
  try {
    const { SCHEMA, takeLock, dropLock } = await import('../scripts/lib/daily-checkup.mjs');
    const p = checkupPaths();
    mkdirSync(dirname(p.state), { recursive: true });
    writeFileSync(p.state, JSON.stringify({ v: SCHEMA, scanFromMs: T('2026-08-01T00:00:00Z'), lastScanMs: NOW, dataThroughMs: NOW, days: {}, facts: {}, hours: { [T('2026-10-09T10:00:00Z') / 3600000]: [10, 0, 0, 0, 0] } }));
    writeFileSync(p.history, `${JSON.stringify({ v: 1, day: DAY, units: { total: 99 } })}
`);
    const before = readFileSync(p.history, 'utf8');
    assert.equal(takeLock(), true);
    const refused = [];
    assert.deepEqual(rebuildHistoryDays([DAY], { nowT: NOW, refused }), [], 'a held lock: nothing is rewritten');
    assert.equal(readFileSync(p.history, 'utf8'), before);
    assert.match(refused[0].why, /lock is held/);
    assert.ok(existsSync(p.lock), 'the holder lock is left alone');
    assert.deepEqual(rebuildHistoryDays([DAY], { nowT: NOW, lockHeld: true }), [DAY], 'a caller that holds the lock rebuilds without taking it');
    assert.ok(existsSync(p.lock), 'and does not release it');
    dropLock();
    writeFileSync(p.history, before);
    assert.deepEqual(rebuildHistoryDays([DAY], { nowT: NOW }), [DAY]);
    assert.ok(!existsSync(p.lock), 'the lock it took is released');
  } finally { fx.cleanup(); }
}));

test('accounts unset: rebuildHistoryDays never touches the history file (--force --day is a no-op for the checkup)', async () => {
  const saved = process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS;
  delete process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS;
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 'sess-fake.jsonl'), [asst('r1', '2026-10-09T17:10:00Z', SONNET, TEN_M)]);
    run(root);
    const before = readFileSync(checkupPaths().history, 'utf8');
    assert.ok(before.includes(`"day":"${DAY}"`));
    const refused = [];
    assert.deepEqual(rebuildHistoryDays([DAY], { nowT: NOW + 3600000, refused }), []);
    assert.equal(readFileSync(checkupPaths().history, 'utf8'), before, 'byte-identical, computedAt included');
    assert.deepEqual(refused, []);
    // and through the command, as in 0.31.76
    const { main } = await import('../scripts/usage-analysis.mjs');
    await main(['run', '--root', fx.stateDir, '--no-scan', '--no-register', '--now', new Date(NOW + 3600000).toISOString(), '--day', DAY, '--force'], { out: () => {} });
    assert.equal(readFileSync(checkupPaths().history, 'utf8'), before);
  } finally { if (saved !== undefined) process.env.CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS = saved; fx.cleanup(); }
});

test('one unreadable transcript is counted once as not read, and the note names it', () => {
  const { fx, root } = mk();
  try {
    put(join(root, 'projA', 's1.jsonl'), [asst('a1', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    put(join(root, 'projA', 's2.jsonl'), [asst('a2', '2026-10-09T12:00:00Z', SONNET, TEN_M)]);
    // The reader of s2 fails (an injected failure: a file that cannot be read cannot be made portably).
    const failing = (f, fst, ctx) => { if (f.path.endsWith('s2.jsonl')) throw Object.assign(new Error('boom'), { code: 'EIO' }) };
    const scan = scanTranscripts({ root, nowT: NOW, holdMs: 0, scanOne: failing });
    assert.equal(scan.filesSeen, 2);
    assert.equal(scan.filesRead, 1, 'the failed file is not counted as read');
    assert.equal(scan.unread.length, 1);
    assert.match(scan.unreadNote, /^1 file not read: s2\.jsonl/);
  } finally { fx.cleanup(); }
});

test('an unreadable history or ceiling log is named, and a history that cannot be read whole appends nothing', () => {
  const { fx, root } = mk();
  try {
    const a = T('2026-10-09T08:00:00Z');
    const unread = [];
    mkdirSync(join(fx.stateDir, 'telemetry', 'context-ceiling.jsonl'), { recursive: true }); // a directory named like the log
    assert.equal(countCeilingNudges(a, a + DAY_MS, unread), 0);
    assert.equal(unread.length, 1);
    assert.match(unread[0].file, /context-ceiling\.jsonl$/);
    const h = join(fx.dir, 'hist-dir.jsonl');
    mkdirSync(h, { recursive: true });
    const u2 = [];
    assert.deepEqual(readHistory(h, u2), []);
    assert.equal(u2.length, 1);
    assert.deepEqual(readHistory(join(fx.dir, 'no-such.jsonl'), u2), [], 'a missing history is no history, not an unread one');
    assert.equal(u2.length, 1);
    void root;
  } finally { fx.cleanup(); }
});

// ---- the all-account figures use the configured budgets ----
const budgets = (second = {}) => JSON.stringify([
  { id: 'acct-fake-aaa', label: 'first', weekResetUtc: 'Fri 16:00', weeklyLimitUnits: 2350 },
  { id: 'acct-fake-bbb', label: 'second', weekResetUtc: 'Wed 22:00', weeklyLimitUnits: 2350, ...second },
]);
const withBudgets = (json, fn) => {
  const keys = ['CLAUDE_PLUGIN_OPTION_CLAUDE_ACCOUNTS', 'CLAUDE_PLUGIN_OPTION_WEEKLY_LIMIT_UNITS'];
  const saved = keys.map((k) => process.env[k]);
  delete process.env[keys[1]];
  if (json === null) delete process.env[keys[0]]; else process.env[keys[0]] = json;
  try { fn(); } finally { keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); }
};
const budgetState = () => ({ hours: { [T('2026-10-10T10:00:00Z') / 3600000]: [235, 0, 0, 0, 0] }, days: {}, scanFromMs: T('2026-10-01T00:00:00Z'), dataThroughMs: T('2026-10-11T07:00:00Z') });
const budgetDay = (start = '2026-10-10T08:00:00Z') => {
  const { limit, accounts } = checkupOptions();
  return buildDayRecord(budgetState(), T(start), { limit, accounts, history: [] });
};

test('budgets: two accounts at 2350 each: the day is over 2350, the all-account week over 4700', () => withBudgets(budgets(), () => {
  assert.equal(checkupOptions().limit, 2350);
  const rec = budgetDay();
  assert.deepEqual([rec.limitUnits, rec.week.limitUnits, rec.week.pctSoFar, rec.pct.total, rec.unattributed.pct], [2350, 4700, 5, 10, 10]);
}));

test('budgets: unequal accounts add their limits for the week and average them for the day', () => withBudgets(
  budgets({ weeklyLimitUnits: 2860 }), () => {
    const rec = budgetDay();
    assert.deepEqual([rec.limitUnits, rec.week.limitUnits, rec.week.pctSoFar], [2605, 5210, 4.51]);
  },
));

test('budgets: a limit change inside the week applies from the day it is in force', () => withBudgets(
  budgets({ limitChanges: [{ from: '2026-10-11T12:00:00Z', weeklyLimitUnits: 4700 }] }), () => {
    assert.equal(budgetDay().limitUnits, 2350, 'the day that ends before the change');
    const after = budgetDay('2026-10-11T08:00:00Z');
    assert.equal(after.limitUnits, 3525, 'the mean of 2350 and 4700');
    assert.equal(after.week.limitUnits, 7050, '2350 + 4700');
    assert.equal(after.week.pctSoFar, 3.33);
  },
));

test('budgets: no accounts configured keeps the single-account figure', () => withBudgets(null, () => {
  assert.equal(checkupOptions().limit, weeklyLimitUnits());
  const { limit } = checkupOptions();
  assert.equal(buildDayRecord(budgetState(), T('2026-10-10T08:00:00Z'), { limit }).week.pctSoFar, 8.22);
}));
