// Outcome counters for the feature ledger (0.35.0 L4). Lines are synthetic, in the shape of real Claude Code transcript lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './isolate.mjs';
import { OUTCOME_COUNTERS, outcomeCounters, finalizeOutcomes } from '../scripts/lib/feature-ledger-outcomes.mjs';
import { keptOutUnits } from '../scripts/lib/feature-ledger-lib.mjs';

let clock = Date.parse('2026-12-01T10:00:00.000Z');
let msgN = 0;
let idN = 0;
const at = (ms = 1000) => { clock += ms; return new Date(clock).toISOString(); };
const nid = () => `toolu_${++idN}`;

// assistant line: one message (own id unless given) with tool_use blocks
const use = (name, input, { id = nid(), msg = `msg_${++msgN}`, usage = null, model = 'claude-sonnet-5-5', ms } = {}) => ({
  id,
  line: { type: 'assistant', timestamp: at(ms), message: { id: msg, model, content: [{ type: 'tool_use', id, name, input }], ...(usage ? { usage } : {}) } },
});
const res = (id, content, extra = {}) => ({ type: 'user', timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] } });
const human = (text = 'hello') => ({ type: 'user', timestamp: at(), origin: { kind: 'human' }, message: { role: 'user', content: text } });
const notice = (text) => ({ type: 'user', timestamp: at(), origin: { kind: 'task-notification' }, message: { role: 'user', content: text } });
const compact = () => ({ type: 'system', subtype: 'compact_boundary', timestamp: at(), content: 'Conversation compacted' });
const enq = (ms) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at(ms) });
const deq = (ms) => ({ type: 'queue-operation', operation: 'dequeue', timestamp: at(ms) });
const run = (lines, asString = false) => { const st = {}; for (const l of lines) outcomeCounters(asString ? JSON.stringify(l) : l, st); return finalizeOutcomes(st); };
const pair = (name, input, out, opts) => { const u = use(name, input, opts); return [u.line, res(u.id, out)]; };

test('the counter list and the empty result', () => {
  assert.deepEqual(OUTCOME_COUNTERS, ['git_state_calls', 'noop_wakes', 'post_compact_rereads', 'memory_file_reads', 'dialog_queue_minutes', 'review_fix', 'redo_followons']);
  const z = finalizeOutcomes({});
  assert.deepEqual(Object.keys(z), OUTCOME_COUNTERS);
  for (const k of OUTCOME_COUNTERS) assert.deepEqual(z[k], { count: 0, units: 0 });
});

test('git_state_calls: git state probes count with result units; other git and other commands do not', () => {
  const out = 'x'.repeat(2400);
  const c = run([
    ...pair('Bash', { command: 'git status --short' }, out),
    ...pair('Bash', { command: 'git -C /w/repo rev-parse HEAD' }, 'abc'),
    ...pair('Bash', { command: 'cd /w && git fetch origin && git log -1 --format=%H' }, 'def'),
    ...pair('Bash', { command: 'git branch --show-current' }, 'main'),
    ...pair('Bash', { command: 'git diff --stat' }, 'nope'),
    ...pair('Bash', { command: 'git log --oneline -20' }, 'nope'),
    ...pair('Bash', { command: 'npm test' }, 'nope'),
    ...pair('Read', { file_path: '/w/git status.md' }, 'nope'),
  ]);
  assert.equal(c.git_state_calls.count, 4);
  assert.ok(Math.abs(c.git_state_calls.units - (keptOutUnits(2400) + keptOutUnits(3) * 2 + keptOutUnits(4))) < 1e-5);
  assert.equal(run([...pair('Bash', { command: 'git diff' }, 'x')]).git_state_calls.count, 0);
});

