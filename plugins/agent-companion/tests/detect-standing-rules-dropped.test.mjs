// The scout's standing_rules_overflow signal (scripts/detect.mjs) also reads rules dropped from spawn briefs and prompts
// out of telemetry/standing-rules-fires.jsonl over the last 7 days. Temp fixtures only.
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeFixture, runScript } from './helpers.mjs';
import { telemetryDir } from '../hooks/lib/context.mjs';

const NOW = '2026-12-13T12:00:00Z';
const ago = (d) => new Date(Date.parse(NOW) - d * 86400000).toISOString();
const row = (o) => ({ v: 1, ts: ago(1), session_id: 's1', agent_id: '', id: 'some-rule', scope: 'spawn', chars: 0, dropped: true, operator: false, ...o });
const kind = (res) => (res.json?.signals || []).filter((s) => s.kind === 'standing_rules_overflow');

function run(dir, rows) {
  if (rows) {
    mkdirSync(telemetryDir(), { recursive: true });
    writeFileSync(join(telemetryDir(), 'standing-rules-fires.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  const res = runScript('scripts/detect.mjs', [], { cwd: dir, env: { AGENT_COMPANION_FAKE_NOW: NOW }, timeout: 90000 });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.json);
  return res;
}

test('names a rule dropped from a spawn brief and one from a prompt, with count, place and whose it is', () => {
  const { dir, cleanup } = makeFixture();
  try {
    const hit = kind(run(dir, [
      row({ id: 'brief-rule' }),
      row({ id: 'brief-rule' }),
      row({ id: 'my-own-rule', scope: 'user-prompt', operator: true }),
      row({ id: 'kept-rule', dropped: false, chars: 40 }),
      row({ id: 'old-rule', ts: ago(9) }),
    ]));
    assert.equal(hit.length, 1);
    assert.match(hit[0].detail, /brief-rule x2 in spawn \(built in\)/);
    assert.match(hit[0].detail, /my-own-rule x1 in user-prompt \(yours\)/);
    assert.ok(!/kept-rule|old-rule/.test(hit[0].detail));
    assert.equal(hit[0].dispatch, 'manual-check');
  } finally { cleanup(); }
});

test('stays quiet when nothing was dropped, and when there is no log', () => {
  const { dir, cleanup } = makeFixture();
  try {
    assert.equal(kind(run(dir, null)).length, 0);
    assert.equal(kind(run(dir, [row({ dropped: false, chars: 40 }), row({ ts: ago(10) })])).length, 0);
  } finally { cleanup(); }
});
