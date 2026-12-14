// Knowledge capture (hooks/knowledge-capture.mjs, hooks/lib/knowledge-capture.mjs). Every prompt is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeFixture, runHook } from './helpers.mjs';
import {
  detectRemember, scoreFrustration, promptCapture, extractLessons, harvestLessons,
  REFINE_TEXT, REMEMBER_TEXT, FRUSTRATION_MAX, REMEMBER_MAX,
} from '../hooks/lib/knowledge-capture.mjs';
import { knowledgePath, readKnowledgeFile } from '../hooks/lib/knowledge-store.mjs';
import { readLessons } from '../hooks/lib/knowledge-lesson-log.mjs';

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

test('LESSON: lines are extracted and harvested into the lesson log, never into knowledge.json', async () => {
  const fx = makeFixture();
  try {
    assert.deepEqual(extractLessons('STATUS: done\nLESSON: always run the lint step before the push\nnot LESSON: x'), ['always run the lint step before the push']);
    assert.deepEqual(extractLessons('no lesson here'), []);
    const p = { session_id: 's4', cwd: fx.dir, last_assistant_message: 'done.\nLESSON: run the lint step before the push to catch style errors early' };
    const a = await harvestLessons(p);
    assert.equal(a.length, 1);
    assert.deepEqual(Object.keys(a[0]).sort(), ['agent_id', 'agent_type', 'at', 'project', 'session', 'text']);
    assert.equal(live().length, 0);
    assert.ok(!existsSync(knowledgePath()));
    assert.equal(readLessons().length, 1);
    await harvestLessons({ ...p, session_id: 's5' });
    assert.equal(readLessons().length, 2);
    assert.equal((await harvestLessons({ session_id: 's4', last_assistant_message: 'nothing' })).length, 0);
  } finally { fx.cleanup(); }
});

test('hook entry stop: a LESSON line becomes one log row through the real process', () => {
  const fx = makeFixture();
  try {
    const r = runHook(HOOK, { session_id: 's6', agent_id: 'w1', agent_type: 'general-purpose', last_assistant_message: 'LESSON: check the lock file before editing shared state' }, { args: ['--event', 'stop'] });
    assert.equal(r.status, 0);
    assert.equal(live().length, 0);
    assert.equal(readLessons().length, 1);
  } finally { fx.cleanup(); }
});

// A SubagentStop payload as Claude Code sends it: no prompt and no brief, only the path of the worker's transcript.
const stopPayload = (fx, id, brief) => {
  const file = join(fx.dir, `agent-${id}.jsonl`);
  if (brief !== undefined) writeFileSync(file, [{ type: 'user', message: { role: 'user', content: brief } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ROLE: lander' }] } }].map((r) => JSON.stringify(r)).join('\n'));
  return { hook_event_name: 'SubagentStop', session_id: 's8', agent_id: id, agent_type: 'general-purpose', cwd: fx.dir, agent_transcript_path: file, last_assistant_message: 'LESSON: check the lock file before editing shared state' };
};

test('the role of a lesson comes from the ROLE: line of the brief in the worker transcript, and is left out when there is none', async () => {
  const fx = makeFixture();
  try {
    const stop = (id, brief) => assert.equal(runHook(HOOK, stopPayload(fx, id, brief), { args: ['--event', 'stop'] }).status, 0);
    stop('w1', 'TYPE: bounded-feature\nROLE: Writer\nAdd a flag to the sample tool.');
    stop('w2', 'TYPE: bounded-feature\nAdd a flag to the sample tool. The role: anyone.');
    stop('w3'); // no transcript on disk
    const byId = Object.fromEntries(readLessons().map((r) => [r.agent_id, r]));
    assert.deepEqual(Object.keys(byId).sort(), ['w1', 'w2', 'w3']);
    assert.equal(byId.w1.role, 'writer');
    assert.ok(!('role' in byId.w2));
    assert.ok(!('role' in byId.w3));
  } finally { fx.cleanup(); }
});

test('a broken knowledge file does not stop a lesson from being logged and is left untouched', async () => {
  const fx = makeFixture();
  try {
    mkdirSync(dirname(knowledgePath()), { recursive: true });
    writeFileSync(knowledgePath(), '{ not json');
    assert.equal((await harvestLessons({ session_id: 's7', last_assistant_message: 'LESSON: this goes to the log and nowhere else' })).length, 1);
    assert.equal(readFileSync(knowledgePath(), 'utf8'), '{ not json');
  } finally { fx.cleanup(); }
});
