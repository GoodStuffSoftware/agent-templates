// Feature ledger 0.35.0 fix round (leg b): review_fix scaling, placeholder outcomes, outcome windowing, grants coverage,
// history tolerance, per-line hook attribution. Synthetic fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './helpers.mjs';
import { appendGrant, readGrants, grantsFile, GRANTS_KEEP } from '../scripts/lib/resource-rules.mjs';
import { holdoutEstimates, buildLedger, scanTranscripts, collectGrants, priorHistory, writeLedger, LEDGER_VERSION, attributeLines, featureOfText, attribute } from '../scripts/lib/feature-ledger-lib.mjs';
import { REGISTRY } from '../scripts/lib/feature-registry.mjs';

const H0 = Date.parse('2026-11-30T00:00:00Z');
const mkOutScan = (treated, control, counter) => {
  const mk = ([sid, u, count, extra = {}]) => [sid, { proj: 'p', mainUnits: u, subUnits: 0, start: H0 + 36e5, corrections: extra.corrections || 0, partials: 0, denies: 0, outcomes: { [counter]: { count, units: 0 } } }];
  const all = [...treated, ...control];
  return { sessions: new Map(all.map(mk)), injections: [], totalUnits: all.reduce((s, x) => s + x[1], 0), files: 1, denyRows: [] };
};
const hrow = (sid, feature, arm) => ({ v: 2, rev: 2, session_id: sid, feature, arm, base: 'on', mode: 'off', _t: H0 });
const outRows = (treated, control, feature) => [...treated.map((t) => hrow(t[0], feature, 'holdout')), ...control.map((c) => hrow(c[0], feature, 'control'))];

test('finding 3: a review_fix rate scales by the reviewed control sessions, and maturity counts the reviewed treated sessions', () => {
  // 40 treated sessions, 3 with a review; 100 control sessions, 20 with a review
  const t = Array.from({ length: 40 }, (_, i) => [`t${i}`, 10, i % 2]); const c = Array.from({ length: 100 }, (_, i) => [`c${i}`, 10, i % 5 === 0 ? 1 : 0]);
  const reviews = new Map([['t0', 1], ['t1', 1], ['t2', 1]]); for (let i = 0; i < 20; i++) reviews.set(`c${i}`, 1);
  const [e] = holdoutEstimates({ scan: mkOutScan(t, c, 'review_fix'), rows: outRows(t, c, 'self_review_parity'), total: 1000, reviews });
  const o = e.outcome;
  assert.equal(o.kind, 'rate'); assert.equal(o.control_n, 20); assert.equal(o.treated_n, 3);
  assert.ok(Math.abs(o.saving.share_pct - (100 * o.diff * 20) / 1000) < 1e-9, `scaled by 20 reviewed control sessions, got ${o.saving.share_pct}`);
  assert.equal(e.mature, false, '40 treated sessions but only 3 reviewed: not mature');
  assert.equal(e.status, 'unproven'); assert.match(e.reason, /3 held-out and 20 normal sessions, 30 of each needed/);
});

test('finding 3: API review rows stay out of the review denominator', () => {
  const t = Array.from({ length: 3 }, (_, i) => [`t${i}`, 10, 1]); const c = Array.from({ length: 3 }, (_, i) => [`c${i}`, 10, 0]);
  const scan = mkOutScan(t, c, 'review_fix');
  const ledger = (reviewVerdicts) => buildLedger({ scan, telemetry: { denials: [], bashTail: [], readDedupe: [], holdout: outRows(t, c, 'self_review_parity'), reviewVerdicts }, since: H0 - 864e5, until: H0 + 864e5 });
  const sub = ledger([{ session_id: 't0' }, { session_id: 't1' }, { session_id: 't2' }, { session_id: 'c0' }, { session_id: 'c1' }, { session_id: 'c2' }]);
  const api = ledger([{ session_id: 't0' }, { session_id: 't1' }, { session_id: 't2' }, { session_id: 'c0', source: 'api-review' }, { session_id: 'c1', source: 'api-review' }, { session_id: 'c2', source: 'api-review' }]);
  const of = (l) => l.features.find((f) => f.id === 'self_review_parity').holdout.outcome;
  assert.equal(of(sub).control_n, 3);
  assert.equal(of(api).control_n, 0, 'API review rows are not in the denominator');
});

