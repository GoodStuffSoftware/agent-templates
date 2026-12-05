// The spawn channel of the knowledge action triggers (hooks/lib/sg-finish.mjs withAdditions -> knowledgeSpawn), run through the real
// spawn guard with the built-in records: a SECOND fix-round or landing brief in the same session fires the batched-release record;
// the first such brief and an ordinary leg brief do not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeFixture, runHook, readJsonl } from './helpers.mjs';

const TEXT = 'Batched release: after the whole-diff review, ONE worker does the fix round and the landing.';
const LEG = 'TYPE: bounded-feature\nROLE: writer\nBuild leg 3 of the release. The landing worker runs the full suite.';
const FIX = 'TYPE: fix-round\nROLE: writer\nRelease 1.2.3: fix the review findings, then land.';
const LAND = 'ROLE: lander\nLand the release branch release/1.2.3.';
const REVIEW = 'TYPE: code-review\nROLE: reviewer\nReview the whole diff of the release.';

let seq = 0;
const sid = () => `sess-ks-${process.pid}-${(seq += 1)}`;
const spawn = (fx, session, prompt, mode = 'active') => {
  const r = runHook('hooks/spawn-guard.mjs', {
    session_id: session, agent_type: 'main', cwd: fx.dir,
    tool_input: { subagent_type: 'agent-companion:ac-sonnet-high', model: 'sonnet', description: 'x', prompt },
  }, { env: { CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS: mode } });
  assert.equal(r.status, 0, r.stderr);
  return String(r.json?.hookSpecificOutput?.updatedInput?.prompt ?? prompt);
};
const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
const fires = (fx) => readJsonl(join(fx.stateDir, 'telemetry', 'knowledge-fires.jsonl')).filter((r) => r.id === 'batched-release-one-worker');

test('the second fix-round brief of a session carries the batched-release record; the first and a leg brief do not', withFx((fx) => {
  const s = sid();
  assert.ok(!spawn(fx, s, LEG).includes(TEXT), 'an ordinary leg brief');
  assert.ok(!spawn(fx, s, REVIEW).includes(TEXT), 'a review brief');
  assert.ok(!spawn(fx, s, FIX).includes(TEXT), 'the first fix-round brief');
  assert.equal(fires(fx).length, 0);
  const second = spawn(fx, s, FIX);
  assert.ok(second.includes(TEXT), second.slice(-600));
  assert.ok(second.includes('[agent-companion: knowledge]'));
  const rows = fires(fx);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].channel, 'spawn');
  assert.equal(rows[0].shadow, false);
  assert.equal(rows[0].session_id, s);
  assert.ok(spawn(fx, s, LEG).includes(TEXT) === false, 'a leg brief still does not');
}));

test('a landing brief counts like a fix-round brief', withFx((fx) => {
  const s = sid();
  assert.ok(!spawn(fx, s, FIX).includes(TEXT));
  assert.ok(spawn(fx, s, LAND).includes(TEXT));
}));

test('another session starts its own count', withFx((fx) => {
  assert.ok(!spawn(fx, sid(), FIX).includes(TEXT));
  assert.ok(!spawn(fx, sid(), FIX).includes(TEXT));
}));

test('shadow mode: the second brief is not changed, one shadow row is logged', withFx((fx) => {
  const s = sid();
  spawn(fx, s, FIX, 'shadow');
  assert.ok(!spawn(fx, s, FIX, 'shadow').includes(TEXT));
  const rows = fires(fx);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].shadow, true);
  assert.equal(rows[0].channel, 'spawn');
}));

test('mode off: the repeat is not tracked and nothing is added', withFx((fx) => {
  const s = sid();
  spawn(fx, s, FIX, 'off');
  assert.ok(!spawn(fx, s, FIX, 'off').includes(TEXT));
  assert.equal(fires(fx).length, 0);
}));
