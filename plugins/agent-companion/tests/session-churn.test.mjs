// Session churn (offline): lib/session-churn.mjs counts, the
// transcript-harvest --churn writer, and detect.mjs's session_churn signal.
// Plus the two spawn-row fixes in detect.mjs section 3:
// inherited_effort_spawns and spawn_activity's routed-aware premium count.

import './isolate.mjs';
import { unreadNote } from '../scripts/lib/read-lines.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runScript, readJsonl } from './helpers.mjs';
import { telemetryDir, stateFile } from '../hooks/lib/context.mjs';
import {
  isCorrection, churnOfTranscript, scanChurn, readSpawnRows, mergeChurnRows, churnVerdict, churnFreshness, CHURN_THRESHOLDS,
} from '../scripts/lib/session-churn.mjs';

const TODAY = new Date().toISOString().slice(0, 10);
const ts = () => new Date().toISOString();

function transcript(root, sessionId, recs) {
  const d = join(root, 'proj-a');
  mkdirSync(d, { recursive: true });
  const p = join(d, `${sessionId}.jsonl`);
  writeFileSync(p, recs.map((r) => JSON.stringify({ timestamp: ts(), sessionId, ...r })).join('\n') + '\n');
  return p;
}
const asst = (id, effort) => ({ type: 'assistant', requestId: id, effort, message: { id, model: 'claude-opus-5-5', usage: {} } });
const prompt = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const result = (err) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: err, content: 'x' }] } });

test('isCorrection: conservative list', () => {
  for (const t of ['no, use the other file', 'That is not what I asked for', 'I told you to run the tests', 'you ignored the brief', 'why did you delete it?', 'revert that']) {
    assert.ok(isCorrection(t), t);
  }
  for (const t of ['now add the tests', 'nobody uses that path', 'no problem, carry on', 'Is there no config?', 'x'.repeat(2000) + ' why did you']) {
    assert.equal(isCorrection(t), false, t.slice(0, 40));
  }
});

test('churnOfTranscript counts effort switches, error runs, corrections; dedupes a request over lines', async () => {
  const fx = makeFixture();
  try {
    const p = transcript(fx.dir, 'sess-a', [
      prompt('build it'),
      asst('r1', 'high'), asst('r1', 'high'),
      asst('r2', 'low'),
      result(true), result(true), result(true), result(true), // one run of 4 = one run
      result(false),
      result(true), result(true), // run of 2: not counted
      prompt('no, that is wrong'),
      prompt('<command-name>/effort</command-name>'),
      asst('r3', 'high'),
    ]);
    const rows = await churnOfTranscript(p, 'sess-a', TODAY);
    const r = rows.get(TODAY);
    assert.equal(r.requests, 3);
    assert.equal(r.effort_switches, 2);
    assert.equal(r.tool_error_runs, 1);
    assert.equal(r.corrections, 1);
    assert.equal(r.prompts, 2, 'the harness tag is not a prompt');
    assert.equal(JSON.stringify(r).includes('wrong'), false, 'aggregates only, no text');
  } finally { fx.cleanup(); }
});

test('scanChurn adds review rounds from parity-type spawns; merge keeps history, replaces fresh keys', async () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    transcript(root, 'sess-b', [prompt('go'), asst('r1', 'high')]);
    const spawnRows = [
      { at: ts(), session_id: 'sess-b', declared_type: 'code-review' },
      { at: ts(), session_id: 'sess-b', declared_type: 'code-review' },
      { at: ts(), session_id: 'sess-b', declared_type: 'bounded-feature' },
      { at: ts(), session_id: 'sess-c', declared_type: 'code-review' },
    ];
    const { rows, stats } = await scanChurn({ root, spawnRows });
    assert.equal(stats.scanned, 1);
    const b = rows.find((r) => r.session_id === 'sess-b');
    assert.equal(b.review_rounds, 2);
    assert.equal(rows.find((r) => r.session_id === 'sess-c').review_rounds, 1);
    const old = { session_id: 'sess-old', day: new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 10), corrections: 9 };
    const ancient = { session_id: 'sess-x', day: '2000-01-01', corrections: 9 };
    const merged = mergeChurnRows([old, ancient, { ...b, corrections: 99 }], rows);
    assert.ok(merged.find((r) => r.session_id === 'sess-old'));
    assert.equal(merged.find((r) => r.session_id === 'sess-x'), undefined);
    assert.equal(merged.find((r) => r.session_id === 'sess-b').corrections, 0);
  } finally { fx.cleanup(); }
});