test('memory_file_reads: Read of */memory/*.md counts, other reads do not', () => {
  const c = run([
    ...pair('Read', { file_path: 'D:\\w\\p\\memory\\MEMORY.md' }, 'm'.repeat(480)),
    ...pair('Read', { file_path: '/w/proj/memory/feedback-x.md' }, 'm'),
    ...pair('Read', { file_path: '/w/proj/memory/notes.txt' }, 'no'),
    ...pair('Read', { file_path: '/w/proj/docs/memory.md' }, 'no'),
    ...pair('Read', { file_path: '/w/proj/memory/sub/deep.md' }, 'no'),
  ]);
  assert.equal(c.memory_file_reads.count, 2);
  assert.ok(c.memory_file_reads.units > keptOutUnits(480));
  const u = use('Read', { file_path: '/w/proj/memory/err.md' });
  assert.equal(run([u.line, res(u.id, 'File not found', { is_error: true })]).memory_file_reads.count, 0);
});

test('post_compact_rereads: a file read before the compaction and read again within 20 turns counts once', () => {
  const c = run([
    ...pair('Read', { file_path: '/w/a.mjs' }, 'a'.repeat(240)),
    ...pair('Bash', { command: 'cat /w/b.mjs' }, 'b'),
    ...pair('Read', { file_path: '/w/c.mjs' }, 'c'),
    compact(),
    ...pair('Read', { file_path: '/w/a.mjs' }, 'a'.repeat(240)), // re-read
    ...pair('Bash', { command: 'cat "/w/b.mjs" | head -5' }, 'b'), // re-read via cat
    ...pair('Read', { file_path: '/w/a.mjs' }, 'a'), // same file again: once per compaction
    ...pair('Read', { file_path: '/w/new.mjs' }, 'n'), // never read before the compaction
  ]);
  assert.equal(c.post_compact_rereads.count, 2);
  assert.ok(Math.abs(c.post_compact_rereads.units - (keptOutUnits(240) + keptOutUnits(1))) < 1e-5);
});

test('post_compact_rereads: no compaction, a re-read after 20 turns, and a Windows path spelling all behave', () => {
  assert.equal(run([...pair('Read', { file_path: '/w/a.mjs' }, 'a'), ...pair('Read', { file_path: '/w/a.mjs' }, 'a')]).post_compact_rereads.count, 0);
  const late = [...pair('Read', { file_path: '/w/a.mjs' }, 'a'), compact()];
  for (let i = 0; i < 20; i++) late.push(...pair('Bash', { command: 'echo ' + i }, 'o')); // 20 turns
  late.push(...pair('Read', { file_path: '/w/a.mjs' }, 'a')); // turn 21: outside the window
  assert.equal(run(late).post_compact_rereads.count, 0);
  const inside = [...pair('Read', { file_path: '/w/a.mjs' }, 'a'), compact()];
  for (let i = 0; i < 19; i++) inside.push(...pair('Bash', { command: 'echo ' + i }, 'o'));
  inside.push(...pair('Read', { file_path: '/w/a.mjs' }, 'a')); // turn 20: still inside
  assert.equal(run(inside).post_compact_rereads.count, 1);
  const win = run([...pair('Read', { file_path: 'C:\\w\\a.mjs' }, 'a'), compact(), ...pair('Read', { file_path: 'c:/w/a.mjs' }, 'a')]);
  assert.equal(win.post_compact_rereads.count, 1);
});

test('dialog_queue_minutes: minutes from open to answer, only when an item queued meanwhile', () => {
  const q = use('AskUserQuestion', { questions: [{ question: 'Which?' }] }, { ms: 0 });
  const waited = run([q.line, enq(60000), res(q.id, 'The user answered: "A"')].map((l, i) => (i === 2 ? { ...l, timestamp: new Date(Date.parse(l.timestamp) + 4 * 60000).toISOString() } : l)));
  assert.ok(waited.dialog_queue_minutes.count > 4 && waited.dialog_queue_minutes.count < 6.5, String(waited.dialog_queue_minutes.count));
  assert.equal(waited.dialog_queue_minutes.units, 0);
  const q2 = use('AskUserQuestion', { questions: [] });
  assert.equal(run([q2.line, res(q2.id, 'answered')]).dialog_queue_minutes.count, 0); // nothing queued
  const q3 = use('AskUserQuestion', { questions: [] });
  assert.equal(run([q3.line, enq(10), deq(5), res(q3.id, 'answered')]).dialog_queue_minutes.count, 0); // went straight through
  const q4 = use('AskUserQuestion', { questions: [] });
  assert.equal(run([enq(10), q4.line, res(q4.id, 'answered')]).dialog_queue_minutes.count, 0); // queued before it opened
});

