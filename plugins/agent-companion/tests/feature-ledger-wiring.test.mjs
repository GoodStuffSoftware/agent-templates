// Feature ledger wiring (0.35.0, leg L10a): the wave-1 estimator and outcome modules feed the ledger through scanOne, collectTelemetry
// and buildLedger; the unit arithmetic lives in a leaf module so no module imports the lib in a cycle. Synthetic fixtures only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import './helpers.mjs';
import { scanTranscripts, collectTelemetry, buildLedger, priorHistory, LEDGER_VERSION, SCAN_VERSION, TELEMETRY_FILES } from '../scripts/lib/feature-ledger-lib.mjs';
import { renderTable } from '../scripts/feature-ledger.mjs';
import { renderHtml } from '../scripts/lib/feature-ledger-html.mjs';
import { noteLedgerIncomplete, clearLedgerIncomplete, ledgerIncompleteSignal } from '../scripts/lib/ledger-weekly.mjs';
import { REGISTRY } from '../scripts/lib/feature-registry.mjs';
import { OUTCOME_COUNTERS } from '../scripts/lib/feature-ledger-outcomes.mjs';
import * as units from '../scripts/lib/feature-ledger-units.mjs';

const SINCE = Date.parse('2026-11-23T00:00:00Z');
const UNTIL = Date.parse('2026-12-07T00:00:00Z');
const at = (h) => new Date(Date.parse('2026-12-01T00:00:00Z') + h * 36e5).toISOString();

const usage = (cr, cc) => ({ input_tokens: 10, output_tokens: 20, cache_read_input_tokens: cr, cache_creation_input_tokens: cc });
const user = (h, text) => JSON.stringify({ type: 'user', timestamp: at(h), message: { role: 'user', content: text } });
const assistant = (h, id, us, content = [{ type: 'text', text: 'ok' }]) => JSON.stringify({ type: 'assistant', timestamp: at(h), message: { model: 'claude-sonnet-5-5', id, usage: us, content } });
const toolResult = (h, id, text) => JSON.stringify({ type: 'user', timestamp: at(h), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });

