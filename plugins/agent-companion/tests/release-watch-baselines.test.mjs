// 0.36.20 release-watch baselines: the context and cost warnings (context-over-150k, units-per-worker, units-p90) compare with the time after the last change of the
// workers' handoff limits, found from the recorded limit rows. A higher context after the limits were raised is intended, not a regression.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './isolate.mjs';

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const T = Date.parse('2026-03-10T10:00:00Z');
const NOW = T + 3 * HOUR;
const CHANGE = T - 3 * DAY; // the limits are raised here, in the middle of the baseline (T - 7d .. T)
const TYPE = 'agent-companion:ac-sonnet-high';
const HEAVY = 400000; const LIGHT = 50000;

let tmp; let claude; let tel; let n = 0;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rwb-'));
  const state = join(tmp, 'ac'); claude = join(tmp, 'claude'); tel = join(tmp, 'tel'); n = 0;
  mkdirSync(join(state, 'state'), { recursive: true }); mkdirSync(join(claude, 'plugins'), { recursive: true }); mkdirSync(tel, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claude; process.env.AGENT_COMPANION_STATE_DIR = state; process.env.AGENT_COMPANION_DESKTOP_SESSIONS_DIR = join(tmp, 'desk'); delete process.env.AGENT_COMPANION_FAKE_NOW;
});
const W = await import('../scripts/release-watch.mjs');

// One finished worker that started at t0; `peak` is the input tokens of its one request (its context and, with the output, its units).
function put(t0, peak) {
  const id = `w${n++}`;
  const sd = join(claude, 'projects', 'C--base', 'sess', 'subagents'); mkdirSync(sd, { recursive: true });
  const at = (ms) => new Date(ms).toISOString();
  const L = [
    { type: 'user', timestamp: at(t0), message: { role: 'user', content: 'Do the invented task.' } },
    { type: 'assistant', timestamp: at(t0 + 60e3), requestId: `${id}-r`, message: { role: 'assistant', model: 'claude-sonnet', usage: { input_tokens: peak, output_tokens: 10 }, content: [{ type: 'text', text: 'STATUS: done' }] } },
  ];
  writeFileSync(join(sd, `agent-${id}.jsonl`), L.map((l) => JSON.stringify(l)).join('\n'));
  writeFileSync(join(sd, `agent-${id}.meta.json`), JSON.stringify({ agentType: TYPE, finished: true }));
}
// `count` workers spread over [from, to), `heavy` of them with a large context.
function crowd(from, to, count, heavy) {
  for (let i = 0; i < count; i++) put(from + Math.floor(((to - from) * (i + 0.5)) / count), i < heavy ? HEAVY : LIGHT);
}
// Limit rows of one line for one agent type: `values` = [[time, limit_tokens], ...]; each row belongs to its own worker.
const limitRows = [];
function line(type, limit, values) { for (const [t, v] of values) limitRows.push({ at: new Date(t).toISOString(), session_id: 'sess', agent_id: `l${limitRows.length}`, agent_type: type, limit, limit_tokens: v, tokens: v + 1, action: 'notice' }); }
const flush = () => writeFileSync(join(tel, 'handoff-limit.jsonl'), limitRows.splice(0).map((r) => JSON.stringify(r)).join('\n') + '\n');
// Soft and warn lines of the one type, 130000 until `at`, 160000 after it (or 130000 throughout when `at` is null).
function raised(at) {
  const old = at == null ? T - 6 * DAY : at;
  line(TYPE, 'soft', [[T - 6 * DAY, 130000], [T - 6 * DAY + HOUR, 130000], [old - HOUR, 130000]]);
  if (at != null) line(TYPE, 'soft', [[at + HOUR, 160000], [at + 2 * HOUR, 160000], [T + HOUR, 160000]]);
  flush();
}
const metrics = () => W.evaluate(W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 })).metrics;
const get = (name) => metrics().find((m) => m.name === name);
const NAMES = ['context-over-150k', 'units-per-worker', 'units-p90'];
const statuses = () => Object.fromEntries(NAMES.map((k) => [k, get(k).status]));

