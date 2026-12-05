import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './helpers.mjs';
import { builtinRecords, noteReleaseWorker, isReleaseWorkerBrief, isHandoffContinuation, releaseOf } from '../hooks/lib/knowledge-builtins.mjs';
import { validateRecord, loadKnowledge, TEXT_MAX } from '../hooks/lib/knowledge-store.mjs';
import { matchKnowledge, checkExamples, openKnowledge } from '../hooks/lib/knowledge-match.mjs';
import { gateSatisfied } from '../hooks/lib/rules.mjs';

const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };

test('every built-in validates, is short, and carries examples that pass checkExamples', () => {
  const recs = builtinRecords();
  assert.ok(recs.length >= 10);
  const ids = new Set();
  for (const r of recs) {
    assert.ok(!ids.has(r.id), `duplicate id ${r.id}`); ids.add(r.id);
    const v = validateRecord(r);
    assert.ok(v.ok, `${r.id}: ${v.errors.join('; ')}`);
    assert.ok(r.text.length <= 260, `${r.id} text is ${r.text.length} chars; built-ins stay short (section H)`);
    assert.ok(r.examples?.fire?.length && r.examples?.skip?.length, `${r.id} needs fire and skip examples`);
    assert.equal(r.source.by, 'builtin');
    const c = checkExamples(v.record);
    assert.ok(c.ok, `${r.id}: ${JSON.stringify(c.failures)}`);
  }
});

test('built-ins load through the store, merged under a user record of the same id', withFx(() => {
  const kn = loadKnowledge({ force: true });
  for (const r of builtinRecords()) assert.ok(kn.records.some((x) => x.id === r.id), r.id);
  assert.equal(kn.dropped.length, 0);
}));

const FIRST_FIX = 'TYPE: fix-round\nROLE: writer\nRELEASE: 1.2.3\nFix the review findings of the whole-diff review.';
const SECOND_FIX = 'TYPE: fix-round\nROLE: fixer\nRELEASE: 1.2.3\nFix the remaining findings and land.';
const LEG = 'TYPE: bounded-feature\nROLE: writer\nBuild leg 4 of release 1.2.3. The landing worker runs the full suite once.';
const spawn = (text, role = 'writer') => ({ channel: 'spawn', text, isSubagent: true, role, sessionId: 's1' });
const fired = (ev, gateCheck) => matchKnowledge(ev, { records: builtinRecords() }, { gateCheck }).fires.map((f) => f.id);

test('batched-release record: fires on a second fix-round or landing brief, not on a first one or an ordinary leg', withFx(async () => {
  const kn = await openKnowledge({ force: true });
  assert.equal(typeof kn.gateCheck, 'function', 'the record names a gate, so openKnowledge attaches the checker');
  const id = 'batched-release-one-worker';

  // first fix-round brief: no earlier one noted -> gate closed -> silent
  assert.ok(!matchKnowledge(spawn(FIRST_FIX), kn).fires.some((f) => f.id === id));
  assert.equal(noteReleaseWorker('s1', FIRST_FIX), 1);
  // second one in the same session -> fires, and injects the rule
  const hit = matchKnowledge(spawn(SECOND_FIX, 'fixer'), kn).fires.find((f) => f.id === id);
  assert.ok(hit, 'second fix-round brief must fire');
  assert.equal(hit.enforce, 'remind');
  for (const needle of [/ONE worker/, /fix round and the landing/, /context-overflow handoff/, /No separate lander/]) assert.match(hit.text, needle);
  // a landing brief is the same family
  assert.ok(matchKnowledge(spawn('ROLE: lander\nLand release/1.2.3 now.', 'lander'), kn).fires.some((f) => f.id === id));
  // an ordinary leg brief never fires, and is never counted
  assert.ok(!matchKnowledge(spawn(LEG), kn).fires.some((f) => f.id === id));
  assert.equal(noteReleaseWorker('s1', LEG), 0);
  // another session starts clean
  assert.ok(!matchKnowledge({ ...spawn(FIRST_FIX), sessionId: 's2' }, kn).fires.some((f) => f.id === id));
  // a reviewer brief is out of scope even when it mentions the fix round
  assert.ok(!matchKnowledge(spawn('TYPE: code-review\nROLE: reviewer\nReview the diff before the fix round.', 'reviewer'), kn).fires.some((f) => f.id === id));
}));

