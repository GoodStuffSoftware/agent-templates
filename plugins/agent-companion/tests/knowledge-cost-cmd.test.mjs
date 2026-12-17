// knowledge.mjs cost: the command wrapper (modes, --gate exit codes) over the cost library, on a synthetic transcript.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { stateDir, telemetryDir } from '../hooks/lib/context.mjs';
import { command } from '../scripts/lib/knowledge-cmds/cost.mjs';
import { editKnowledge } from '../hooks/lib/knowledge-store.mjs';
import { rulesPath } from '../hooks/lib/rules.mjs';

const T0 = Date.now() - 3_600_000;
const at = (n) => new Date(T0 + n * 60e3).toISOString();
const asst = (n, id, ctx) => JSON.stringify({
  type: 'assistant', timestamp: at(n),
  message: { id, model: 'm', usage: { input_tokens: 10, cache_creation_input_tokens: ctx - 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0 } } },
});
// A legacy standing rule (4000 chars) that an active record replaces: the session start carries it, active mode drops it.
const RULE_TEXT = 'Fixture rule. ' + 'r'.repeat(4000);
const startHook = (text) => JSON.stringify({
  type: 'attachment', timestamp: at(0),
  attachment: { type: 'hook_additional_context', hookName: 'SessionStart', hookEvent: 'SessionStart', content: ['\n\n[agent-companion: standing rules]\n- ' + text] },
});
function seedLegacy() {
  writeFileSync(rulesPath(), JSON.stringify({ version: 1, rules: [{ id: 'fixture-rule', scope: 'session-start', then: RULE_TEXT }] }));
  const now = new Date().toISOString();
  const r = editKnowledge((records) => { records.push({ id: 'fixture-record', kind: 'rule', text: 'Short.', status: 'active', legacy: 'fixture-rule', scope: { level: 'global' }, triggers: [{ on: 'session-start' }], enforce: 'inform', valid_from: now, source: { by: 'operator', at: now } }); });
  assert.equal(r.ok, true, JSON.stringify(r));
}

function build(fx) {
  const root = join(fx.dir, 'projects');
  const proj = join(root, 'proj-a');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 'sess1.jsonl'), [startHook(RULE_TEXT), asst(1, 'm1', 1000), asst(2, 'm2', 2000), asst(3, 'm3', 3000)].join('\n') + '\n');
  return root;
}
const writeFires = (chars) => writeFileSync(join(telemetryDir(), 'knowledge-fires.jsonl'),
  JSON.stringify({ ts: at(0), session_id: 'sess1', agent_id: '', id: 'r', trigger: 'session-start', channel: 'session-start', enforce: 'inform', chars, would_deny: false, shadow: true }) + '\n');

async function run(args, flags) {
  const lines = []; const errs = [];
  const code = await command.run({ args, flags, json: !!flags.json, out: (s) => lines.push(s), err: (s) => errs.push(s) });
  return { code, out: lines.join('\n'), err: errs.join('\n') };
}

test('cost baseline: --json measures the fixture and writes nothing with --no-write', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    const r = await run(['baseline'], { since: '1d', root, json: true, 'no-write': true });
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out);
    assert.equal(j.kind, 'knowledge-baseline');
    assert.equal(j.lead.sessions, 1);
    assert.ok(j.channels['session-start'].chars >= RULE_TEXT.length);
  } finally { fx.cleanup(); }
});

test('cost project: reports unavailable without a fire log, exit 0 without --gate', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    const r = await run(['project'], { since: '1d', root, json: true });
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out).available, false);
  } finally { fx.cleanup(); }
});

test('cost project: against fixtures, it carries vs_baseline measured over the same sessions', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    seedLegacy();
    writeFires(600);
    const r = await run([], { since: '1d', root, json: true }); // default mode is project
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out);
    assert.equal(j.kind, 'knowledge-projection');
    assert.equal(j.available, true);
    assert.equal(j.fire_rows, 1);
    assert.equal(j.sessions_compared, 1);
    assert.ok(j.suppressed_legacy_rules >= 1); // the fixture rule, plus any built-in with a legacy link
    assert.equal(j.vs_baseline.basis, 'legacy delivery over the same sessions');
    assert.equal(j.vs_baseline.at_or_below, true);
    assert.ok(j.vs_baseline.lead_median.projected < j.vs_baseline.lead_median.baseline);
    assert.ok(j.vs_baseline.lead_p90.projected <= j.vs_baseline.lead_p90.baseline);
  } finally { fx.cleanup(); }
});

test('cost --gate: exits 0 when knowledge is cheaper, 1 when it is dearer (like for like)', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    seedLegacy(); // active record drops the 4000-char rule: 600 fire chars plus the static text cost less
    writeFires(600);
    assert.equal((await run(['project'], { since: '1d', root, gate: true })).code, 0);
    writeFires(200000); // the same sessions, now with a large knowledge fire: dearer
    const r = await run(['project'], { since: '1d', root, gate: true });
    assert.equal(r.code, 1);
    assert.match(r.out, /at_or_below=false/);
  } finally { fx.cleanup(); }
});

test('cost --gate: a projection that adds text without removing any is dearer, however small the fires', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx); // no active record replaces the rule: nothing is taken out, the static text is added
    writeFires(10);
    assert.equal((await run(['project'], { since: '1d', root, gate: true })).code, 1);
  } finally { fx.cleanup(); }
});

test('cost --gate: exits 1 with no fire log, no measured session, or on baseline mode', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    const none = await run(['project'], { since: '1d', root, gate: true });
    assert.equal(none.code, 1);
    assert.match(none.err, /cost gate/);
    writeFires(600);
    assert.equal((await run(['project'], { since: '1d', root: join(fx.dir, 'no-transcripts'), gate: true })).code, 1); // fires but no session to compare
    assert.equal((await run(['baseline'], { since: '1d', root, gate: true, 'no-write': true })).code, 1);
  } finally { fx.cleanup(); }
});

test('cost: an unknown mode is an error', async () => {
  const r = await run(['bogus'], {});
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown mode/);
});

test('cost project: a fires log that cannot be read fails --gate and saves nothing', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    seedLegacy();
    mkdirSync(join(telemetryDir(), 'knowledge-fires.jsonl'), { recursive: true }); // exists, cannot be read as a file
    const latest = join(stateDir(), 'knowledge-cost-latest.json');
    const overrides = join(stateDir(), 'knowledge-deny-overrides.json');
    const g = await run(['project'], { since: '1d', root, gate: true });
    assert.equal(g.code, 1, 'the projection rests on a failed read, so the gate does not pass');
    assert.match(g.err, /cost gate: .*not read.*incomplete/);
    assert.equal(existsSync(latest), false, 'the digest figure is not saved');
    assert.equal(existsSync(overrides), false, 'no record is switched to injection');
    const plain = await run(['project'], { since: '1d', root });
    assert.equal(plain.code, 0, 'without --gate the command still shows the figures');
    assert.match(plain.out, /NOTE: 1 file not read/);
    assert.equal(existsSync(latest), false);
  } finally { fx.cleanup(); }
});