test('churnVerdict: needs two churning session-days in the window', () => {
  const now = new Date();
  const hot = { day: TODAY, session_id: 'a', effort_switches: CHURN_THRESHOLDS.effort_switches };
  assert.equal(churnVerdict([hot], { now }).fire, false);
  const v = churnVerdict([hot, { day: TODAY, session_id: 'b', corrections: CHURN_THRESHOLDS.corrections }], { now });
  assert.equal(v.fire, true);
  assert.match(v.detail, /2 lead session-day/);
  const stale = { day: '2000-01-01', session_id: 'c', corrections: 99 };
  assert.equal(churnVerdict([hot, stale], { now }).fire, false);
});

test('transcript-harvest --churn writes session-churn.jsonl; detect emits session_churn', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    const churny = [prompt('no, stop'), prompt('I told you twice'), prompt('why did you do that'), asst('r1', 'high')];
    transcript(root, 'sess-d', churny);
    transcript(root, 'sess-e', churny);
    const env = { AGENT_COMPANION_TRANSCRIPTS_ROOT: root };
    const h = runScript('scripts/transcript-harvest.mjs', ['--churn'], { env });
    assert.equal(h.status, 0, h.stderr);
    const rows = readJsonl(join(telemetryDir(), 'session-churn.jsonl'));
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.corrections === 3));
    const d = runScript('scripts/detect.mjs', [], { cwd: fx.dir, env: { AGENT_COMPANION_CI_STATUS_NO_GH: '1', CLAUDE_PLUGIN_OPTION_SCOUT_WEEKLY_KINDS: 'none' }, timeout: 60000 });
    assert.equal(d.status, 0, d.stderr);
    const s = d.json.signals.find((x) => x.kind === 'session_churn');
    assert.ok(s, JSON.stringify(d.json.signals.map((x) => x.kind)));
    assert.equal(s.dispatch, 'routing-review');
  } finally { fx.cleanup(); }
});

function writeSpawns(rows) {
  writeFileSync(join(telemetryDir(), 'spawns.jsonl'), rows.map((r) => JSON.stringify({ at: ts(), session_id: 'sess-s', ...r })).join('\n') + '\n');
}
function detect(fx) {
  const d = runScript('scripts/detect.mjs', [], { cwd: fx.dir, env: { AGENT_COMPANION_CI_STATUS_NO_GH: '1', CLAUDE_PLUGIN_OPTION_SCOUT_WEEKLY_KINDS: 'none' }, timeout: 60000 });
  assert.equal(d.status, 0, d.stderr);
  return d.json.signals;
}

test('inherited_effort_spawns counts spawn_effort_source === inherited in 24h', () => {
  const fx = makeFixture();
  try {
    writeSpawns([
      { model: 'opus', spawn_effort_source: 'inherited' },
      { model: 'opus', spawn_effort_source: 'definition' },
      { model: 'sonnet', spawn_effort_source: 'inherited' },
      { at: new Date(Date.now() - 3 * 86400000).toISOString(), model: 'opus', spawn_effort_source: 'inherited' },
    ]);
    const s = detect(fx).find((x) => x.kind === 'inherited_effort_spawns');
    assert.ok(s);
    assert.equal(s.dispatch, 'routing-review');
    assert.match(s.detail, /^2 spawn/);
  } finally { fx.cleanup(); }
});