test('finding 7: outcome counters are cut by the line timestamp, not summed per file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-fixb-'));
  try {
    const root = join(dir, 'projects'); mkdirSync(join(root, 'projA'), { recursive: true });
    const probe = (n, ts) => [
      { type: 'assistant', timestamp: ts, message: { id: `m${n}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: `tu${n}`, name: 'Bash', input: { command: 'git status --short' } }] } },
      { type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${n}`, content: 'clean' }] } },
    ];
    const lines = [...probe(1, '2026-11-01T10:00:00.000Z'), ...probe(2, '2026-11-02T10:00:00.000Z'), ...probe(3, '2026-11-20T10:00:00.000Z')];
    writeFileSync(join(root, 'projA', 'sess1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const count = async (since, until) => (await scanTranscripts({ root, since: Date.parse(since), until: Date.parse(until) })).sessions.get('sess1')?.outcomes?.git_state_calls?.count || 0;
    assert.equal(await count('2026-10-01T00:00:00Z', '2026-12-01T00:00:00Z'), 3);
    assert.equal(await count('2026-11-10T00:00:00Z', '2026-12-01T00:00:00Z'), 1, 'only the probe inside the window');
    assert.equal(await count('2026-10-01T00:00:00Z', '2026-11-10T00:00:00Z'), 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('finding 9: grants.jsonl keeps many generations, readGrants reads them all, collectGrants reports the covered span', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-fixb-g-'));
  try {
    const pad = 'x'.repeat(1024); const DAY = 864e5; const until = Date.parse('2026-12-07T00:00:00Z');
    // 1500 rows of about 1 KB, one per 30 minutes (31 days back from `until`): rotates through several generations
    for (let i = 0; i < 1500; i++) appendGrant(dir, { ts: until - (1500 - i) * 30 * 60_000, waitedMs: 5, pad });
    assert.ok(existsSync(`${grantsFile(dir)}.2`), 'more than one rotated generation is kept');
    assert.equal(readGrants(dir, { sinceMs: Infinity }).length, 1500, 'every generation is read');
    assert.equal(readGrants(dir, { sinceMs: 3600_000, now: until }).length, 2, 'a short read still finds the newest rows');
    const info = {};
    const rows = collectGrants(dir, until - 28 * DAY, until, info);
    assert.ok(rows.length > 1300 && rows.length < 1500);
    assert.ok(info.coverage_days > 27.9 && info.coverage_days <= 28, `a log older than the window covers all 28 days, got ${info.coverage_days}`);
    const short = {}; collectGrants(dir, until - 60 * DAY, until, short);
    assert.ok(short.coverage_days > 30 && short.coverage_days < 32, 'a window longer than the log covers what the log holds');
    assert.equal(GRANTS_KEEP >= 15, true, '28 days at about 800 rows of 330 bytes needs 15 generations of 512 KB');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('finding 9: a benefit counted over a shorter span than the window is scaled to the window and flagged', () => {
  const DAY = 864e5; const until = Date.parse('2026-12-07T00:00:00Z'); const since = until - 28 * DAY;
  const row = (i) => ({ ts: until - i * 3600_000, _t: until - i * 3600_000, at: new Date(until - i * 3600_000).toISOString(), event: 'queued', waitedMs: 90_000, wait_ms: 90_000, waitedBy: { box: 90_000 }, limiting: ['box'], kind: 'run' });
  const grants = Array.from({ length: 40 }, (_, i) => row(i));
  const scan = { sessions: new Map(), injections: [], totalUnits: 100, files: 0, denyRows: [] };
  const mk = (coverage) => buildLedger({ scan, telemetry: { denials: [], bashTail: [], readDedupe: [], holdout: [], resourceGrants: grants, ...(coverage ? { resourceGrantsCoverage: coverage } : {}) }, since, until });
  const get = (l) => l.features.find((f) => f.id === 'resource_gate').benefit;
  const full = get(mk({ first_ts: since, coverage_days: 28 }));
  assert.equal(full.count, 40); assert.equal(full.partial_window, undefined); assert.equal(full.coverage_days, 28);
  const part = get(mk({ first_ts: until - 4 * DAY, coverage_days: 4 }));
  assert.equal(part.source_rows, 40); assert.equal(part.count, 280, '40 rows over 4 of 28 days: x7'); assert.equal(part.partial_window, true); assert.equal(part.coverage_days, 4);
  const none = get(mk(null));
  assert.equal(none.count, 40); assert.equal(none.coverage_days, undefined);
});

test('finding 12: the history chain tolerates the weekly cadence drift (3.5 days), and still skips overlapping weeklies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-fixb-h-'));
  try {
    const DAY = 864e5; const t = Date.parse('2026-12-07T00:00:00Z'); const since = t - 28 * DAY;
    const mk = (until, status) => ({ v: LEDGER_VERSION, window: { since: new Date(until - 28 * DAY).toISOString(), until: new Date(until).toISOString(), kind: 'default' }, features: [{ id: 'x', status }] });
    const u1 = since + 2.4 * DAY; // the producer landed 2.4 days after the window start
    const u2 = u1 - 28 * DAY - 3.1 * DAY; // and the run before it 3.1 days off the 28-day step
    writeLedger(dir, mk(u1, 'negative')); writeLedger(dir, mk(u2, 'unproven'));
    writeLedger(dir, mk(u1 - 7 * DAY, 'proven')); // an overlapping weekly, farther from since than u1
    assert.deepEqual(priorHistory(dir, since), { x: ['unproven', 'negative'] });
    assert.deepEqual(priorHistory(dir, since + 6 * DAY), {}, 'more than 3.5 days from every until: no chain');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('finding 6: a corrections outcome (placeholder unitsPer) is report-only; status falls back to the usage driver', () => {
  for (const id of ['struggle_detector', 'knowledge_capture', 'question_dialog']) assert.equal(REGISTRY.find((e) => e.id === id).holdout.outcome.placeholder, true, id);
  assert.equal(REGISTRY.find((e) => e.id === 'git_brief').holdout.outcome.placeholder, undefined);
  const mk = ([sid, u, corr]) => [sid, { proj: 'p', mainUnits: u, subUnits: 0, start: H0 + 36e5, corrections: corr, partials: 0, denies: 0 }];
  const t = Array.from({ length: 40 }, (_, i) => [`t${i}`, 10, 5 + (i % 3)]); const c = Array.from({ length: 60 }, (_, i) => [`c${i}`, 10, 1 + (i % 3)]);
  const all = [...t, ...c];
  const scan = { sessions: new Map(all.map(mk)), injections: [], totalUnits: 1000, files: 1, denyRows: [] };
  const [e] = holdoutEstimates({ scan, rows: outRows(t, c, 'struggle_detector'), total: 1000 });
  assert.equal(e.outcome.report_only, true); assert.equal(e.outcome.counter, 'corrections');
  assert.ok(e.outcome.saving.lo_pct > 0, 'the placeholder outcome alone would prove it');
  assert.equal(e.net.driver, 'usage', 'but it does not drive');
  assert.notEqual(e.status, 'proven', 'usage is identical in both arms: no proof');
});

test('finding 13: a joined multi-notice hook output is attributed line by line; TEXT_FIRST beats list order; the total is unchanged', () => {
  // a TEXT_FIRST marker wins over an earlier non-TEXT_FIRST pattern in the list ("read budget" precedes the subagent-context marker)
  assert.equal(featureOfText('[agent-companion] subagent context: the read budget is 40 distinct lines'), 'subagent_handoff_limits');
  const watch = 'Release watch: a release is pending, hold new agents until it lands.';
  const spawn = '[agent-companion] runaway spawn: ac-haiku was at 30 calls when it stopped';
  const ctx = '[agent-companion] subagent context: a1 is at 80% of its window';
  const handoff = '[agent-companion] subagent ac-sonnet-high (a2) handed off: "DONE: partial, handoff at x.md". Spawn a fresh worker';
  const text = [watch, spawn, ctx, handoff].join('\n');
  const parts = attributeLines('runaway-notice.mjs', text, 1000);
  const by = Object.fromEntries(parts);
  assert.deepEqual(Object.keys(by).sort(), ['runaway', 'subagent_handoff_limits']);
  assert.ok(Math.abs(parts.reduce((s, [, c]) => s + c, 0) - 1000) < 1e-9, 'the per-output total is unchanged (wrap chars included)');
  const len = (...l) => l.join('\n').length;
  assert.ok(Math.abs(by.runaway - (1000 * (len(watch, spawn) + 1)) / text.length) < 1e-9, 'the unmarked release line and the spawn note stay with the hook owner');
  assert.ok(Math.abs(by.subagent_handoff_limits - (1000 * len(ctx, handoff)) / text.length) < 1e-9);
  assert.deepEqual(attributeLines('read-cap.mjs', 'plain one-line text', 50), [[attribute('read-cap.mjs', 'plain one-line text'), 50]], 'one line: unchanged');
});

test('finding 13: scanTranscripts charges each notice line to its own feature and keeps the total', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-fixb-l-'));
  try {
    const root = join(dir, 'projects'); mkdirSync(join(root, 'projA'), { recursive: true });
    const text = ['[agent-companion] runaway spawn: ac-haiku was at 30 calls when it stopped', '[agent-companion] subagent context: a1 is at 80% of its window'].join('\n');
    const call = (n, ts) => ({ type: 'assistant', timestamp: ts, message: { id: `m${n}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 1000, output_tokens: 10 }, content: [{ type: 'text', text: 'ok' }] } });
    const att = { type: 'attachment', uuid: 'u1', timestamp: '2026-11-10T10:00:00.000Z', attachment: { type: 'hook_success', hookEvent: 'UserPromptSubmit', hookName: 'UserPromptSubmit', toolUseID: 'x', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/runaway-notice.mjs"', stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }) }, rendered: [{ content: text }] };
    const lines = [att, call(1, '2026-11-10T10:00:01.000Z'), call(2, '2026-11-10T10:00:02.000Z')];
    writeFileSync(join(root, 'projA', 's1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const scan = await scanTranscripts({ root, since: Date.parse('2026-11-01T00:00:00Z'), until: Date.parse('2026-12-01T00:00:00Z') });
    const f = (id) => scan.injections.filter((i) => i.feature === id);
    assert.equal(f('runaway').length, 1); assert.equal(f('subagent_handoff_limits').length, 1);
    assert.equal(scan.injections.length, 2, 'nothing counted twice');
    assert.ok(Math.abs(scan.injections.reduce((s, i) => s + i.chars, 0) - text.length) < 1e-9, 'the per-output total is unchanged');
    assert.ok(f('runaway')[0].units > 0 && f('subagent_handoff_limits')[0].units > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('L5d: a multi-line standing-rules block gives its continuation lines to standing_rules (no script)', () => {
  const text = ['[agent-companion: standing rules]', '- One-wait rule: no sleep, poll or watch loops.', '- FIRST ACTION: read-only diagnostic.', '- Never Read a whole file over about 300 lines.'].join('\n');
  const parts = attributeLines(null, text, text.length);
  assert.deepEqual(parts.map(([f]) => f), ['standing_rules'], 'every line of the block is one feature');
  assert.ok(Math.abs(parts[0][1] - text.length) < 1e-9, 'the total is unchanged');
  // a marked line after the block starts a new owner; the block does not swallow it
  const mixed = [text, '[agent-companion: reporting contract]', '- Open with STATUS.'].join('\n');
  const by = Object.fromEntries(attributeLines(null, mixed, mixed.length));
  assert.deepEqual(Object.keys(by).sort(), ['brevity', 'standing_rules']);
});

test('S9: a handed-over held notice is charged to notice_hold in full; the line after it stays with its own feature', () => {
  const head = 'Notices held earlier, no action was needed at the time (batch ab12cd, 2 held prompts):';
  const body = ['First held notice, a plain sentence with no marker.', '', 'Second held notice, also unmarked.'];
  const next = '[agent-companion] subagent context: a1 is at 80% of its window';
  const text = [head, ...body, next].join('\n');
  const by = Object.fromEntries(attributeLines('runaway-notice.mjs', text, text.length));
  assert.deepEqual(Object.keys(by).sort(), ['notice_hold', 'subagent_handoff_limits']);
  assert.ok(Math.abs(by.notice_hold - [head, ...body].join('\n').length - 1) < 1e-9, 'header and every body line (and their newlines) go to notice_hold');
  assert.ok(Math.abs(by.subagent_handoff_limits - next.length) < 1e-9, 'the next feature keeps exactly its own line');
  // without a held header, a marker-less line still goes to the hook owner
  assert.deepEqual(attributeLines('runaway-notice.mjs', 'plain one\nplain two', 10).map(([f]) => f), ['runaway']);
});

test('L5d: keep_warm, read_budget "outline of" and artifact_watch text carry their own markers', () => {
  assert.equal(featureOfText('Keep-warm: the cache lapses in 4 minutes.'), 'keep_warm');
  assert.equal(featureOfText('[agent-companion] outline of src/a.mjs (120 lines): ...'), 'read_budget');
  assert.equal(featureOfText('Artifact watches may have dropped: re-open them.'), 'artifact_watch');
});
