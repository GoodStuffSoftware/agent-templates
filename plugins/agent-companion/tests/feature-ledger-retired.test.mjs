// 0.36.18: memory_budget, compact_floor, mcp_failure and status_checks were removed. Old data of theirs (transcripts with their notices,
// telemetry rows, earlier ledger files) still reads without an error; none of it is listed as a current feature, lands under
// '(unattributed)' or is charged to another feature.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './helpers.mjs';
import { attribute, attributeLines, buildLedger, collectTelemetry } from '../scripts/lib/feature-ledger-lib.mjs';
import { RETIRED_FEATURES } from '../scripts/lib/feature-registry.mjs';

const T0 = Date.parse('2026-11-23T00:00:00Z');
const T1 = Date.parse('2026-12-07T00:00:00Z');
const RETIRED_IDS = RETIRED_FEATURES.map((e) => e.id);

test('a notice a removed hook put in an old transcript is charged to the retired id, not unattributed and not another feature', () => {
  // the text carries no marker of any current feature: the hook script is all there is to go on
  assert.equal(attribute('mcp-failure.mjs', 'MCP server alpha failed to connect; reconnect it first.'), 'mcp_failure');
  assert.equal(attribute('compact-floor.mjs', 'The main session passed the compact floor.'), 'compact_floor');
  assert.equal(attribute('memory-budget.mjs', 'Memory files exceed the budget.'), 'memory_budget');
  assert.equal(attribute('chip-check.mjs', 'A status chip may be stale.'), 'status_checks');
  assert.equal(attribute('publish-check.mjs', 'Check the publication before you sign off.'), 'status_checks');
  assert.deepEqual(attributeLines('mcp-failure.mjs', 'one\ntwo', 8), [['mcp_failure', 8]]);
  // a script a current feature runs is still that feature's
  assert.equal(attribute('window-check.mjs', 'A window may open.'), 'window_check');
  // a script nobody ever owned still falls through to the text marker, then to null (unattributed)
  assert.equal(attribute('unknown-hook.mjs', 'Git: main'), 'git_brief');
  assert.equal(attribute('unknown-hook.mjs', 'no marker at all'), null);
});

test('S10: the retired code-graph nudge text is charged to code_graph, whichever hook delivered it', () => {
  const nudge = '[code-graph] this repo has an index; ask it before you search by hand.';
  assert.equal(attribute(null, nudge), 'code_graph');
  assert.equal(attribute('read-cap.mjs', nudge), 'code_graph', 'its marker wins over the hook that carried it');
  assert.equal(attribute(null, '[code-index] Search first: node x'), 'code_index', 'the current code-index text is not taken for it');
  assert.deepEqual(attributeLines(null, nudge, 10), [['code_graph', 10]]);
});

test('the retired redo-alert note is charged to redo_alert, whichever hook delivered it', () => {
  const note = 'third attempt at this task: re-brief it or move it up a rung instead of retrying';
  assert.equal(attribute(null, note), 'redo_alert');
  assert.equal(attribute('spawn-guard.mjs', note), 'redo_alert');
});

test('the retired writer-split warning and its line-range map are charged to writer_split; the code-index text stays code_index', () => {
  assert.equal(attribute(null, 'agent-companion (writer split): this writer brief looks too big for one worker: 6 deliverables (limit 4).'), 'writer_split');
  assert.equal(attribute(null, '[code-index] Read these line ranges, not whole files (top-level symbols, start-end): a.mjs'), 'writer_split');
  assert.equal(attribute(null, '[code-index] Search first: node x'), 'code_index');
});

test('the retired memory line in a spawn brief is charged to memory_brief', () => {
  assert.equal(attribute(null, '[agent-companion: memory] user 7 here, 1 elsewhere'), 'memory_brief');
  // spawn-guard.mjs still owns a live feature, so its hook wins over the text marker (as on 0.36.21); only a hook-less line is charged to memory_brief
  assert.equal(attribute('spawn-guard.mjs', '[agent-companion: memory] user 7 here'), 'spawn_guard');
});

test('the retired catch-up note in an old transcript is charged to session_signals', () => {
  assert.equal(attribute(null, 'Three standing rules added since this session started: a, b, c'), 'session_signals');
  assert.equal(attribute('session-delta.mjs', 'New flags: release-watch'), 'session_signals');
});

