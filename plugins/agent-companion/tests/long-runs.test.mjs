// long-runs.mjs: the daily long-run listing, driven with fixture files (no network, no real state).
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { longRuns, enrich, parseSince, main } from '../scripts/long-runs.mjs';
import { makeFixture, runScript } from './helpers.mjs';

const NOW = Date.parse('2026-11-01T12:00:00Z');
const dir = mkdtempSync(join(tmpdir(), 'long-runs-'));
const jl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
const asst = (id, model, out, stop = 'tool_use') => ({ type: 'assistant', uuid: id, message: { id, model, stop_reason: stop, usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } });

const tpath = join(dir, 't.jsonl');
writeFileSync(tpath, jl([
  asst('m1', 'claude-sonnet-5-5', 5), asst('m1', 'claude-sonnet-5-5', 20), // same id twice: max, not sum
  { type: 'system', subtype: 'compact_boundary' }, asst('m2', 'claude-sonnet-5-5', 7, 'end_turn'),
]));
const tpath2 = join(dir, 't2.jsonl');
writeFileSync(tpath2, jl([asst('a', 'claude-opus-5', 1), { type: 'user' }, asst('b', 'claude-opus-5', 1)]));

const row = (o) => ({ ts: '2026-11-01T10:00:00Z', sessionId: 's', agentId: 'a1', agentType: 'ac-sonnet-high', steps: 150, startedAt: null, durationMin: 42, description: 'build x', transcriptPath: null, ...o });
const file = join(dir, 'long-runs.jsonl');

test('a missing file means none', () => {
  const r = longRuns({ file: join(dir, 'nope.jsonl'), now: NOW });
  assert.equal(r.line, 'Long runs (24h): none');
  assert.deepEqual(r.runs, []);
});

test('highest crossing per agent, last 24 h only, bad lines skipped', () => {
  writeFileSync(file, jl([
    row({ steps: 150 }), row({ steps: 250, ts: '2026-11-01T11:00:00Z' }), row({ steps: 350, ts: '2026-10-30T10:00:00Z' }),
    'not json', row({ agentId: 'a2', steps: 150, description: null }),
  ]));
  const r = longRuns({ file, now: NOW });
  assert.equal(r.runs.length, 2);
  assert.equal(r.runs[0].steps, 250);
  assert.match(r.line, /^Long runs \(24h\): 2 past the long-run mark [(]150 steps, then every further 100; a marker, not a limit[)]\n- ac-sonnet-high, model \?, 250 steps, 42 min, \? compactions: build x/);
  assert.match(r.line, /\(no description\)/);
  assert.equal(longRuns({ file, now: NOW, since: '4d' }).runs[0].steps, 350);
});

test('transcript enrichment: model, tokens, compactions, final steps, finished', () => {
  const e = enrich(tpath);
  assert.deepEqual(e, { model: 'claude-sonnet-5-5', tokens: 130 + 117, compactions: 1, finalSteps: 2, finished: true });
  assert.equal(enrich(tpath2).finished, false);
  assert.equal(enrich(join(dir, 'gone.jsonl')), null);
  writeFileSync(file, jl([row({ transcriptPath: tpath })]));
  const r = longRuns({ file, now: NOW }).runs[0];
  assert.equal(r.model, 'claude-sonnet-5-5');
  assert.equal(r.compactions, 1);
  assert.equal(r.finished, true);
});

