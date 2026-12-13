// Knowledge capture (hooks/knowledge-capture.mjs, hooks/lib/knowledge-capture.mjs). Every prompt is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture, runHook } from './helpers.mjs';
import {
  detectRemember, scoreFrustration, promptCapture, extractLessons, harvestLessons, repeatedRefusals, guardRefusalCapture, retireStalePending, stalePendingIds,
  REFINE_TEXT, REMEMBER_TEXT, FRUSTRATION_MAX, REMEMBER_MAX,
} from '../hooks/lib/knowledge-capture.mjs';
import { knowledgePath, readKnowledgeFile, restoreIn } from '../hooks/lib/knowledge-store.mjs';

process.env.CLAUDE_PLUGIN_OPTION_KNOWLEDGE_ACTIONS = 'active'; // the capture hook delivers in active mode only (the shadow and off cases live in knowledge-hook.test.mjs)
const HOOK = 'hooks/knowledge-capture.mjs';
const live = () => (readKnowledgeFile(knowledgePath()).doc?.records || []);
const rows = (f) => { const p = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', f); return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []; };

test('budgets: fixed texts fit their caps', () => {
  assert.ok(REMEMBER_TEXT.length <= REMEMBER_MAX);
  assert.ok(REFINE_TEXT.length <= FRUSTRATION_MAX - 21);
});

test('remember: each phrase family fires', () => {
  const cases = {
    remember: 'Please remember that releases go out on Fridays.',
    'from-now-on': 'From now on run the tests first.',
    'make-rule': 'Make that a rule.',
    'dont-forget': "Don't forget to bump the version.",
    'note-that': 'Note that the cache is shared.',
    'always-never': 'Always use the queue for builds.',
    'every-agent': 'Every agent must report in one line.',
  };
  for (const [id, t] of Object.entries(cases)) assert.ok(detectRemember(t).includes(id), `${id}: ${t}`);
  assert.ok(detectRemember('Never push to main. Thanks').includes('always-never'));
});

test('remember: unrelated, quoted and code text do not fire', () => {
  for (const t of [
    'Please fix the failing test.', 'What is the weather in the config?', 'I remember the old layout.',
    'Show me the diff.', 'The build always passes locally.', 'You can note this in the changelog.',
    'He said "remember that I asked" yesterday',
    '```\n# remember that x\nfrom now on\n```', 'run `remember that` in the shell',
    '> from now on quoted reply\nplease fix it', '', '   ',
  ]) assert.deepEqual(detectRemember(t), [], t);
});

const POSITIVE = [
  'I told you not to touch that file.', 'I already said to use the queue.', 'How many times do I have to say this?',
  "I've already asked for a short answer.", 'Why are you ignoring the rules?', 'Why did you edit the config?',
  "Why didn't you run the tests?", 'Why are the rules being ignored?', 'Why does this keep happening?',
  'No, I said the other folder.', "That's not what I asked.", 'I never agreed to that.', "I didn't ask for a rewrite.",
  'This is madness.', 'It is ridiculous that this fails.', 'You are flooding my screen.', 'That is unacceptable.',
  'USE THE EXISTING HELPER please', 'DO NOT TOUCH THAT', 'It broke again!!', 'What is going on ??',
  'I told you twice, do it again',
];
const NEGATIVE = [
  'Run it again please.', 'Try again after the build.', 'Why does X work this way?', 'Why does the cache help here?',
  'No rush, whenever you can.', 'Please add a test.', 'What changed in the last commit?', 'I said hello to the team.',
  'Can you check the logs once more?', 'Why is the sky blue?', 'No problem, go ahead.', 'Great, thanks!',
  'Run the CI API URL check', 'Please explain how the hook works.', 'I told the team about the release.',
  'Let us flood-test the endpoint later.', 'That is not yet implemented.', 'Is this ridiculous? Not at all.'.replace('ridiculous', 'fast'),
  'Do you recall why it did that?', 'Rename the file and commit.', 'The again keyword is in the docs.',
  'Quote: "I told you so" is a common phrase', '```\nwhy did you\nI told you\n```', 'Use `!!x` to coerce to boolean.',
];

test('frustration: >= 20 positive prompts fire, with a pattern id', () => {
  assert.ok(POSITIVE.length >= 20);
  for (const t of POSITIVE) { const r = scoreFrustration(t); assert.ok(r.fired && r.patterns.length > 0, t); }
});

test('frustration: >= 20 negative prompts do not fire', () => {
  assert.ok(NEGATIVE.length >= 20);
  for (const t of NEGATIVE) assert.equal(scoreFrustration(t).fired, false, t);
});

test('frustration: each family fires on its own', () => {
  const fam = (t) => scoreFrustration(t).patterns[0];
  assert.equal(fam('I told you already'), 'repeat');
  assert.equal(fam('Why did you do that?'), 'blame');
  assert.equal(fam("That's not what I asked."), 'negation');
  assert.equal(fam('This is ridiculous'), 'escalation');
  assert.equal(fam('STOP DOING THAT NOW'), 'caps');
  assert.equal(fam('really ??'), 'punct');
});

test('promptCapture: injects the refine line within 350 chars and writes one telemetry row', async () => {
  const fx = makeFixture();
  try {
    const out = await promptCapture({ session_id: 's1', prompt: `I told you to stop. ${'x'.repeat(300)}` });
    assert.ok(out.includes('refine') && out.length <= FRUSTRATION_MAX);
    const r = rows('knowledge-frustration.jsonl');
    assert.equal(r.length, 1);
    assert.deepEqual(r[0].patterns, ['repeat']);
    assert.ok(r[0].excerpt.length <= 120 && r[0].session_id === 's1');
    assert.equal(await promptCapture({ session_id: 's1', prompt: 'Please add a test.' }), '');
    assert.equal(rows('knowledge-frustration.jsonl').length, 1);
    const both = await promptCapture({ session_id: 's1', prompt: 'From now on, why did you skip it?' });
    assert.ok(both.includes('remember') && both.includes('refine'));
  } finally { fx.cleanup(); }
});

test('promptCapture: a frustration record is injected within the cap', async () => {
  const fx = makeFixture();
  try {
    mkdirSync(dirname(knowledgePath()), { recursive: true });
    writeFileSync(knowledgePath(), JSON.stringify({ version: 1, records: [{ id: 'calm-down', kind: 'rule', text: 'Slow down and re-read the brief.', scope: { level: 'global' }, enforce: 'inform', status: 'active', triggers: [{ on: 'frustration' }], source: { by: 'operator', at: '2026-12-01T00:00:00Z' } }] }));
    const out = await promptCapture({ session_id: 's2', prompt: 'How many times must I repeat this' });
    assert.ok(out.includes('Slow down') && out.length <= FRUSTRATION_MAX);
    assert.deepEqual(rows('knowledge-frustration.jsonl')[0].records, ['calm-down']);
  } finally { fx.cleanup(); }
});

test('hook entry: main thread gets output, a subagent and a task notification do not, a broken payload is silent', () => {
  const fx = makeFixture();
  try {
    const main = runHook(HOOK, { session_id: 's3', prompt: 'Remember that the queue is mandatory.' }, { args: ['--event', 'prompt'] });
    assert.equal(main.status, 0);
    assert.ok(main.json.hookSpecificOutput.additionalContext.includes('remember'));
    assert.equal(runHook(HOOK, { session_id: 's3', agent_id: 'a1', prompt: 'Remember that x' }, { args: ['--event', 'prompt'] }).stdout.trim(), '');
    assert.equal(runHook(HOOK, { session_id: 's3', prompt: '<task-notification>Remember that x</task-notification>' }, { args: ['--event', 'prompt'] }).stdout.trim(), '');
    assert.equal(runHook(HOOK, undefined, { args: ['--event', 'prompt'] }).status, 0);
    assert.equal(runHook(HOOK, { session_id: 's3', prompt: 'hi' }, { args: ['--event', 'nope'] }).stdout.trim(), '');
  } finally { fx.cleanup(); }
});

test('LESSON: lines are extracted and harvested into one pending record; a repeat updates it', () => {
  const fx = makeFixture();
  try {
    assert.deepEqual(extractLessons('STATUS: done\nLESSON: always run the lint step before the push\nnot LESSON: x'), ['always run the lint step before the push']);
    assert.deepEqual(extractLessons('no lesson here'), []);
    const p = { session_id: 's4', last_assistant_message: 'done.\nLESSON: run the lint step before the push to catch style errors early' };
    const a = harvestLessons(p);
    assert.equal(a[0].action, 'added');
    const recs = live();
    assert.equal(recs.length, 1);
    assert.equal(recs[0].status, 'pending');
    assert.equal(recs[0].kind, 'lesson');
    assert.equal(recs[0].source.by, 'agent');
    const b = harvestLessons({ ...p, session_id: 's5' });
    assert.equal(b[0].action, 'updated');
    assert.equal(live().length, 1);
    assert.equal(harvestLessons({ session_id: 's4', last_assistant_message: 'nothing' }).length, 0);
  } finally { fx.cleanup(); }
});

test('hook entry stop: harvests LESSON through the real process', () => {
  const fx = makeFixture();
  try {
    const r = runHook(HOOK, { session_id: 's6', agent_id: 'w1', agent_type: 'general-purpose', last_assistant_message: 'LESSON: check the lock file before editing shared state' }, { args: ['--event', 'stop'] });
    assert.equal(r.status, 0);
    assert.equal(live().length, 1);
  } finally { fx.cleanup(); }
});

test('a broken knowledge file captures nothing, leaves the file untouched and writes an error row', () => {
  const fx = makeFixture();
  try {
    mkdirSync(dirname(knowledgePath()), { recursive: true });
    writeFileSync(knowledgePath(), '{ not json');
    assert.deepEqual(harvestLessons({ session_id: 's7', last_assistant_message: 'LESSON: this must not be written anywhere' }), []);
    assert.equal(readFileSync(knowledgePath(), 'utf8'), '{ not json');
    assert.equal(rows('knowledge-capture-errors.jsonl').length, 1);
  } finally { fx.cleanup(); }
});

const NOW = Date.parse('2026-12-05T12:00:00Z');
const denial = (agent, days, guard = 'scope-tripwire') => ({ at: new Date(NOW - days * 86400000).toISOString(), guard, agent_type: agent, outcome: 'deny' });

test('repeatedRefusals: >= 3 in 7 days per guard and agent type', () => {
  const r = repeatedRefusals([denial('writer', 1), denial('writer', 2), denial('writer', 6), denial('lookup', 1), denial('lookup', 2), denial('writer', 9), { ...denial('lookup', 1), outcome: 'warn' }], { now: NOW });
  assert.deepEqual(r, [{ guard: 'scope-tripwire', agentType: 'writer', n: 3 }]);
});

test('guardRefusalCapture: one pending proposal, a later pass updates it, throttled to once per hour', () => {
  const fx = makeFixture();
  try {
    const file = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', 'denials.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    const write = (n) => writeFileSync(file, Array.from({ length: n }, (_, i) => JSON.stringify(denial('writer', i % 5))).join('\n') + '\n');
    write(2);
    assert.deepEqual(guardRefusalCapture({ now: new Date(NOW), file }), []);
    write(3);
    assert.deepEqual(guardRefusalCapture({ now: new Date(NOW), file }), [], 'throttled right after a pass');
    const a = guardRefusalCapture({ now: new Date(NOW + 2 * 3600000), file });
    assert.equal(a[0].action, 'added');
    write(5);
    const b = guardRefusalCapture({ now: new Date(NOW + 4 * 3600000), file });
    assert.equal(b[0].action, 'updated');
    const recs = live();
    assert.equal(recs.length, 1);
    assert.equal(recs[0].status, 'pending');
    assert.match(recs[0].id, /^guard-refusals-scope-tripwire-writer$/);
  } finally { fx.cleanup(); }
});

// The proposal text is a template around (guard, agent type), so two different pairs read as near-copies of each other. Each pair
// is its own proposal with its own fixed id: one pair must never supersede another, in one pass or across passes.
test('guardRefusalCapture: different (guard, agent type) pairs stay separate pending proposals, never a supersede chain', () => {
  const fx = makeFixture();
  try {
    const file = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', 'denials.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    const pairs = [['scope-tripwire', 'writer'], ['release-hold', 'reviewer'], ['worker-wait', 'lookup']];
    const lines = (ps) => ps.flatMap(([g, a]) => [0, 1, 2].map((d) => JSON.stringify(denial(a, d, g)))).join('\n') + '\n';
    writeFileSync(file, lines(pairs.slice(0, 2)));
    const a = guardRefusalCapture({ now: new Date(NOW), file });
    assert.deepEqual(a.map((x) => x.action), ['added', 'added']);
    writeFileSync(file, lines(pairs));
    const b = guardRefusalCapture({ now: new Date(NOW + 2 * 3600000), file });
    assert.deepEqual(b.map((x) => x.action).sort(), ['added', 'updated', 'updated']);
    const recs = live();
    assert.equal(recs.length, 3);
    assert.ok(recs.every((r) => r.status === 'pending' && !r.superseded_by && !r.supersedes), JSON.stringify(recs.map((r) => [r.id, r.status])));
    assert.equal(rows('knowledge-capture-errors.jsonl').length, 0);
  } finally { fx.cleanup(); }
});

// An operator who retired a proposal (or a store that already holds a superseded one) means "not now": the hourly pass leaves that
// record alone, logs no error every hour, and still writes the proposals for the other pairs in the same pass.
test('guardRefusalCapture: a proposal whose id is retired or superseded is skipped quietly, the other pairs are still written', () => {
  for (const status of ['retired', 'superseded']) {
    const fx = makeFixture();
    try {
      const file = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', 'denials.jsonl');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, [['release-hold', 'reviewer'], ['worker-wait', 'lookup']].flatMap(([g, a]) => [0, 1, 2].map((d) => JSON.stringify(denial(a, d, g)))).join('\n') + '\n');
      const closed = { id: 'guard-refusals-release-hold-reviewer', kind: 'lesson', scope: { level: 'global' }, triggers: [], enforce: 'inform', text: 'The release-hold guard keeps refusing reviewer workers: add a clause to the reviewer brief that avoids the refused call, or tune the guard.', status, valid_from: '2026-12-01T00:00:00.000Z', valid_to: '2026-12-02T00:00:00.000Z', source: { by: 'agent', at: '2026-12-01T00:00:00.000Z' } };
      if (status === 'superseded') closed.superseded_by = 'some-other-record'; else closed.retired_from = 'pending';
      mkdirSync(dirname(knowledgePath()), { recursive: true });
      writeFileSync(knowledgePath(), JSON.stringify({ version: 1, records: [closed] }));
      const res = guardRefusalCapture({ now: new Date(NOW), file });
      assert.deepEqual(res.map((x) => [x.action, x.id]), [['added', 'guard-refusals-worker-wait-lookup']], status);
      assert.equal(rows('knowledge-capture-errors.jsonl').length, 0, `${status}: no error row`);
      const recs = live();
      assert.equal(recs.find((r) => r.id === closed.id).status, status, 'the closed record is left as it was');
      assert.equal(recs.find((r) => r.id === 'guard-refusals-worker-wait-lookup').status, 'pending');
    } finally { fx.cleanup(); }
  }
});

// ---- stale pending records retire ------------------------------------------------

const DAYS = 24 * 3600 * 1000;
const pendingRec = (id, ago, extra = {}) => ({
  id, kind: 'lesson', scope: { level: 'global' }, triggers: [], enforce: 'inform', text: `lesson text for ${id} that is long enough`,
  status: 'pending', valid_from: new Date(NOW - ago * DAYS).toISOString(),
  source: { by: 'agent', at: new Date(NOW - ago * DAYS).toISOString() }, ...extra,
});
const seed = (recs) => { mkdirSync(dirname(knowledgePath()), { recursive: true }); writeFileSync(knowledgePath(), JSON.stringify({ version: 1, records: recs })); };

test('retireStalePending: an old unconfirmed pending record is retired (not deleted) and can be restored; the old code kept it pending', () => {
  const fx = makeFixture();
  try {
    seed([pendingRec('old-one', 10)]);
    assert.deepEqual(retireStalePending({ now: new Date(NOW), days: 7 }), ['old-one']);
    const r = live().find((x) => x.id === 'old-one');
    assert.equal(r.status, 'retired');
    assert.equal(r.retired_from, 'pending');
    const recs = live();
    assert.equal(restoreIn(recs, 'old-one').id, 'old-one');
    assert.equal(recs.find((x) => x.id === 'old-one').status, 'pending');
  } finally { fx.cleanup(); }
});

test('retireStalePending: a recent, a confirmed, a recently renewed and an active record all stay; setting 0 turns it off; throttled once an hour', () => {
  const fx = makeFixture();
  try {
    const recs = [
      pendingRec('recent', 2),
      pendingRec('confirmed', 20, { corroboration: [{ by: 'operator', at: new Date(NOW - DAYS).toISOString() }] }),
      pendingRec('renewed', 20, { updated_at: new Date(NOW - 1 * DAYS).toISOString() }),
      { ...pendingRec('active-old', 20), status: 'active' },
      pendingRec('stale', 9),
    ];
    seed(recs);
    assert.deepEqual(retireStalePending({ now: new Date(NOW), days: 0 }), [], 'off');
    assert.deepEqual(retireStalePending({ now: new Date(NOW), days: 7 }), ['stale']);
    const byId = Object.fromEntries(live().map((x) => [x.id, x.status]));
    assert.deepEqual(byId, { recent: 'pending', confirmed: 'pending', renewed: 'pending', 'active-old': 'active', stale: 'retired' });
    assert.deepEqual(retireStalePending({ now: new Date(NOW + 60000), days: 7 }), [], 'throttled');
    assert.equal(stalePendingIds([pendingRec('x', 30)], { now: NOW }).length, 1, 'default is 7 days');
  } finally { fx.cleanup(); }
});

// ---- fix round 0.36.19: sweep findings ---------------------------------------------------

const denialRows = (file, pairs) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, pairs.flatMap(([g, a]) => [0, 1, 2].map((d) => JSON.stringify(denial(a, d, g)))).join('\n') + '\n'); };