test('B1 limits raised in the middle of the baseline: the same share of large workers after it is quiet (fails when the baseline spans the change)', () => {
  raised(CHANGE);
  crowd(T - 7 * DAY + HOUR, CHANGE - HOUR, 60, 0); // before the change: no large workers
  crowd(CHANGE + HOUR, T - HOUR, 30, 12); // after it: 40% large
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 12); // the window: the same 40%
  const m = get('context-over-150k'); assert.equal(m.status, 'ok'); assert.equal(m.base, 40);
  assert.equal(get('units-per-worker').status, 'ok');
  assert.equal(get('units-p90').status, 'ok');
});

test('B2 limits unchanged: a real rise in large workers still raises the warnings', () => {
  raised(null);
  crowd(T - 7 * DAY + HOUR, T - HOUR, 90, 0);
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 12);
  const s = statuses(); assert.equal(s['context-over-150k'], 'flag'); assert.equal(s['units-per-worker'], 'flag');
  assert.equal(get('context-over-150k').base, 0);
});

test('B3 a real rise after a change, with enough workers after it, still raises the warnings', () => {
  raised(CHANGE);
  crowd(T - 7 * DAY + HOUR, CHANGE - HOUR, 60, 0);
  crowd(CHANGE + HOUR, T - HOUR, 30, 3); // after the change: 10% large
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 15); // the window: 50%
  const s = statuses(); assert.equal(s['context-over-150k'], 'flag'); assert.equal(s['units-per-worker'], 'flag');
  assert.equal(get('context-over-150k').base, 10);
});

test('B4 too few workers after the change: judged on the fixed lines, and the row says so', () => {
  raised(CHANGE);
  crowd(T - 7 * DAY + HOUR, CHANGE - HOUR, 60, 0);
  crowd(CHANGE + HOUR, T - HOUR, 5, 2); // 5 workers after the change, under the floor of 20
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 15);
  assert.deepEqual(statuses(), { 'context-over-150k': 'ok', 'units-per-worker': 'ok', 'units-p90': 'ok' });
  for (const k of NAMES) assert.match(get(k).note, /no baseline yet: 5 of 20 workers since the limit change/);
  assert.equal(get('context-over-150k').limit, W.CTX_CEILING_PCT);
});

test('B4b a very bad window still warns while the baseline is too small', () => {
  raised(CHANGE);
  crowd(T - 7 * DAY + HOUR, CHANGE - HOUR, 60, 0);
  crowd(CHANGE + HOUR, T - HOUR, 5, 2);
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 28);
  assert.equal(get('context-over-150k').status, 'flag');
});

test('B5 the change came after the baseline ended: nothing to compare with, the fixed lines judge and say so', () => {
  raised(T + HOUR);
  crowd(T - 7 * DAY + HOUR, T - HOUR, 90, 0);
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 15);
  assert.deepEqual(statuses(), { 'context-over-150k': 'ok', 'units-per-worker': 'ok', 'units-p90': 'ok' });
  assert.match(get('units-p90').note, /no baseline yet: 0 of 20/);
});

test('B6 a single odd row at another line is not a change', () => {
  raised(null);
  line(TYPE, 'soft', [[CHANGE, 200000]]); // one worker with its own setting
  flush();
  crowd(T - 7 * DAY + HOUR, T - HOUR, 90, 0);
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 12);
  assert.equal(get('context-over-150k').status, 'flag');
  assert.equal(W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 }).limitChange, undefined);
});

test('B7 limitChange: a rung whose first row at the new line comes later is the same change; a real later change is the last one; rows after now are ignored', () => {
  const OTHER = 'agent-companion:ac-opus-xhigh';
  line(TYPE, 'soft', [[T - 6 * DAY, 130000], [T - 6 * DAY + HOUR, 130000], [CHANGE - HOUR, 130000], [CHANGE + HOUR, 160000], [CHANGE + 2 * HOUR, 160000]]);
  line(OTHER, 'soft', [[T - 6 * DAY, 120000], [T - 6 * DAY + HOUR, 120000], [CHANGE - 2 * HOUR, 120000], [CHANGE + DAY, 160000], [CHANGE + DAY + HOUR, 160000]]); // first new row a day later
  const rows = limitRows.splice(0);
  const one = W.limitChange(rows, NOW);
  assert.equal(one.series, 2); assert.equal(one.at, CHANGE + HOUR); // the earliest first row at a new line, certainly after the change
  line(TYPE, 'soft', [[T - 2 * DAY, 160000], [T - 2 * DAY + HOUR, 160000], [T - DAY, 200000], [T - DAY + HOUR, 200000]]);
  const two = W.limitChange([...rows, ...limitRows.splice(0)], NOW);
  assert.equal(two.series, 1); assert.equal(two.at, T - DAY);
  assert.equal(W.limitChange([...rows], CHANGE), null, 'nothing is known of the change before its first new row');
  assert.equal(W.limitChange([], NOW), null);
});

