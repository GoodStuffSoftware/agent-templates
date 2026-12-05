// 0.31.84: hook outages in the release watch. Fixtures are timestamps and counts only.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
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
const callsIn = (a, b) => every(a, b, MIN).map((t, i) => ({ t, id: 'w' + (i % 3) }));
const tel = [...every(FROM, OUT_A, 2 * MIN), OUT_A, ...every(OUT_B, NOW, 2 * MIN)];

test('gap: no telemetry row for 15 minutes while workers call tools is an outage, bounded by the rows around it', () => {
  const r = W.findOutages({ telTimes: tel, calls: callsIn(FROM, NOW), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].signals, ['gap']);
  assert.equal(r[0].from, OUT_A); assert.equal(r[0].to, OUT_B);
});

test('gap: a quiet stretch (no tool calls in it) is not an outage; a gap under the limit is not one', () => {
  assert.deepEqual(W.findOutages({ telTimes: tel, calls: callsIn(FROM, OUT_A - HOUR), from: FROM, to: NOW, gapMinutes: 15 }), []);
  const shortGap = [...every(FROM, OUT_A, 2 * MIN), OUT_A, ...every(OUT_A + 14 * MIN, NOW, 2 * MIN)];
  assert.deepEqual(W.findOutages({ telTimes: shortGap, calls: callsIn(FROM, NOW), from: FROM, to: NOW, gapMinutes: 15 }), []);
});