test('spawn_activity premium: routed === false only when the field exists, regex otherwise', () => {
  const fx = makeFixture();
  try {
    writeFileSync(stateFile('baseline.json'), JSON.stringify({ premiumPerDay: 1 }));
    writeSpawns([
      { model: 'opus', routed: true },
      { model: 'opus', routed: true },
      { model: 'opus', routed: true },
      { model: 'opus', routed: false },
      { model: 'fable' }, // legacy row: regex
      { model: 'sonnet', routed: false },
    ]);
    const s = detect(fx).find((x) => x.kind === 'spawn_activity');
    assert.match(s.detail, /6 spawns\/24h; 2 unrouted premium/);
    assert.equal(s.dispatch, 'none', '2 is not more than twice the baseline of 1');
  } finally { fx.cleanup(); }
});

test('isCorrection: an approval after "no," is not a correction', () => {
  for (const t of ['No, that is fine, go ahead', 'nope, all good!', 'No. Ship it.', 'no, ok']) assert.equal(isCorrection(t), false, t);
  assert.ok(isCorrection('no, that is the wrong file'));
});

test('the scan cap keeps the NEWEST transcripts, not the alphabetically first projects, and says how many it dropped', async () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    const mk = (proj, sid, ageMin) => {
      const d = join(root, proj);
      mkdirSync(d, { recursive: true });
      const p = join(d, `${sid}.jsonl`);
      writeFileSync(p, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: 'go' } })}\n`);
      const t = new Date(Date.now() - ageMin * 60000);
      utimesSync(p, t, t);
    };
    mk('a-proj', 'sess-old1', 30);
    mk('b-proj', 'sess-old2', 20);
    mk('z-proj', 'sess-new', 1);
    const { rows, stats } = await scanChurn({ root, spawnRows: [], maxFiles: 1 });
    assert.deepEqual(rows.map((r) => r.session_id), ['sess-new']);
    assert.equal(stats.found, 3);
    assert.equal(stats.dropped, 2);
    const h = runScript('scripts/transcript-harvest.mjs', ['--churn'], { env: { AGENT_COMPANION_TRANSCRIPTS_ROOT: root } });
    assert.match(h.stdout, /3\/3 transcript\(s\) scanned, newest first/);
  } finally { fx.cleanup(); }
});

test('session_churn reports a stale or missing aggregate instead of going quiet', () => {
  const fx = makeFixture();
  try {
    assert.equal(churnFreshness(null).stale, true);
    assert.equal(churnFreshness(Date.now() - 3600000).stale, false);
    assert.match(churnFreshness(Date.now() - 3 * 86400000).detail, /stale: last written 3\.0 days ago/);

    const run = () => {
      const d = runScript('scripts/detect.mjs', [], { cwd: fx.dir, env: { AGENT_COMPANION_CI_STATUS_NO_GH: '1', CLAUDE_PLUGIN_OPTION_SCOUT_WEEKLY_KINDS: 'none' }, timeout: 60000 });
      assert.equal(d.status, 0, d.stderr);
      return d.json.signals.find((x) => x.kind === 'session_churn');
    };
    assert.equal(run(), undefined, 'no file and no spawn activity (a fresh sandbox): quiet');
    writeFileSync(join(telemetryDir(), 'spawns.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), session_id: 'sess-s', model: 'opus' })}\n`);
    let s = run();
    assert.equal(s?.dispatch, 'manual-check');
    assert.match(s.detail, /never been written/);
    const f = join(telemetryDir(), 'session-churn.jsonl');
    writeFileSync(f, '');
    assert.equal(run(), undefined, 'freshly written, even empty: fresh, no churn');
    const old = new Date(Date.now() - 3 * 86400000);
    utimesSync(f, old, old);
    s = run();
    assert.equal(s?.dispatch, 'manual-check');
    assert.match(s.detail, /stale/);
  } finally { fx.cleanup(); }
});