test('parseSince and the CLI', () => {
  assert.equal(parseSince('2h', NOW), NOW - 7200e3);
  assert.equal(parseSince('2026-11-01T00:00:00Z', NOW), Date.parse('2026-11-01T00:00:00Z'));
  assert.equal(parseSince('junk', NOW), null);
  const lines = [];
  assert.equal(main(['--since', 'junk'], { out: (s) => lines.push(s) }), 2);
  assert.equal(main(['--now', '2026-11-01T12:00:00Z'], { out: (s) => lines.push(s), file: join(dir, 'nope.jsonl') }), 0);
  assert.equal(JSON.parse(lines.at(-1)).line, 'Long runs (24h): none');
});
test('the summary row a finished long run left is shown under its listing line, and is not counted as a crossing', () => {
  const sum = { kind: 'summary', ts: '2026-11-01T11:30:00Z', sessionId: 's', agentId: 'a1', agentType: 'ac-sonnet-high', name: 'builder-one', type: 'bounded-feature', rung: 4, steps: 230, minutes: 61.4, toolCounts: { Bash: 120, Read: 60, Edit: 40, Grep: 10 }, failedCommands: 17, briefChars: 5400 };
  writeFileSync(file, jl([row({ steps: 150 }), row({ steps: 250, ts: '2026-11-01T11:00:00Z' }), sum]));
  const r = longRuns({ file, now: NOW });
  assert.equal(r.runs.length, 1, 'one run: the summary is not a second crossing');
  assert.equal(r.runs[0].steps, 250);
  assert.deepEqual(r.runs[0].summary, { name: 'builder-one', type: 'bounded-feature', rung: 4, steps: 230, minutes: 61.4, toolCounts: sum.toolCounts, failedCommands: 17, briefChars: 5400 });
  assert.match(r.line, /\n    why: builder-one, TYPE bounded-feature, rung 4, 230 steps in 61 min; tools: Bash 120, Read 60, Edit 40, Grep 10; 17 failed commands; brief 5400 chars/);
  // a run with no summary (still going, or never ended cleanly) has a null summary and no why line
  writeFileSync(file, jl([row({ steps: 150 })]));
  const r2 = longRuns({ file, now: NOW });
  assert.equal(r2.runs[0].summary, null);
  assert.doesNotMatch(r2.line, /why:/);
});

test('the scout (detect.mjs) lists long runs as an informational signal, and says nothing when there are none', () => {
  const fx = makeFixture();
  try {
    const none = runScript('scripts/detect.mjs', [], { cwd: fx.dir, env: { AGENT_COMPANION_CI_STATUS_NO_GH: '1' }, timeout: 60000 });
    assert.equal(none.status, 0, none.stderr);
    assert.equal(none.json.signals.some((x) => x.kind === 'long_runs'), false);
    mkdirSync(join(fx.stateDir, 'state'), { recursive: true });
    const ts = new Date(Date.now() - 600000).toISOString();
    writeFileSync(join(fx.stateDir, 'state', 'long-runs.jsonl'), jl([row({ ts, steps: 250, description: 'build the widget' })]));
    const d = runScript('scripts/detect.mjs', [], { cwd: fx.dir, env: { AGENT_COMPANION_CI_STATUS_NO_GH: '1' }, timeout: 60000 });
    assert.equal(d.status, 0, d.stderr);
    const sg = d.json.signals.find((x) => x.kind === 'long_runs');
    assert.ok(sg, 'signal present');
    assert.equal(sg.dispatch, 'none');
    assert.match(sg.detail, /^Long runs \(24h\): 1 past the long-run mark/);
    assert.match(sg.detail, /250 steps/);
  } finally { fx.cleanup(); }
});