// One main transcript: a git state call (an outcome counter) and one keep-warm ping that bridged a long idle gap (an extra saving event).
const transcript = () => [
  user(0, 'hello'),
  assistant(0.1, 'm1', usage(5000, 100), [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git status' } }]),
  toolResult(0.11, 'tu1', 'clean'),
  assistant(0.2, 'm2', usage(5000, 100)),
  user(2, '[ac-keep-warm] ping'),
  assistant(2.01, 'm3', usage(5000, 0)),
  user(3, 'back again'),
  assistant(3.01, 'm4', usage(150000, 1000)),
].join('\n') + '\n';

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-wiring-'));
  const root = join(dir, 'projects'); const tel = join(dir, 'telemetry');
  mkdirSync(join(root, 'projA'), { recursive: true }); mkdirSync(tel, { recursive: true });
  writeFileSync(join(root, 'projA', 'sess1.jsonl'), transcript());
  const jl = (name, rows) => writeFileSync(join(tel, name), rows.map((r) => JSON.stringify({ v: 1, ...r })).join('\n') + '\n');
  jl('coordinator-messages.jsonl', [{ at: at(5), session_id: 'sess1', decision: 'deny', tag: 'x', target: 'y' }]);
  jl('pr-wait.jsonl', [{ at: at(6), session_id: 'sess1', event: 'end', polls: 12, cycles: 4, outcome: 'ok' }]);
  jl('api-reviews.jsonl', [{ at: at(7), session_id: 'sess1', route: 'api', model: 'm', usd: 0.4, in_tok: 1, out_tok: 1, risk: 'mid', plan_equiv_units: 2.5 }]);
  jl('ladder-check.jsonl', [{ at: at(8), session_id: 'sess1', kind: 'drift', told: true }]);
  writeFileSync(join(tel, 'grants.jsonl'), `${JSON.stringify({ ts: Date.parse(at(9)), id: 'g1', kind: 'run', label: 'x', project: 'projA', waitedMs: 5000, waitedBy: { box: 5000 }, limiting: ['box'] })}\n`);
  return { dir, root, tel };
};

test('scan: the record carries estimator state and per-session outcome counters, and a cached run returns the same', async () => {
  const { dir, root } = setup();
  try {
    assert.ok(SCAN_VERSION >= 2, 'old cached records rebuild');
    const cacheDir = join(dir, 'cache');
    const a = await scanTranscripts({ root, since: SINCE, until: UNTIL, cacheDir });
    const sess = a.sessions.get('sess1');
    assert.deepEqual(Object.keys(sess.outcomes).sort(), [...OUTCOME_COUNTERS].sort());
    assert.equal(sess.outcomes.git_state_calls.count, 1);
    assert.equal(a.extra.keepWarm.length, 1, 'the bridged gap is in scan.extra');
    assert.ok(a.meanMainCall > 0 && a.meanSubCall >= 0, 'the estimators fall back on these');
    const b = await scanTranscripts({ root, since: SINCE, until: UNTIL, cacheDir });
    assert.deepEqual(b.cache, { hits: 1, misses: 0 });
    assert.deepEqual(b.extra, a.extra);
    assert.deepEqual(b.sessions.get('sess1').outcomes, sess.outcomes);
    // a window that excludes the keep-warm gap drops the gap but the counters stay per session
    const c = await scanTranscripts({ root, since: Date.parse(at(100)), until: UNTIL + 1e10, cacheDir });
    assert.equal(c.extra.keepWarm.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('collectTelemetry: reads every new file, normalises grants, and a missing file is []', async () => {
  const { dir, tel } = setup();
  try {
    const t = await collectTelemetry(tel, SINCE, UNTIL);
    for (const [key] of TELEMETRY_FILES) assert.ok(Array.isArray(t[key]), key);
    assert.equal(t.coordinatorMessages.length, 1);
    assert.equal(t.prWait.length, 1);
    assert.equal(t.apiReviews.length, 1);
    assert.equal(t.ladderCheck.length, 1);
    assert.deepEqual(t.spawns, []); assert.deepEqual(t.readCap, []); assert.deepEqual(t.allowance, []); assert.deepEqual(t.sessionSignals, []);
    assert.equal(t.resourceGrants.length, 1);
    assert.equal(t.resourceGrants[0].wait_ms, 5000);
    assert.equal(t.resourceGrants[0].event, 'queued');
    // a grants directory of its own, and an empty one
    const other = join(dir, 'other'); mkdirSync(other);
    assert.deepEqual((await collectTelemetry(tel, SINCE, UNTIL, { grantsDir: other })).resourceGrants, []);
    const empty = await collectTelemetry(join(dir, 'nowhere'), SINCE, UNTIL);
    for (const [key] of TELEMETRY_FILES) assert.deepEqual(empty[key], [], key);
    assert.deepEqual(empty.resourceGrants, []);
    assert.deepEqual(empty.denials, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('buildLedger: extra saving events from both estimator modules land in the feature cells; old telemetry shapes keep every row', async () => {
  const { dir, root, tel } = setup();
  try {
    const scan = await scanTranscripts({ root, since: SINCE, until: UNTIL });
    const telemetry = await collectTelemetry(tel, SINCE, UNTIL);
    const ledger = buildLedger({ scan, telemetry, since: SINCE, until: UNTIL });
    const f = (id) => ledger.features.find((x) => x.id === id);
    assert.equal(f('keep_warm').saving.events, 1, 'estimators module A, from the scan');
    assert.equal(f('coordinator_gate').saving.events, 1, 'estimators module A, from telemetry');
    assert.equal(f('pr_wait').saving.events, 1);
    assert.equal(f('api_budget').saving.events, 1, 'estimators module B, from telemetry');
    assert.ok(f('api_budget').saving.share_pct > 0);
    // the four-key telemetry shape of 0.34.0 still builds, with no feature row dropped
    const old = buildLedger({ scan, telemetry: { denials: [], bashTail: [], readDedupe: [], holdout: [] }, since: SINCE, until: UNTIL });
    assert.deepEqual(old.features.map((x) => x.id).sort(), REGISTRY.map((e) => e.id).sort());
    assert.deepEqual(ledger.features.map((x) => x.id).sort(), REGISTRY.map((e) => e.id).sort());
    assert.equal(f('api_budget').saving.events, 1);
    assert.equal(old.features.find((x) => x.id === 'api_budget').saving.events, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('units module: one formula, exported; the lib re-exports the constants it used to define', async () => {
  const lib = await import('../scripts/lib/feature-ledger-lib.mjs');
  for (const k of ['CPT', 'W_RATE', 'R_RATE', 'RESIDENCY', 'median', 'keptOutUnits']) assert.equal(lib[k], units[k], k);
  assert.equal(units.callUnits({ model: '<synthetic>', usage: usage(1, 1) }), 0);
  const raw = units.usageUnits(usage(1000, 100));
  assert.ok(raw > 0);
  assert.equal(units.callUnits({ model: 'claude-opus-4', usage: usage(1000, 100) }), raw * units.MULT.opus);
  assert.ok(Math.abs(units.usageUnits({ ...usage(0, 0), cache_creation: { ephemeral_1h_input_tokens: 1e6 } }) - units.usageUnits(usage(0, 0)) - 4) < 1e-9, '1h cache writes cost 4 per MTok');
});

test('import cycles: each module imports standalone and none of them import the lib', () => {
  const libDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib');
  for (const f of ['feature-ledger-units.mjs', 'feature-ledger-estimators.mjs', 'feature-ledger-estimators-telemetry.mjs', 'feature-ledger-outcomes.mjs']) {
    const src = readFileSync(join(libDir, f), 'utf8');
    assert.ok(!/^\s*(import|export)\b[^;]*from\s+['"]\.\/feature-ledger-lib\.mjs['"]/m.test(src), `${f} must not import the lib`);
    execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(libDir, f)).href)})`], { windowsHide: true, stdio: 'pipe' });
  }
});

// 0.36.22: a ledger built while files could not be read says so and does not serve as earlier history.
test('incomplete ledger: marked in the stored totals, shown in text and HTML, kept out of history, and a complete one carries no mark', async () => {
  const { dir, root, tel } = setup();
  try {
    const scan = await scanTranscripts({ root, since: SINCE, until: UNTIL });
    const telemetry = await collectTelemetry(tel, SINCE, UNTIL);
    const whole = buildLedger({ scan, telemetry, since: SINCE, until: UNTIL });
    assert.equal('incomplete' in whole.totals, false, 'a complete ledger has no mark (and old stored ones load without it)');
    const part = buildLedger({ scan, telemetry, since: SINCE, until: UNTIL, unread: [{ file: join(tel, 'holdout.jsonl'), why: 'EBUSY' }] });
    assert.equal(part.totals.incomplete, true);
    assert.equal(part.totals.unread_files, 1);
    assert.match(part.totals.unread_note, /holdout\.jsonl/);
    const withScan = buildLedger({ scan: { ...scan, unread: [{ file: 'a.jsonl', why: 'EBUSY' }] }, telemetry, since: SINCE, until: UNTIL, unread: [{ file: 'b.jsonl', why: 'EBUSY' }] });
    assert.equal(withScan.totals.unread_files, 2, 'transcripts and logs are counted together');
    assert.match(renderTable(part), /INCOMPLETE: 1 file not read: holdout\.jsonl/);
    assert.doesNotMatch(renderTable(whole), /INCOMPLETE/);
    assert.match(renderHtml(part), /Incomplete:<\/strong> 1 file\(s\) could not be read/);
    assert.doesNotMatch(renderHtml(whole), /Incomplete:/);
    // history: a complete earlier ledger chains, the same ledger marked incomplete does not
    const hist = join(dir, 'hist'); mkdirSync(hist);
    const earlier = (totals) => ({ v: LEDGER_VERSION, window: { kind: 'default', since: new Date(SINCE - 28 * 864e5).toISOString(), until: new Date(SINCE).toISOString() }, projectPrefix: '', totals, features: [{ id: 'keep_warm', status: 'keep' }] });
    writeFileSync(join(hist, 'ledger-a.json'), JSON.stringify(earlier({ sessions: 1 })));
    assert.deepEqual(priorHistory(hist, SINCE).keep_warm, ['keep']);
    writeFileSync(join(hist, 'ledger-a.json'), JSON.stringify(earlier({ sessions: 1, incomplete: true, unread_files: 1 })));
    assert.deepEqual(priorHistory(hist, SINCE), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('incomplete ledger: the weekly run leaves a note the scout reads, and a complete run removes it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-incomplete-'));
  try {
    assert.equal(ledgerIncompleteSignal(dir), null);
    noteLedgerIncomplete(dir, '2 files not read: a.jsonl, b.jsonl', 2);
    assert.match(ledgerIncompleteSignal(dir), /2 files not read.*incomplete/);
    clearLedgerIncomplete(dir);
    assert.equal(ledgerIncompleteSignal(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