// --- 0.31.48: review rounds are judged against the writers they review ----------------------------
test('review_rounds: a review per writer is normal traffic; only reviews well past the writers churn', async () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    mkdirSync(root, { recursive: true });
    const rev = (sid) => ({ at: ts(), session_id: sid, declared_type: 'code-review' });
    const wr = (sid, type = 'bounded-feature', extra = {}) => ({ at: ts(), session_id: sid, declared_type: type, ...extra });
    const spawnRows = [
      // normal: 5 reviews for 4 writers
      ...Array.from({ length: 5 }, () => rev('normal')), ...Array.from({ length: 4 }, () => wr('normal')),
      // thrash: 5 reviews for 1 writer
      ...Array.from({ length: 5 }, () => rev('thrash')), wr('thrash'),
      // read-only spawns and a subagent's spawns are not writers
      ...Array.from({ length: 4 }, () => rev('readers')), wr('readers', 'explore'), wr('readers', 'verify'), wr('readers', 'bounded-feature', { caller_is_subagent: true }),
    ];
    const { rows } = await scanChurn({ root, spawnRows });
    const get = (sid) => rows.find((r) => r.session_id === sid);
    assert.deepEqual([get('normal').review_rounds, get('normal').writer_spawns], [5, 4]);
    assert.deepEqual([get('thrash').review_rounds, get('thrash').writer_spawns], [5, 1]);
    assert.deepEqual([get('readers').review_rounds, get('readers').writer_spawns], [4, 0]);
    const now = new Date();
    assert.equal(churnVerdict([get('normal'), { ...get('normal'), session_id: 'n2' }], { now }).fire, false, 'reviewer traffic alone is not churn');
    const v = churnVerdict([get('thrash'), get('readers')], { now });
    assert.equal(v.fire, true);
    assert.match(v.detail, /review_rounds 2/);
    // A row from before writer_spawns existed keeps the plain threshold.
    const legacy = { day: TODAY, session_id: 'old', review_rounds: CHURN_THRESHOLDS.review_rounds };
    assert.equal(churnVerdict([legacy, { ...legacy, session_id: 'old2' }], { now }).fire, true);
  } finally { fx.cleanup(); }
});

// --- 0.31.48: spawn_activity ----------------------------------------------------------------------
test('spawn_activity: a clean day is info and never reaches the hand-off; an unrouted premium spawn is a finding', async () => {
  const { groupByKind } = await import('../scripts/lib/scout-handoff.mjs');
  const fx = makeFixture();
  try {
    writeSpawns([{ model: 'sonnet' }, { model: 'opus', routed: true }, { model: 'haiku' }]);
    const clean = detect(fx).find((x) => x.kind === 'spawn_activity');
    assert.ok(clean);
    assert.match(clean.detail, /3 spawns\/24h; 0 unrouted premium; 0 with no explicit model/);
    assert.equal(clean.severity, 'info');
    assert.deepEqual(groupByKind([clean]), {});
    writeSpawns([{ model: 'sonnet' }, { model: 'opus', routed: false }]);
    const hot = detect(fx).find((x) => x.kind === 'spawn_activity');
    assert.equal(hot.severity, undefined);
    assert.deepEqual(Object.keys(groupByKind([hot])), ['spawn_activity']);
    writeSpawns([{ model: '(inherited)' }]);
    assert.equal(detect(fx).find((x) => x.kind === 'spawn_activity').severity, undefined, 'a spawn with no model is a finding too');
  } finally { fx.cleanup(); }
});

