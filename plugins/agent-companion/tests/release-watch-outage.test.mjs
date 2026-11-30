// 0.31.84: hook outages in the release watch. Fixtures are timestamps and counts only.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const MIN = 60e3; const HOUR = 3600e3;
// The 0.31.83 +24h check: installed the day before, window 03:30Z-07:30Z, hooks down 04:44Z-05:36Z.
const T = Date.parse('2026-11-29T07:30:00Z');
const FROM = Date.parse('2026-11-30T03:30:00Z'); const NOW = Date.parse('2026-11-30T07:30:00Z');
const OUT_A = Date.parse('2026-11-30T04:44:00Z'); const OUT_B = Date.parse('2026-11-30T05:36:00Z');
const iso = (t) => new Date(t).toISOString();

let tmp; let state; let telDir; let projDir;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwo-'));
  state = join(tmp, 'ac'); telDir = join(tmp, 'tel'); projDir = join(tmp, 'projects');
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(telDir, { recursive: true }); mkdirSync(projDir, { recursive: true });
  process.env.AGENT_COMPANION_STATE_DIR = state; process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
  delete process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OUTAGE_GAP_MINUTES;
});

const W = await import('../scripts/release-watch.mjs');
const S = await import('../hooks/lib/release-watch-state.mjs');

// ---- pure detection ----
const every = (a, b, step) => { const o = []; for (let t = a; t < b; t += step) o.push(t); return o; };
const minutes = (a, b) => new Set(every(a, b, MIN).map((t) => Math.floor(t / MIN)));
const tel = [...every(FROM, OUT_A, 2 * MIN), OUT_A, ...every(OUT_B, NOW, 2 * MIN)];

test('gap: no telemetry row for 15 minutes while workers call tools is an outage, bounded by the rows around it', () => {
  const r = W.findOutages({ telTimes: tel, actMinutes: minutes(FROM, NOW), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].signals, ['gap']);
  assert.equal(r[0].from, OUT_A); assert.equal(r[0].to, OUT_B);
});

test('gap: a quiet stretch (no tool calls in it) is not an outage; a gap under the limit is not one', () => {
  assert.deepEqual(W.findOutages({ telTimes: tel, actMinutes: minutes(FROM, OUT_A - HOUR), from: FROM, to: NOW, gapMinutes: 15 }), []);
  const shortGap = [...every(FROM, OUT_A, 2 * MIN), OUT_A, ...every(OUT_A + 14 * MIN, NOW, 2 * MIN)];
  assert.deepEqual(W.findOutages({ telTimes: shortGap, actMinutes: minutes(FROM, NOW), from: FROM, to: NOW, gapMinutes: 15 }), []);
});

