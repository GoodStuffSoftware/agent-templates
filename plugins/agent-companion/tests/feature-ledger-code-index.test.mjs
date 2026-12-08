// Feature ledger outcome readers for code_index and lesson_recall (0.36.0, leg L13). Synthetic transcripts and telemetry only:
// the real ledger build is never run here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './helpers.mjs';
import {
  scanTranscripts, collectTelemetry, buildLedger, codeIndexReader, lessonRecallReader, codeIndexGuards, TELEMETRY_FILES,
} from '../scripts/lib/feature-ledger-lib.mjs';
import { hashId } from '../scripts/lib/code-index/repos.mjs';

const SINCE = Date.parse('2026-11-23T00:00:00Z');
const UNTIL = Date.parse('2026-12-07T00:00:00Z');
const at = (h) => new Date(Date.parse('2026-12-01T00:00:00Z') + h * 36e5).toISOString();
const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 };

// steps: [{ h, name, input, chars }] -> one main transcript, one assistant call per step, a tool_result of `chars` characters after it
const transcript = (steps) => {
  const out = [JSON.stringify({ type: 'user', timestamp: at(-1), message: { role: 'user', content: 'go' } })];
  steps.forEach((s, i) => {
    out.push(JSON.stringify({ type: 'assistant', timestamp: at(s.h ?? i * 0.1), message: { model: 'claude-sonnet-5-5', id: `m${i}`, usage, content: [{ type: 'tool_use', id: `tu${i}`, name: s.name, input: s.input }] } }));
    out.push(JSON.stringify({ type: 'user', timestamp: at((s.h ?? i * 0.1) + 0.001), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: 'x'.repeat(s.chars ?? 0) }] } }));
  });
  return out.join('\n') + '\n';
};
const sh = (cmd, chars) => ({ name: 'Bash', input: { command: cmd }, chars });