// --- 0.31.48: the inherited-effort wording after Claude Code 2.1.317 --------------------------------
test('inherited_effort_spawns: does not say the spawn ran at the lead effort (2.1.317 changed that for other models)', () => {
  const fx = makeFixture();
  try {
    writeSpawns([{ model: 'sonnet', spawn_effort_source: 'inherited' }]);
    const s = detect(fx).find((x) => x.kind === 'inherited_effort_spawns');
    assert.ok(s);
    assert.doesNotMatch(s.detail, /ran at the lead session's effort/);
    assert.match(s.detail, /saved or default effort/);
    assert.match(s.detail, /2\.1\.317/);
  } finally { fx.cleanup(); }
});

test('churn: the raw-line test gives the same counts as parsing every line (tool results, quoted text, other record types)', async () => {
  const fx = makeFixture();
  try {
    const p = transcript(fx.dir, 'sess-pre', [
      { type: 'attachment', attachment: { kind: 'file' } },
      prompt('a prompt that quotes "type":"tool_result" and "is_error":true in plain words'),
      asst('r1', 'high'),
      result(true), result(true),
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: false, content: 'x' }] } },
      result(true),
      result(true), result(true), // a second run of three after a reset: counted
      { type: 'system', subtype: 'x' },
      asst('r2', 'low'),
    ]);
    const r = (await churnOfTranscript(p, 'sess-pre', TODAY)).get(TODAY);
    assert.equal(r.tool_error_runs, 1, 'the success between the errors resets the run');
    assert.equal(r.requests, 2);
    assert.equal(r.effort_switches, 1);
    assert.equal(r.prompts, 1);
  } finally { fx.cleanup(); }
});

test('scanChurn: no default file limit; an injected limit says what was left out, newest first', async () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    const n = 410; // more than the old 400-file limit
    for (let i = 0; i < n; i++) {
      const d = join(root, `p${i % 5}`);
      mkdirSync(d, { recursive: true });
      const p = join(d, `s${i}.jsonl`);
      writeFileSync(p, `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: 'go' } })}\n`);
      const t = new Date(Date.now() - i * 60000);
      utimesSync(p, t, t);
    }
    const all = await scanChurn({ root, spawnRows: [] });
    assert.equal(all.stats.scanned, n);
    assert.equal(all.stats.dropped, 0);
    assert.equal(all.stats.truncated, false);
    assert.equal(all.stats.scope.sentence, '');
    assert.ok(all.stats.bytes > 0);
    const cut = await scanChurn({ root, spawnRows: [], maxFiles: 10 });
    assert.equal(cut.stats.scanned, 10);
    assert.equal(cut.stats.dropped, n - 10);
    assert.equal(cut.stats.scope.newestFirst, true);
    assert.match(cut.stats.scope.sentence, /, the newest files; 400 older files left out$/);
    assert.deepEqual(cut.rows.map((r) => r.session_id).sort(), Array.from({ length: 10 }, (_, i) => `s${i}`).sort());
    const h = runScript('scripts/transcript-harvest.mjs', ['--churn'], { env: { AGENT_COMPANION_TRANSCRIPTS_ROOT: root } });
    assert.match(h.stdout, /410\/410 transcript\(s\) scanned, newest first;/);
  } finally { fx.cleanup(); }
});

test('a spawns.jsonl that cannot be read: churn finishes, names the file, says which figures rest on it; a missing one is no rows', async () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    transcript(root, 'sess-u', [prompt('go'), asst('r1', 'high')]);
    mkdirSync(telemetryDir(), { recursive: true });
    assert.deepEqual(readSpawnRows(), [], 'a missing file is no rows');
    const missing = await scanChurn({ root });
    assert.deepEqual(missing.stats.unread, []);
    assert.equal(missing.stats.spawnsUnread, false);
    mkdirSync(join(telemetryDir(), 'spawns.jsonl')); // a folder where the file should be: reading it fails with EISDIR
    const unread = [];
    assert.deepEqual(readSpawnRows({ unread }), []);
    assert.equal(unread.length, 1);
    const { rows, stats } = await scanChurn({ root });
    assert.equal(rows.length, 1);
    assert.equal(stats.spawnsUnread, true);
    assert.match(unreadNote(stats.unread), /1 file not read: spawns\.jsonl/);
    const h = runScript('scripts/transcript-harvest.mjs', ['--churn'], { env: { AGENT_COMPANION_TRANSCRIPTS_ROOT: root } });
    assert.equal(h.status, 0, h.stderr);
    assert.match(h.stdout, /1 file not read: spawns\.jsonl/);
    assert.match(h.stdout, /review_rounds and writer_spawns rest on spawns\.jsonl/);
  } finally { fx.cleanup(); }
});

