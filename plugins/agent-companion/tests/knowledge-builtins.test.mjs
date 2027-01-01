import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeFixture, childEnv, PLUGIN_ROOT as HELPER_ROOT } from './helpers.mjs';
import { builtinRecords, PLUGIN_ROOT, noteReleaseWorker, isReleaseWorkerBrief, isHandoffContinuation, releaseOf } from '../hooks/lib/knowledge-builtins.mjs';
import { validateRecord, loadKnowledge, TEXT_MAX } from '../hooks/lib/knowledge-store.mjs';
import { matchKnowledge, checkExamples, openKnowledge } from '../hooks/lib/knowledge-match.mjs';
import { gateSatisfied } from '../hooks/lib/rules.mjs';

// The coordinator rule is delivered only with the gate on, which ships off.
process.env.CLAUDE_PLUGIN_OPTION_COORDINATOR_MESSAGE_GATE = 'warn';

const withFx = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };

test('every built-in validates, is short, and carries examples that pass checkExamples', () => {
  const recs = builtinRecords();
  assert.ok(recs.length >= 10);
  const ids = new Set();
  for (const r of recs) {
    assert.ok(!ids.has(r.id), `duplicate id ${r.id}`); ids.add(r.id);
    const v = validateRecord(r);
    assert.ok(v.ok, `${r.id}: ${v.errors.join('; ')}`);
    // The plugin path (about 70-100 chars in an install) is not the wording: measure with it as one character. A record that
    // names a script may carry a longer procedure (cloud-test-lead-handling), still far under the old session-start copy.
    const wording = r.text.split(PLUGIN_ROOT).join('@').length;
    assert.ok(wording <= (r.text.includes(PLUGIN_ROOT) ? 420 : 260), `${r.id} text is ${wording} chars; built-ins stay short (section H)`);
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

// ---- section F: the standing rules converted to records ---------------------------------------------------------------

const CONVERTED = {
  'delegate-first': 'delegate-first-doctrine',
  'child-coordinator-messages': 'coordinator-message-prefixes',
  'pr-wait-hint': 'pr-wait-script',
  'cloud-test-lead': 'cloud-test-lead-handling',
  'resume-doctrine': 'resume-or-spawn-fresh',
  'poll-guard-doctrine': 'one-wait-no-poll-loops',
};

test('each converted standing rule is linked by one built-in record; lead-effort-check is never linked', async () => {
  const { defaultRules } = await import('../hooks/lib/rules.mjs');
  const ruleIds = new Set(defaultRules().map((r) => r.id));
  const byLegacy = new Map(builtinRecords().filter((r) => r.legacy).map((r) => [r.legacy, r.id]));
  for (const [legacy, rec] of Object.entries(CONVERTED)) {
    assert.ok(ruleIds.has(legacy), `${legacy} is a built-in standing rule`);
    assert.equal(byLegacy.get(legacy), rec);
  }
  for (const l of byLegacy.keys()) assert.ok(ruleIds.has(l), `legacy link ${l} names a built-in rule`);
  assert.ok(!byLegacy.has('lead-effort-check'), 'lead-effort-check ships disabled and must stay unlinked');
  const rec = (id) => builtinRecords().find((r) => r.id === id);
  assert.equal(rec('coordinator-message-prefixes').gate, 'child_session');
  assert.equal(rec('pr-wait-script').gate, 'pr_wait');
  assert.equal(rec('cloud-test-lead-handling').gate, 'cloud-test-runners');
  assert.ok(rec('pr-wait-script').text.includes(`${PLUGIN_ROOT}/scripts/pr-wait.mjs`));
  for (const p of ['QUESTION:', 'BLOCKED:', 'DONE:']) assert.ok(rec('message-to-parent-format').text.includes(p) && rec('coordinator-message-prefixes').text.includes(p), p);
});

test('cloud-test-lead-handling: an event turn fires it only with a CLOUD-TEST: worker line', () => {
  const kn = { records: builtinRecords(), gateCheck: () => true };
  const ids = (ev) => matchKnowledge(ev, kn).fires.map((f) => f.id);
  const line = `CLOUD-TEST: feat/x ${'c'.repeat(40)} unit`;
  assert.ok(ids({ channel: 'event-turn', text: `<task-notification>\nDONE: ok\n${line}\n</task-notification>` }).includes('cloud-test-lead-handling'));
  assert.ok(ids({ channel: 'event-turn', text: line }).includes('cloud-test-lead-handling'));
  assert.ok(!ids({ channel: 'event-turn', text: '<task-notification>DONE: ok</task-notification>' }).includes('cloud-test-lead-handling'));
  assert.ok(!ids({ channel: 'event-turn', text: '' }).includes('cloud-test-lead-handling'));
  assert.ok(!ids({ channel: 'event-turn', text: 'a note about CLOUD-TEST: lines in general' }).includes('cloud-test-lead-handling'));
  assert.ok(ids({ channel: 'before-tool', tool: 'RemoteTrigger', args: { action: 'run' } }).includes('cloud-test-lead-handling'));
});

function sessionStartIds(fx, mode) {
  const rules = pathToFileURL(join(HELPER_ROOT, 'hooks', 'lib', 'rules.mjs')).href;
  const script = `import { matchRules } from ${JSON.stringify(rules)}; process.stdout.write(JSON.stringify(matchRules({ scope: 'session-start', sessionId: 'sess-f', assumeChild: true }).map((r) => r.id)));`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: fx.dir, encoding: 'utf8', windowsHide: true, env: childEnv({ CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS: mode }) });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test('shadow and off still deliver every converted rule at session start; active suppresses them (the built-in records are active)', withFx((fx) => {
  const want = ['delegate-first', 'child-coordinator-messages', 'pr-wait-hint', 'resume-doctrine', 'poll-guard-doctrine'];
  for (const mode of ['shadow', 'off']) {
    const ids = sessionStartIds(fx, mode);
    for (const id of want) assert.ok(ids.includes(id), `${mode}: ${id} still delivered`);
  }
  const active = sessionStartIds(fx, 'active');
  for (const id of want) assert.ok(!active.includes(id), `active: ${id} suppressed`);
  assert.ok(active.includes('lead-brevity'), 'rules with no record stay');
}));