test('gap: an outage still running at the end of the window is found (the trailing gap)', () => {
  const r = W.findOutages({ telTimes: every(FROM, OUT_A, 2 * MIN), calls: callsIn(FROM, NOW), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(r.length, 1); assert.equal(r[0].to, NOW);
});

const fails = (ids, at, step = MIN) => ids.map((id, i) => ({ t: at + i * step, id }));
test('start failures: two workers in one cluster make an outage; one worker, or two far apart, do not', () => {
  const dense = every(FROM, NOW, 2 * MIN);
  const two = W.findOutages({ telTimes: dense, calls: [], startFails: fails(['a', 'b', 'a'], OUT_A), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(two.length, 1); assert.deepEqual(two[0].signals, ['start-failures']);
  assert.deepEqual(W.findOutages({ telTimes: dense, startFails: fails(['a', 'a', 'a'], OUT_A), from: FROM, to: NOW, gapMinutes: 15 }), []);
  assert.deepEqual(W.findOutages({ telTimes: dense, startFails: [{ t: OUT_A, id: 'a' }, { t: OUT_A + 3 * HOUR, id: 'b' }], from: FROM, to: NOW, gapMinutes: 15 }), []);
});

test('both signals over the same span merge into one interval that keeps both', () => {
  const r = W.findOutages({ telTimes: tel, calls: callsIn(FROM, NOW), startFails: fails(['a', 'b'], OUT_A + 10 * MIN), from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(r.length, 1); assert.deepEqual(r[0].signals.sort(), ['gap', 'start-failures']);
  assert.deepEqual(W.mergeSpans([{ from: 1, to: 5, signals: ['gap'] }, { from: 4, to: 9, signals: ['start-failures'] }, { from: 20, to: 30, signals: ['gap'] }]).map((x) => [x.from, x.to]), [[1, 9], [20, 30]]);
});

test('option 0 switches both signals off', () => {
  assert.deepEqual(W.findOutages({ telTimes: tel, calls: callsIn(FROM, NOW), startFails: fails(['a', 'b'], OUT_A), from: FROM, to: NOW, gapMinutes: 0 }), []);
});

// ---- analyze on invented transcripts and telemetry ----
const row = (o) => JSON.stringify(o) + '\n';
// One worker: a start, tool calls at the given times, an end; `peak` is its context size.
function worker(id, start, end, { peak = 50000, failing = false, tools = [], tool = 'Read', failText = 'Failed with non-blocking status code: Error occurred while executing hook command: its program could not be started (ENOENT)' } = {}) {
  const sd = join(projDir, 'p1', 'sess', 'subagents'); mkdirSync(sd, { recursive: true });
  const ts = (t) => iso(t);
  const a = (t, content, usage) => ({ type: 'assistant', timestamp: ts(t), requestId: `${id}-${t}`, message: { model: 'claude-sonnet', usage: usage || { input_tokens: 10, output_tokens: 5 }, content } });
  const L = [{ type: 'user', timestamp: ts(start), message: { role: 'user', content: 'Do the invented task.' } },
    a(start + MIN, [{ type: 'text', text: 'STATUS: done' }], { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: peak })];
  for (const t of tools) L.push(a(t, [{ type: 'tool_use', id: `${id}-${t}`, name: tool, input: {} }]));
  if (failing) L.push({ type: 'attachment', timestamp: ts(start + 2 * MIN), attachment: { type: 'hook_non_blocking_error', hookName: 'PreToolUse:Bash', toolUseID: `${id}-f`, stderr: failText, command: 'x' } });
  L.push(a(end, [{ type: 'text', text: 'STATUS: done' }]));
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'agent-companion:ac-sonnet-low', finished: true }));
}
// 51 workers in the window: 43 outside the outage, 8 inside it (5 of them past 150K context, 3 with start failures).
function fixture({ outage = true, tool = 'Bash', failing = true } = {}) {
  let rows = '';
  for (const t of every(FROM, NOW, 2 * MIN)) if (!outage || t < OUT_A || t >= OUT_B) rows += row({ at: iso(t), session_id: 's', agent_id: null, agent_type: null, caller_is_subagent: false, runner: null, cmd_key: 'x', exit: 0, failed: false }); // the shape hooks/bash-exit.mjs writes
  writeFileSync(join(telDir, 'bash-exit.jsonl'), rows); // 0.31.91: the outage detector reads tool-hook files only
  writeFileSync(join(telDir, 'spawns.jsonl'), every(FROM, NOW, 5 * MIN).filter((t) => !outage || t < OUT_A || t >= OUT_B).map((t) => row({ at: iso(t), session_id: "s" })).join(""));
  for (let i = 0; i < 43; i++) { const s = FROM + (i % 12) * 5 * MIN + (i < 20 ? 0 : 2 * HOUR + 20 * MIN); worker(`n${i}`, s, s + 8 * MIN, { tools: [s + 3 * MIN] }); }
  for (let i = 0; i < 8; i++) {
    const s = OUT_A + (i + 1) * 4 * MIN;
    worker(`o${i}`, s, s + 20 * MIN, { peak: i < 5 ? 200000 : 50000, failing: outage && failing && i >= 5, tools: every(s + 2 * MIN, s + 18 * MIN, 4 * MIN), tool });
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

test('start failures: only the harness wording counts; ENOENT from a hook that ran, in 3 workers, opens no outage and stays a hook error', () => {
  assert.equal(W.OUTAGE_START_RE.test("Error occurred while executing hook command: its program could not be started (ENOENT)"), true);
  assert.equal(W.OUTAGE_START_RE.test("ENOENT: no such file or directory, open 'state.json'"), false);
  fixture({ outage: false });
  for (let i = 0; i < 3; i++) { const s = FROM + (30 + i) * MIN; worker(`e${i}`, s, s + 8 * MIN, { failing: true, failText: "Failed with non-blocking status code: ENOENT: no such file or directory, open 'state.json'", tools: [s + 3 * MIN] }); }
  const m = run();
  assert.equal(m.outages, undefined);
  assert.equal(m.workers.since.n, 54); assert.ok(m.workers.since.hookErrorWorkersPct > 0, 'the crash still counts toward hook-error-share');
});

test('gap: needs at least 5 Bash/PowerShell calls from at least 2 workers inside it; a quiet Read/Edit spell is not an outage', () => {
  const dense = [...every(FROM, OUT_A, 2 * MIN), OUT_A, ...every(OUT_B, NOW, 2 * MIN)];
  const at = (n, ids) => Array.from({ length: n }, (_, i) => ({ t: OUT_A + (i + 1) * MIN, id: ids[i % ids.length] }));
  const find = (calls) => W.findOutages({ telTimes: dense, calls, from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(find(at(5, ['a', 'b'])).length, 1);
  assert.deepEqual(find(at(4, ['a', 'b'])), [], '4 calls');
  assert.deepEqual(find(at(9, ['a'])), [], 'one worker');
  assert.deepEqual(find([]), [], 'no Bash calls (only Read/Edit)');
  // end to end: the telemetry gap and workers that only Read inside it
  fixture({ tool: 'Read', failing: false });
  const m = run();
  assert.equal(m.outages, undefined); assert.equal(m.workers.since.n, 51);
});

test('gap: measured from the last telemetry row before the window start', () => {
  const calls = Array.from({ length: 6 }, (_, i) => ({ t: FROM + (i + 1) * MIN, id: i % 2 ? 'a' : 'b' }));
  const tl = [FROM - 10 * MIN, ...every(FROM + 12 * MIN, NOW, 2 * MIN)]; // 22 minutes without a row, 10 of them before the window
  const r = W.findOutages({ telTimes: tl, calls, from: FROM, to: NOW, gapMinutes: 15 });
  assert.equal(r.length, 1); assert.equal(r[0].from, FROM - 10 * MIN); assert.equal(r[0].to, FROM + 12 * MIN);
  assert.deepEqual(W.findOutages({ telTimes: tl.slice(1), calls, from: FROM, to: NOW, gapMinutes: 15 }), [], 'from the window start the gap is only 12 minutes');
});

test('analyze: a long-lived worker with no call inside the outage is kept; one with a call inside is left out', () => {
  fixture();
  // Alive across the whole outage, calls only before and after it.
  worker('long', OUT_A - 30 * MIN, OUT_B + 30 * MIN, { tool: 'Bash', tools: [OUT_A - 20 * MIN, OUT_B + 20 * MIN] });
  const a = run();
  assert.equal(a.outages.excluded, 8); assert.equal(a.workers.since.n, 44);
  worker('long2', OUT_A - 30 * MIN, OUT_B + 30 * MIN, { tool: 'Bash', tools: [OUT_A - 20 * MIN, OUT_A + 20 * MIN] });
  const b = run();
  assert.equal(b.outages.excluded, 9); assert.equal(b.workers.since.n, 44);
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

test('findOutages: no telemetry at all is not an outage, whoever made calls', () => {
  assert.deepEqual(W.findOutages({ telTimes: [], calls: callsIn(FROM, NOW), from: FROM, to: NOW, gapMinutes: 15 }), []);
});

// ---- 0.31.91 ----
test('outage detector reads only tool-hook telemetry: a dense hook-timing.jsonl (session-level hooks) no longer hides an outage', () => {
  fixture();
  writeFileSync(join(telDir, 'hook-timing.jsonl'), every(FROM, NOW, 2 * MIN).map((t) => row({ v: 2, at: iso(t), hook: 'x' })).join(''));
  writeFileSync(join(telDir, 'denials.jsonl'), every(FROM, NOW, 3 * MIN).map((t) => row({ at: iso(t), guard: 'review-round' })).join(''));
  const m = run();
  assert.equal(m.outages.intervals.length, 1);
  assert.deepEqual(W.telemetryTimes(telDir, FROM).filter((t) => t > OUT_A + 20 * MIN && t < OUT_B - 20 * MIN), [], 'no tool-hook row inside the outage');
});

test('release watch leaves a worker with no spawn row out of the worker metrics; usage keeps it', () => {
  fixture({ outage: false });
  const sd = join(projDir, 'p1', 'sess', 'subagents');
  const ids = readdirSync(sd).filter((f) => f.endsWith('.meta.json')).map((f) => f.replace(/^agent-|\.meta\.json$/g, ''));
  const orphan = new Set(['n0', 'n1', 'n2']);
  for (const id of ids) writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'agent-companion:ac-sonnet-low', finished: true, toolUseId: `tu-${id}` }));
  const before = run(); // no row carries a tool_use_id yet: nothing is attributable, nothing is excluded
  assert.equal(before.noSpawnRow, undefined); assert.equal(before.workers.since.n, 51);
  writeFileSync(join(telDir, 'spawns.jsonl'), ids.filter((id) => !orphan.has(id)).map((id, i) => row({ at: iso(FROM + i * MIN), session_id: 's', tool_use_id: `tu-${id}` })).join(''));
  const after = run();
  assert.equal(after.noSpawnRow, 3);
  assert.equal(after.workers.since.n, 48);
  assert.equal(after.usage.since.pctPerHour, before.usage.since.pctPerHour);
});

// ---- 0.31.91 fix round: the spawn-row exclusion ----
// Every fixture worker gets a toolUseId (tu-<id>, except ids starting "notu"); `rowsFor` writes spawn rows for the given ids at times inside the analysed span.
function withTu() {
  const sd = join(projDir, 'p1', 'sess', 'subagents');
  const ids = readdirSync(sd).filter((f) => f.endsWith('.meta.json')).map((f) => f.replace(/^agent-|\.meta\.json$/g, ''));
  for (const id of ids) writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'agent-companion:ac-sonnet-low', finished: true, ...(id.startsWith('notu') ? {} : { toolUseId: `tu-${id}` }) }));
  return ids;
}
const rowsFor = (ids, at0 = FROM) => writeFileSync(join(telDir, 'spawns.jsonl'), ids.map((id, i) => row({ at: iso(at0 + i * MIN), session_id: 's', tool_use_id: `tu-${id}` })).join(''));

test('0.31.91 fix round: a base-side worker with no spawn row is left out like a since-side one; the counts are kept per side', () => {
  fixture({ outage: false });
  worker('b0', T - 2 * HOUR, T - 2 * HOUR + 8 * MIN); worker('b1', T - 3 * HOUR, T - 3 * HOUR + 8 * MIN);
  const ids = withTu();
  rowsFor(ids.filter((id) => id !== 'b1'));
  const m = run();
  assert.equal(m.workers.base.n, 1, 'b0 has its row, b1 does not');
  assert.equal(m.noSpawnRow, 1);
  assert.deepEqual(m.spawnRowGap, { since: { missing: 0, of: 51 }, base: { missing: 1, of: 2 } });
});

test('0.31.91 fix round: a worker whose meta has no toolUseId keeps its time-based attribution: not dropped, not counted missing', () => {
  fixture({ outage: false });
  worker('notu1', NOW - HOUR, NOW - HOUR + 8 * MIN);
  const ids = withTu();
  rowsFor(ids.filter((id) => !id.startsWith('notu')));
  const m = run();
  assert.equal(m.workers.since.n, 52, 'the 51 fixture workers (all with a row) and the one without a toolUseId');
  assert.equal(m.noSpawnRow, undefined);
  assert.equal(m.spawnRowGap, undefined);
});

test('0.31.91 fix round: the five-minute age exemption: a worker under five minutes old is kept without a row, one at five minutes is left out', () => {
  fixture({ outage: false });
  worker('y1', NOW - 5 * MIN + 1000, NOW - 2 * MIN); // 4:59 old: its row may still be in flight
  worker('y2', NOW - 5 * MIN, NOW - 2 * MIN); // exactly five minutes: past the allowance
  const ids = withTu();
  rowsFor(ids.filter((id) => !id.startsWith('y')));
  const m = run();
  assert.equal(m.workers.since.n, 52, '51 with a row, plus the young y1');
  assert.deepEqual(m.spawnRowGap.since, { missing: 1, of: 52 }, 'y2 is the one missing row; y1 is neither missing nor a candidate');
});

test('0.31.91 fix round: a broken spawn hook (no spawn row in the window) is reported by the check row, status and a notify-only flag, never a silent shrink', () => {
  fixture({ outage: false });
  const ids = withTu();
  // rows exist only before the window (the baseline side), none inside it: the hook stopped writing at the install
  writeFileSync(join(telDir, 'spawns.jsonl'), [0, 1, 2].map((i) => row({ at: iso(T - 2 * HOUR - i * MIN), session_id: 's', tool_use_id: `tu-gone${i}` })).join(''));
  const m = run();
  assert.equal(m.workers.since.n, 0);
  assert.deepEqual(m.spawnRowGap.since, { missing: ids.length, of: ids.length });
  assert.match(W.spawnGapText(m.spawnRowGap), /no spawn row for 51 of 51 workers \(window\)/);
  const f = W.evaluate(m).flags.find((x) => x.name === 'spawn-row-gap');
  assert.ok(f, 'the flag says why the sample collapsed'); assert.match(f.detail, /51 of 51 workers in the window have no spawn row/);
  assert.equal(S.canHold('spawn-row-gap'), false, 'watch health: notifies, never holds');

  const at = NOW + HOUR;
  const installed = { plugins: { 'agent-companion@x': [{ version: '1.2.3', lastUpdated: iso(T) }] } };
  W.tick({ at, installed, run: () => m, holdMinutes: 30 });
  assert.match(W.status(at, { installed }), /no spawn row for 51 of 51 workers \(window\), 0 of 0 \(baseline\)/);
  assert.deepEqual(JSON.parse(W.status(at, { installed, json: true })).checks.at(-1).spawnRowGap.since, { missing: 51, of: 51 });
});