const REVIEW_BRIEF = 'TYPE: code-review\nWRITER: sonnet/high\nROLE: reviewer\nRISK: mid\n\nReview the branch diff.';
const wordy = (seed) => Array.from({ length: 40 }, (_, i) => `${seed}word${i}`).join(' ');
const spawnBrief = (type, seed, extra = '') => `TYPE: ${type}\nROLE: writer\n\n${wordy(seed)} ${extra}`;

test('review_fix: reviewer results with VERDICT FIX count, sync and async; PASS, quoted text and non-reviewers do not', () => {
  const sync = use('Agent', { prompt: REVIEW_BRIEF, subagent_type: 'x' });
  const pass = use('Agent', { prompt: REVIEW_BRIEF, subagent_type: 'x' });
  const quoted = use('Agent', { prompt: REVIEW_BRIEF, subagent_type: 'x' });
  const writer = use('Agent', { prompt: spawnBrief('integration', 'zz'), subagent_type: 'x' });
  const asy = use('Agent', { prompt: REVIEW_BRIEF, subagent_type: 'x' });
  const c = run([
    sync.line, res(sync.id, [{ type: 'text', text: 'Reviewed.\n\nVERDICT: FIX\n\nblocker one' }]),
    pass.line, res(pass.id, 'VERDICT: PASS, all fine'),
    quoted.line, res(quoted.id, 'the rule says: if your reviewer returned VERDICT: FIX with a blocker, fix it'),
    writer.line, res(writer.id, 'VERDICT: FIX'),
    asy.line, res(asy.id, 'Async agent launched successfully.\nagentId: agentone (internal ID)'),
    notice('<task-notification>\n<task-id>agentone</task-id>\n<status>completed</status>\n<result>Done.\n\nVERDICT: FIX (first review)\n</result>\n</task-notification>'),
    notice('<task-notification>\n<task-id>agentone</task-id>\n<status>completed</status>\n<result>VERDICT: FIX (again)</result>\n</task-notification>'), // same agent: once
  ]);
  assert.equal(c.review_fix.count, 2);
  assert.equal(c.review_fix.units, 0);
});

test('redo_followons: a 4th and 5th same-TYPE similar spawn count; the 3rd (alert point), other TYPEs, reviewers and distinct briefs do not', () => {
  const same = (n) => use('Agent', { prompt: spawnBrief('integration', 'aa', `retry${n}`) }).line;
  const lines = [1, 2, 3, 4, 5].map(same);
  assert.equal(run(lines).redo_followons.count, 2);
  assert.equal(run(lines.slice(0, 3)).redo_followons.count, 0);
  assert.equal(run(lines, true).redo_followons.count, 2); // raw string lines work too
  const other = [1, 2, 3, 4].map((n) => use('Agent', { prompt: spawnBrief(n === 4 ? 'research' : 'integration', 'aa', `retry${n}`) }).line);
  assert.equal(run(other).redo_followons.count, 0); // the 4th has another TYPE
  const distinct = ['aa', 'bb', 'cc', 'dd', 'ee'].map((s) => use('Agent', { prompt: spawnBrief('integration', s) }).line);
  assert.equal(run(distinct).redo_followons.count, 0);
  const reviews = [1, 2, 3, 4, 5].map(() => use('Agent', { prompt: REVIEW_BRIEF + ' ' + wordy('rv') }).line);
  assert.equal(run(reviews).redo_followons.count, 0);
});

const usage = (out) => ({ input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0 });
const sched = (o) => use('ScheduleWakeup', { delaySeconds: 300, prompt: 'check', reason: 'wait' }, o);
const poll = (out, o) => pair('Bash', { command: 'tail -3 build.log' }, out, o);