test('the retired read-budget nudge and refusal text is charged to read_budget; the outline text stays read_dedupe', () => {
  assert.equal(attribute(null, '[agent-companion] read budget: you have read 300 distinct lines of a.mjs and this read passes 300.'), 'read_budget');
  assert.equal(attribute(null, 'Read budget: you have already read 400 distinct lines of a.mjs (budget 400).'), 'read_budget');
  assert.equal(attribute('bash-read.mjs', '[agent-companion] read budget: you have read 300 distinct lines of a.mjs and this read passes 300.'), 'read_budget', 'the old nudge delivered by the hook that now belongs to read_dedupe');
  assert.equal(attribute('bash-read.mjs', '[agent-companion] outline of a.mjs (500 lines, name:line): f:1'), 'read_dedupe');
});

const scanOf = (injections) => ({
  sessions: new Map([['s1', { proj: 'projA', mainUnits: 50, subUnits: 50 }]]), injections,
  totalUnits: 100, files: 1, meanMainCall: 0.01, meanSubCall: 0.002, meanSubFile: 0.05, denyRows: [],
});
const emptyTel = { denials: [], bashTail: [], readDedupe: [], holdout: [] };

test('the ledger lists no removed feature and the figures of the others do not move because of their old injections', () => {
  const base = [{ feature: 'brevity', sid: 's1', proj: 'projA', units: 1 }, { feature: '(unattributed)', sid: 's1', proj: 'projA', units: 2 }];
  const withOld = [...base, ...RETIRED_IDS.map((feature) => ({ feature, sid: 's1', proj: 'projA', units: 3 }))];
  const a = buildLedger({ scan: scanOf(base), telemetry: emptyTel, since: T0, until: T1 });
  const b = buildLedger({ scan: scanOf(withOld), telemetry: emptyTel, since: T0, until: T1 });
  for (const l of [a, b]) for (const id of RETIRED_IDS) assert.ok(!l.features.some((f) => f.id === id), `${id} is not listed`);
  assert.deepEqual(b.features, a.features, 'every listed feature has the same figures with and without the old injections');
  assert.equal(b.totals.unattributed_injections, a.totals.unattributed_injections, 'none of them lands under unattributed');
  assert.equal(b.totals.unattributed_pct, a.totals.unattributed_pct);
  assert.equal(b.projects[0].features.brevity ?? null, a.projects[0].features.brevity ?? null);
});

test('history of an earlier ledger that names a removed feature is read and ignored', () => {
  const history = Object.fromEntries(RETIRED_IDS.map((id) => [id, ['no-metric', 'no-metric']]));
  history.brevity = ['unproven'];
  const l = buildLedger({ scan: scanOf([]), telemetry: emptyTel, since: T0, until: T1, history });
  for (const id of RETIRED_IDS) assert.ok(!l.features.some((f) => f.id === id), id);
  assert.deepEqual(l.features.find((f) => f.id === 'brevity').history.slice(0, 1), ['unproven']);
});

test('old telemetry files of the removed features read without an error and add nothing; old status-checks rows do not count for window_check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-retired-'));
  try {
    const at = '2026-11-25T00:00:00Z';
    writeFileSync(join(dir, 'mcp-failure.jsonl'), `${JSON.stringify({ at, session_id: 's1', server: 'alpha' })}\n`);
    writeFileSync(join(dir, 'memory-budget.jsonl'), `${JSON.stringify({ at, session_id: 's1' })}\n`);
    writeFileSync(join(dir, 'status-checks.jsonl'), [
      { at, session_id: 's1', check: 'chip', resolved: true }, { at, session_id: 's1', check: 'publish', resolved: true },
      { at, session_id: 's1', check: 'window', resolved: true }, { at, session_id: 's1', check: 'window', resolved: false },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const tel = await collectTelemetry(dir, T0, T1, { grantsDir: dir });
    assert.equal(tel.statusChecks.length, 4);
    const l = buildLedger({ scan: scanOf([]), telemetry: tel, since: T0, until: T1 });
    assert.equal(l.features.find((f) => f.id === 'window_check').benefit.count, 1, 'only the window check that was resolved');
    for (const id of RETIRED_IDS) assert.ok(!l.features.some((f) => f.id === id), id);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
