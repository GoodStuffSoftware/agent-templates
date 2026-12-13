import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { knowledgePath } from '../hooks/lib/knowledge-store.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { saveLatest } from '../scripts/lib/knowledge-cost.mjs';
import { main } from '../scripts/lib/knowledge-cli.mjs';
import { logRow, IGNORED_FILE, PROMOTIONS_FILE } from '../scripts/lib/knowledge-lifecycle.mjs';
import { buildDigest, digestLine, sessionDigestLine, parseSince, LINE_MAX } from '../scripts/lib/knowledge-cmds/digest.mjs';

const rec = (o = {}) => ({
  id: 'fmt-first', text: 'Always run the formatter on every changed file before committing the work to the shared branch.', kind: 'rule',
  enforce: 'inform', source: { by: 'operator' }, status: 'active', scope: { level: 'global' }, triggers: [{ on: 'before-tool', tool: 'Bash', args: 'git commit' }], ...o,
});
function seed(records) {
  const file = knowledgePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, records }));
}
const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
async function cli(...argv) {
  const out = []; const err = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('parseSince reads 7d, 12h, 2w and falls back to 7 days', () => {
  assert.equal(parseSince('7d'), 7 * 86_400_000);
  assert.equal(parseSince('12h'), 12 * 3_600_000);
  assert.equal(parseSince('2w'), 14 * 86_400_000);
  assert.equal(parseSince('junk'), 7 * 86_400_000);
});

test('an empty store gives an empty line and a readable digest', withFx(async () => {
  seed([]);
  assert.equal(digestLine(buildDigest()), '');
  const r = await cli('digest');
  assert.equal(r.code, 0);
  assert.match(r.out, /proposed upgrades: none/);
  assert.equal((await cli('digest', '--line')).out, '');
}));

test('two ignored rows in 14 days propose inform -> remind; one does not', withFx(async () => {
  seed([rec(), rec({ id: 'other', text: 'Read the migration output carefully and confirm the row counts before applying anything to staging.' })]);
  logRow(IGNORED_FILE, { id: 'fmt-first' });
  logRow(IGNORED_FILE, { id: 'fmt-first' });
  logRow(IGNORED_FILE, { id: 'other' });
  const d = buildDigest();
  assert.deepEqual(d.upgrades, [{ id: 'fmt-first', from: 'inform', to: 'remind', ignored: 2 }]);
  assert.equal(d.ignored['fmt-first'], 2);
}));

test('remind -> guard only with a checkable args regex', withFx(async () => {
  seed([
    rec({ enforce: 'remind' }),
    rec({ id: 'prompt-only', enforce: 'remind', text: 'Read the migration output carefully and confirm the row counts before applying anything to staging.', triggers: [{ on: 'prompt', match: 'migrat' }] }),
  ]);
  for (const id of ['fmt-first', 'fmt-first', 'prompt-only', 'prompt-only']) logRow(IGNORED_FILE, { id });
  const d = buildDigest();
  assert.deepEqual(d.upgrades.map((u) => `${u.id}:${u.to}`), ['fmt-first:guard']);
}));

test('promotions and overlap flags show in the digest and the line', withFx(async () => {
  seed([rec(), rec({ id: 'fmt-second', text: 'Run the formatter on each changed file before committing work to the shared branch.' })]);
  logRow(PROMOTIONS_FILE, { action: 'promote', id: 'x' });
  const d = buildDigest();
  assert.equal(d.promotions.promoted, 1);
  assert.equal(d.overlaps.length, 1);
  const line = digestLine(d);
  assert.match(line, /1 promoted/);
  assert.match(line, /1 overlap flag/);
  const r = await cli('digest', '--line');
  assert.equal(r.out, line);
  assert.equal(JSON.parse((await cli('digest', '--json')).out).promotions.promoted, 1);
}));

test('the line never exceeds 300 chars, even with many upgrade proposals', withFx(async () => {
  const recs = [];
  for (let i = 0; i < 12; i += 1) recs.push(rec({ id: `very-long-record-identifier-number-${i}`, text: `Distinct rule number ${i} about ${['alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma', 'kappa', 'theta', 'lambda', 'zeta', 'iota', 'rho'][i]} handling procedures during release windows.` }));
  seed(recs);
  for (const r of recs) { logRow(IGNORED_FILE, { id: r.id }); logRow(IGNORED_FILE, { id: r.id }); }
  const line = digestLine(buildDigest());
  assert.ok(line.length > 0 && line.length <= LINE_MAX, `length ${line.length}`);
}));

test('session line: once per session, and not again while the text is unchanged', withFx(async () => {
  seed([rec()]);
  logRow(PROMOTIONS_FILE, { action: 'promote', id: 'x' });
  const first = sessionDigestLine({ sessionId: 's1' });
  assert.ok(first.length > 0 && first.length <= LINE_MAX);
  assert.equal(sessionDigestLine({ sessionId: 's1' }), '');            // same session
  assert.equal(sessionDigestLine({ sessionId: 's2' }), '');            // new session, same text
  logRow(PROMOTIONS_FILE, { action: 'promote', id: 'z' });
  assert.notEqual(sessionDigestLine({ sessionId: 's3' }), '');         // text changed
}));

test('session line is empty and writes nothing when there are no items', withFx(async () => {
  seed([rec()]);
  assert.equal(sessionDigestLine({ sessionId: 's1' }), '');
}));

// ---- spec G.3: the heartbeat flags, spec H.5: the weekly cost line ---------------------------------------------------------
const today = () => new Date().toISOString().slice(0, 10);
function seedHeartbeat(events) {
  const file = join(telemetryDir(), 'knowledge-hook-events.json');
  mkdirSync(dirname(file), { recursive: true });
  const day = {};
  for (const [ev, [n, v]] of Object.entries(events)) day[ev] = { n, last: new Date().toISOString(), vers: { [v]: n } };
  writeFileSync(file, JSON.stringify({ v: 1, days: { [today()]: day } }));
}

test('heartbeat: no file reports recorded:false and flags nothing', withFx(async () => {
  seed([rec()]);
  const d = buildDigest();
  assert.deepEqual(d.heartbeat, { recorded: false, counts: {}, missing: [], stale: [] });
  assert.equal(digestLine(d), '');
}));

test('heartbeat: an event type with zero invocations where others ran is flagged, and a stale hook copy version', withFx(async () => {
  seed([rec()]);
  seedHeartbeat({ 'session-start': [3, '0.0.1'], prompt: [5, '0.0.1'], 'before-tool': [9, '0.0.1'] });
  const d = buildDigest();
  assert.equal(d.heartbeat.recorded, true);
  assert.deepEqual(d.heartbeat.missing, ['after-tool', 'spawn']);
  assert.deepEqual(d.heartbeat.stale, ['0.0.1']);
  const line = digestLine(d);
  assert.match(line, /no hook events: after-tool, spawn/);
  assert.match(line, /stale hook copy 0\.0\.1/);
  assert.match((await cli('digest')).out, /ZERO invocations: after-tool, spawn/);
}));

test('heartbeat: all event types present at the current version flags nothing', withFx(async () => {
  seed([rec()]);
  const cur = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version;
  seedHeartbeat({ 'session-start': [1, cur], prompt: [1, cur], 'before-tool': [1, cur], 'after-tool': [1, cur], spawn: [1, cur] });
  const d = buildDigest();
  assert.deepEqual([d.heartbeat.missing, d.heartbeat.stale], [[], []]);
  assert.equal(digestLine(d), '');
}));

test('cost line: a week above the baseline names the dearest records with a proposed change; at or below it stays quiet', withFx(async () => {
  seed([rec(), rec({ id: 'other', text: 'Read the migration output carefully before applying anything to staging.', triggers: [{ on: 'prompt', match: 'migration' }] })]);
  assert.equal(buildDigest().cost, null);
  const base = {
    measured_at: new Date().toISOString(), sessions_compared: 4, weekly_total_units: 900,
    lead: { deny_turns_per_session: 1 }, worker: { deny_turns_per_session: 0 },
    top_records: [{ id: 'fmt-first', deny_units: 500, carry_units: 100 }, { id: 'other', deny_units: 50, carry_units: 200 }, { id: 'gone-from-the-store', deny_units: 1, carry_units: 2 }],
    inject_instead: [],
  };
  saveLatest({ ...base, vs_baseline: { at_or_below: true } });
  assert.deepEqual(buildDigest().cost.proposals, []);
  assert.equal(digestLine(buildDigest()), '');
  saveLatest({ ...base, vs_baseline: { at_or_below: false, lead_median: 10, worker_median: 5 } });
  const d = buildDigest();
  assert.deepEqual(d.cost.proposals, [
    { id: 'fmt-first', change: 'inject instead of deny' },
    { id: 'other', change: 'narrow the trigger or retire' },
  ]);
  assert.match(digestLine(d), /cost above baseline: fmt-first \(inject instead of deny\), other \(narrow the trigger or retire\)/);
}));