test('detect.mjs with a spawns.jsonl that cannot be read: finishes and says the log was not read', () => {
  const fx = makeFixture();
  try {
    mkdirSync(join(telemetryDir(), 'spawns.jsonl'), { recursive: true });
    const s = detect(fx).find((x) => x.kind === 'telemetry_unread');
    assert.ok(s);
    assert.match(s.detail, /1 file not read: spawns\.jsonl/);
    assert.match(s.detail, /figures that rest on these logs/);
  } finally { fx.cleanup(); }
});

test('detect.mjs: a later log (denials.jsonl) that cannot be read is named; both unread give one signal naming both', () => {
  const fx = makeFixture();
  try {
    mkdirSync(join(telemetryDir(), 'denials.jsonl'), { recursive: true });
    const only = detect(fx).filter((x) => x.kind === 'telemetry_unread');
    assert.equal(only.length, 1);
    assert.match(only[0].detail, /denials\.jsonl/);
    mkdirSync(join(telemetryDir(), 'spawns.jsonl'), { recursive: true });
    const both = detect(fx).filter((x) => x.kind === 'telemetry_unread');
    assert.equal(both.length, 1);
    assert.match(both[0].detail, /spawns\.jsonl/);
    assert.match(both[0].detail, /denials\.jsonl/);
  } finally { fx.cleanup(); }
});

test('scanChurn: a transcript that fails halfway is not scanned, its partial rows are dropped and do not replace stored ones', async () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    transcript(root, 'sess-ok', [prompt('go'), asst('r1', 'high')]);
    transcript(root, 'sess-bad', [prompt('go'), asst('r1', 'high')]);
    const real = churnOfTranscript;
    const readTranscript = async (path, sid, day, rs) => {
      const rows = await real(path, sid, day, rs);
      if (sid === 'sess-bad') rs.failed = 'EIO'; // the read stopped after some rows were counted
      return rows;
    };
    const { rows, stats } = await scanChurn({ root, spawnRows: [], readTranscript });
    assert.equal(stats.files, 2);
    assert.equal(stats.scanned, 1, 'the failed file is not counted scanned');
    assert.equal(stats.unscanned, 1);
    assert.deepEqual(stats.unread.map((u) => u.why), ['EIO']);
    assert.deepEqual(rows.map((r) => r.session_id), ['sess-ok'], 'no partial row for the failed file');
    const stored = [{ session_id: 'sess-bad', day: TODAY, requests: 9, prompts: 9, effort_switches: 0, tool_error_runs: 0, corrections: 0, review_rounds: 0, writer_spawns: 0 }];
    const merged = mergeChurnRows(stored, rows);
    assert.equal(merged.find((r) => r.session_id === 'sess-bad').requests, 9, 'the stored row survives');
  } finally { fx.cleanup(); }
});

// The detectors count the model a spawn RAN: a built-in web-fetch row says '(inherited)' but runs Haiku.
function sidecar(root, sessionId, toolUseId, model) {
  const d = join(root, 'proj-a', sessionId, 'subagents');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `agent-${toolUseId}.meta.json`), JSON.stringify({ agentType: 'web-fetch', toolUseId, model, modelNotNamed: true }));
}
function detectWith(fx, root) {
  const d = runScript('scripts/detect.mjs', [], { cwd: fx.dir, env: { AGENT_COMPANION_CI_STATUS_NO_GH: '1', AGENT_COMPANION_TRANSCRIPTS_ROOT: root }, timeout: 60000 });
  assert.equal(d.status, 0, d.stderr);
  return d.json.signals;
}
const inheritedRow = (type, id) => ({ subagent_type: type, tool_use_id: id, model: '(inherited)', spawn_effort_source: 'inherited', caller_model: 'claude-opus-5-5' });