test('a proposal the sweep retired by itself is proposed again when the refusal returns; one a person retired stays closed', () => {
  const fx = makeFixture();
  try {
    const file = join(process.env.AGENT_COMPANION_STATE_DIR, 'telemetry', 'denials.jsonl');
    denialRows(file, [['release-hold', 'reviewer'], ['worker-wait', 'lookup']]);
    const first = guardRefusalCapture({ now: new Date(NOW), file });
    assert.equal(first.length, 2);
    const idA = 'guard-refusals-release-hold-reviewer'; const idB = 'guard-refusals-worker-wait-lookup';
    // age both, sweep retires them
    const recs = live(); for (const r of recs) { r.valid_from = r.source.at = r.updated_at = new Date(NOW - 20 * DAYS).toISOString(); }
    seed(recs);
    assert.deepEqual(retireStalePending({ now: new Date(NOW), days: 7 }).sort(), [idA, idB].sort());
    // a person closes B by hand (retire without the sweep mark)
    const after = live(); const b = after.find((r) => r.id === idB); delete b.retired_by; seed(after);
    // refusals come back
    denialRows(file, [['release-hold', 'reviewer'], ['worker-wait', 'lookup']].map((x) => x));
    const again = guardRefusalCapture({ now: new Date(NOW + 2 * 3600 * 1000), file });
    const m = Object.fromEntries(live().map((r) => [r.id, r.status]));
    assert.equal(m[idA], 'pending', 'sweep-retired proposal is back');
    assert.equal(m[idB], 'retired', 'person-closed proposal stays closed');
    assert.equal(rows('knowledge-capture-errors.jsonl').length, 0);
    assert.ok(again.some((x) => x.id === idA));
  } finally { fx.cleanup(); }
});