const setup = (sessions, telemetryRows = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-ci-'));
  const root = join(dir, 'projects'); const tel = join(dir, 'telemetry');
  mkdirSync(join(root, 'projA'), { recursive: true }); mkdirSync(tel, { recursive: true });
  for (const [sid, steps] of Object.entries(sessions)) writeFileSync(join(root, 'projA', `${sid}.jsonl`), transcript(steps));
  for (const [file, rows] of Object.entries(telemetryRows)) writeFileSync(join(tel, file), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { dir, root, tel };
};
const arm = (feature, sid, a) => ({ v: 2, at: at(-2), session_id: sid, feature, arm: a, base: 'off', mode: 'off' });
const run = async (sessions, rows) => {
  const { dir, root, tel } = setup(sessions, rows);
  try {
    const scan = await scanTranscripts({ root, since: SINCE, until: UNTIL });
    const telemetry = await collectTelemetry(tel, SINCE, UNTIL);
    return { scan, telemetry };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('wiring: code-index.jsonl and bash-exit.jsonl are ledger telemetry sources', () => {
  const keys = new Map(TELEMETRY_FILES);
  assert.equal(keys.get('codeIndex'), 'code-index.jsonl');
  assert.equal(keys.get('bashExit'), 'bash-exit.jsonl');
});

test('code_index: discovery tokens are result chars / 2.4 over Grep, Glob, Read, search-shaped shell and code-index calls', async () => {
  const sessions = {
    t1: [{ h: 0, name: 'Grep', input: { pattern: 'alpha' }, chars: 2400 }, { h: 1, name: 'Read', input: { file_path: '/r/a.js' }, chars: 4800 }, sh('ls', 9999), { h: 3, name: 'Edit', input: { file_path: '/r/a.js' }, chars: 50 }],
    t2: [{ h: 0, name: 'Glob', input: { pattern: '**/*.js' }, chars: 2400 }, sh('git grep -n beta', 2400), sh('rg gamma src', 2400)],
    c1: [{ h: 0, name: 'Grep', input: { pattern: 'alpha' }, chars: 240 }, { h: 1, name: 'Edit', input: { file_path: '/r/a.js' }, chars: 5 }],
    c2: [sh('node code-index.mjs search Foo', 480), sh('Get-ChildItem -Recurse src', 240)],
  };
  const rows = { 'holdout.jsonl': [arm('code_index', 't1', 'holdout'), arm('code_index', 't2', 'holdout'), arm('code_index', 'c1', 'control'), arm('code_index', 'c2', 'control')] };
  const { scan, telemetry } = await run(sessions, rows);
  // the feature's own injected chars count too: 480 chars on c1 = 200 tokens
  const sc = { ...scan, injections: [{ sid: 'c1', proj: 'projA', feature: 'code_index', units: 1, chars: 480 }, { sid: 'c1', proj: 'projA', feature: 'other', units: 1, chars: 99999 }] };
  const r = codeIndexReader({ scan: sc, telemetry, minTreated: 2 });
  // t1: (2400 + 4800) / 2.4 = 3000 (the plain `ls` is not search-shaped); t2: 3 x 2400 / 2.4 = 3000
  assert.equal(r.discovery_tokens.treated_mean, 3000);
  // c1: 240 / 2.4 + 200 = 300; c2: 720 / 2.4 = 300
  assert.equal(r.discovery_tokens.control_mean, 300);
  assert.equal(r.discovery_tokens.diff, 2700);
  assert.equal(r.treated_n, 2); assert.equal(r.control_n, 2);
  assert.equal(r.secondary.discovery_calls.treated_mean, 2.5); // t1: 2, t2: 3
  assert.equal(r.secondary.discovery_calls.control_mean, 1.5); // c1: 1, c2: 2
  assert.equal(r.secondary.calls_before_first_edit.treated_mean, 3); // t1 only: 3 calls before the Edit
  assert.equal(r.secondary.calls_before_first_edit.control_mean, 1);
  assert.equal(r.feature, 'code_index');
  assert.ok(r.by_bucket.unknown, 'no index row: the repo size bucket is unknown');
});

test('code_index: arm assignment follows the holdout rows; sessions with no row, and rows of another feature, are ignored', async () => {
  const sessions = { a: [{ h: 0, name: 'Grep', input: { pattern: 'x' }, chars: 2400 }], b: [{ h: 0, name: 'Grep', input: { pattern: 'x' }, chars: 240 }], z: [{ h: 0, name: 'Grep', input: { pattern: 'x' }, chars: 99999 }] };
  const rows = { 'holdout.jsonl': [arm('code_index', 'a', 'holdout'), arm('code_index', 'b', 'control'), arm('lesson_recall', 'z', 'holdout')] };
  const { scan, telemetry } = await run(sessions, rows);
  const r = codeIndexReader({ scan, telemetry });
  assert.equal(r.treated_n, 1); assert.equal(r.control_n, 1);
  assert.equal(r.discovery_tokens.treated_mean, 1000); assert.equal(r.discovery_tokens.control_mean, 100);
  assert.equal(r.status, 'unproven'); assert.equal(r.mature, false);
});

test('code_index: repo size bucket comes from the largest index row of the project', async () => {
  const sessions = { a: [{ h: 0, name: 'Grep', input: { pattern: 'x' }, chars: 2400 }], b: [{ h: 0, name: 'Grep', input: { pattern: 'x' }, chars: 240 }] };
  const rows = { 'holdout.jsonl': [arm('code_index', 'a', 'holdout'), arm('code_index', 'b', 'control')],
    'code-index.jsonl': [{ ts: at(0), session: 'b', agent: 'x', feature: 'code_index', action: 'index', files: 300 }, { ts: at(0), session: 'b', agent: 'x', feature: 'code_index', action: 'index', files: 7000 }] };
  const { scan, telemetry } = await run(sessions, rows);
  const r = codeIndexReader({ scan, telemetry });
  assert.deepEqual(Object.keys(r.by_bucket), ['large']);
  assert.equal(r.by_bucket.large.treated_n, 1);
});

test('code_index guards: fallback, widen, shadow mismatches and pass-through reasons are counted as activity', async () => {
  const f = '/r/big.js';
  const sessions = {
    c1: [
      sh('node code-index.mjs search FooBar', 10), // 0: empty result
      { h: 0.1, name: 'Grep', input: { pattern: 'FooBar' }, chars: 100 }, // 1: a grep on the same term right after: a fallback
      sh('node code-index.mjs search Zed', 10), // 2: ambiguous, never followed by a grep
      { h: 0.3, name: 'Read', input: { file_path: f, offset: 1, limit: 40 }, chars: 400 }, // 3: narrowed read
      { h: 0.4, name: 'Read', input: { file_path: f }, chars: 4000 }, // 4: wider read of the same file: widen
      { h: 0.5, name: 'Read', input: { file_path: '/r/other.js', limit: 40 }, chars: 400 }, // 5: narrowed, never widened
    ].map((s, i) => ({ ...s, h: s.h ?? i * 0.1 })),
  };
  sessions.c1[0].h = 0; sessions.c1[2].h = 0.2;
  const row = (action, extra) => ({ ts: at(0), session: 'c1', agent: 'a', feature: 'code_index', action, ...extra });
  const rows = { 'code-index.jsonl': [
    { ...row('query', { kind: 'def', empty: true }), ts: at(0) },
    { ...row('query', { kind: 'def', ambiguous: true }), ts: at(0.2) },
    { ...row('query', { kind: 'def', hits: 3 }), ts: at(0.2) }, // neither empty nor ambiguous: not an opportunity
    { ...row('rewrite', { kind: 'read-narrow', outcome: 'rewritten' }), ts: at(0.3) },
    { ...row('rewrite', { kind: 'read-narrow', outcome: 'rewritten' }), ts: at(0.5) },
    { ...row('rewrite', { kind: 'grep-compat', outcome: 'pass:too-broad' }), ts: at(0.6) },
    { ...row('rewrite', { kind: 'grep-compat', outcome: 'pass:too-broad' }), ts: at(0.6) },
    { ...row('rewrite', { kind: 'grep-compat', outcome: 'pass:stale' }), ts: at(0.6) },
    { ...row('shadow', { result: 'match' }) }, { ...row('shadow', { result: 'mismatch', missing: 3 }) },
  ] };
  const { scan, telemetry } = await run(sessions, rows);
  const g = codeIndexGuards({ scan, rows: telemetry.codeIndex });
  assert.equal(g.activity_only, true);
  assert.deepEqual(g.fallback, { events: 1, opportunities: 2, rate: 0.5 });
  assert.deepEqual(g.widen, { events: 1, opportunities: 2, rate: 0.5 });
  assert.deepEqual(g.shadow, { events: 1, opportunities: 2, rate: 0.5, missing: 3 });
  assert.deepEqual(g.pass_through, { rows: 3, of_rewrites: 5, reasons: { 'too-broad': 2, stale: 1 } });
});

test('lesson_recall: counts later edits and failing runs per (session, file) with an anchored lesson, priced per call', async () => {
  const anchoredFile = '/repo/a.js'; const plain = '/repo/b.js';
  const edit = (h, file) => ({ h, name: 'Edit', input: { file_path: file }, chars: 5 });
  const sessions = {
    t1: [edit(0, anchoredFile), edit(1, anchoredFile), edit(2, anchoredFile), edit(3, plain), edit(4, plain)],
    t2: [edit(0, anchoredFile), edit(1, anchoredFile)],
    c1: [edit(0, anchoredFile), edit(1, plain), edit(2, plain)],
    c2: [edit(0, anchoredFile)],
    x1: [edit(0, plain), edit(1, plain)], // no anchored file: not an event
  };
  const rows = {
    'holdout.jsonl': [arm('lesson_recall', 't1', 'holdout'), arm('lesson_recall', 't2', 'holdout'), arm('lesson_recall', 'c1', 'control'), arm('lesson_recall', 'c2', 'control'), arm('lesson_recall', 'x1', 'control')],
    'code-index.jsonl': [{ ts: at(0), session: 'c1', agent: 'a', feature: 'lesson_recall', action: 'recall', path: hashId(anchoredFile), lessons: 2, chars: 300 },
      { ts: at(0), session: 'c1', agent: 'a', feature: 'lesson_recall', action: 'recall', path: hashId('/repo/none.js'), lessons: 0, chars: 0 }],
    // t1: a failing run right after the third edit (counts), a passing one (not counted); t2: a failure after its second edit
    // H6: only a failing test or build run (a `runner` is recorded) counts; the failed rows without one (t1 at 2.7, c2) are ordinary command failures
    'bash-exit.jsonl': [{ at: at(2.5), session_id: 't1', failed: true, runner: 'node --test' }, { at: at(2.6), session_id: 't1', failed: false, runner: 'node --test' },
      { at: at(2.7), session_id: 't1', failed: true }, { at: at(1.5), session_id: 't2', failed: true, runner: 'npm test' },
      { at: at(1.5), session_id: 'c1', failed: true, runner: 'npm test' }, { at: at(0.5), session_id: 'c2', failed: true }],
  };
  const { scan, telemetry } = await run(sessions, rows);
  const r = lessonRecallReader({ scan: { ...scan, meanMainCall: 2, meanSubCall: 1 }, telemetry, minTreated: 2 });
  assert.equal(r.anchored_files, 1);
  assert.equal(r.session_files, 4); // t1, t2, c1, c2 each edited the anchored file; x1 did not
  // t1: 2 later edits + 1 failing run = 3 calls x 2 units = 6; t2: 1 + 1 = 2 calls = 4; c1: a failure after its first edit = 1 call = 2; c2: 0
  assert.equal(r.extra_edits, 3);
  assert.equal(r.failing_runs, 3);
  assert.equal(r.rework_units.treated_mean, 5);
  assert.equal(r.rework_units.control_mean, 1);
  assert.equal(r.rework_units.diff, 4);
  assert.equal(r.treated_n, 2); assert.equal(r.control_n, 2);
});

test('no data: both readers return unproven, not an error, and buildLedger carries them', async () => {
  const empty = { sessions: new Map() };
  for (const rd of [codeIndexReader, lessonRecallReader]) {
    const r = rd({ scan: empty, telemetry: {} });
    assert.equal(r.status, 'unproven'); assert.equal(r.mature, false); assert.equal(r.treated_n, 0);
  }
  const r0 = codeIndexReader({ scan: undefined, telemetry: undefined });
  assert.equal(r0.status, 'unproven');
  const { scan, telemetry } = await run({ s1: [{ h: 0, name: 'Grep', input: { pattern: 'x' }, chars: 100 }] }, {});
  const ledger = buildLedger({ scan, telemetry, since: SINCE, until: UNTIL });
  for (const id of ['code_index', 'lesson_recall']) {
    const e = ledger.features.find((x) => x.id === id);
    assert.equal(e.status, 'unproven');
    assert.equal(e.outcome_reader.feature, id);
    assert.equal(e.outcome_reader.mature, false);
  }
});