test('web-fetch that ran Haiku under an Opus lead is not counted by either inherited detector', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    sidecar(root, 'sess-s', 'toolu_haiku', 'claude-haiku-5-5');
    writeSpawns([inheritedRow('web-fetch', 'toolu_haiku')]);
    const sigs = detectWith(fx, root);
    assert.equal(sigs.find((x) => x.kind === 'inherited_model_spawns'), undefined);
    assert.equal(sigs.find((x) => x.kind === 'inherited_effort_spawns'), undefined);
  } finally { fx.cleanup(); }
});

test('web-fetch that ran Opus is counted by both inherited detectors', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    sidecar(root, 'sess-s', 'toolu_opus', 'claude-opus-5-5');
    writeSpawns([inheritedRow('web-fetch', 'toolu_opus')]);
    const sigs = detectWith(fx, root);
    assert.match(sigs.find((x) => x.kind === 'inherited_model_spawns').detail, /^1 spawn/);
    assert.match(sigs.find((x) => x.kind === 'inherited_effort_spawns').detail, /^1 spawn/);
  } finally { fx.cleanup(); }
});

test('web-fetch with no subagent record is not counted', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    mkdirSync(root, { recursive: true });
    writeSpawns([inheritedRow('web-fetch', 'toolu_none')]);
    const sigs = detectWith(fx, root);
    assert.equal(sigs.find((x) => x.kind === 'inherited_model_spawns'), undefined);
    assert.equal(sigs.find((x) => x.kind === 'inherited_effort_spawns'), undefined);
  } finally { fx.cleanup(); }
});

test('a spawn of any other type is counted as before, record or not', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    sidecar(root, 'sess-s', 'toolu_gp', 'claude-haiku-5-5');
    writeSpawns([inheritedRow('general-purpose', 'toolu_gp'), inheritedRow('Explore', 'toolu_x')]);
    const sigs = detectWith(fx, root);
    assert.match(sigs.find((x) => x.kind === 'inherited_model_spawns').detail, /^2 spawn/);
    assert.match(sigs.find((x) => x.kind === 'inherited_effort_spawns').detail, /^2 spawn/);
  } finally { fx.cleanup(); }
});

test('web-fetch that names a non-premium model and inherits effort is not counted as inherited effort', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    sidecar(root, 'sess-s', 'toolu_named', 'claude-haiku-5-5');
    writeSpawns([{ ...inheritedRow('web-fetch', 'toolu_named'), model: 'claude-haiku-5-5' }]);
    const sigs = detectWith(fx, root);
    assert.equal(sigs.find((x) => x.kind === 'inherited_effort_spawns'), undefined);
    assert.equal(sigs.find((x) => x.kind === 'inherited_model_spawns'), undefined);
  } finally { fx.cleanup(); }
});

test('an unreadable subagent record is reported as unread and the row is not counted', () => {
  const fx = makeFixture();
  try {
    const root = join(fx.dir, 'projects');
    mkdirSync(join(root, 'proj-a', 'sess-s', 'subagents', 'agent-bad.meta.json'), { recursive: true }); // a directory cannot be read as a file
    writeSpawns([inheritedRow('web-fetch', 'toolu_bad')]);
    const sigs = detectWith(fx, root);
    assert.equal(sigs.find((x) => x.kind === 'inherited_model_spawns'), undefined);
    assert.ok(sigs.find((x) => x.kind === 'telemetry_unread'));
  } finally { fx.cleanup(); }
});