test('gate release-worker-repeat: closed without state, open after one noted brief; classifier is strict', withFx(() => {
  assert.equal(gateSatisfied('release-worker-repeat', 'g1', false, FIRST_FIX), false);
  assert.equal(gateSatisfied('release-worker-repeat', '', false, FIRST_FIX), false);
  noteReleaseWorker('g1', FIRST_FIX);
  assert.equal(gateSatisfied('release-worker-repeat', 'g1', false, SECOND_FIX), true);
  assert.equal(gateSatisfied('release-worker-repeat', 'g2', false, SECOND_FIX), false);
  assert.equal(isReleaseWorkerBrief(LEG), false);
  assert.equal(isReleaseWorkerBrief('Please do the fix round and the landing as one worker.'), true);
  assert.equal(noteReleaseWorker('', FIRST_FIX), 0);
}));

const NEXT_RELEASE = 'TYPE: fix-round\nROLE: writer\nRELEASE: 1.2.4\nFix the review findings of the whole-diff review of release/1.2.4.';
const CONTINUE = 'TYPE: fix-round\nROLE: writer\nRELEASE: 1.2.3\nContinue the fix round. Your predecessor hit its context limit; read its auto-handoff file first.';

test('release-worker-repeat is keyed by release: same release repeats, a later release and a handoff continuation do not', withFx(async () => {
  const kn = await openKnowledge({ force: true });
  const id = 'batched-release-one-worker';
  const fires = (text, role = 'writer') => matchKnowledge({ channel: 'spawn', text, isSubagent: true, role, sessionId: 'r1' }, kn).fires.some((f) => f.id === id);
  assert.equal(releaseOf(FIRST_FIX), '1.2.3');
  assert.equal(releaseOf('Land release/0.31.92 now'), '0.31.92');
  assert.equal(isHandoffContinuation(CONTINUE), true);
  assert.equal(isHandoffContinuation(SECOND_FIX), false);
  // case 1: second worker for the same release fires
  assert.equal(fires(FIRST_FIX), false);
  assert.equal(noteReleaseWorker('r1', FIRST_FIX), 1);
  assert.equal(fires(SECOND_FIX, 'fixer'), true);
  // case 2: the first worker of a LATER release in the same session does not
  assert.equal(fires(NEXT_RELEASE), false);
  assert.equal(noteReleaseWorker('r1', NEXT_RELEASE), 1);
  // case 3: a handoff continuation is not a second worker, and is not counted
  assert.equal(fires(CONTINUE), false);
  assert.equal(noteReleaseWorker('r1', CONTINUE), 0);
  assert.equal(noteReleaseWorker('r1', CONTINUE), 0);
  assert.equal(fires(SECOND_FIX, 'fixer'), true, 'the counted state is unchanged by continuations');
}));

test('release-worker state prunes keys older than seven days', withFx(() => {
  const old = Date.now() - 8 * 24 * 3600 * 1000;
  noteReleaseWorker('p1', FIRST_FIX, old);
  assert.equal(noteReleaseWorker('p2', FIRST_FIX), 1);
  assert.equal(gateSatisfied('release-worker-repeat', 'p1', false, SECOND_FIX), false, 'the stale key was pruned by the later write');
  assert.equal(gateSatisfied('release-worker-repeat', 'p2', false, SECOND_FIX), true);
}));

test('kill guard denies image-name kills and passes PID kills', () => {
  const run = (command, tool = 'Bash') => matchKnowledge({ channel: 'before-tool', tool, args: { command }, role: 'lead' }, { records: builtinRecords() }).fires.filter((f) => f.id === 'kill-by-pid-only');
  for (const c of ['taskkill /F /IM node.exe', 'taskkill //FI "IMAGENAME eq node.exe"', 'pkill node', 'killall node']) assert.ok(run(c)[0]?.deny, c);
  assert.ok(run('Stop-Process -Name node', 'PowerShell')[0]?.deny);
  for (const c of ['taskkill /PID 12 /F', 'kill 12', 'echo hello']) assert.equal(run(c).length, 0, c);
});

test('no built-in text exceeds the record limit', () => {
  for (const r of builtinRecords()) assert.ok(r.text.length <= TEXT_MAX);
});
