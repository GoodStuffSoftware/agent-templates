// knowledge.mjs cost: the command wrapper (modes, --gate exit codes) over the cost library, on a synthetic transcript.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture } from './helpers.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';
import { command } from '../scripts/lib/knowledge-cmds/cost.mjs';

const T0 = Date.now() - 3_600_000;
const at = (n) => new Date(T0 + n * 60e3).toISOString();
const asst = (n, id, ctx) => JSON.stringify({
  type: 'assistant', timestamp: at(n),
  message: { id, model: 'm', usage: { input_tokens: 10, cache_creation_input_tokens: ctx - 10, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0 } } },
});
const startHook = (chars) => JSON.stringify({
  type: 'attachment', timestamp: at(0),
  attachment: { type: 'hook_additional_context', hookName: 'SessionStart', hookEvent: 'SessionStart', content: ['\n\n[agent-companion: standing rules]\n- ' + 'x'.repeat(chars)] },
});

function build(fx) {
  const root = join(fx.dir, 'projects');
  const proj = join(root, 'proj-a');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 'sess1.jsonl'), [startHook(2400), asst(1, 'm1', 1000), asst(2, 'm2', 2000), asst(3, 'm3', 3000)].join('\n') + '\n');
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
    assert.ok(j.channels['session-start'].chars >= 2400);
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

test('cost project: against fixtures, with a baseline it carries vs_baseline', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    assert.equal((await run(['baseline'], { since: '1d', root, json: true })).code, 0);
    writeFires(600);
    const r = await run([], { since: '1d', root, json: true }); // default mode is project
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out);
    assert.equal(j.kind, 'knowledge-projection');
    assert.equal(j.available, true);
    assert.equal(j.fire_rows, 1);
    assert.equal(j.vs_baseline.at_or_below, true);
  } finally { fx.cleanup(); }
});

test('cost --gate: exits 0 at or below the baseline, 1 above it', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    await run(['baseline'], { since: '1d', root, json: true });
    writeFires(600);
    assert.equal((await run(['project'], { since: '1d', root, gate: true })).code, 0);
    writeFires(200000);
    const r = await run(['project'], { since: '1d', root, gate: true });
    assert.equal(r.code, 1);
    assert.match(r.out, /at_or_below=false/);
  } finally { fx.cleanup(); }
});

test('cost --gate: exits 1 with no baseline, no fire log, or on baseline mode', async () => {
  const fx = makeFixture();
  try {
    const root = build(fx);
    const none = await run(['project'], { since: '1d', root, gate: true });
    assert.equal(none.code, 1);
    assert.match(none.err, /cost gate/);
    writeFires(600);
    assert.equal((await run(['project'], { since: '1d', root, gate: true })).code, 1); // fires but no baseline
    assert.equal((await run(['baseline'], { since: '1d', root, gate: true, 'no-write': true })).code, 1);
  } finally { fx.cleanup(); }
});

test('cost: an unknown mode is an error', async () => {
  const r = await run(['bogus'], {});
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown mode/);
});