test('gap: an outage still running at the end of the window is found (the trailing gap)', () => {
  const r = W.findOutages({ telTimes: every(FROM, OUT_A, 2 * MIN), actMinutes: minutes(FROM, NOW), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(r.length, 1); assert.equal(r[0].to, NOW);
});

const fails = (ids, at, step = MIN) => ids.map((id, i) => ({ t: at + i * step, id }));
test('start failures: two workers in one cluster make an outage; one worker, or two far apart, do not', () => {
  const dense = every(FROM, NOW, 2 * MIN);
  const two = W.findOutages({ telTimes: dense, actMinutes: new Set(), startFails: fails(['a', 'b', 'a'], OUT_A), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(two.length, 1); assert.deepEqual(two[0].signals, ['start-failures']);
  assert.deepEqual(W.findOutages({ telTimes: dense, startFails: fails(['a', 'a', 'a'], OUT_A), from: FROM, to: NOW, gapMinutes: 15 }), []);
  assert.deepEqual(W.findOutages({ telTimes: dense, startFails: [{ t: OUT_A, id: 'a' }, { t: OUT_A + 3 * HOUR, id: 'b' }], from: FROM, to: NOW, gapMinutes: 15 }), []);
});

test('both signals over the same span merge into one interval that keeps both', () => {
  const r = W.findOutages({ telTimes: tel, actMinutes: minutes(FROM, NOW), startFails: fails(['a', 'b'], OUT_A + 10 * MIN), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(r.length, 1); assert.deepEqual(r[0].signals.sort(), ['gap', 'start-failures']);
  assert.deepEqual(W.mergeSpans([{ from: 1, to: 5, signals: ['gap'] }, { from: 4, to: 9, signals: ['start-failures'] }, { from: 20, to: 30, signals: ['gap'] }]).map((x) => [x.from, x.to]), [[1, 9], [20, 30]]);
});

test('option 0 switches both signals off', () => {
  assert.deepEqual(W.findOutages({ telTimes: tel, actMinutes: minutes(FROM, NOW), startFails: fails(['a', 'b'], OUT_A), from: FROM, to: NOW, gapMinutes: 0 }), []);
});

// ---- analyze on invented transcripts and telemetry ----
const row = (o) => JSON.stringify(o) + '\n';
// One worker: a start, tool calls at the given times, an end; `peak` is its context size.
function worker(id, start, end, { peak = 50000, failing = false, tools = [] } = {}) {
  const sd = join(projDir, 'p1', 'sess', 'subagents'); mkdirSync(sd, { recursive: true });
  const ts = (t) => iso(t);
  const a = (t, content, usage) => ({ type: 'assistant', timestamp: ts(t), requestId: `${id}-${t}`, message: { model: 'claude-sonnet', usage: usage || { input_tokens: 10, output_tokens: 5 }, content } });
  const L = [{ type: 'user', timestamp: ts(start), message: { role: 'user', content: 'Do the invented task.' } },
    a(start + MIN, [{ type: 'text', text: 'STATUS: done' }], { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: peak })];
  for (const t of tools) L.push(a(t, [{ type: 'tool_use', id: `${id}-${t}`, name: 'Read', input: {} }]));
  if (failing) L.push({ type: 'attachment', timestamp: ts(start + 2 * MIN), attachment: { type: 'hook_non_blocking_error', hookName: 'PreToolUse:Bash', toolUseID: `${id}-f`, stderr: 'Failed with non-blocking status code: Error occurred while executing hook command: its program could not be started (ENOENT)', command: 'x' } });
  L.push(a(end, [{ type: 'text', text: 'STATUS: done' }]));
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'agent-companion:ac-sonnet-low', finished: true }));
}
// 51 workers in the window: 43 outside the outage, 8 inside it (5 of them past 150K context, 3 with start failures).
function fixture({ outage = true } = {}) {
  let rows = '';
  for (const t of every(FROM, NOW, 2 * MIN)) if (!outage || t < OUT_A || t >= OUT_B) rows += row({ v: 2, at: iso(t), hook: 'x' });
  writeFileSync(join(telDir, 'hook-timing.jsonl'), rows);
  writeFileSync(join(telDir, 'spawns.jsonl'), every(FROM, NOW, 5 * MIN).filter((t) => !outage || t < OUT_A || t >= OUT_B).map((t) => row({ at: iso(t), session_id: "s" })).join(""));
  for (let i = 0; i < 43; i++) { const s = FROM + (i % 12) * 5 * MIN + (i < 20 ? 0 : 2 * HOUR + 20 * MIN); worker(`n${i}`, s, s + 8 * MIN, { tools: [s + 3 * MIN] }); }
  for (let i = 0; i < 8; i++) {
    const s = OUT_A + (i + 1) * 4 * MIN;
    worker(`o${i}`, s, s + 20 * MIN, { peak: i < 5 ? 200000 : 50000, failing: outage && i >= 5, tools: every(s + 2 * MIN, s + 18 * MIN, 4 * MIN) });
  }
}
const run = (extra = {}) => W.analyze({ T, nowMs: NOW, baseFrom: T - 7 * 24 * HOUR, baseTo: T, winFrom: FROM, telDir, projectsDir: projDir, ...extra });
const ctx = (m) => W.evaluate(m, { minWorkers: 20 }).metrics.find((x) => x.name === 'context-over-150k');

test('analyze: the 0.31.83 window finds the 04:44-05:36 outage, leaves its workers out and context-over-150k stops flagging', () => {
  fixture();
  const before = run({ outageGapMinutes: 0 });
  assert.equal(before.workers.since.n, 51); assert.equal(before.workers.since.over150kPct, 9.8);
  assert.equal(ctx(before).status, 'flag');

  const after = run();
  assert.equal(after.outages.intervals.length, 1);
  const iv = after.outages.intervals[0];
  assert.ok(Math.abs(Date.parse(iv.from) - OUT_A) <= 2 * MIN && Math.abs(Date.parse(iv.to) - OUT_B) <= 2 * MIN, `${iv.from} ${iv.to}`);
  assert.deepEqual(iv.signals.slice().sort(), ['gap', 'start-failures']);
  assert.equal(after.outages.excluded, 8); assert.equal(iv.workers, 8);
  assert.equal(after.workers.since.n, 43); assert.equal(after.workers.since.over150kPct, 0);
  assert.equal(ctx(after).status, 'ok');
  // The outage never flags: nothing in the verdict names it.
  assert.ok(!W.evaluate(after).flags.some((f) => /outage|hooks/i.test(f.name)));
  // Usage keeps every worker (the spend happened).
  assert.equal(after.usage.since.pctPerHour, before.usage.since.pctPerHour);
});

test('analyze: a window with no gap and no start failures is exactly what it was without detection', () => {
  fixture({ outage: false });
  const a = run(); const b = run({ outageGapMinutes: 0 });
  assert.equal(a.outages, undefined);
  assert.deepEqual(a, b);
});

test('analyze: with too few workers left after the exclusion the metric is inconclusive, as today', () => {
  fixture();
  const m = run();
  const c = W.evaluate(m, { minWorkers: 60 }).metrics.find((x) => x.name === 'context-over-150k');
  assert.equal(c.status, 'inconclusive');
});

test('option release_watch_outage_gap_minutes = 0: detection is off, checks behave as before', () => {
  fixture();
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OUTAGE_GAP_MINUTES = '0';
  assert.equal(W.outageGapMinutes(), 0);
  const m = run(); // reads the option
  assert.equal(m.outages, undefined);
  assert.equal(m.workers.since.n, 51); assert.equal(ctx(m).status, 'flag');
  delete process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OUTAGE_GAP_MINUTES;
  assert.equal(W.outageGapMinutes(), 15);
  process.env.CLAUDE_PLUGIN_OPTION_RELEASE_WATCH_OUTAGE_GAP_MINUTES = '30';
  assert.equal(W.outageGapMinutes(), 30);
});

// ---- reporting ----
test('status and the check row say "hooks down <from>-<to>, N workers excluded"; the lead notice shows once per outage; nothing flags or holds', () => {
  const o = { intervals: [{ from: iso(OUT_A), to: iso(OUT_B), signals: ['gap'], workers: 5 }], excluded: 5 };
  assert.equal(W.outageText(o), 'hooks down 04:44Z–05:36Z, 5 workers excluded');
  assert.equal(W.outageText({ ...o, excluded: 1 }), 'hooks down 04:44Z–05:36Z, 1 worker excluded');

  const at = NOW + HOUR;
  const installed = { plugins: { 'agent-companion@x': [{ version: '1.2.3', lastUpdated: iso(T) }] } };
  const m = { spawns: { since: 100, base: 700, perHour: { since: 10, base: 10 } }, span: { since: 10, base: 168 }, telemetry: {}, bash: { since: { n: 300, realFails: 12, realFailPct: 4, refusals: 0, refusalPer100: 0 }, base: { n: 500, realFails: 20, realFailPct: 4, refusals: 0, refusalPer100: 0 } }, bashExit: {}, activeHours: { since: 10, base: 100 }, queueClears: { since: 0, base: 5, perHour: { since: 0, base: 0.03 } }, workers: { since: { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 1, p90: 2 }, over150kPct: 0 }, base: { n: 40, finished: 40, unitsPerWorker: { mean: 1, p50: 1, p90: 2 }, over150kPct: 0 } }, hookSignatures: { since: {}, base: {} }, outages: o };
  const r = W.tick({ at, installed, run: () => m, holdMinutes: 30 });
  assert.equal(r.ran, true); assert.deepEqual(r.flagged, []); assert.equal(r.held, false);
  const out = W.status(at, { installed });
  assert.match(out, /hooks down 04:44Z–05:36Z, 5 workers excluded/);
  assert.equal(S.flagIsOpen(S.readFlag()), false);

  const line = S.outageLine({ at });
  assert.match(line, /Hooks were down .*04:44Z-05:36Z/); assert.match(line, /no guard/);
  assert.equal(S.outageLine({ at: at + 1000 }), null); // once
  S.noteOutages(o.intervals, at + 2000); // the same outage found again by a later check: not a new notice
  assert.equal(S.outageLine({ at: at + 3000 }), null);
  S.noteOutages([{ from: iso(OUT_B + 5 * HOUR), to: iso(OUT_B + 6 * HOUR), signals: ['gap'], workers: 2 }], at + 4000);
  assert.match(S.outageLine({ at: at + 5000 }), /Hooks were down/);
});