test('B8 the baseline shown says which workers it counts', () => {
  raised(CHANGE);
  crowd(T - 7 * DAY + HOUR, CHANGE - HOUR, 60, 0);
  crowd(CHANGE + HOUR, T - HOUR, 30, 12);
  crowd(T + 10 * 60e3, NOW - 10 * 60e3, 30, 12);
  const a = W.analyze({ T, nowMs: NOW, telDir: tel, outageGapMinutes: 0 });
  assert.equal(a.workers.base.n, 90); assert.equal(a.workers.base.afterChange.n, 30); assert.equal(a.workers.base.afterChange.over150kPct, 40);
  assert.equal(a.limitChange.at, new Date(CHANGE + HOUR).toISOString());
  assert.match(get('context-over-150k').detail, /after the limit change, 30/);
});

// ---- limitChange: a change is real only when the new value holds (0.36.20, review findings) ----
// One rung, `count` workers an hour apart from `t0`; each worker is its own agent and has the value `val(i)`.
const H0 = Date.parse('2026-04-01T00:00:00Z');
const hourly = (count, val) => Array.from({ length: count }, (_, i) => ({ at: new Date(H0 + i * HOUR).toISOString(), session_id: 's', agent_id: `x${i}`, agent_type: TYPE, limit: 'soft', limit_tokens: val(i), action: 'notice' }));
const END = H0 + 200 * HOUR;

test('B9 two neighbouring workers with their own setting are not a change: the baseline keeps its history', () => {
  const rows = hourly(200, (i) => (i === 100 || i === 101 ? 130000 : 160000));
  assert.equal(W.limitChange(rows, END), null);
});

test('B10 a trial arm with a fifth of the workers is not a change, however many of them sit next to each other', () => {
  const rows = hourly(200, (i) => (i >= 100 && i % 10 >= 7 && i % 10 <= 8 ? 130000 : 160000));
  assert.equal(W.limitChange(rows, END), null);
  // The arm ends on two neighbours and the workers after them are mixed again: the pair alone does not hold.
  const mixed = hourly(200, (i) => (i < 100 ? 160000 : i >= 150 && i < 152 ? 130000 : i >= 152 && i % 2 ? 130000 : 160000));
  assert.equal(W.limitChange(mixed, END), null);
});

test('B11 a switch to another value for a few hours and back is not a change; one that lasted days is, and the change is the return', () => {
  const six = hourly(200, (i) => (i >= 100 && i < 106 ? 130000 : 160000));
  assert.equal(W.limitChange(six, END), null);
  const days = hourly(300, (i) => (i >= 100 && i < 190 ? 130000 : 160000));
  const c = W.limitChange(days, H0 + 300 * HOUR);
  assert.equal(c.at, H0 + 190 * HOUR, 'the return is the last change');
  assert.deepEqual(c.lines, [`soft|${TYPE}: 130000 -> 160000`]);
});

test('B12 a real change is found at the same instant when a few workers keep the old setting', () => {
  const rows = hourly(200, (i) => (i < 100 ? 130000 : i % 10 === 5 ? 130000 : 160000));
  const c = W.limitChange(rows, END);
  assert.equal(c.at, H0 + 100 * HOUR); assert.equal(c.from, H0 + 99 * HOUR); assert.equal(c.series, 1);
  // Just after it, with only its first workers known, it stands (nothing contradicts it yet).
  assert.equal(W.limitChange(rows, H0 + 102 * HOUR).at, H0 + 100 * HOUR);
});