test('noop_wakes: consecutive wakes whose check output did not change count, with the units of their calls', () => {
  const s1 = sched({ usage: usage(100) });
  const s2 = sched({ usage: usage(100) });
  const s3 = sched({ usage: usage(100) });
  const s4 = sched({ usage: usage(100) });
  const lines = [
    s1.line, res(s1.id, 'Next wakeup scheduled for 10:05 (in 300s)'),
    ...poll('step 3 of 9', { usage: usage(200) }),
    s2.line, res(s2.id, 'Next wakeup scheduled for 10:10 (in 300s)'),
    ...poll('step 3 of 9', { usage: usage(300) }), // unchanged since the last wake
    s3.line, res(s3.id, 'Next wakeup scheduled for 10:15 (in 300s)'),
    ...poll('step 4 of 9', { usage: usage(400) }), // changed
    s4.line, res(s4.id, 'Next wakeup scheduled for 10:20 (in 300s)'),
  ];
  const c = run(lines);
  assert.equal(c.noop_wakes.count, 1);
  assert.ok(c.noop_wakes.units > 0);
  // windows: W1 [step 3], W2 [step 3] (= W1: no-op), W3 [step 4]; a further unchanged step 4 makes W4 a second no-op
  const all = run([...lines, ...poll('step 4 of 9', { usage: usage(50) }), sched().line]);
  assert.equal(all.noop_wakes.count, 2);
});

test('noop_wakes: changing output, a human message in between, and a single wake do not count', () => {
  const mk = (outs, between) => {
    const lines = []; const s0 = sched(); lines.push(s0.line, res(s0.id, 'Next wakeup scheduled'));
    outs.forEach((o, i) => { lines.push(...poll(o)); if (between && i === between.at) lines.push(between.line); const s = sched(); lines.push(s.line, res(s.id, 'Next wakeup scheduled')); });
    return lines;
  };
  assert.equal(run(mk(['a', 'b', 'c'])).noop_wakes.count, 0);
  assert.equal(run(mk(['a'])).noop_wakes.count, 0);
  assert.equal(run(mk(['a', 'a', 'a'], { at: 0, line: human('go on') })).noop_wakes.count, 1); // human resets the baseline: window 2 and 3 equal, 1 and 2 do not compare
  assert.equal(run(mk(['a', 'a', 'a'])).noop_wakes.count, 2);
});

test('noop_wakes: Monitor notifications with an identical event body count; a changed body does not', () => {
  const m = use('Monitor', { command: 'watch.sh' });
  const note = (task, body) => notice(`<task-notification>\n<task-id>${task}</task-id>\n${task === 'bxy12' ? `<tool-use-id>${m.id}</tool-use-id>\n` : ''}<output-file>/t/${task}.out</output-file>\n<status>running</status>\n<event>${body}</event>\n</task-notification>`);
  const start = [m.line, res(m.id, 'Monitor started (task bxy12, timeout 3600000ms). You will be notified on each event.')];
  assert.equal(run([...start, note('bxy12', 'idle'), note('bxy12', 'idle'), note('bxy12', 'idle')]).noop_wakes.count, 2);
  assert.equal(run([...start, note('bxy12', 'idle'), note('bxy12', 'busy'), note('bxy12', 'idle')]).noop_wakes.count, 0);
  assert.equal(run([...start, note('other', 'idle'), note('other', 'idle')]).noop_wakes.count, 0); // not a Monitor task
});

test('robustness: junk, non-transcript lines and parsed-or-string input never throw; finalize does not change the state', () => {
  const st = {};
  for (const l of ['', 'not json', '{"type":"api-request-blob","message":{"content":"x"}}', '{"type":"assistant"', '{"type":"last-prompt"}', null, 7]) outcomeCounters(l, st);
  const u = use('Bash', { command: 'git status' });
  outcomeCounters(JSON.stringify(u.line), st);
  outcomeCounters(res(u.id, 'ok'), st);
  const a = finalizeOutcomes(st); const b = finalizeOutcomes(st);
  assert.deepEqual(a, b);
  assert.equal(a.git_state_calls.count, 1);
});