test('api-review rows are labelled as slow reviews, never as past 150 steps (regression for the 0.31.50 header)', () => {
  const rev = (o) => row({ agentId: 'api-review-1', agentType: 'api-review', steps: 43, description: 'review x', ...o });
  writeFileSync(file, jl([rev({}), rev({ agentId: 'api-review-2', steps: 37 })]));
  const only = longRuns({ file, now: NOW });
  assert.match(only.line, /^Long runs \(24h\): 2 api-review past a soft limit, time or spend \(turns, not steps; not stopped\): 2 slow review, 0 soft spend\n/);
  assert.doesNotMatch(only.line.split('\n')[0], /150/);
  assert.match(only.line, /43 turns \(slow review\)/);
  assert.doesNotMatch(only.line, /43 steps/);
  writeFileSync(file, jl([rev({}), row({ agentId: 'a9', steps: 150 })]));
  const mixed = longRuns({ file, now: NOW }).line.split('\n')[0];
  assert.match(mixed, /1 past the long-run mark \(150 steps.*; 1 api-review past a soft limit.*: 1 slow review, 0 soft spend/);
});

// 0.36.21: an api-review row says why it was logged: past the time limit, past the spend note, or both.
const revRow = (o) => row({ agentType: 'api-review', steps: 12, description: 'review x', ...o });
const lineOf = (rows) => { writeFileSync(file, jl(rows)); return longRuns({ file, now: NOW }).line.split('\n'); };

test('api-review row over the spend note only reads "soft spend", not "slow review"', () => {
  const [head, item] = lineOf([revRow({ agentId: 'r1', durationMin: 3, reason: 'spend', costUsd: 1.2, softUsd: 1, slowMin: 8 })]);
  assert.match(item, /12 turns \(soft spend\)/);
  assert.doesNotMatch(item, /slow review/);
  assert.match(head, /: 0 slow review, 1 soft spend$/);
});

test('api-review row that is only slow reads "slow review"', () => {
  const [head, item] = lineOf([revRow({ agentId: 'r1', durationMin: 9, reason: 'slow', costUsd: 0.4, softUsd: 1, slowMin: 8 })]);
  assert.match(item, /12 turns \(slow review\)/);
  assert.match(head, /: 1 slow review, 0 soft spend$/);
});

test('api-review row that is both names both, and the head line counts it in each kind and says so', () => {
  const [head, item] = lineOf([
    revRow({ agentId: 'r1', durationMin: 11, reason: 'spend', costUsd: 1.5, softUsd: 1, slowMin: 8 }),
    revRow({ agentId: 'r2', durationMin: 9, reason: 'slow', costUsd: 1.1, softUsd: 1, slowMin: 8 }),
    revRow({ agentId: 'r3', durationMin: 2, reason: 'spend', costUsd: 1.1, softUsd: 1, slowMin: 8 }),
  ].map((r, i) => ({ ...r, steps: 30 - i })));
  assert.match(item, /30 turns \(slow review and soft spend\)/);
  assert.equal(head, 'Long runs (24h): 3 api-review past a soft limit, time or spend (turns, not steps; not stopped): 2 slow review, 3 soft spend (2 both, counted in each)');
});

test('the limits in force decide: a custom slow limit and spend note are honoured', () => {
  const [, a] = lineOf([revRow({ agentId: 'r1', durationMin: 5, reason: 'spend', costUsd: 0.6, softUsd: 0.5, slowMin: 4 })]);
  assert.match(a, /\(slow review and soft spend\)/);
  const [, b] = lineOf([revRow({ agentId: 'r1', durationMin: 9, reason: 'spend', costUsd: 0.6, softUsd: 0.5, slowMin: 12 })]);
  assert.match(b, /\(soft spend\)/);
});

test('old api-review rows without the new fields: the spend note text or the duration tells, else the old label', () => {
  const spendOld = revRow({ agentId: 'o1', durationMin: 3, description: 'review x [passed the $1.00 soft spend limit; not stopped: $1.20 after 5 turn(s)]' });
  const slowOld = revRow({ agentId: 'o2', durationMin: 9 });
  const bothOld = revRow({ agentId: 'o3', durationMin: 10, description: 'review y [passed the $1.00 soft spend limit; not stopped: $1.30 after 7 turn(s)]' });
  const unknownOld = revRow({ agentId: 'o4', durationMin: 2 });
  const noDuration = revRow({ agentId: 'o5', durationMin: null });
  const lines = lineOf([spendOld, slowOld, bothOld, unknownOld, noDuration].map((r, i) => ({ ...r, steps: 50 - i })));
  assert.match(lines[1], /\(soft spend\)/);
  assert.match(lines[2], /\(slow review\)/);
  assert.match(lines[3], /\(slow review and soft spend\)/);
  assert.match(lines[4], /\(slow review\)/, 'cannot be told: today\'s label');
  assert.match(lines[5], /\(slow review\)/, 'no duration, no note: today\'s label');
  assert.match(lines[0], /: 4 slow review, 2 soft spend \(1 both, counted in each\)$/);
});