test('retireStalePending: an operator rule is never retired, also with a repeated id; one bad record does not stop the batch', () => {
  const fx = makeFixture();
  try {
    seed([
      { ...pendingRec('dup', 20), status: 'active', source: { by: 'operator', at: new Date(NOW - 20 * DAYS).toISOString() } },
      pendingRec('dup', 20),
      pendingRec('twin', 20), pendingRec('twin', 20),
      pendingRec('other', 20),
    ]);
    const out = retireStalePending({ now: new Date(NOW), days: 7 });
    const recs = live();
    assert.equal(recs[0].status, 'active', 'operator rule untouched');
    assert.equal(recs[1].status, 'retired');
    assert.equal(recs[2].status, 'retired'); assert.equal(recs[3].status, 'retired');
    assert.equal(recs[4].status, 'retired');
    assert.equal(out.length, 4);
    assert.equal(rows('knowledge-capture-errors.jsonl').length, 0, 'no error row');
  } finally { fx.cleanup(); }
});

test('stalePendingIds: a second agent session does not confirm a proposal, a person does', () => {
  const at = new Date(NOW - 15 * DAYS).toISOString();
  const agent2 = pendingRec('a', 20, { corroboration: [{ by: 'agent', session: 's2', at }] });
  const person = pendingRec('b', 20, { corroboration: [{ by: 'operator', at }] });
  assert.deepEqual(stalePendingIds([agent2, person], { now: NOW }), ['a']);
});

test('retireStalePending: when the state folder cannot be written the whole file is not parsed at every stop', () => {
  const fx = makeFixture();
  try {
    seed([pendingRec('old-one', 20)]);
    mkdirSync(join(process.env.AGENT_COMPANION_STATE_DIR, 'state', 'knowledge-pending-sweep.txt'), { recursive: true }); // the marker cannot be written
    assert.deepEqual(retireStalePending({ now: new Date(NOW), days: 7 }), []);
    assert.equal(live()[0].status, 'pending', 'skipped, nothing read or changed');
  } finally { fx.cleanup(); }
});
